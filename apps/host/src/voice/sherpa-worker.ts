// Keep native inference out of the Host event loop. Only the adapter ships with Ramulus.
// It links against the same managed Sherpa shared libraries as the command-line fallback.
import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

export function resolveSherpaAddon(): string | null {
  const platform = process.platform === "win32" ? "win" : process.platform;
  try {
    return createRequire(import.meta.url).resolve(`sherpa-onnx-${platform}-${process.arch}/sherpa-onnx.node`);
  } catch {
    return null;
  }
}

type Job = { wav: string } | { output: string; text: string; sid: number };
interface WorkerOptions {
  addon: string;
  env: NodeJS.ProcessEnv;
  config: Record<string, unknown>;
}

// Same entry point in source and the bundled Host. IPC is private to this child. In particular,
// neither the audio, the text nor the model paths appear in the process command line.
const runner = `
const api = require(process.argv[1]);
let model;
process.on("message", (job) => {
  try {
    let result = "";
    if (job.config) {
      model = job.config.modelConfig
        ? api.createOfflineRecognizer(job.config)
        : api.createOfflineTts(job.config);
      if (!model) throw Error();
    } else if (job.wav) {
      const stream = api.createOfflineStream(model);
      api.acceptWaveformOffline(stream, api.readWave(job.wav, false));
      api.decodeOfflineStream(model, stream);
      result = api.getOfflineStreamResultAsJson(stream);
    } else {
      const audio = api.offlineTtsGenerate(model, {
        text: job.text, sid: job.sid, speed: 1, enableExternalBuffer: false
      });
      if (!audio.samples.length || !api.writeWave(job.output, audio)) throw Error();
    }
    process.send({result});
  } catch {
    process.send({failed: true});
  }
});
process.on("disconnect", () => process.exit(0));
`;

interface Session {
  child: ChildProcess;
  key: string;
  closed: Promise<void>;
}

function exchange(child: ChildProcess, message: object, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off("message", reply);
      child.off("exit", failed);
      child.off("error", failed);
      signal.removeEventListener("abort", failed);
    };
    const failed = () => {
      cleanup();
      reject(signal.reason ?? new Error("Sherpa worker unavailable"));
    };
    const reply = (data: { result?: unknown }) => {
      if (typeof data?.result !== "string") return failed();
      cleanup();
      resolve(data.result);
    };
    child.once("message", reply);
    child.once("exit", failed);
    child.once("error", failed);
    signal.addEventListener("abort", failed, { once: true });
    try {
      child.send(message, (err) => {
        if (err) failed();
      });
    } catch {
      failed();
    }
  });
}

/** One bounded queue per task (recognition or synthesis), with a fresh stream per request. */
export class SherpaWorker {
  #session: Session | null = null;
  #idle?: NodeJS.Timeout;
  #tail: Promise<unknown> = Promise.resolve();
  #count = 0;
  #retryAt = 0;
  #lifetime = new AbortController();

  get available() {
    return Date.now() >= this.#retryAt && !this.#lifetime.signal.aborted;
  }

  async run(options: WorkerOptions, job?: Job, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted();
    if (!this.available) return null;
    if (this.#count >= 8) throw new Error("Voice worker queue is full");
    const lifetime = this.#lifetime.signal;
    this.#count++;
    const task = this.#tail
      .then(async () => {
        lifetime.throwIfAborted();
        signal?.throwIfAborted();
        if (!this.available) return null;
        clearTimeout(this.#idle);
        const key = JSON.stringify(options.config);
        const deadline = AbortSignal.timeout(job ? 120_000 : 30_000);
        const stop = AbortSignal.any(signal ? [signal, lifetime, deadline] : [lifetime, deadline]);
        try {
          if (this.#session?.key !== key || !this.#session.child.connected) {
            await this.#terminate();
            stop.throwIfAborted();
            const child = spawn(process.execPath, ["--input-type=commonjs", "-e", runner, options.addon], {
              windowsHide: true,
              env: {
                ...stripHostInternalChildEnv(options.env, ["NODE_OPTIONS", "NODE_PATH"]),
                ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }),
              },
              stdio: ["ignore", "ignore", "ignore", "ipc"],
            });
            child.on("error", () => {});
            const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
            this.#session = { child, key, closed };
            await exchange(child, { config: options.config }, stop);
          }
          const value = job ? await exchange(this.#session.child, job, stop) : "";
          this.#idle = setTimeout(() => {
            void this.#terminate();
          }, 60_000);
          this.#idle.unref();
          return value;
        } catch {
          await this.#terminate();
          stop.throwIfAborted();
          // A missing/incompatible native library must not add a failed spawn to every request.
          this.#retryAt = Date.now() + 60_000;
          return null;
        }
      })
      .finally(() => {
        this.#count--;
      });
    this.#tail = task.catch(() => {});
    return task;
  }

  async #terminate() {
    clearTimeout(this.#idle);
    const session = this.#session;
    this.#session = null;
    if (session) {
      session.child.kill("SIGKILL");
      await session.closed;
    }
  }

  reset() {
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
    this.#retryAt = 0;
    void this.#terminate();
  }

  async close() {
    this.#lifetime.abort();
    await Promise.all([this.#terminate(), this.#tail]);
  }
}
