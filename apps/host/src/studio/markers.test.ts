// @vitest-environment node
import type { StudioClip, StudioSpeech, StudioTake } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { applyStudioMarkers } from "./markers.ts";

const take: StudioTake = {
  id: "a",
  screen: "screen.mp4",
  mic: "mic.wav",
  screenStartedAtMs: 1200,
  markers: [],
  durationMs: 30000,
  width: 1280,
  height: 720,
  hasAudio: true,
};
const redo = "剪辑标记，上一句重来";
const zoom = "剪辑标记，放大这里";
const keep = "剪辑标记，保留这一段";
const block = "剪辑标记，刚才是隐私";
function fixture(...lines: string[]) {
  const speech: StudioSpeech[] = lines.map((text, i) => ({
    take: "a",
    startMs: i * 2000,
    endMs: i * 2000 + 1500,
    text,
  }));
  const clips: StudioClip[] = speech.map(({ take, startMs, endMs, text }, i) => ({
    take,
    startMs,
    endMs,
    caption: text,
    rate: 1,
    id: String(i),
  }));
  return { clips, speech };
}

describe("opt-in Studio spoken editing markers", () => {
  it("removes only verified repeat speech while keeping unique frames and the source untouched", () => {
    const { clips, speech } = fixture("支持 3 种模式。", redo, "支持 3 种模式");
    const before = structuredClone(clips);
    const out = applyStudioMarkers(clips, speech, [take]);
    expect(out.private).toBe(false);
    expect(out.warnings).toEqual([]);
    expect(clips).toEqual(before);
    expect(out.clips.map((c) => [c.startMs, c.caption, c.muted, c.locked])).toEqual([
      [0, undefined, true, true],
      [2000, undefined, true, true],
      [4000, "支持 3 种模式", undefined, true],
    ]);
    expect(applyStudioMarkers(out.clips, speech, [take])).toEqual(out);
  });
  it("gives explicit retention priority and normalizes punctuation", () => {
    const { clips, speech } = fixture("我的讲解", "剪辑 标记, 保留这一段！");
    const out = applyStudioMarkers(clips, speech, [take]);
    expect(out.clips[0]).toEqual({ ...clips[0], locked: true });
    expect(out.clips[1]?.muted).toBe(true);
    expect(out.warnings).toEqual([]);
  });
  it("uses only nearby unambiguous focus evidence without copying local clip timings", () => {
    const { clips, speech } = fixture("看这里", zoom, "点击测试");
    const first = clips[0];
    const third = clips[2];
    if (!first || !third) throw new Error();
    first.zoom = { x: 0.75, y: 0.4, scale: 1.45, startMs: 250, endMs: 500 };
    const out = applyStudioMarkers(clips, speech, [take]);
    expect(out.clips[1]?.zoom).toEqual({ x: 0.75, y: 0.4, scale: 1.45 });
    expect(out.clips[1]?.muted).toBe(true);
    third.zoom = { x: 0.1, y: 0.9, scale: 1.4 };
    expect(applyStudioMarkers(clips, speech, [take]).clips).toEqual(clips);
  });
  it.each([["最多 3 人", redo, "最多 4 人"], ["有权限", redo, "没有权限"], ["A", redo], [zoom], [keep]])(
    "preserves ambiguous speech %#",
    (...lines) => {
      const { clips, speech } = fixture(...lines);
      expect(applyStudioMarkers(clips, speech, [take])).toEqual({
        clips,
        warnings: ["studio_marker_review"],
        private: false,
      });
    },
  );
  it("blocks sending and exporting the whole project before any other edits, including missing or locked spans", () => {
    const { clips, speech } = fixture("重点", keep, block);
    const untouched = clips.slice(0, 2);
    expect(applyStudioMarkers(untouched, speech, [take])).toEqual({
      clips: untouched,
      warnings: ["studio_marker_private"],
      private: true,
    });
    expect(
      applyStudioMarkers(
        clips.map((c) => ({ ...c, locked: true })),
        speech,
        [take],
      ).private,
    ).toBe(true);
  });
  it("ignores ordinary conversation and imported subtitles, including sidecars attached to mic imports", () => {
    const plain = fixture(
      "刚才是隐私",
      "请说剪辑标记，刚才是隐私",
      "剪辑标记，打开网页",
      "剪辑标记，放大这里，然后删除",
    );
    expect(applyStudioMarkers(plain.clips, plain.speech, [take])).toEqual({
      clips: plain.clips,
      warnings: [],
      private: false,
    });
    const { clips, speech } = fixture(block);
    for (const t of [
      { ...take, mic: undefined },
      { ...take, screenStartedAtMs: undefined },
      { ...take, id: "b" },
    ]) {
      expect(applyStudioMarkers(clips, speech, [t])).toEqual({ clips, warnings: [], private: false });
    }
  });
  it("never overwrites locks or edits, reuses another take or removes a manual flag", () => {
    const { clips, speech } = fixture("完整", redo, "完整");
    for (const changed of [{ locked: true }, { caption: "手工编辑" }, { rate: 2 }, { take: "b" }]) {
      const modified = clips.map((c, i) => (i === 0 ? { ...c, ...changed } : c));
      expect(applyStudioMarkers(modified, speech, [take]).clips).toEqual(modified);
    }
    expect(applyStudioMarkers(clips, speech, [{ ...take, markers: [500] }]).clips).toEqual(clips);
    expect(applyStudioMarkers(clips, [...speech].reverse(), [take]).clips).toEqual(clips);
  });
});
