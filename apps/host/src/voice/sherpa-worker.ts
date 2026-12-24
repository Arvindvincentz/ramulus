// Keep native inference out of the Host event loop. The standalone npm Host ships
// only the adapter, while platform packages can provide their own shared libraries.
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

export interface SherpaAddonInfo {
  readonly path: string;
  readonly dir: string;
  readonly version: string | null;
  readonly hasBundledLibs: boolean;
}

const sharedLibs: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["libsherpa-onnx-c-api.dylib", "libonnxruntime.dylib"],
  linux: ["libsherpa-onnx-c-api.so", "libonnxruntime.so"],
  win32: ["sherpa-onnx-c-api.dll", "onnxruntime.dll"],
};

export function resolveSherpaAddonInfo(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SherpaAddonInfo | null {
  const name = `sherpa-onnx-${platform === "win32" ? "win" : platform}-${arch}`;
  let path: string;
  try {
    path = createRequire(import.meta.url).resolve(`${name}/sherpa-onnx.node`);
  } catch {
    return null;
  }
  return inspectSherpaAddon(path, platform);
}

export function inspectSherpaAddon(path: string, platform: NodeJS.Platform): SherpaAddonInfo {
  const dir = dirname(path);
  let version: string | null = null;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (typeof pkg?.version === "string" && pkg.version) version = pkg.version;
  } catch {
    // An unpacked bridge may lack package metadata.
  }
  let hasBundledLibs = false;
  try {
    hasBundledLibs = sharedLibs[platform]?.every((lib) => statSync(join(dir, lib)).isFile()) ?? false;
  } catch {
    // Missing or inaccessible libraries require a matching managed runtime.
  }
  return { path, dir, version, hasBundledLibs };
}

export function resolveSherpaAddon(): string | null {
  return resolveSherpaAddonInfo()?.path ?? null;
}

type Job =
  | { key: string; index: number; pcm: string; final: boolean }
  | { wav: string }
  | { output: string; text: string; sid: number };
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
let online = false;
const streams = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key,s] of streams) if (now-s.last>15000) streams.delete(key);
}, 5000).unref();
function decode(stream, audio, final) {
  if (audio.samples.length) api.acceptWaveformOnline(stream, audio);
  if (final) {
    // Drain the encoder's lookahead immediately, even if Done cut off the trailing silence.
    api.acceptWaveformOnline(stream,{sampleRate:16000,samples:new Float32Array(22400)});
    api.inputFinished(stream);
  }
  while (api.isOnlineStreamReady(model,stream)) api.decodeOnlineStream(model,stream);
  return api.getOnlineStreamResultAsJson(model,stream);
}
function preview(job) {
  const now=Date.now();
  if (job.index===0 && !streams.has(job.key) && streams.size<8) {
    streams.set(job.key,{handle:api.createOnlineStream(model),index:0,last:now,count:0});
  }
  const s=streams.get(job.key);
  if (!s || s.index!==job.index) return "";
  const bytes=Buffer.from(job.pcm,"base64");
  s.count+=bytes.length;
  if (s.count>32000*60) {streams.delete(job.key);return "";}
  const samples=new Float32Array(bytes.length/2);
  for(let i=0;i<samples.length;i++) samples[i]=bytes.readInt16LE(i*2)/32768;
  s.index++;
  s.last=now;
  if(job.final) streams.delete(job.key);
  return decode(s.handle,{sampleRate:16000,samples},job.final);
}
process.on("message", (job) => {
  if (job.discard) {
    streams.delete(job.discard);
    return;
  }
  try {
    let result = "";
    if (job.config) {
      online = Boolean(job.config.modelConfig?.transducer);
      model = online ? api.createOnlineRecognizer(job.config) : job.config.modelConfig
        ? api.createOfflineRecognizer(job.config)
        : api.createOfflineTts(job.config);
      if (!model) throw Error();
    } else if(online) {
      result = job.wav ? decode(api.createOnlineStream(model),api.readWave(job.wav,false),true) : preview(job);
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
  diagnostic: () => string;
}

function captureDiagnostic(child: ChildProcess) {
  const limit = 2048;
  let tail: Buffer = Buffer.alloc(0);
  child.stderr
    ?.on("error", () => {})
    .on("data", (chunk: Buffer) => {
      const end = chunk.subarray(-limit);
      const keep = Math.min(tail.length, limit - end.length);
      tail = Buffer.concat([tail.subarray(tail.length - keep), end]);
    });
  return () => {
    // Native libraries can echo input or recognition results. Only forward known
    // diagnostic fragments, never raw lines, IPC payloads or exception messages.
    const stderr = tail.toString();
    const fragments = [
      stderr.match(
        /ERR_DLOPEN_FAILED|MODULE_NOT_FOUND|undefined symbol|library not loaded|cannot open shared object file|symbol not found/i,
      ),
      stderr.match(/(?:lib)?(?:sherpa-onnx-c-api|onnxruntime)\.(?:so|dylib|dll)/i),
      stderr.match(/(?:offline|online)-recognizer\.cc:Validate:\d{1,6}/),
      stderr.match(/Please use --decoding-method=modified_beam_search if you provide --hotwords-file/),
    ];
    return fragments.flatMap((match) => (match ? [match[0]] : [])).join(" ");
  };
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

  discardPreview(key: string): void {
    const child = this.#session?.child;
    // A one-way release must never answer an unrelated in-flight exchange.
    if (child?.connected) child.send({ discard: key }, () => {});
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
        // One preview request must not tear down another operator's stream or
        // interrupt cold startup when the final recognizer wins the race.
        const preview = job && "pcm" in job;
        const deadline = AbortSignal.timeout(preview ? 45_000 : job ? 120_000 : 30_000);
        const stop = AbortSignal.any(signal && !preview ? [signal, lifetime, deadline] : [lifetime, deadline]);
        let phase = "initialization";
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
              stdio: ["ignore", "ignore", "pipe", "ipc"],
            });
            child.on("error", () => {});
            const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
            this.#session = { child, key, closed, diagnostic: captureDiagnostic(child) };
            await exchange(child, { config: options.config }, stop);
          }
          phase = "execution";
          const value = job && !signal?.aborted ? await exchange(this.#session.child, job, stop) : "";
          this.#idle = setTimeout(() => {
            void this.#terminate();
          }, 60_000);
          this.#idle.unref();
          return value;
        } catch {
          const session = this.#session;
          await this.#terminate();
          stop.throwIfAborted();
          if (!signal?.aborted) {
            const detail = session?.diagnostic();
            console.warn(`Sherpa worker ${phase} failed${detail ? `: ${detail}` : ""}`);
          }
          // A missing/incompatible native library must not add a failed spawn to every request.
          this.#retryAt = Date.now() + 60_000;
          return null;
        }
      })
      .finally(() => {
        this.#count--;
      });
    this.#tail = task.catch(() => {});
    const value = await task;
    signal?.throwIfAborted();
    return value;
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
