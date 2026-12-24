// Auto-managed Sherpa-ONNX offline voice runtime (provides both `sherpa-onnx-offline` ASR
// and `sherpa-onnx-offline-tts` neural TTS with bundled shared libs, zero manual CLI install).
import { execFile } from "node:child_process";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SherpaRuntimeStatus, VoiceDownloadMirror } from "@ramulus/core";
import { resolveExecutablesOnPath } from "../runtime/manager.ts";
import type { SherpaAddonInfo } from "./sherpa-worker.ts";
import type { SileroVadBackend } from "./vad.ts";

const execFileAsync = promisify(execFile);

export const SHERPA_ONNX_VERSION = "2.0.4";
const SHERPA_RELEASE_BASE = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_ONNX_VERSION}`;
const CN_GH_PROXY = "https://gh-proxy.com/";

interface SherpaRuntimeAsset {
  readonly fileName: string;
  readonly officialUrl: string;
  readonly cnMirrorUrl: string;
  readonly sizeHintMb: number;
}

function resolveSherpaRuntimeAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SherpaRuntimeAsset | null {
  let fileName: string | null = null;
  let sizeHintMb = 25;
  if (platform === "darwin" && arch === "arm64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-arm64-shared.tar.bz2`;
    sizeHintMb = 21;
  } else if (platform === "darwin" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-osx-x64-shared.tar.bz2`;
    sizeHintMb = 23;
  } else if (platform === "linux" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-x64-shared.tar.bz2`;
    sizeHintMb = 29;
  } else if (platform === "linux" && arch === "arm64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-linux-aarch64-shared-cpu.tar.bz2`;
    sizeHintMb = 28;
  } else if (platform === "win32" && arch === "x64") {
    fileName = `sherpa-onnx-v${SHERPA_ONNX_VERSION}-win-x64-shared-MD-Release.tar.bz2`;
    sizeHintMb = 26;
  }
  if (!fileName) return null;
  const officialUrl = `${SHERPA_RELEASE_BASE}/${fileName}`;
  return {
    fileName,
    officialUrl,
    cnMirrorUrl: `${CN_GH_PROXY}${officialUrl}`,
    sizeHintMb,
  };
}

function exeName(base: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${base}.exe` : base;
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export async function extractTarArchive(archivePath: string, destDir: string): Promise<void> {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  // Downloads still have a .part suffix. Let tar detect the compression from the file contents.
  await execFileAsync("tar", ["-xf", archivePath, "-C", destDir], {
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
}

/** Finds the actual payload root inside an extracted directory (handles single nested top-level folder). */
export function resolveExtractedRoot(extractDir: string): string {
  const entries = readdirSync(extractDir).filter((name) => !name.startsWith(".") && name !== "__MACOSX");
  if (entries.length === 1 && entries[0]) {
    const only = join(extractDir, entries[0]);
    try {
      if (statSync(only).isDirectory()) return only;
    } catch {
      // ignore
    }
  }
  return extractDir;
}

export type OnlineSttModelKind = "zipformer_transducer" | "paraformer";

export interface OnlineSttModelFiles {
  readonly kind: OnlineSttModelKind;
  readonly dir: string;
  readonly modelId: string;
  readonly encoder: string;
  readonly decoder: string;
  readonly joiner: string | null;
  readonly tokens: string;
}

export interface SherpaOnlineStreamLike {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
  inputFinished?(): void;
  free?(): void;
}

export interface SherpaOnlineRecognizerLike {
  createStream(): SherpaOnlineStreamLike;
  isReady(stream: SherpaOnlineStreamLike): boolean;
  decode(stream: SherpaOnlineStreamLike): void;
  getResult(stream: SherpaOnlineStreamLike): { text?: string };
  isEndpoint?(stream: SherpaOnlineStreamLike): boolean;
  reset(stream: SherpaOnlineStreamLike): void;
  free?(): void;
}

export type SherpaOnlineRecognizerCtor = new (config: Record<string, unknown>) => SherpaOnlineRecognizerLike;

export interface SherpaSileroVadLike {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  reset(): void;
  clear?(): void;
  free?(): void;
}

export type SherpaSileroVadCtor = new (
  config: Record<string, unknown>,
  bufferSizeInSeconds: number,
) => SherpaSileroVadLike;

export interface SherpaNodeAddon {
  readonly moduleName: string;
  readonly OnlineRecognizer?: SherpaOnlineRecognizerCtor;
  readonly Vad?: SherpaSileroVadCtor;
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function findMatchingFile(dir: string, predicate: (name: string) => boolean): string | null {
  try {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      if (predicate(name)) {
        const full = join(dir, name);
        if (isRegularFile(full)) return full;
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return null;
}

function inspectOnlineModelDir(dir: string, allowImplicitParaformer: boolean): OnlineSttModelFiles | null {
  if (!isDirectory(dir)) return null;
  const dirName = basename(dir);
  const tokens =
    findMatchingFile(dir, (name) => name === "tokens.txt") ??
    findMatchingFile(dir, (name) => name.endsWith("tokens.txt"));
  if (!tokens) return null;

  const encoder =
    findMatchingFile(dir, (name) => name.includes("encoder") && name.endsWith(".int8.onnx")) ??
    findMatchingFile(dir, (name) => name.includes("encoder") && name.endsWith(".onnx"));
  const decoder =
    findMatchingFile(dir, (name) => name.includes("decoder") && name.endsWith(".int8.onnx")) ??
    findMatchingFile(dir, (name) => name.includes("decoder") && name.endsWith(".onnx"));
  if (!encoder || !decoder) return null;

  const joiner =
    findMatchingFile(dir, (name) => name.includes("joiner") && name.endsWith(".int8.onnx")) ??
    findMatchingFile(dir, (name) => name.includes("joiner") && name.endsWith(".onnx"));
  if (joiner) {
    return {
      kind: "zipformer_transducer",
      dir,
      modelId: dirName,
      encoder,
      decoder,
      joiner,
      tokens,
    };
  }

  // Avoid mistaking offline Whisper models (which also contain encoder/decoder/tokens) for streaming Paraformer.
  const looksStreamingParaformer =
    allowImplicitParaformer || (/(streaming|online|paraformer)/i.test(dirName) && !/whisper/i.test(dirName));
  if (looksStreamingParaformer) {
    return {
      kind: "paraformer",
      dir,
      modelId: dirName,
      encoder,
      decoder,
      joiner: null,
      tokens,
    };
  }
  return null;
}

/**
 * Resolves an installed Sherpa-ONNX streaming ASR model (Zipformer transducer or streaming Paraformer)
 * from `RAMULUS_SHERPA_ONLINE_MODEL_DIR`, `<modelsDir>/streaming/*`, or `<modelsDir>/*`.
 */
export function resolveOnlineSttModel(
  modelsDir: string,
  env: NodeJS.ProcessEnv = process.env,
): OnlineSttModelFiles | null {
  const explicit = env.RAMULUS_SHERPA_ONLINE_MODEL_DIR?.trim();
  if (explicit) {
    const found = inspectOnlineModelDir(resolve(explicit), true);
    if (found) return found;
  }

  const scanRoots = [join(modelsDir, "streaming"), modelsDir];
  for (const root of scanRoots) {
    if (!isDirectory(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith(".") || name === "_runtime" || name === "tts" || name === "vad" || name === "streaming") {
        continue;
      }
      const candidate = inspectOnlineModelDir(join(root, name), root.endsWith("streaming"));
      if (candidate) return candidate;
    }
  }
  return null;
}

/** Resolves an optional local Silero ONNX VAD model file (`silero_vad.onnx`), returning `null` when absent. */
export function resolveSileroVadModelPath(
  modelsDir: string,
  runtimeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.RAMULUS_SILERO_VAD_MODEL?.trim();
  if (explicit && isRegularFile(explicit)) return resolve(explicit);

  const candidates = [
    join(modelsDir, "silero_vad.onnx"),
    join(modelsDir, "silero_vad.int8.onnx"),
    join(modelsDir, "vad", "silero_vad.onnx"),
    join(modelsDir, "vad", "silero_vad.int8.onnx"),
    ...(runtimeDir ? [join(runtimeDir, "silero_vad.onnx"), join(runtimeDir, "silero_vad.int8.onnx")] : []),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate)) return candidate;
  }
  return null;
}

async function tryImportOptionalModule(specifier: string): Promise<unknown> {
  try {
    return await import(specifier);
  } catch {
    return null;
  }
}

function extractAddonExports(mod: unknown, moduleName: string): SherpaNodeAddon | null {
  if (!mod || typeof mod !== "object") return null;
  const record = mod as Record<string, unknown>;
  const fallback =
    record.default && typeof record.default === "object" ? (record.default as Record<string, unknown>) : null;
  const onlineRecognizerRaw = record.OnlineRecognizer ?? fallback?.OnlineRecognizer;
  const vadRaw = record.Vad ?? fallback?.Vad;
  const OnlineRecognizer =
    typeof onlineRecognizerRaw === "function" ? (onlineRecognizerRaw as SherpaOnlineRecognizerCtor) : undefined;
  const Vad = typeof vadRaw === "function" ? (vadRaw as SherpaSileroVadCtor) : undefined;
  if (!OnlineRecognizer && !Vad) return null;
  return {
    moduleName,
    ...(OnlineRecognizer ? { OnlineRecognizer } : {}),
    ...(Vad ? { Vad } : {}),
  };
}

/**
 * Lazily attempts to load the optional native `sherpa-onnx-node` addon for in-process `OnlineRecognizer` / Silero `Vad`.
 * Returns `null` cleanly without throwing when not installed.
 */
export async function loadSherpaNodeAddon(env: NodeJS.ProcessEnv = process.env): Promise<SherpaNodeAddon | null> {
  const candidates: string[] = [];
  const explicit = env.RAMULUS_SHERPA_ONNX_NODE_MODULE?.trim();
  if (explicit) candidates.push(explicit);
  candidates.push("sherpa-onnx-node", "sherpa-onnx");

  for (const specifier of candidates) {
    const loaded = await tryImportOptionalModule(specifier);
    const extracted = extractAddonExports(loaded, specifier);
    if (extracted) return extracted;
  }
  return null;
}

/** Builds a `SileroVadBackend` backed by `sherpa-onnx-node`'s `Vad` when both model file and native addon exist. */
export async function tryCreateSileroVadBackend(options: {
  modelPath: string | null;
  sampleRate?: number;
  threshold?: number;
  minSilenceDurationSec?: number;
  minSpeechDurationSec?: number;
  env?: NodeJS.ProcessEnv;
  loadAddon?: () => Promise<SherpaNodeAddon | null>;
}): Promise<SileroVadBackend | null> {
  if (!options.modelPath || !isRegularFile(options.modelPath)) return null;
  const addon = options.loadAddon ? await options.loadAddon() : await loadSherpaNodeAddon(options.env);
  if (!addon?.Vad) return null;

  try {
    const sampleRate = options.sampleRate ?? 16_000;
    const vad = new addon.Vad(
      {
        sileroVad: {
          model: options.modelPath,
          threshold: options.threshold ?? 0.5,
          minSilenceDuration: options.minSilenceDurationSec ?? 0.55,
          minSpeechDuration: options.minSpeechDurationSec ?? 0.04,
          windowSize: 512,
        },
        sampleRate,
        debug: false,
        numThreads: 1,
      },
      30,
    );
    return {
      name: `silero:${basename(options.modelPath)}`,
      processFrame(samples: Float32Array): number {
        vad.acceptWaveform(samples);
        return vad.isDetected() ? 1 : 0;
      },
      reset(): void {
        vad.clear?.();
        vad.reset();
      },
      dispose(): void {
        vad.free?.();
      },
    };
  } catch {
    return null;
  }
}

export interface SherpaRuntimeManagerOptions {
  runtimeRoot: string;
  getEnv: () => NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  extractArchiveFn?: (archivePath: string, destDir: string) => Promise<void>;
  loadOnlineAddonFn?: () => Promise<SherpaNodeAddon | null>;
}

export class SherpaRuntimeManager {
  readonly #runtimeDir: string;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #fetchFn: typeof fetch;
  readonly #platform: NodeJS.Platform;
  readonly #arch: string;
  readonly #extractArchiveFn: (archivePath: string, destDir: string) => Promise<void>;
  readonly #loadOnlineAddonFn?: () => Promise<SherpaNodeAddon | null>;
  #installing = false;
  #progressPercent = 0;
  #lastError: string | null = null;
  #inFlight: Promise<SherpaRuntimeStatus> | null = null;
  #cachedAddon: Promise<SherpaNodeAddon | null> | null = null;

  constructor(options: SherpaRuntimeManagerOptions) {
    this.#runtimeDir = resolve(options.runtimeRoot, "sherpa-onnx");
    this.#getEnv = options.getEnv;
    this.#fetchFn = options.fetchFn;
    this.#platform = options.platform ?? process.platform;
    this.#arch = options.arch ?? process.arch;
    this.#extractArchiveFn = options.extractArchiveFn ?? extractTarArchive;
    if (options.loadOnlineAddonFn) {
      this.#loadOnlineAddonFn = options.loadOnlineAddonFn;
    }
  }

  get managedDir(): string {
    return this.#runtimeDir;
  }

  resolveAsrBinary(): { path: string; managed: boolean } | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_SHERPA_ONNX_BIN?.trim();
    if (explicit && isRegularFile(explicit)) return { path: explicit, managed: false };

    const managedBin = join(this.#runtimeDir, "bin", exeName("sherpa-onnx-offline", this.#platform));
    if (isRegularFile(managedBin)) return { path: managedBin, managed: true };

    for (const candidate of ["sherpa-onnx-offline", "sherpa-onnx"]) {
      const found = resolveExecutablesOnPath(candidate, env);
      if (found[0]) return { path: found[0], managed: false };
    }
    return null;
  }

  resolveTtsBinary(): { path: string; managed: boolean } | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_SHERPA_ONNX_TTS_BIN?.trim();
    if (explicit && isRegularFile(explicit)) return { path: explicit, managed: false };

    const managedBin = join(this.#runtimeDir, "bin", exeName("sherpa-onnx-offline-tts", this.#platform));
    if (isRegularFile(managedBin)) return { path: managedBin, managed: true };

    const found = resolveExecutablesOnPath("sherpa-onnx-offline-tts", env);
    if (found[0]) return { path: found[0], managed: false };
    return null;
  }

  resolveOnlineAsrBinary(): { path: string; managed: boolean } | null {
    const env = this.#getEnv();
    const explicit = env.RAMULUS_SHERPA_ONNX_ONLINE_BIN?.trim();
    if (explicit && isRegularFile(explicit)) return { path: explicit, managed: false };

    for (const candidate of ["sherpa-onnx-online", "sherpa-onnx"]) {
      const managedBin = join(this.#runtimeDir, "bin", exeName(candidate, this.#platform));
      if (isRegularFile(managedBin)) return { path: managedBin, managed: true };
    }

    const found = resolveExecutablesOnPath("sherpa-onnx-online", env);
    if (found[0]) return { path: found[0], managed: false };
    return null;
  }

  resolveOnlineModel(modelsDir: string): OnlineSttModelFiles | null {
    return resolveOnlineSttModel(modelsDir, this.#getEnv());
  }

  resolveSileroVadModel(modelsDir: string): string | null {
    return resolveSileroVadModelPath(modelsDir, this.#runtimeDir, this.#getEnv());
  }

  loadOnlineAddon(): Promise<SherpaNodeAddon | null> {
    if (this.#loadOnlineAddonFn) return this.#loadOnlineAddonFn();
    if (!this.#cachedAddon) {
      this.#cachedAddon = loadSherpaNodeAddon(this.#getEnv());
    }
    return this.#cachedAddon;
  }

  /** Builds child-process env with shared library search paths for Linux/macOS/Windows when running managed binaries. */
  buildExecEnv(binaryPath: string): NodeJS.ProcessEnv {
    const base = { ...this.#getEnv() };
    const managedLibDir = join(this.#runtimeDir, "lib");
    if (binaryPath.startsWith(this.#runtimeDir) && existsSync(managedLibDir)) {
      if (this.#platform === "linux") {
        base.LD_LIBRARY_PATH = base.LD_LIBRARY_PATH ? `${managedLibDir}:${base.LD_LIBRARY_PATH}` : managedLibDir;
      } else if (this.#platform === "darwin") {
        base.DYLD_LIBRARY_PATH = base.DYLD_LIBRARY_PATH ? `${managedLibDir}:${base.DYLD_LIBRARY_PATH}` : managedLibDir;
      } else if (this.#platform === "win32") {
        const binDir = join(this.#runtimeDir, "bin");
        base.PATH = base.PATH ? `${managedLibDir};${binDir};${base.PATH}` : `${managedLibDir};${binDir}`;
      }
    }
    return base;
  }

  buildWorkerExecEnv(
    binaryPath: string | null,
    addon: Pick<SherpaAddonInfo, "dir" | "hasBundledLibs">,
  ): NodeJS.ProcessEnv {
    if (!addon.hasBundledLibs) return binaryPath ? this.buildExecEnv(binaryPath) : { ...this.#getEnv() };

    // An older CLI may coexist with a newer addon. Never let its search path
    // override @loader_path / $ORIGIN, even when inherited from the Host.
    const env = { ...this.#getEnv() };
    const windows = this.#platform === "win32";
    const separator = windows ? ";" : ":";
    const key = windows ? "PATH" : this.#platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    if (key === "DYLD_LIBRARY_PATH" && !env[key]) return env;
    if (windows) {
      // Node passes only the first case-insensitive PATH key to a Windows child.
      for (const name of Object.keys(env)) {
        if (name !== "PATH" && name.toUpperCase() === "PATH") {
          env.PATH ??= env[name];
          delete env[name];
        }
      }
    }
    const managedLib = join(this.#runtimeDir, "lib");
    const paths = (env[key] ?? "")
      .split(separator)
      .filter((entry) => entry && entry !== managedLib && entry !== addon.dir);
    env[key] = [addon.dir, ...paths].join(separator);
    return env;
  }

  #readManagedVersion(): string | null {
    const metaPath = join(this.#runtimeDir, "version.json");
    if (!isRegularFile(metaPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { version?: unknown };
      return typeof parsed.version === "string" ? parsed.version : null;
    } catch {
      return null;
    }
  }

  isManagedBinary(binary: string): boolean {
    return dirname(binary) === join(this.#runtimeDir, "bin");
  }

  supportsWorker(binary: string | null, addon?: Pick<SherpaAddonInfo, "version" | "hasBundledLibs">): boolean {
    if (addon?.hasBundledLibs) return true;
    if (!binary || !this.isManagedBinary(binary)) return false;
    const version = this.#readManagedVersion();
    return version === SHERPA_ONNX_VERSION && (!addon || addon.version === version);
  }

  getStatus(): SherpaRuntimeStatus {
    const asr = this.resolveAsrBinary();
    const tts = this.resolveTtsBinary();
    const installed = asr !== null;
    const managed = Boolean(asr?.managed || tts?.managed);
    return {
      installed,
      installing: this.#installing,
      managed,
      version: managed ? this.#readManagedVersion() : null,
      asrPath: asr?.path ?? null,
      ttsPath: tts?.path ?? null,
      progressPercent: this.#installing ? this.#progressPercent : installed ? 100 : 0,
      error: this.#lastError,
    };
  }

  #isCurrent(existing: SherpaRuntimeStatus): boolean {
    return existing.installed && !!existing.ttsPath && (!existing.managed || existing.version === SHERPA_ONNX_VERSION);
  }

  async ensureInstalled(mirror: VoiceDownloadMirror = "official"): Promise<SherpaRuntimeStatus> {
    const existing = this.getStatus();
    if (this.#isCurrent(existing)) return existing;
    if (this.#inFlight) return this.#inFlight;
    const promise = this.#performInstall(mirror).finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = promise;
    return promise;
  }

  /** Kicks off runtime installation in the background and returns current status immediately (remote-safe). */
  startInstall(mirror: VoiceDownloadMirror = "official"): SherpaRuntimeStatus {
    const existing = this.getStatus();
    if (this.#isCurrent(existing)) return existing;
    if (!this.#inFlight) {
      const asset = resolveSherpaRuntimeAsset(this.#platform, this.#arch);
      if (!asset) {
        const msg = `Auto-install for Sherpa-ONNX is not available on ${this.#platform}/${this.#arch}. Install 'sherpa-onnx-offline' on PATH manually.`;
        this.#lastError = msg;
        throw new Error(msg);
      }
      this.#installing = true;
      this.#progressPercent = Math.max(4, this.#progressPercent);
      this.#lastError = null;
      const promise = this.#performInstall(mirror)
        .catch(() => this.getStatus())
        .finally(() => {
          this.#inFlight = null;
        });
      this.#inFlight = promise;
    }
    return this.getStatus();
  }

  async #performInstall(mirror: VoiceDownloadMirror): Promise<SherpaRuntimeStatus> {
    const asset = resolveSherpaRuntimeAsset(this.#platform, this.#arch);
    if (!asset) {
      const msg = `Auto-install for Sherpa-ONNX is not available on ${this.#platform}/${this.#arch}. Install 'sherpa-onnx-offline' on PATH manually.`;
      this.#lastError = msg;
      throw new Error(msg);
    }

    const parentDir = resolve(this.#runtimeDir, "..");
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const archivePath = join(parentDir, `${asset.fileName}.part`);
    const stageDir = join(parentDir, `.sherpa-stage-${Date.now()}`);

    this.#installing = true;
    this.#progressPercent = 4;
    this.#lastError = null;

    try {
      const url = mirror === "cn_mirror" ? asset.cnMirrorUrl : asset.officialUrl;
      const res = await this.#fetchFn(url);
      if (!res.ok) {
        throw new Error(`Failed to download Sherpa-ONNX runtime (HTTP ${res.status})`);
      }

      const contentLen = Number.parseInt(res.headers.get("content-length") ?? "", 10);
      const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : asset.sizeHintMb * 1024 * 1024;
      let downloaded = 0;

      const writeStream = createWriteStream(archivePath, { flags: "w", mode: 0o600 });
      let streamError: Error | null = null;
      writeStream.on("error", (err) => {
        streamError = err;
      });
      const writeChunk = (chunk: Uint8Array) =>
        new Promise<void>((resWrite, rejWrite) => {
          if (streamError) {
            rejWrite(streamError);
            return;
          }
          const ok = writeStream.write(chunk, (err) => (err ? rejWrite(err) : undefined));
          if (ok) {
            resWrite();
          } else {
            const onDrain = () => {
              writeStream.off("error", onErr);
              resWrite();
            };
            const onErr = (err: Error) => {
              writeStream.off("drain", onDrain);
              rejWrite(err);
            };
            writeStream.once("drain", onDrain);
            writeStream.once("error", onErr);
          }
        });

      try {
        if (res.body) {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            await writeChunk(value);
            downloaded += value.byteLength;
            this.#progressPercent = Math.min(88, Math.max(5, Math.round((downloaded / totalBytes) * 85)));
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength > 0) {
            await writeChunk(buf);
            downloaded += buf.byteLength;
          }
        }
        await new Promise<void>((resEnd, rejEnd) => {
          writeStream.end((err?: Error | null) => (err ? rejEnd(err) : resEnd()));
        });
      } catch (err) {
        writeStream.destroy();
        throw err;
      }

      if (downloaded <= 0) {
        throw new Error("Downloaded Sherpa-ONNX runtime archive was empty");
      }

      this.#progressPercent = 90;
      await this.#extractArchiveFn(archivePath, stageDir);
      const extractedRoot = resolveExtractedRoot(stageDir);
      const asrBin = join(extractedRoot, "bin", exeName("sherpa-onnx-offline", this.#platform));
      const ttsBin = join(extractedRoot, "bin", exeName("sherpa-onnx-offline-tts", this.#platform));
      if (!isRegularFile(asrBin)) {
        throw new Error("Extracted Sherpa-ONNX runtime is missing 'bin/sherpa-onnx-offline'");
      }

      if (this.#platform !== "win32") {
        for (const bin of [asrBin, ttsBin]) {
          if (isRegularFile(bin)) chmodSync(bin, 0o755);
        }
      }

      writeFileSync(
        join(extractedRoot, "version.json"),
        JSON.stringify({ version: SHERPA_ONNX_VERSION, platform: this.#platform, arch: this.#arch }, null, 2),
        { mode: 0o600 },
      );

      // Atomic swap of managed runtime directory.
      const backupDir = `${this.#runtimeDir}.old-${Date.now()}`;
      const hadExisting = existsSync(this.#runtimeDir);
      if (hadExisting) renameSync(this.#runtimeDir, backupDir);
      try {
        renameSync(extractedRoot, this.#runtimeDir);
      } catch (swapErr) {
        if (hadExisting && existsSync(backupDir) && !existsSync(this.#runtimeDir)) {
          renameSync(backupDir, this.#runtimeDir);
        }
        throw swapErr;
      }
      if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });

      this.#installing = false;
      this.#progressPercent = 100;
      this.#lastError = null;
      return this.getStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#installing = false;
      this.#progressPercent = 0;
      this.#lastError = msg;
      throw err;
    } finally {
      if (existsSync(archivePath)) {
        try {
          unlinkSync(archivePath);
        } catch {
          // ignore
        }
      }
      if (existsSync(stageDir)) {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }
}
