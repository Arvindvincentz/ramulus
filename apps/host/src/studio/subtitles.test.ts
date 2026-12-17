// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseStudioSubtitles } from "./subtitles.ts";

const parse = (text: string, duration = 5000) => parseStudioSubtitles(text, "take-01", duration);
const simple = "00:00:00,000 --> 00:00:01,000\nHello";

describe("Studio timed subtitle sidecars", () => {
  it("accepts UTF-8 BOM, CRLF and multiline SRT, preserving punctuation, digits and mixed language text", () => {
    const srt =
      "\uFEFF1\r\n00:00:00,123 --> 00:00:01,899\r\n  注意　Ramulus 3.0\r\n  只读\t≠ 可写！  \r\n \t\r\n2\r\n00:00:01,899 --> 00:00:03,240\r\n延迟 < 80ms 🎙️\r\n";
    expect(parse(srt)).toEqual([
      { take: "take-01", startMs: 123, endMs: 1899, text: "注意　Ramulus 3.0 只读 ≠ 可写！" },
      { take: "take-01", startMs: 1899, endMs: 3240, text: "延迟 < 80ms 🎙️" },
    ]);
  });
  it("parses short and hour WebVTT timestamps, strips comments and inert positioning hints", () => {
    const vtt =
      "WEBVTT 本地字幕\n\nNOTE private note\ntext\n\n片段-1\n00:00.123 --> 00:01.000 align:start position:15%\n保存 UI\n\n01:05:01.100 --> 01:05:02.500 line:-1\nDone";
    expect(parse(vtt, 3902500)).toEqual([
      { take: "take-01", startMs: 123, endMs: 1000, text: "保存 UI" },
      { take: "take-01", startMs: 3901100, endMs: 3902500, text: "Done" },
    ]);
  });
  it("clamps only the final rounding overhang and never stretches speech", () => {
    expect(parse(simple, 960.8)[0]?.endMs).toBe(960);
    expect(parse(simple, 2000)[0]?.endMs).toBe(1000);
    expect(() => parse(simple, 959)).toThrow("invalid_studio_subtitles");
  });
  it.each([
    "",
    "WEBVTT\n\nNOTE no dialogue",
    "1\ninvalid",
    "00:00:00,000 --> 00:00:01,900",
    "00:00:60,000 --> 00:01:02,000\ninvalid",
    "00:00:00,010 --> 00:00:00,010\nzero",
    "00:00:03,000 --> 00:00:01,000\nreversed",
    "00:00:05,000 --> 00:00:05,001\npast end",
    `${simple}\n\n00:00:00,999 --> 00:00:01,111\noverlapping`,
    `${simple}\n2\n00:00:02,000 --> 00:00:03,000\nmissing blank`,
    `${simple}\n\nmissing time`,
    `${simple}\u0000`,
    `${simple}\ufffd`,
    `${simple}\ud800`,
    `${simple}\u202e`,
    `${simple}<script>run()</script>`,
    `${simple}{\\an8}`,
    "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000\n\n00:00.000 --> 00:01.000\nHi",
    "WEBVTT\n\nSTYLE\n::cue {color:red}\n\n00:00.000 --> 00:01.000\nHi",
    "WEBVTT\n\n00:00.000 --> 00:01.000 region:foo\nHi",
    "WEBVTT\n\n00:00.000 --> 00:01.000\n<v Person>my name",
  ])("rejects malformed input %# without leaking partial captions", (input) => {
    expect(() => parse(input)).toThrow(/^invalid_studio_subtitles$/);
  });
  it("bounds both input bytes and UTF-16 code units", () => {
    const prefix = "00:00:00,000 --> 00:00:01,000\n";
    expect(parse(prefix + "🌟".repeat(600))[0]?.text).toHaveLength(1200);
    expect(() => parse(prefix + "🌟".repeat(601))).toThrow();
    expect(() => parse(" ".repeat(4 * 1024 * 1024) + simple)).toThrow();
    expect(() => parse(simple, Number.NaN)).toThrow();
    expect(() => parseStudioSubtitles(simple, "", 3000)).toThrow();
  });
  it("caps the number of cues without silently truncating them", () => {
    const stamp = (n: number) => `00:00:00,${String(n).padStart(3, "0")}`;
    const cues = Array.from({ length: 901 }, (_, i) => `${stamp(i)} --> ${stamp(i + 1)}\n第 ${i} 句`);
    expect(parse(cues.slice(0, 900).join("\n\n"))).toHaveLength(900);
    expect(() => parse(cues.join("\n\n"))).toThrow();
  });
});
