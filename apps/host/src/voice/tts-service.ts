// Multi-engine Speech Synthesis (TTS) for Host:
// Offline Kokoro v1.1 and v1.0 (language defaults), MeloTTS and Piper via managed Sherpa-ONNX, or Edge via msedge-tts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KOKORO_TTS_MODEL_ID, type LocalTtsModelSpec } from "@ramulus/core";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { addKokoroPronunciations, kokoroSpeechText } from "./kokoro.ts";
import type { SherpaWorker } from "./sherpa-worker.ts";
import type { VoiceExecFileFn } from "./stt-manager.ts";

export interface SynthesizedSpeech {
  bytes: Buffer;
  mime: string;
  provider: "edge_neural" | "local_neural";
  voice: string;
}

export type EdgeSynthesizeFn = (input: {
  text: string;
  voice: string;
  rate: number;
  signal?: AbortSignal;
}) => Promise<SynthesizedSpeech>;

const EDGE_TIMEOUT_MS = 20_000;
const LOCAL_TTS_TIMEOUT_MS = 60_000;
const MAX_EDGE_CHUNK_CHARS = 1_400;

/** Detects dominant spoken language for mixed CJK/English prose so Chinese replies never get an English voice. */
function detectSpeechLanguage(text: string): "zh" | "ja" | "ko" | "en" {
  const kana = (text.match(/[\u3040-\u30ff]/g) ?? []).length;
  if (kana >= 3) return "ja";
  const hangul = (text.match(/[\uac00-\ud7af]/g) ?? []).length;
  if (hangul >= 3) return "ko";
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  // Mixed CN/EN technical replies (e.g. "本机 Ramulus 的 AGY 模型目录为空") should always use a Chinese bilingual voice.
  if (cjk >= 4 || (cjk > 0 && cjk * 4 >= latin)) return "zh";
  return "en";
}

export function resolveEdgeVoice(requested: string | null | undefined, text: string, languageHint?: string): string {
  const trimmed = requested?.trim();
  if (trimmed && trimmed !== "auto") return trimmed;
  const hint = languageHint?.trim().toLowerCase();
  const detected =
    hint && hint !== "auto"
      ? hint.startsWith("zh")
        ? "zh"
        : hint.startsWith("ja")
          ? "ja"
          : hint.startsWith("ko")
            ? "ko"
            : hint.startsWith("en")
              ? "en"
              : detectSpeechLanguage(text)
      : detectSpeechLanguage(text);
  switch (detected) {
    case "zh":
      return "zh-CN-XiaoxiaoNeural";
    case "ja":
      return "ja-JP-NanamiNeural";
    case "ko":
      return "ko-KR-SunHiNeural";
    default:
      return "en-US-AvaMultilingualNeural";
  }
}

function formatEdgeRate(rate: number): string {
  const clamped = Math.min(2.0, Math.max(0.5, Number.isFinite(rate) ? rate : 1.0));
  const pct = Math.round((clamped - 1.0) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function splitLongTextForEdge(text: string, maxChars = MAX_EDGE_CHUNK_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxChars) {
    const slice = rest.slice(0, maxChars);
    let cut = -1;
    for (const sep of ["\n", "。", "！", "？", ". ", "! ", "? ", "；", "; ", "，", ", ", " "]) {
      const idx = slice.lastIndexOf(sep);
      if (idx >= Math.floor(maxChars * 0.45)) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut <= 0) cut = maxChars;
    const part = rest.slice(0, cut).trim();
    if (part) chunks.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function synthesizeEdgeChunk(text: string, voice: string, rate: string, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) throw new Error("Speech synthesis aborted");
  const tts = new MsEdgeTTS();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    try {
      tts.close();
    } catch {
      // ignore
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const work = (async () => {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(text, { rate });
      const buffers: Buffer[] = [];
      for await (const chunk of audioStream) {
        if (signal?.aborted) throw new Error("Speech synthesis aborted");
        if (chunk instanceof Uint8Array || Buffer.isBuffer(chunk)) {
          buffers.push(Buffer.from(chunk));
        }
      }
      const out = Buffer.concat(buffers);
      if (out.byteLength === 0) throw new Error("Edge Neural TTS returned an empty audio stream");
      return out;
    })();

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        onAbort();
        reject(new Error("Edge Neural TTS request timed out"));
      }, EDGE_TIMEOUT_MS);
    });

    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try {
      tts.close();
    } catch {
      // ignore
    }
  }
}

export const defaultEdgeSynthesize: EdgeSynthesizeFn = async ({ text, voice, rate, signal }) => {
  const rateStr = formatEdgeRate(rate);
  const parts = splitLongTextForEdge(text);
  const buffers: Buffer[] = [];
  for (const part of parts) {
    buffers.push(await synthesizeEdgeChunk(part, voice, rateStr, signal));
  }
  return {
    bytes: Buffer.concat(buffers),
    mime: "audio/mpeg",
    provider: "edge_neural",
    voice,
  };
};

function findFileMatching(dir: string, predicate: (name: string) => boolean): string | null {
  try {
    const entries = readdirSync(dir);
    for (const name of entries) {
      if (!predicate(name)) continue;
      const path = join(dir, name);
      // Some Melo archives include a Git LFS pointer beside a usable full-precision model.
      if (
        name.endsWith(".onnx") &&
        statSync(path).size < 1024 &&
        readFileSync(path, "utf8").startsWith("version https://git-lfs.github.com/spec/")
      )
        continue;
      return path;
    }
  } catch {
    // ignore
  }
  return null;
}

/** A weights file alone, or just voices.bin, is not a usable bilingual reader. */
export function kokoroModelFiles(modelDir: string) {
  const modelFile =
    findFileMatching(modelDir, (n) => n === "model.int8.onnx") ??
    findFileMatching(modelDir, (n) => n === "model.onnx") ??
    findFileMatching(modelDir, (n) => n.endsWith(".onnx"));
  const voicesFile = join(modelDir, "voices.bin");
  const tokensFile = join(modelDir, "tokens.txt");
  if (!modelFile || !existsSync(voicesFile) || !existsSync(tokensFile)) return null;
  const us = join(modelDir, "lexicon-us-en.txt");
  const zh = join(modelDir, "lexicon-zh.txt");
  const combined = join(modelDir, "lexicon.txt");
  // The official pack has two dictionaries. Also accept custom combined dictionaries.
  if (!existsSync(combined) && !(existsSync(us) && existsSync(zh))) return null;
  return { modelFile, voicesFile, tokensFile, lexicons: [us, zh, combined].filter((p) => existsSync(p)) };
}

function buildSherpaTtsArgs(input: {
  spec: LocalTtsModelSpec;
  modelDir: string;
  text: string;
  rate: number;
  speakerId: number;
  outputWavPath: string;
}) {
  const { spec, modelDir, text, rate, speakerId, outputWavPath } = input;
  const clampedRate = Math.min(2.0, Math.max(0.5, Number.isFinite(rate) ? rate : 1.0));
  const lengthScale = (1 / clampedRate).toFixed(3);
  const safeSid = Math.max(0, Math.min(spec.speakerCount - 1, Math.round(speakerId)));

  const args: string[] = [];
  const model: Record<string, unknown> = { numThreads: 2, provider: "cpu" };
  let ruleFsts = "";

  if (spec.kind === "kokoro") {
    const files = kokoroModelFiles(modelDir);
    if (!files) throw new Error(`Incomplete Kokoro model directory '${spec.id}' (missing model/voices/tokens/lexicon)`);
    const { modelFile, voicesFile, tokensFile, lexicons } = files;
    addKokoroPronunciations(modelDir, lexicons, spec.id === KOKORO_TTS_MODEL_ID);
    args.push(
      `--kokoro-model=${modelFile}`,
      `--kokoro-voices=${voicesFile}`,
      `--kokoro-tokens=${tokensFile}`,
      `--kokoro-length-scale=${lengthScale}`,
      `--kokoro-lexicon=${lexicons.join(",")}`,
    );
    const fsts = ["phone-zh.fst", "date-zh.fst", "number-zh.fst"]
      .map((name) => join(modelDir, name))
      .filter((p) => existsSync(p));
    model.kokoro = {
      model: modelFile,
      voices: voicesFile,
      tokens: tokensFile,
      lengthScale: Number(lengthScale),
      lexicon: lexicons.join(","),
    };
    ruleFsts = fsts.join(",");
    if (fsts.length > 0) {
      args.push(`--tts-rule-fsts=${fsts.join(",")}`);
    }
  } else {
    const modelFile =
      findFileMatching(modelDir, (n) => n.endsWith(".int8.onnx")) ??
      findFileMatching(modelDir, (n) => n.endsWith(".onnx"));
    const tokensFile = findFileMatching(modelDir, (n) => n === "tokens.txt");
    if (!modelFile || !tokensFile) {
      throw new Error(`Incomplete VITS model directory '${spec.id}' (missing onnx/tokens)`);
    }
    args.push(`--vits-model=${modelFile}`, `--vits-tokens=${tokensFile}`, `--vits-length-scale=${lengthScale}`);
    const lexicon = join(modelDir, "lexicon.txt");
    if (existsSync(lexicon)) {
      args.push(`--vits-lexicon=${lexicon}`);
    }
    const fsts = ["phone.fst", "date.fst", "number.fst", "new_heteronym.fst"]
      .map((name) => join(modelDir, name))
      .filter((p) => existsSync(p));
    model.vits = {
      model: modelFile,
      tokens: tokensFile,
      lengthScale: Number(lengthScale),
      lexicon: existsSync(lexicon) ? lexicon : "",
    };
    ruleFsts = fsts.join(",");
    if (fsts.length > 0) {
      args.push(`--tts-rule-fsts=${fsts.join(",")}`);
    }
  }

  args.push(`--sid=${safeSid}`, "--num-threads=2", `--output-filename=${outputWavPath}`, text);
  return { args, config: { model, ruleFsts, maxNumSentences: 1 }, sid: safeSid };
}

export async function synthesizeWithSherpaLocal(input: {
  ttsBin: string;
  spec: LocalTtsModelSpec;
  modelDir: string;
  text: string;
  rate: number;
  speakerId: number;
  execFileFn: VoiceExecFileFn;
  env: NodeJS.ProcessEnv;
  worker: SherpaWorker;
  addon: string | null;
  signal?: AbortSignal | undefined;
}): Promise<SynthesizedSpeech> {
  const workDir = mkdtempSync(join(tmpdir(), "ramulus-tts-"));
  const outWav = join(workDir, "out.wav");
  try {
    const text = input.spec.kind === "kokoro" ? kokoroSpeechText(input.text, input.spec.id) : input.text;
    const { args, config, sid } = buildSherpaTtsArgs({
      spec: input.spec,
      modelDir: input.modelDir,
      text,
      rate: input.rate,
      speakerId: input.speakerId,
      outputWavPath: outWav,
    });
    const generated = input.addon
      ? await input.worker.run(
          { addon: input.addon, env: input.env, config },
          { output: outWav, text, sid },
          input.signal,
        )
      : null;
    input.signal?.throwIfAborted();
    if (generated === null)
      await input.execFileFn(input.ttsBin, args, {
        signal: input.signal,
        env: input.env,
        timeout: LOCAL_TTS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
    if (!existsSync(outWav)) {
      throw new Error("Local neural TTS did not produce an audio file");
    }
    const bytes = readFileSync(outWav);
    if (bytes.byteLength <= 44) {
      throw new Error("Local neural TTS generated empty audio");
    }
    return {
      bytes,
      mime: "audio/wav",
      provider: "local_neural",
      voice: `${input.spec.id}#${sid}`,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
