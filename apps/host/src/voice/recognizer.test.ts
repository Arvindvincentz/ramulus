import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VOICE_TERMS, LOCAL_STT_MODELS, VOICE_ASR_HOTWORDS_MAX, VoiceTerms } from "@ramulus/core";
import { expect, it, onTestFinished } from "vitest";
import { recognizerFor, resolveSherpaAsrThreads } from "./recognizer.ts";
import { compressSpeech } from "./speech-encoding.ts";
import { applyVoiceTerms, createDictationMatcher } from "./voice-terms.ts";

function expectThreads({ args, config }: ReturnType<typeof recognizerFor>, numThreads: number) {
  expect(config.modelConfig).toMatchObject({ numThreads, provider: "cpu" });
  expect(args.filter((arg) => arg.startsWith("--num-threads="))).toEqual([`--num-threads=${numThreads}`]);
}

it.each([
  [1, 2],
  [2, 2],
  [4, 2],
  [6, 3],
  [7, 3],
  [8, 4],
  [16, 4],
])("maps parallelism %i to %i threads in both Qwen3-ASR adapters", (parallelism, expected) => {
  expect(resolveSherpaAsrThreads("qwen_asr", parallelism)).toBe(expected);
  const model = LOCAL_STT_MODELS.find((m) => m.id === "qwen3-asr-0.6b")!;
  expectThreads(recognizerFor(model, "model", "auto", [], parallelism), expected);
});

const invalidParallelism = [0, -4, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
it.each(invalidParallelism)("uses two Qwen3-ASR threads for invalid parallelism %s", (parallelism) => {
  expect(resolveSherpaAsrThreads("qwen_asr", parallelism)).toBe(2);
});

it.each(["sense_voice", "x_asr", "whisper", "whisper_ggml", "fun_asr"] as const)(
  "keeps %s at two threads regardless of parallelism",
  (kind) => {
    for (const parallelism of [8, 16, ...invalidParallelism]) {
      expect(resolveSherpaAsrThreads(kind, parallelism)).toBe(2);
    }
  },
);

it("keeps native and CLI thread counts at two for SenseVoice, X-ASR and Whisper on eight cores", () => {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-recognizer-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["model.int8.onnx", "encoder.onnx", "decoder.onnx", "tokens.txt"]) {
    writeFileSync(join(dir, file), "fixture");
  }
  const senseVoice = LOCAL_STT_MODELS.find((m) => m.modelKind === "sense_voice")!;
  const xAsr = LOCAL_STT_MODELS.find((m) => m.modelKind === "x_asr")!;
  const whisper = { ...senseVoice, modelKind: "whisper" as const };
  for (const model of [senseVoice, xAsr, whisper]) {
    expectThreads(recognizerFor(model, dir, "auto", [], 8), 2);
  }
});

it("uses the same model files in both adapters without leaking vocabulary via argv", () => {
  const model = LOCAL_STT_MODELS.find((m) => m.id === "qwen3-asr-0.6b")!;
  expect(model.sha256).toMatch(/^[a-f0-9]{64}$/);
  const { args, config } = recognizerFor(model, "model", "auto", [{ term: "MyProject" }]);
  expect(JSON.stringify(config.modelConfig)).toContain("MyProject");
  expect(args.join(" ")).not.toContain("MyProject");
  expect(args.some((arg) => arg.includes("tokenizer="))).toBe(true);
});
it("normalizes Agent ecosystem names and developer terms", () => {
  expect(applyVoiceTerms("派 P I 和 O M P、M C P", DEFAULT_VOICE_TERMS, "dictation")).toBe("派 Pi 和 OMP、MCP");
  expect(applyVoiceTerms("不要用 P N P M，检查 type script 和 apiKey。", DEFAULT_VOICE_TERMS, "dictation")).toBe(
    "不要用 pnpm，检查 TypeScript 和 apiKey。",
  );
  expect(applyVoiceTerms("API and pnpm vs PNPM2", DEFAULT_VOICE_TERMS, "speech")).toBe("A P I and P N P M vs PNPM2");
  expect(applyVoiceTerms("A P I", [{ term: "API", pronunciation: "A P I" }], "speech")).toBe("A P I");
  expect(applyVoiceTerms("Node.js nodexjs", [{ term: "Node.js", pronunciation: "Node JS" }], "speech")).toBe(
    "Node JS nodexjs",
  );
  expect(
    applyVoiceTerms(
      "API",
      [
        { term: "API", pronunciation: "SDK" },
        { term: "SDK", pronunciation: "kit" },
      ],
      "speech",
    ),
  ).toBe("SDK");
  expect(VoiceTerms.safeParse([{ term: "a,b" }]).success).toBe(false);
});
it("replaces CJK, mixed-script, spaced Latin aliases in one indexed pass", () => {
  const terms = [
    { term: "token", aliases: ["偷坑"] },
    { term: "会话", aliases: ["绘画"] },
    { term: "FFmpeg", aliases: ["F FM一Pak"] },
    { term: "Live2D", aliases: ["Live二D"] },
    { term: "Magpie", aliases: ["Mac泰"] },
    { term: "AGENTS.md", aliases: ["Agents点Markdown"] },
    { term: "DeepSeek", aliases: ["deep sick"] },
    { term: "OAuth", aliases: ["O Auth"] },
  ];
  expect(applyVoiceTerms("帮我省一点偷坑", terms, "dictation")).toBe("帮我省一点token");
  expect(applyVoiceTerms("新开一个绘画", terms, "dictation")).toBe("新开一个会话");
  expect(applyVoiceTerms("用F FM一Pak转码，看Live二D效果，试试Mac泰，读一下Agents点Markdown", terms, "dictation")).toBe(
    "用FFmpeg转码，看Live2D效果，试试Magpie，读一下AGENTS.md",
  );
  expect(applyVoiceTerms("use deep sick and O Auth", terms, "dictation")).toBe("use DeepSeek and OAuth");
});
it("keeps Latin boundaries, protects canonical terms, and never recurses", () => {
  const terms = [
    { term: "AI", aliases: ["爱"] },
    { term: "API Key", aliases: ["Key"] },
    { term: "token", aliases: ["偷坑"] },
    { term: "tokenized", aliases: ["token"] },
  ];
  expect(applyVoiceTerms("railway AI AIs API Key", terms, "dictation")).toBe("railway AI AIs API Key");
  expect(applyVoiceTerms("偷坑", terms, "dictation")).toBe("token");
  expect(applyVoiceTerms("😀AI", [{ term: "Artificial Intelligence", aliases: ["AI"] }], "dictation")).toBe(
    "😀Artificial Intelligence",
  );
});

it("refreshes the current Host dictionary, prefers the longest match and keeps mixed spelling", () => {
  const normalize = createDictationMatcher();
  const terms = [
    { term: "issue", aliases: ["衣袖"] },
    { term: "issues", aliases: ["衣袖列表"] },
    { term: "Claude Code" },
  ];
  expect(normalize("查看衣袖列表和 Claude C O D E", terms)).toBe("查看issues和 Claude Code");
  expect(normalize("提交衣袖", structuredClone(terms))).toBe("提交issue");
  terms[0]!.aliases = ["依修"];
  expect(normalize("衣袖和依修", terms)).toBe("衣袖和issue");
  expect(normalize("依修", [])).toBe("依修");
  expect(applyVoiceTerms("依修", terms, "speech")).toBe("依修");
});
it("caps canonical ASR hotwords without leaking aliases", () => {
  const terms = Array.from({ length: VOICE_ASR_HOTWORDS_MAX + 8 }, (_, index) => ({
    term: `Term${index}`,
    aliases: [`别名${index}`],
  }));
  const model = LOCAL_STT_MODELS.find((item) => item.modelKind === "qwen_asr");
  if (!model) throw new Error("Expected Qwen ASR model");
  const { args, config } = recognizerFor(model, "model", "auto", terms);
  const options = (config.modelConfig as unknown as { qwen3Asr: { hotwords: string } }).qwen3Asr;
  expect(options.hotwords.split(",")).toHaveLength(VOICE_ASR_HOTWORDS_MAX);
  expect(options.hotwords).toContain("Term0");
  expect(options.hotwords).not.toContain("别名0");
  expect(args.join(" ")).not.toContain("Term0");
});
it("keeps a 500-term dictionary within a single fast matching pass", () => {
  const terms = Array.from({ length: 500 }, (_, index) => ({
    term: `Canonical${index}`,
    aliases: [`spoken-${index}`],
  }));
  const started = performance.now();
  const output = applyVoiceTerms("prefix spoken-499 suffix", terms, "dictation");
  expect(output).toBe("prefix Canonical499 suffix");
  expect(performance.now() - started).toBeLessThan(250);
});
it("retains playable WAV on missing encoder and honors cancellation", async () => {
  const clip = { bytes: Buffer.alloc(20000), mime: "audio/wav", provider: "local_neural", voice: "test" } as const;
  expect(await compressSpeech(clip, null, {})).toBe(clip);
  expect(await compressSpeech(clip, "missing-voice-encoder", {})).toBe(clip);
  await expect(compressSpeech(clip, null, {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});
