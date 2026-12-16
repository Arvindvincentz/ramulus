import { describe, expect, it } from "vitest";
import {
  buildFts5MatchExpr,
  computeHighlightRanges,
  extractSnippetWithHighlights,
  formatHistoryQuery,
  matchingTimeBuckets,
  parseHistoryQuery,
  parseTimeSpec,
  resolveTimeBucketRange,
} from "./history-query.ts";

describe("history-query parser", () => {
  const fixedNow = Date.UTC(2026, 11, 3, 7, 0, 0); // 2026-12-03 15:00 UTC+8

  it("parses multi-word AND, quoted phrases, exclusions and CJK short/long terms", () => {
    const parsed = parseHistoryQuery('sqlite 锁 "outcome_unknown" AI -merge -"drop table" 归档策略', fixedNow, -480);
    expect(parsed.terms).toEqual(["sqlite", "锁", "outcome_unknown", "AI", "归档策略"]);
    expect(parsed.longTerms).toEqual(["sqlite", "outcome_unknown", "归档策略"]);
    expect(parsed.shortTerms).toEqual(["锁", "AI"]);
    expect(parsed.excludeTerms).toEqual(["merge", "drop table"]);
    expect(buildFts5MatchExpr(parsed.longTerms)).toBe('"sqlite" AND "outcome_unknown" AND "归档策略"');
  });

  it("parses structured qualifiers and preserves unknown colon tokens as search terms", () => {
    const parsed = parseHistoryQuery(
      'in:ramulus ws:"my app" exec:Claude branch:feat/perf is:archived has:diff has:error file:apps/host/src/repo.ts after:7d before:2026-12-03 https://example.com ERR:500',
      fixedNow,
      -480,
    );
    expect(parsed.filters.inSpace).toEqual(["ramulus"]);
    expect(parsed.filters.workspace).toEqual(["my app"]);
    expect(parsed.filters.executor).toEqual(["claude"]);
    expect(parsed.filters.branch).toEqual(["feat/perf"]);
    expect(parsed.filters.lifecycle).toBe("archived");
    expect(parsed.filters.has).toEqual(["diff", "error"]);
    expect(parsed.filters.files).toEqual(["apps/host/src/repo.ts"]);
    expect(parsed.filters.afterMs).toBe(fixedNow - 7 * 86_400_000);
    expect(parsed.filters.beforeMs).not.toBeNull();
    expect(parsed.terms).toEqual(["https://example.com", "ERR:500"]);
  });

  it("handles malformed inputs and unclosed quotes gracefully without throwing", () => {
    const parsed = parseHistoryQuery('has:invalid origin:bogus "unclosed phrase here', fixedNow, -480);
    expect(parsed.terms).toContain("has:invalid");
    expect(parsed.terms).toContain("origin:bogus");
    expect(parsed.terms).toContain("unclosed phrase here");
  });

  it("round-trips structured query formatting cleanly", () => {
    const text = formatHistoryQuery({
      terms: ["sqlite", "multi word"],
      excludeTerms: ["noise"],
      filters: {
        lifecycle: "archived",
        branch: ["main"],
        executor: ["codex"],
        has: ["diff"],
        files: ["src/a.ts"],
      },
    });
    expect(text).toBe('is:archived branch:main exec:codex file:src/a.ts has:diff sqlite "multi word" -noise');
  });

  it("computes timezone-aware time buckets accurately", () => {
    const tz = -480; // UTC+8
    const yest = resolveTimeBucketRange("yesterday", fixedNow, tz);
    // 2026-12-02 00:00:00 UTC+8 = 2026-12-01 16:00:00 UTC
    expect(yest.afterMs).toBe(Date.UTC(2026, 11, 1, 16, 0, 0));
    expect(yest.beforeMs).toBe(Date.UTC(2026, 11, 2, 16, 0, 0) - 1);

    const twoHoursAgo = fixedNow - 2 * 3_600_000;
    expect(matchingTimeBuckets(twoHoursAgo, fixedNow, tz)).toEqual(["all", "day", "week", "month"]);

    const fortyDaysAgo = fixedNow - 40 * 86_400_000;
    expect(matchingTimeBuckets(fortyDaysAgo, fixedNow, tz)).toEqual(["all", "older"]);

    expect(parseTimeSpec("24h", fixedNow, tz)).toBe(fixedNow - 24 * 3_600_000);
    expect(parseTimeSpec("2026-12-03", fixedNow, tz, false)).toBe(Date.UTC(2026, 11, 2, 16, 0, 0));
  });

  it("computes merged highlight ranges and centered snippets cleanly", () => {
    const ranges = computeHighlightRanges("SQLite FTS5 trigram sqlite search", ["sqlite", "sql"]);
    expect(ranges).toEqual([
      [0, 6],
      [20, 26],
    ]);

    const longText = `${"前文背景 ".repeat(40)}这里出现了关键的 outcome_unknown 恢复逻辑，需要检查 receipt 绑定。${" 后续说明".repeat(40)}`;
    const snippet = extractSnippetWithHighlights(longText, ["outcome_unknown", "receipt"], 120);
    expect(snippet.totalMatches).toBe(2);
    expect(snippet.highlights.length).toBe(2);
    for (const [s, e] of snippet.highlights) {
      const part = snippet.text.slice(s, e).toLowerCase();
      expect(["outcome_unknown", "receipt"]).toContain(part);
    }
  });

  it("escapes and round-trips backslashes and quotes in quoted qualifiers", () => {
    const formatted = formatHistoryQuery({
      filters: {
        host: ['C:\\My "Host"\\'],
      },
    });
    expect(formatted).toBe('host:"C:\\\\My \\"Host\\"\\\\"');
    const reparsed = parseHistoryQuery(formatted);
    expect(reparsed.filters.host).toEqual(['C:\\My "Host"\\']);
  });
});
