// Local-first voice contracts: auto-managed Sherpa-ONNX offline STT & neural TTS,
// optional Edge Neural TTS and language-aware system speech fallback.
import { z } from "zod";

export const LocalSttEngine = z.enum(["sherpa_onnx", "whisper_cpp", "os_dictation"]);
export type LocalSttEngine = z.infer<typeof LocalSttEngine>;

export const LocalSttModelKind = z.enum(["sense_voice", "whisper", "whisper_ggml", "x_asr", "qwen_asr", "fun_asr"]);
export type LocalSttModelKind = z.infer<typeof LocalSttModelKind>;

export const LocalSttModelId = z.enum([
  "sensevoice-small-int8",
  "whisper-tiny",
  "whisper-base",
  "whisper-turbo",
  "x-asr-160ms",
  "qwen3-asr-0.6b",
  "fun-asr-nano",
]);
export type LocalSttModelId = z.infer<typeof LocalSttModelId>;

export const LocalSttModelTier = z.enum(["zh_en", "fast", "balanced", "high_accuracy"]);
export type LocalSttModelTier = z.infer<typeof LocalSttModelTier>;

export const VoiceDownloadMirror = z.enum(["official", "cn_mirror"]);
export type VoiceDownloadMirror = z.infer<typeof VoiceDownloadMirror>;

export const VoiceSttProvider = z.enum(["auto", "local_model", "os_dictation"]);
export type VoiceSttProvider = z.infer<typeof VoiceSttProvider>;

export const VoiceTtsProvider = z.enum(["edge_neural", "local_neural", "system"]);
export type VoiceTtsProvider = z.infer<typeof VoiceTtsProvider>;

export const KOKORO_TTS_MODEL_ID = "kokoro-int8-multi-lang-v1_1";
export const KOKORO_EN_TTS_MODEL_ID = "kokoro-int8-multi-lang-v1_0";
// The two Sherpa voice tables both happen to use index 3, for different voices.
const KOKORO_DEFAULT_SPEAKER_ID = 3; // zf_001
const KOKORO_HEART_SPEAKER_ID = 3; // af_heart
export const QWEN_TTS_MODEL_ID = "qwen3-tts-1.7b-customvoice-4bit";
export const QWEN_PCM_RATE = 24_000;
/** RFC 2586 mono signed 16-bit PCM in network byte order. */
export const QWEN_PCM_TYPE = "audio/L16;rate=24000;channels=1";
export const RELAY_SPEECH_ACCEPT = "audio/mpeg, audio/wav;q=0.8";
export const QWEN_TTS_SPEAKERS = [
  "Vivian",
  "Serena",
  "Uncle_Fu",
  "Dylan",
  "Eric",
  "Ryan",
  "Aiden",
  "Ono_Anna",
  "Sohee",
] as const;

export const LocalTtsModelKind = z.enum(["kokoro", "vits", "qwen_mlx"]);
export type LocalTtsModelKind = z.infer<typeof LocalTtsModelKind>;

export const LocalTtsModelId = z.enum([
  KOKORO_TTS_MODEL_ID,
  KOKORO_EN_TTS_MODEL_ID,
  "vits-melo-tts-zh_en",
  "vits-piper-zh-xiaoya-int8",
  QWEN_TTS_MODEL_ID,
]);
export type LocalTtsModelId = z.infer<typeof LocalTtsModelId>;

export const LocalTtsModelTier = z.enum(["bilingual", "natural", "fast"]);
export type LocalTtsModelTier = z.infer<typeof LocalTtsModelTier>;

export const LocalSttModelSpec = z.object({
  id: LocalSttModelId,
  engine: z.enum(["sherpa_onnx", "whisper_cpp"]),
  modelKind: LocalSttModelKind,
  tier: LocalSttModelTier,
  /** Downloaded archive or single file name under modelsDir. */
  fileName: z.string().min(1),
  /** Extracted directory name for archive-based models (null for single-file weights). */
  dirName: z.string().min(1).nullable().default(null),
  sizeMb: z.number().positive(),
  languages: z.array(z.string().min(1)).min(1),
  officialUrl: z.string().url(),
  cnMirrorUrl: z.string().url(),
  /** Optional expected SHA-256 hex digest when pinned. */
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .default(null),
  recommended: z.boolean().default(false),
});
export type LocalSttModelSpec = z.infer<typeof LocalSttModelSpec>;

export const LocalSttModelStatus = LocalSttModelSpec.extend({
  installed: z.boolean(),
  active: z.boolean(),
  downloading: z.boolean(),
  progressPercent: z.number().min(0).max(100),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative().nullable(),
  localPath: z.string().nullable(),
  error: z.string().nullable(),
});
export type LocalSttModelStatus = z.infer<typeof LocalSttModelStatus>;

export const LocalTtsModelSpec = z.object({
  id: LocalTtsModelId,
  kind: LocalTtsModelKind,
  tier: LocalTtsModelTier,
  fileName: z.string().min(1),
  dirName: z.string().min(1),
  sizeMb: z.number().positive(),
  languages: z.array(z.string().min(1)).min(1),
  speakerCount: z.number().int().positive(),
  defaultSpeakerId: z.number().int().nonnegative().default(0),
  officialUrl: z.string().url(),
  cnMirrorUrl: z.string().url(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .default(null),
  recommended: z.boolean().default(false),
});
export type LocalTtsModelSpec = z.infer<typeof LocalTtsModelSpec>;

export const LocalTtsModelStatus = LocalTtsModelSpec.extend({
  installed: z.boolean(),
  active: z.boolean(),
  downloading: z.boolean(),
  progressPercent: z.number().min(0).max(100),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative().nullable(),
  localPath: z.string().nullable(),
  error: z.string().nullable(),
});
export type LocalTtsModelStatus = z.infer<typeof LocalTtsModelStatus>;

export const SherpaRuntimeStatus = z.object({
  installed: z.boolean(),
  installing: z.boolean(),
  managed: z.boolean(),
  version: z.string().nullable(),
  asrPath: z.string().nullable(),
  ttsPath: z.string().nullable(),
  progressPercent: z.number().min(0).max(100).default(0),
  error: z.string().nullable(),
});
export type SherpaRuntimeStatus = z.infer<typeof SherpaRuntimeStatus>;

export const VOICE_KOKORO_ACCEPT = "application/vnd.ramulus.voice.v3+json";
export const VOICE_CATALOG_ACCEPT = "application/vnd.ramulus.voice.v2+json";
export function extendedSttModel(id: string | null) {
  return id === "x-asr-160ms" || id === "qwen3-asr-0.6b" || id === "fun-asr-nano";
}

export const VOICE_TERMS_MAX = 500;
export const VOICE_TERM_MAX_CHARS = 64;
export const VOICE_TERM_MAX_ALIASES = 10;
export const VOICE_ASR_HOTWORDS_MAX = 64;

const VoiceAlias = z
  .string()
  .trim()
  .min(1)
  .max(VOICE_TERM_MAX_CHARS)
  .regex(/^[\p{L}\p{N}\p{M}._+# /-]+$/u);

export const VoiceTerm = z
  .object({
    term: z
      .string()
      .trim()
      .min(1)
      .max(VOICE_TERM_MAX_CHARS)
      .regex(/^[\p{L}\p{N}._+# /-]+$/u),
    aliases: z.array(VoiceAlias).max(VOICE_TERM_MAX_ALIASES).optional(),
    pronunciation: z
      .string()
      .trim()
      .max(64)
      .regex(/^[\p{L}\p{N}\p{M}._+# /-]*$/u)
      .optional(),
  })
  .transform((value) => {
    if (!value.aliases) return value;
    const seen = new Set<string>();
    const aliases = value.aliases.filter((alias) => {
      const folded = alias.toLowerCase();
      if (folded === value.term.toLowerCase() || seen.has(folded)) return false;
      seen.add(folded);
      return true;
    });
    const normalized = { ...value };
    if (aliases.length) normalized.aliases = aliases;
    else delete normalized.aliases;
    return normalized;
  });
export type VoiceTerm = z.infer<typeof VoiceTerm>;
export const VoiceTerms = z
  .array(VoiceTerm)
  .max(VOICE_TERMS_MAX)
  .refine((items) => new Set(items.map((i) => i.term.toLowerCase())).size === items.length);

// Curated baseline for Ramulus and the Agent ecosystem. Users can replace or clear it per Host.
export const DEFAULT_VOICE_TERMS: readonly VoiceTerm[] = [
  { term: "Ramulus" },
  { term: "Workbench" },
  { term: "Companion" },
  { term: "Agent" },
  { term: "Subagent" },
  { term: "Pi", pronunciation: "P I" },
  { term: "OMP", pronunciation: "O M P" },
  { term: "Codex" },
  { term: "Claude Code" },
  { term: "OpenCode" },
  { term: "Devin" },
  { term: "Magpie" },
  { term: "MCP", pronunciation: "M C P" },
  { term: "ACP", pronunciation: "A C P" },
  { term: "LLM", pronunciation: "L L M" },
  { term: "GPT", pronunciation: "G P T" },
  { term: "Qwen3-ASR" },
  { term: "SenseVoice" },
  { term: "Whisper" },
  { term: "Sherpa-ONNX" },
  { term: "X-ASR" },
  { term: "STT", pronunciation: "S T T" },
  { term: "TTS", pronunciation: "T T S" },
  { term: "VAD", pronunciation: "V A D" },
  { term: "GitHub" },
  { term: "Git" },
  { term: "Worktree" },
  { term: "Relay" },
  { term: "TypeScript" },
  { term: "JavaScript" },
  { term: "WebSocket" },
  { term: "WebRTC" },
  { term: "Node.js" },
  { term: "Vitest" },
  { term: "Playwright" },
  { term: "Electron" },
  { term: "SQLite" },
  { term: "pnpm", pronunciation: "P N P M" },
  { term: "API", pronunciation: "A P I" },
  { term: "SDK", pronunciation: "S D K" },
  { term: "CLI", pronunciation: "C L I" },
  { term: "Gemini" },
  { term: "OpenAI" },
  { term: "Anthropic" },
];

export const DictationChunk = z.object({
  session: z.string().uuid(),
  index: z.number().int().min(0).max(512),
  final: z.boolean(),
  pcm: z.string().max(256000).base64(),
});
export type DictationChunk = z.infer<typeof DictationChunk>;

const voiceConfigFields = z.object({
  sttProvider: VoiceSttProvider,
  terms: VoiceTerms.optional(),
  livePreview: z.boolean().optional(),
  activeModelId: LocalSttModelId.nullable(),
  language: z.string().trim().min(2).max(16),
  mirror: VoiceDownloadMirror,
  ttsEnabled: z.boolean(),
  ttsProvider: VoiceTtsProvider,
  ttsRate: z.number().min(0.5).max(2.0),
  /** Edge Neural voice ID, or `"auto"` for automatic language-matched neural voice selection. */
  ttsEdgeVoice: z.string().trim().min(1).max(120),
  /** Active local offline neural TTS model ID when `ttsProvider === "local_neural"`. */
  ttsLocalModelId: LocalTtsModelId.nullable(),
  /** Speaker ID (`sid`) for multi-speaker local TTS models such as Kokoro v1.1. */
  ttsLocalSpeakerId: z.number().int().min(0).max(200),
  /** Use the language defaults when both Kokoro packs are installed. False pins the selected model and voice. */
  ttsKokoroAuto: z.boolean().optional(),
  /** Optional delivery direction for Qwen CustomVoice. */
  ttsQwenStyle: z.string().trim().max(300).optional(),
  ttsQwenKeepWarm: z.boolean().optional(),
  /** Optional explicit OS/browser speechSynthesis voice name when `ttsProvider === "system"`. */
  ttsVoice: z.string().trim().max(160).nullable(),
});

export const VoiceConfig = voiceConfigFields.extend({
  sttProvider: voiceConfigFields.shape.sttProvider.default("auto"),
  activeModelId: voiceConfigFields.shape.activeModelId.default("sensevoice-small-int8"),
  language: voiceConfigFields.shape.language.default("auto"),
  mirror: voiceConfigFields.shape.mirror.default("official"),
  ttsEnabled: voiceConfigFields.shape.ttsEnabled.default(true),
  ttsProvider: voiceConfigFields.shape.ttsProvider.default("local_neural"),
  ttsRate: voiceConfigFields.shape.ttsRate.default(1.0),
  ttsEdgeVoice: voiceConfigFields.shape.ttsEdgeVoice.default("auto"),
  ttsLocalModelId: voiceConfigFields.shape.ttsLocalModelId.default(KOKORO_TTS_MODEL_ID),
  ttsLocalSpeakerId: voiceConfigFields.shape.ttsLocalSpeakerId.default(KOKORO_DEFAULT_SPEAKER_ID),
  ttsVoice: voiceConfigFields.shape.ttsVoice.default(null),
});
export type VoiceConfig = z.infer<typeof VoiceConfig>;

// A settings update only contains explicit edits. Stored configuration supplies defaults on read.
export const VoiceConfigUpdate = voiceConfigFields.partial();
export type VoiceConfigUpdate = z.infer<typeof VoiceConfigUpdate>;

export function usesKokoroDefaults(config: VoiceConfig): boolean {
  if (config.ttsLocalModelId === KOKORO_TTS_MODEL_ID)
    return config.ttsKokoroAuto ?? config.ttsLocalSpeakerId === KOKORO_DEFAULT_SPEAKER_ID;
  if (config.ttsLocalModelId === KOKORO_EN_TTS_MODEL_ID)
    return config.ttsKokoroAuto ?? config.ttsLocalSpeakerId === KOKORO_HEART_SPEAKER_ID;
  return false;
}

export function hasKokoroPair(installed: readonly LocalTtsModelSpec[]): boolean {
  return installed.some((m) => m.id === KOKORO_TTS_MODEL_ID) && installed.some((m) => m.id === KOKORO_EN_TTS_MODEL_ID);
}

export function isLocalTtsActive(config: VoiceConfig, id: LocalTtsModelId): boolean {
  return (
    config.ttsLocalModelId === id ||
    (usesKokoroDefaults(config) && (id === KOKORO_TTS_MODEL_ID || id === KOKORO_EN_TTS_MODEL_ID))
  );
}

export const LocalVoiceStatus = z.object({
  /** Host supports preparing a reusable recognizer before local PCM dictation. */
  livePreviewReady: z.boolean().optional(),
  incrementalDictation: z.boolean().optional(),
  config: VoiceConfig,
  models: z.array(LocalSttModelStatus),
  ttsModels: z.array(LocalTtsModelStatus).default([]),
  sherpaRuntime: SherpaRuntimeStatus,
  whisperCliAvailable: z.boolean(),
  whisperCliPath: z.string().nullable(),
  sherpaAvailable: z.boolean(),
  sherpaTtsAvailable: z.boolean(),
  modelsDir: z.string(),
});
export type LocalVoiceStatus = z.infer<typeof LocalVoiceStatus>;

export const VoiceTranscribeResult = z.object({
  text: z.string(),
  language: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  engine: LocalSttEngine,
  modelId: LocalSttModelId.nullable(),
});
export type VoiceTranscribeResult = z.infer<typeof VoiceTranscribeResult>;

export const VoiceSynthesizeRequest = z.object({
  text: z.string().trim().min(1).max(6_000),
  provider: z.enum(["edge_neural", "local_neural"]).optional(),
  voice: z.string().trim().min(1).max(120).optional(),
  rate: z.number().min(0.5).max(2.0).optional(),
  modelId: LocalTtsModelId.optional(),
  speakerId: z.number().int().min(0).max(200).optional(),
  language: z.string().trim().min(2).max(16).optional(),
});
export type VoiceSynthesizeRequest = z.infer<typeof VoiceSynthesizeRequest>;

export interface EdgeTtsVoicePreset {
  readonly id: string;
  readonly lang: string;
  readonly gender: "female" | "male" | "auto";
  readonly recommended?: boolean;
}

/** Curated Edge Neural TTS voices (zero API key, natural CN/EN mixed pronunciation). */
export const EDGE_TTS_VOICES: readonly EdgeTtsVoicePreset[] = [
  { id: "auto", lang: "auto", gender: "auto", recommended: true },
  { id: "zh-CN-XiaoxiaoNeural", lang: "zh-CN", gender: "female", recommended: true },
  { id: "zh-CN-YunxiNeural", lang: "zh-CN", gender: "male" },
  { id: "zh-CN-XiaoyiNeural", lang: "zh-CN", gender: "female" },
  { id: "zh-CN-YunjianNeural", lang: "zh-CN", gender: "male" },
  { id: "zh-CN-YunyangNeural", lang: "zh-CN", gender: "male" },
  { id: "zh-TW-HsiaoChenNeural", lang: "zh-TW", gender: "female" },
  { id: "zh-HK-HiuGaaiNeural", lang: "zh-HK", gender: "female" },
  { id: "en-US-AvaMultilingualNeural", lang: "en-US", gender: "female" },
  { id: "en-US-AndrewMultilingualNeural", lang: "en-US", gender: "male" },
  { id: "en-US-EmmaMultilingualNeural", lang: "en-US", gender: "female" },
  { id: "ja-JP-NanamiNeural", lang: "ja-JP", gender: "female" },
  { id: "ko-KR-SunHiNeural", lang: "ko-KR", gender: "female" },
];

export interface KokoroSpeakerPreset {
  readonly sid: number;
  readonly code: string;
  readonly lang: "zh-CN" | "en-US";
  readonly gender: "female" | "male";
}

/** Curated natural speakers for `kokoro-int8-multi-lang-v1_1` (103 speakers total). */
export const KOKORO_SPEAKER_PRESETS: readonly KokoroSpeakerPreset[] = [
  { sid: KOKORO_DEFAULT_SPEAKER_ID, code: "zf_001", lang: "zh-CN", gender: "female" },
  { sid: 4, code: "zf_002", lang: "zh-CN", gender: "female" },
  { sid: 10, code: "zf_008", lang: "zh-CN", gender: "female" },
  { sid: 59, code: "zm_010", lang: "zh-CN", gender: "male" },
  { sid: 64, code: "zm_015", lang: "zh-CN", gender: "male" },
  { sid: 0, code: "af_maple", lang: "en-US", gender: "female" },
  { sid: 1, code: "af_sol", lang: "en-US", gender: "female" },
];

const SHERPA_ASR_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const SHERPA_TTS_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models";
const CN_GH_PROXY = "https://gh-proxy.com/";

function sherpaModel(
  id: LocalSttModelId,
  modelKind: LocalSttModelKind,
  dirName: string,
  sizeMb: number,
  sha256: string,
  languages: string[],
): LocalSttModelSpec {
  const fileName = `${dirName}.tar.bz2`;
  const officialUrl = `${SHERPA_ASR_BASE}/${fileName}`;
  return {
    id,
    modelKind,
    engine: "sherpa_onnx",
    tier: modelKind === "x_asr" ? "fast" : "high_accuracy",
    dirName,
    fileName,
    sizeMb,
    sha256,
    languages,
    officialUrl,
    cnMirrorUrl: CN_GH_PROXY + officialUrl,
    recommended: false,
  };
}

/** Curated local offline STT model catalog backed by auto-managed Sherpa-ONNX runtime. */
export const LOCAL_STT_MODELS: readonly LocalSttModelSpec[] = [
  {
    id: "sensevoice-small-int8",
    engine: "sherpa_onnx",
    modelKind: "sense_voice",
    tier: "zh_en",
    fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    sizeMb: 158,
    languages: ["zh", "en", "yue", "ja", "ko"],
    officialUrl: `${SHERPA_ASR_BASE}/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_ASR_BASE}/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2`,
    sha256: null,
    recommended: true,
  },
  {
    id: "whisper-tiny",
    engine: "sherpa_onnx",
    modelKind: "whisper",
    tier: "fast",
    fileName: "sherpa-onnx-whisper-tiny.tar.bz2",
    dirName: "sherpa-onnx-whisper-tiny",
    sizeMb: 111,
    languages: ["multi", "en", "zh"],
    officialUrl: `${SHERPA_ASR_BASE}/sherpa-onnx-whisper-tiny.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_ASR_BASE}/sherpa-onnx-whisper-tiny.tar.bz2`,
    sha256: null,
    recommended: false,
  },
  {
    id: "whisper-base",
    engine: "sherpa_onnx",
    modelKind: "whisper",
    tier: "balanced",
    fileName: "sherpa-onnx-whisper-base.tar.bz2",
    dirName: "sherpa-onnx-whisper-base",
    sizeMb: 198,
    languages: ["multi", "en", "zh", "ja", "ko", "es", "fr", "de"],
    officialUrl: `${SHERPA_ASR_BASE}/sherpa-onnx-whisper-base.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_ASR_BASE}/sherpa-onnx-whisper-base.tar.bz2`,
    sha256: null,
    recommended: false,
  },
  {
    id: "whisper-turbo",
    engine: "sherpa_onnx",
    modelKind: "whisper",
    tier: "high_accuracy",
    fileName: "sherpa-onnx-whisper-turbo.tar.bz2",
    dirName: "sherpa-onnx-whisper-turbo",
    sizeMb: 538,
    languages: ["multi", "en", "zh", "ja", "ko", "es", "fr", "de"],
    officialUrl: `${SHERPA_ASR_BASE}/sherpa-onnx-whisper-turbo.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_ASR_BASE}/sherpa-onnx-whisper-turbo.tar.bz2`,
    sha256: null,
    recommended: false,
  },
  sherpaModel(
    "x-asr-160ms",
    "x_asr",
    "sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05",
    128,
    "8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399",
    ["zh", "en"],
  ),
  sherpaModel(
    "qwen3-asr-0.6b",
    "qwen_asr",
    "sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
    838,
    "393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96",
    ["multi", "zh", "en", "yue", "ja", "ko"],
  ),
  sherpaModel(
    "fun-asr-nano",
    "fun_asr",
    "sherpa-onnx-funasr-nano-int8-2025-12-30",
    803,
    "eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b",
    ["zh", "en", "yue", "ja"],
  ),
];

/** Offline TTS models for the managed Sherpa-ONNX and MLX runtimes. */
export const LOCAL_TTS_MODELS: readonly LocalTtsModelSpec[] = [
  {
    id: KOKORO_TTS_MODEL_ID,
    kind: "kokoro",
    tier: "bilingual",
    fileName: "kokoro-int8-multi-lang-v1_1.tar.bz2",
    dirName: "kokoro-int8-multi-lang-v1_1",
    sizeMb: 140,
    languages: ["zh", "en"],
    speakerCount: 103,
    defaultSpeakerId: KOKORO_DEFAULT_SPEAKER_ID,
    officialUrl: `${SHERPA_TTS_BASE}/kokoro-int8-multi-lang-v1_1.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_TTS_BASE}/kokoro-int8-multi-lang-v1_1.tar.bz2`,
    sha256: "259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c",
    recommended: true,
  },
  {
    id: KOKORO_EN_TTS_MODEL_ID,
    kind: "kokoro",
    tier: "bilingual",
    fileName: "kokoro-int8-multi-lang-v1_0.tar.bz2",
    dirName: KOKORO_EN_TTS_MODEL_ID,
    sizeMb: 126,
    languages: ["en", "zh"],
    speakerCount: 54,
    defaultSpeakerId: KOKORO_HEART_SPEAKER_ID,
    officialUrl: `${SHERPA_TTS_BASE}/kokoro-int8-multi-lang-v1_0.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_TTS_BASE}/kokoro-int8-multi-lang-v1_0.tar.bz2`,
    sha256: "72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653",
    recommended: true,
  },
  {
    id: "vits-melo-tts-zh_en",
    kind: "vits",
    tier: "natural",
    fileName: "vits-melo-tts-zh_en.tar.bz2",
    dirName: "vits-melo-tts-zh_en",
    sizeMb: 159,
    languages: ["zh", "en"],
    speakerCount: 1,
    defaultSpeakerId: 0,
    officialUrl: `${SHERPA_TTS_BASE}/vits-melo-tts-zh_en.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_TTS_BASE}/vits-melo-tts-zh_en.tar.bz2`,
    sha256: null,
    recommended: false,
  },
  {
    id: "vits-piper-zh-xiaoya-int8",
    kind: "vits",
    tier: "fast",
    fileName: "vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2",
    dirName: "vits-piper-zh_CN-xiao_ya-medium-int8",
    sizeMb: 13,
    languages: ["zh"],
    speakerCount: 1,
    defaultSpeakerId: 0,
    officialUrl: `${SHERPA_TTS_BASE}/vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2`,
    cnMirrorUrl: `${CN_GH_PROXY}${SHERPA_TTS_BASE}/vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2`,
    sha256: null,
    recommended: false,
  },
  {
    id: QWEN_TTS_MODEL_ID,
    kind: "qwen_mlx",
    tier: "natural",
    fileName: QWEN_TTS_MODEL_ID,
    dirName: QWEN_TTS_MODEL_ID,
    sizeMb: 2205,
    languages: ["zh", "en", "ja", "ko", "de", "fr", "ru", "pt", "es", "it"],
    speakerCount: QWEN_TTS_SPEAKERS.length,
    defaultSpeakerId: 0,
    officialUrl: "https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit",
    cnMirrorUrl: "https://hf-mirror.com/mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit",
    sha256: null,
    recommended: false,
  },
];

export const VoiceRoutes = {
  preview: "/api/voice/preview",
  prepare: "/api/voice/prepare",
  status: "/api/voice/status",
  config: "/api/voice/config",
  installRuntime: "/api/voice/runtime/install",
  downloadModel: (id: string) => `/api/voice/models/${encodeURIComponent(id)}/download`,
  deleteModel: (id: string) => `/api/voice/models/${encodeURIComponent(id)}`,
  downloadTtsModel: (id: string) => `/api/voice/tts-models/${encodeURIComponent(id)}/download`,
  deleteTtsModel: (id: string) => `/api/voice/tts-models/${encodeURIComponent(id)}`,
  transcribe: "/api/voice/transcribe",
  synthesize: "/api/voice/synthesize",
} as const;
