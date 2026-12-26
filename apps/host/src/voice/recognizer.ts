import { readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { type LocalSttModelSpec, VOICE_ASR_HOTWORDS_MAX, type VoiceTerm } from "@ramulus/core";
export class VoiceError extends Error {
  readonly status: 400 | 404 | 409 | 413 | 503;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 413 | 503, code: string, message: string) {
    super(message);
    this.name = "VoiceError";
    this.status = status;
    this.code = code;
  }
}

function findInDir(dir: string, predicate: (name: string) => boolean): string | null {
  try {
    for (const name of readdirSync(dir)) {
      if (predicate(name)) return join(dir, name);
    }
  } catch {
    // ignore
  }
  return null;
}

/** Parses `sherpa-onnx-offline` output (structured JSON on stdout or fallback stderr) and strips SenseVoice meta tags. */
export function parseSherpaAsrOutput(stdout: string, stderr = ""): { text: string; language: string | null } {
  const cleanTags = (raw: string) =>
    raw
      .replace(/<\|[^|>]+\|>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const scanJsonLines = (raw: string): { text: string; language: string | null } | null => {
    const lines = raw
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(line) as { text?: unknown; lang?: unknown };
        if (typeof parsed.text === "string") {
          const langMatch = typeof parsed.lang === "string" ? /^<\|([a-z-]+)\|>$/i.exec(parsed.lang.trim()) : null;
          return {
            text: cleanTags(parsed.text),
            language:
              langMatch?.[1] ?? (typeof parsed.lang === "string" && parsed.lang.trim() ? parsed.lang.trim() : null),
          };
        }
      } catch {
        // keep scanning
      }
    }
    return null;
  };

  const fromStdout = scanJsonLines(stdout);
  if (fromStdout) return fromStdout;
  if (stderr) {
    const fromStderr = scanJsonLines(stderr);
    if (fromStderr) return fromStderr;
  }

  const plainLines = stdout
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return {
    text: cleanTags(plainLines.join(" ")),
    language: null,
  };
}

const modelFiles = {
  x_asr: { encoder: "encoder.int8.onnx", decoder: "decoder.onnx", joiner: "joiner.int8.onnx", tokens: "tokens.txt" },
  qwen_asr: {
    convFrontend: "conv_frontend.onnx",
    encoder: "encoder.int8.onnx",
    decoder: "decoder.int8.onnx",
    tokenizer: "tokenizer",
  },
} as const;

/** Directory discovery must not advertise a partial encoder-only installation. */
export function hasRecognitionFiles(spec: LocalSttModelSpec, dir: string) {
  const kind = spec.modelKind;
  if (kind !== "x_asr" && kind !== "qwen_asr") return true;
  return Object.entries(modelFiles[kind]).every(([key, file]) => {
    const path = key === "tokenizer" ? join(dir, file, "vocab.json") : join(dir, file);
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0;
  });
}

export function resolveSherpaAsrThreads(
  modelKind: LocalSttModelSpec["modelKind"],
  parallelism = availableParallelism(),
): number {
  if (modelKind !== "qwen_asr") return 2;
  if (!Number.isFinite(parallelism) || parallelism <= 0) return 2;
  return Math.min(4, Math.max(2, Math.floor(parallelism / 2)));
}

/** Keep the native bridge and the executable fallback on the same model files and thread count. */
export function recognizerFor(
  activeSpec: LocalSttModelSpec,
  modelPath: string,
  language: string,
  terms: readonly VoiceTerm[] = [],
  parallelism?: number,
) {
  const args: string[] = [];
  let modelConfig: Record<string, unknown>;

  if (activeSpec.modelKind === "x_asr") {
    const files = modelFiles.x_asr;
    const transducer = {
      encoder: join(modelPath, files.encoder),
      decoder: join(modelPath, files.decoder),
      joiner: join(modelPath, files.joiner),
    };
    const tokens = join(modelPath, files.tokens);
    args.push("--enable-endpoint=false", "--right-padding=1.4");
    modelConfig = { transducer, tokens };
    for (const [key, value] of Object.entries({ ...transducer, tokens })) args.push(`--${key}=${value}`);
  } else if (activeSpec.modelKind === "qwen_asr") {
    const files = modelFiles[activeSpec.modelKind];
    const options: Record<string, string> = {};
    for (const [key, file] of Object.entries(files)) {
      const path = join(modelPath, file);
      options[key] = path;
      args.push(`--qwen3-asr-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}=${path}`);
    }
    // Keep the vocabulary private to the managed process, never put it on a CLI command line.
    options.hotwords = terms
      .slice(0, VOICE_ASR_HOTWORDS_MAX)
      .map((entry) => entry.term)
      .join(",");
    modelConfig = { qwen3Asr: options };
  } else if (activeSpec.modelKind === "whisper") {
    const encoder =
      findInDir(modelPath, (n) => n.endsWith("encoder.int8.onnx")) ??
      findInDir(modelPath, (n) => n.endsWith("encoder.onnx"));
    const decoder =
      findInDir(modelPath, (n) => n.endsWith("decoder.int8.onnx")) ??
      findInDir(modelPath, (n) => n.endsWith("decoder.onnx"));
    const tokens = findInDir(modelPath, (n) => n.endsWith("tokens.txt"));
    if (!encoder || !decoder || !tokens) {
      throw new VoiceError(
        503,
        "stt_model_corrupt",
        `Whisper model '${activeSpec.id}' is incomplete on disk. Re-download it in Settings › Voice.`,
      );
    }
    modelConfig = {
      tokens,
      whisper: { encoder, decoder, task: "transcribe", language: language === "auto" ? "" : language },
    };
    args.push(
      `--whisper-encoder=${encoder}`,
      `--whisper-decoder=${decoder}`,
      `--tokens=${tokens}`,
      "--whisper-task=transcribe",
    );
    if (language && language !== "auto") {
      args.push(`--whisper-language=${language}`);
    }
  } else {
    // SenseVoice Small (INT8)
    const modelFile = activeSpec.dirName
      ? (findInDir(modelPath, (n) => n === "model.int8.onnx") ??
        findInDir(modelPath, (n) => n === "model.onnx") ??
        findInDir(modelPath, (n) => n.endsWith(".onnx")))
      : modelPath;
    const tokensFile = activeSpec.dirName ? findInDir(modelPath, (n) => n.endsWith("tokens.txt")) : null;
    if (!modelFile || (activeSpec.dirName && !tokensFile)) {
      throw new VoiceError(
        503,
        "stt_model_corrupt",
        `SenseVoice model '${activeSpec.id}' is incomplete on disk. Re-download it in Settings › Voice.`,
      );
    }
    args.push(`--sense-voice-model=${modelFile}`);
    if (tokensFile) args.push(`--tokens=${tokensFile}`);
    args.push("--sense-voice-use-itn=true");
    const svLang = ["auto", "zh", "en", "ja", "ko", "yue"].includes(language) ? language : "auto";
    modelConfig = {
      tokens: tokensFile,
      senseVoice: { model: modelFile, language: svLang, useInverseTextNormalization: 1 },
    };
    args.push(`--sense-voice-language=${svLang}`);
  }

  const numThreads = resolveSherpaAsrThreads(activeSpec.modelKind, parallelism);
  args.push(`--num-threads=${numThreads}`);
  return {
    args,
    config: {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { ...modelConfig, numThreads, provider: "cpu" },
      decodingMethod: "greedy_search",
    },
  };
}
