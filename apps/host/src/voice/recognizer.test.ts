import { DEFAULT_VOICE_TERMS, LOCAL_STT_MODELS, VoiceTerms } from "@ramulus/core";
import { expect, it } from "vitest";
import { recognizerFor } from "./recognizer.ts";
import { compressSpeech } from "./speech-encoding.ts";
import { applyVoiceTerms } from "./voice-terms.ts";

it("uses the same model files in both adapters without leaking vocabulary via argv", () => {
  for (const model of LOCAL_STT_MODELS.filter((m) => m.modelKind === "qwen_asr" || m.modelKind === "fun_asr")) {
    expect(model.sha256).toMatch(/^[a-f0-9]{64}$/);
    const { args, config } = recognizerFor(model, "model", "auto", [{ term: "MyProject" }]);
    expect(JSON.stringify(config.modelConfig)).toContain("MyProject");
    expect(args.join(" ")).not.toContain("MyProject");
    expect(args.some((arg) => arg.includes("tokenizer="))).toBe(true);
  }
});
it("normalizes Agent ecosystem names and developer terms", () => {
  expect(applyVoiceTerms("派 P I 和 O M P、M C P", DEFAULT_VOICE_TERMS, "dictation")).toBe("派 Pi 和 OMP、MCP");
  expect(applyVoiceTerms("不要用 P N P M，检查 type script 和 apiKey。", DEFAULT_VOICE_TERMS, "dictation")).toBe(
    "不要用 pnpm，检查 TypeScript 和 apiKey。",
  );
  expect(applyVoiceTerms("API and pnpm vs PNPM2", DEFAULT_VOICE_TERMS, "speech")).toBe("A P I and P N P M vs PNPM2");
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
it("retains playable WAV on missing encoder and honors cancellation", async () => {
  const clip = { bytes: Buffer.alloc(20000), mime: "audio/wav", provider: "local_neural", voice: "test" } as const;
  expect(await compressSpeech(clip, null, {})).toBe(clip);
  expect(await compressSpeech(clip, "missing-voice-encoder", {})).toBe(clip);
  await expect(compressSpeech(clip, null, {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});
