import { describe, expect, it } from "vitest";
import { companionPreviewText } from "./companion.ts";
import {
  classifyPrefixedEntityId,
  companionMessageRefToRamulusUri,
  contextRefFromRamulusUri,
  contextRefToRamulusUri,
  degradeRamulusMarkup,
  extractProtocolEnvelopes,
  formatNativeSessionUri,
  formatRamulusSessionUri,
  formatRamulusUri,
  formatSessionKey,
  isExternalBootstrapEnvelope,
  isIncompleteRamulusDirectiveLine,
  isSafeRamulusHref,
  normalizeAgentIdInput,
  parseRamulusDirectiveLine,
  parseRamulusUri,
  parseSessionIdentifier,
  scopeIdentifier,
  shortenIdentifier,
  splitHostScope,
  unscopeIdentifier,
} from "./identifiers.ts";

describe("@ramulus/core unified identifiers, sessions, URIs, and envelopes", () => {
  it("handles multi-Host scoping and optical shortening", () => {
    const scoped = scopeIdentifier("tablet", "a-k6jpms0ccypm");
    expect(scoped).toBe("tablet~a-k6jpms0ccypm");
    expect(splitHostScope(scoped)).toEqual({
      scope: "tablet~",
      sourceKey: "tablet",
      rawId: "a-k6jpms0ccypm",
    });
    expect(unscopeIdentifier("tablet~native%3Aclaude%3Asess%2F1")).toBe("native:claude:sess/1");
    expect(shortenIdentifier("814a2bd7-4699-43a0-9984-66a23eba223f")).toBe("814a2bd7…223f");
    expect(shortenIdentifier("814a2bd7-4699-43a0-9984-66a23eba223f", 10)).toBe("814a2bd7");
    expect(shortenIdentifier("tablet~a-wiki")).toBe("a-wiki");
  });

  it("parses all Ramulus and Native Session ID formats including custom ACP and colons/slashes", () => {
    expect(parseSessionIdentifier("ramulus:a-123")).toEqual({ kind: "ramulus", agentId: "a-123" });
    expect(parseSessionIdentifier("native:host-1:claude:sess/99")).toEqual({
      kind: "native",
      hostId: "host-1",
      executor: "claude",
      nativeId: "sess/99",
    });
    expect(parseSessionIdentifier("native:host-1:codex:part:with:colons")).toEqual({
      kind: "native",
      hostId: "host-1",
      executor: "codex",
      nativeId: "part:with:colons",
    });
    expect(parseSessionIdentifier("native:claude:sess-42")).toEqual({
      kind: "native",
      executor: "claude",
      nativeId: "sess-42",
    });
    expect(parseSessionIdentifier("native:claude:foo:bar")).toEqual({
      kind: "native",
      executor: "claude",
      nativeId: "foo:bar",
    });
    expect(parseSessionIdentifier("native:custom:my-acp:sess-99")).toEqual({
      kind: "native",
      executor: "custom:my-acp",
      nativeId: "sess-99",
    });
    expect(parseSessionIdentifier("native:host-1:custom:my-acp:sess:99")).toEqual({
      kind: "native",
      hostId: "host-1",
      executor: "custom:my-acp",
      nativeId: "sess:99",
    });
    expect(parseSessionIdentifier("native:host-1:custom:my-acp:sess:99", { hostId: "host-1" })).toEqual({
      kind: "native",
      hostId: "host-1",
      executor: "custom:my-acp",
      nativeId: "sess:99",
    });
    expect(parseSessionIdentifier("native:host-1:qwen-code:sess-88")).toEqual({
      kind: "native",
      hostId: "host-1",
      executor: "qwen-code",
      nativeId: "sess-88",
    });
    expect(parseSessionIdentifier("custom:my-acp:sess-77")).toEqual({
      kind: "native",
      executor: "custom:my-acp",
      nativeId: "sess-77",
    });
    expect(parseSessionIdentifier("claude:sess-9")).toEqual({
      kind: "native",
      executor: "claude",
      nativeId: "sess-9",
    });
    expect(parseSessionIdentifier("native:tablet~h-rem%3Aclaude%3Asess-7")).toEqual({
      kind: "native",
      hostId: "h-rem",
      executor: "claude",
      nativeId: "sess-7",
      sourceScope: "tablet",
    });
    expect(parseSessionIdentifier("ramulus://session/native/claude/sess%2F1?host=h-local")).toEqual({
      kind: "native",
      executor: "claude",
      nativeId: "sess/1",
      hostId: "h-local",
    });
    expect(parseSessionIdentifier("ramulus://session/ramulus/a-123?host=h-1")).toEqual({
      kind: "ramulus",
      agentId: "a-123",
      hostId: "h-1",
    });

    // Rejects non-session URLs, file:line refs, unknown prose colons, and malformed keys
    for (const bad of [
      "",
      "ramulus:",
      "native:",
      "native:onlyone",
      "native:claude:",
      "custom:only",
      ":missing",
      "https://example.com",
      "file:///tmp/app.ts",
      "src/app.ts:42",
      "status:ok",
      "C:/Users/dev/app.ts",
    ]) {
      expect(parseSessionIdentifier(bad), `expected null for "${bad}"`).toBeNull();
    }

    // Round-trip formatting
    expect(formatSessionKey({ kind: "native", hostId: "h1", executor: "claude", nativeId: "s-1" })).toBe(
      "native:h1:claude:s-1",
    );
    expect(formatNativeSessionUri("custom:my-acp", "sess/1:a", "h1")).toBe(
      "ramulus://session/native/custom%3Amy-acp/sess%2F1%3Aa?host=h1",
    );
    expect(formatRamulusSessionUri("a-wiki")).toBe("ramulus://session/ramulus/a-wiki");
  });

  it("classifies prefixed Ramulus entity IDs including multi-Host scope", () => {
    expect(classifyPrefixedEntityId("a-k6jpms0ccypm")).toEqual({
      kind: "agent",
      rawId: "a-k6jpms0ccypm",
      sourceScope: null,
    });
    expect(classifyPrefixedEntityId("tablet~w-main")).toEqual({
      kind: "workspace",
      rawId: "w-main",
      sourceScope: "tablet",
    });
    expect(classifyPrefixedEntityId("asgn-7z8x9c0v1b2n")?.kind).toBe("assignment");
    expect(classifyPrefixedEntityId("cord-1a2b3c4d5e6f")?.kind).toBe("coordination");
    expect(classifyPrefixedEntityId("rep-4f5g6h7j8k9l")?.kind).toBe("report");
    expect(classifyPrefixedEntityId("spc-change1")?.kind).toBe("spec");
    expect(classifyPrefixedEntityId("cs-session1")?.kind).toBe("computer");
    expect(classifyPrefixedEntityId("gen_01abc")?.kind).toBe("genui");
    expect(classifyPrefixedEntityId("companionfs_companion-1")?.kind).toBe("workspace");
    expect(classifyPrefixedEntityId("specfs_spc-1")?.kind).toBe("workspace");
    expect(classifyPrefixedEntityId("plainword")).toBeNull();
  });

  it("parses and round-trips canonical ramulus:// and artifact: URIs", () => {
    const cases: Array<[string, ReturnType<typeof parseRamulusUri>]> = [
      ["ramulus://agent/h-1/a-42?turn=3", { kind: "agent", hostId: "h-1", agentId: "a-42", turn: 3 }],
      ["ramulus://agent/a-solo?host=h-2", { kind: "agent", hostId: "h-2", agentId: "a-solo" }],
      [
        "ramulus://session/native/codex/thread_abc?host=h-local",
        { kind: "session", session: { kind: "native", executor: "codex", nativeId: "thread_abc", hostId: "h-local" } },
      ],
      ["ramulus://workspace/w-main", { kind: "workspace", workspaceId: "w-main" }],
      ["ramulus://worktree/w-feat", { kind: "workspace", workspaceId: "w-feat" }],
      ["ramulus://project/p-1", { kind: "project", projectId: "p-1" }],
      ["ramulus://coordination/cord-1", { kind: "coordination", coordinationId: "cord-1" }],
      ["ramulus://coord/cord-2", { kind: "coordination", coordinationId: "cord-2" }],
      [
        "ramulus://assignment/asgn-1?coord=cord-1",
        { kind: "assignment", assignmentId: "asgn-1", coordinationId: "cord-1" },
      ],
      ["ramulus://report/rep-1?assignment=asgn-1", { kind: "report", reportId: "rep-1", assignmentId: "asgn-1" }],
      ["ramulus://question/xq-1", { kind: "question", questionId: "xq-1" }],
      ["ramulus://companion/h-1/companion-ram", { kind: "companion", hostId: "h-1", companionId: "companion-ram" }],
      [
        "ramulus://matter/q4-launch?companion=companion-ram",
        { kind: "matter", slugOrId: "q4-launch", companionId: "companion-ram" },
      ],
      ["ramulus://spec/spc-1/proposal.md", { kind: "spec", specId: "spc-1", relPath: "proposal.md" }],
      ["ramulus://spec/spc-1", { kind: "spec", specId: "spc-1" }],
      ["ramulus://plans/s-nightly", { kind: "plan", scheduleId: "s-nightly" }],
      ["ramulus://computer/cs-1", { kind: "computer", sessionId: "cs-1" }],
      [
        "ramulus://file/w-1/src/app.ts#L10-L24",
        { kind: "file", workspaceId: "w-1", path: "src/app.ts", line: 10, endLine: 24 },
      ],
      [
        "ramulus://diff/w-1/src/app.ts?area=staged",
        { kind: "diff", workspaceId: "w-1", path: "src/app.ts", area: "staged" },
      ],
      ["artifact:report.pdf", { kind: "artifact", target: "report.pdf" }],
      ["ramulus://host/h-1/agent/a-9", { kind: "host", hostId: "h-1", agentId: "a-9" }],
      ["ramulus://pair#code-123", { kind: "pair", code: "code-123" }],
    ];

    for (const [uri, expected] of cases) {
      expect(parseRamulusUri(uri), uri).toEqual(expected);
      expect(isSafeRamulusHref(uri), uri).toBe(true);
      if (expected) {
        const formatted = formatRamulusUri(expected);
        expect(parseRamulusUri(formatted), `round-trip ${formatted}`).toEqual(expected);
      }
    }

    expect(isSafeRamulusHref("javascript:alert(1)")).toBe(false);
    expect(isSafeRamulusHref("https://example.com")).toBe(false);

    expect(
      companionMessageRefToRamulusUri({
        kind: "agent",
        hostId: "h-1",
        agentId: "a-2",
        workspaceId: "w-1",
        title: "Review",
      }),
    ).toBe("ramulus://agent/h-1/a-2");
    expect(contextRefToRamulusUri({ kind: "report", assignmentId: "asgn-1", reportId: "rep-9" })).toBe(
      "ramulus://report/rep-9?assignment=asgn-1",
    );
  });

  it("parses generic ::directive{...} lines and suppresses incomplete streaming tails", () => {
    expect(parseRamulusDirectiveLine('::genui{id="gen_01" title="Latency" height=360}')).toEqual({
      name: "genui",
      attrs: { id: "gen_01", title: "Latency", height: "360" },
      raw: '::genui{id="gen_01" title="Latency" height=360}',
    });
    expect(parseRamulusDirectiveLine('::ref{uri="ramulus://agent/a-1" title="Worker"}')).toEqual({
      name: "ref",
      attrs: { uri: "ramulus://agent/a-1", title: "Worker" },
      raw: '::ref{uri="ramulus://agent/a-1" title="Worker"}',
    });
    expect(isIncompleteRamulusDirectiveLine(":")).toBe(true);
    expect(isIncompleteRamulusDirectiveLine("::genui")).toBe(true);
    expect(isIncompleteRamulusDirectiveLine('::ref{uri="ramulus://agent/a-1')).toBe(true);
    expect(isIncompleteRamulusDirectiveLine('::ref{uri="ramulus://agent/a-1"}')).toBe(false);
  });

  it("extracts protocol envelopes while ignoring tags inside fenced code blocks", () => {
    const sample = [
      "<ramulus-env-reminder>",
      "Internal bootstrap reminder",
      "</ramulus-env-reminder>",
      "",
      "Visible intro.",
      "",
      "<system-reminder>",
      "Check permissions before editing.",
      "</system-reminder>",
      "",
      "```xml",
      "<system-reminder>Literal code example</system-reminder>",
      "```",
      "",
      "<!-- ramulus:human:start:ops-note -->",
      "Keep manual note verbatim.",
      "<!-- ramulus:human:end -->",
      "",
      "<!-- ramulus:human:start:inline-note -->Inline manual note.<!-- ramulus:human:end -->",
    ].join("\n");

    const segments = extractProtocolEnvelopes(sample);
    const envs = segments.filter((s) => s.kind === "envelope").map((s) => s.envelope);
    expect(envs.map((e) => [e.tag, e.policy])).toEqual([
      ["ramulus-env-reminder", "hide"],
      ["system-reminder", "collapse"],
      ["ramulus:human", "callout"],
      ["ramulus:human", "callout"],
    ]);
    expect(envs[2]?.label).toBe("Human Note · ops-note");
    expect(envs[3]?.label).toBe("Human Note · inline-note");
    expect(envs[3]?.body).toBe("Inline manual note.");
    const mdJoined = segments
      .filter((s) => s.kind === "markdown")
      .map((s) => s.text)
      .join("\n");
    expect(mdJoined).toContain("Visible intro.");
    expect(mdJoined).toContain("<system-reminder>Literal code example</system-reminder>");
    expect(isExternalBootstrapEnvelope("<environment_context><cwd>/repo</cwd></environment_context>")).toBe(true);
    expect(isExternalBootstrapEnvelope("<ramulus-library-context>env only</ramulus-library-context>")).toBe(true);
    expect(
      isExternalBootstrapEnvelope("<ramulus-library-context>env</ramulus-library-context>\n\nReal user prompt"),
    ).toBe(false);
    expect(isExternalBootstrapEnvelope("Normal user message")).toBe(false);
  });

  it("cleanly degrades directives, PUA visual markers, ramulus:// links, and envelopes in one pass", () => {
    const input = [
      "<ramulus-library-context>hidden</ramulus-library-context>",
      "",
      "See [Auth Worker](ramulus://agent/a-42) and [Report](artifact:summary.pdf) and [[Architecture|Arch]].",
      "",
      '::genui{id="gen_01" title="Revenue Q4"}',
      "",
      `\uE200visualize\uE202${JSON.stringify({ path: "/tmp/chart.html", title: "Latency Chart" })}\uE201`,
      "",
      "<system-reminder>runtime check</system-reminder>",
    ].join("\n");

    const plain = degradeRamulusMarkup(input, "plain");
    expect(plain).not.toContain("ramulus-library-context");
    expect(plain).not.toContain("::genui");
    expect(plain).not.toContain("\uE200");
    expect(plain).not.toContain("ramulus://");
    expect(plain).toContain("Auth Worker");
    expect(plain).toContain("Report");
    expect(plain).toContain("Arch");
    expect(plain).toContain("[Visual: Revenue Q4]");
    expect(plain).toContain("[Visual: Latency Chart]");

    const speech = degradeRamulusMarkup(input, "speech");
    expect(speech).not.toContain("ramulus://");
    expect(speech).not.toContain("system-reminder");
    expect(speech).toContain("Revenue Q4");
    expect(speech).toContain("Latency Chart");

    const preview = companionPreviewText(input);
    expect(preview).not.toContain("::genui");
    expect(preview).not.toContain("\uE200");
    expect(preview).not.toContain("ramulus://");
    expect(preview).toContain("Auth Worker");

    expect(companionPreviewText("**修复完成：**更新 `foo_bar_baz` 和 **正在处理")).toBe(
      "修复完成：更新 foo_bar_baz 和 正在处理",
    );
  });

  it("normalizes CLI agent/ref inputs, parses ramulus://run and carried_context source_agent", () => {
    expect(parseSessionIdentifier("ramulus://agent/a-123")).toEqual({ kind: "ramulus", agentId: "a-123" });
    expect(normalizeAgentIdInput("ramulus://agent/h-1/a-42")).toBe("a-42");
    expect(normalizeAgentIdInput("ramulus://session/ramulus/a-99")).toBe("a-99");
    expect(normalizeAgentIdInput("ramulus:a-77")).toBe("a-77");
    expect(normalizeAgentIdInput("a-raw")).toBe("a-raw");

    const runParsed = parseRamulusUri("ramulus://run/r-42?plan=s-1");
    expect(runParsed).toEqual({ kind: "run", runId: "r-42", scheduleId: "s-1" });
    expect(runParsed && formatRamulusUri(runParsed)).toBe("ramulus://run/r-42?plan=s-1");

    expect(contextRefFromRamulusUri("ramulus://file/w-1/src/app.ts#L10-L20")).toEqual({
      kind: "file",
      workspaceId: "w-1",
      path: "src/app.ts",
      lines: [10, 20],
    });
    expect(contextRefFromRamulusUri("ramulus://report/rep-1?assignment=asgn-1")).toEqual({
      kind: "report",
      assignmentId: "asgn-1",
      reportId: "rep-1",
    });

    const carried = extractProtocolEnvelopes(
      '<carried_context source_agent="Auth Audit">\nSummary\n</carried_context>',
    );
    expect(carried[0]).toMatchObject({
      kind: "envelope",
      envelope: { tag: "carried_context", policy: "collapse", label: "Carried Context · Auth Audit" },
    });

    expect(parseRamulusUri("ramulus://invite#tok_abc")).toEqual({
      kind: "invite",
      invite: "ramulus-invite:tok_abc",
      raw: "ramulus://invite#tok_abc",
    });
    expect(parseRamulusUri("ramulus://invite")).toBeNull();
  });

  it("unscopes HostDirectory JSON-tuple IDs and legacy double-encoded ramulus:// URIs cleanly", () => {
    const scopeKey = encodeURIComponent(JSON.stringify(["h-mac-1", "ep-1", "g-device-a"]));
    const scopedAgent = `${scopeKey}~a-k6jpms0ccypm`;
    const scopedTerm = `${scopeKey}~term-42`;
    const scopedBrowser = `${scopeKey}~br-9`;
    const scopedComputer = `${scopeKey}~cs-7`;

    expect(unscopeIdentifier(scopedAgent)).toBe("a-k6jpms0ccypm");
    expect(classifyPrefixedEntityId(scopedAgent)).toEqual({
      kind: "agent",
      rawId: "a-k6jpms0ccypm",
      sourceScope: scopeKey,
    });

    // formatRamulusUri never double-encodes HostDirectory scopes into URIs
    expect(formatRamulusUri({ kind: "agent", agentId: scopedAgent })).toBe("ramulus://agent/a-k6jpms0ccypm");
    expect(formatRamulusUri({ kind: "terminal", terminalId: scopedTerm })).toBe("ramulus://terminal/term-42");
    expect(formatRamulusUri({ kind: "browser", sessionId: scopedBrowser })).toBe("ramulus://browser/br-9");
    expect(formatRamulusUri({ kind: "computer", sessionId: scopedComputer })).toBe("ramulus://computer/cs-7");
    expect(formatNativeSessionUri(`${scopeKey}~codex`, "thread_7")).toBe(
      "ramulus://session/native/codex/thread_7?host=h-mac-1",
    );

    // parseRamulusUri rescues legacy double-encoded links produced by older clients
    const legacyDoubleEncoded = `ramulus://agent/${encodeURIComponent(scopedAgent)}`;
    expect(legacyDoubleEncoded).toContain("%255B");
    expect(parseRamulusUri(legacyDoubleEncoded)).toEqual({
      kind: "agent",
      hostId: "h-mac-1",
      agentId: "a-k6jpms0ccypm",
    });

    // Fallback degradation never emits raw `%5B%22...` fragments
    const degraded = degradeRamulusMarkup(`See ${legacyDoubleEncoded}`, "plain");
    expect(degraded).toContain("a-k6jpms0ccypm");
    expect(degraded).not.toContain("%5B");
    expect(degraded).not.toContain("%255B");
  });
});

it("round-trips explicit Host qualifiers on object links without exposing directory metadata", () => {
  const hostId = encodeURIComponent(JSON.stringify(["h-two", "epoch", "private-grant"]));
  for (const target of [
    { kind: "workspace", workspaceId: "w-one" },
    { kind: "project", projectId: "p-one" },
    { kind: "spec", specId: "spc-one", relPath: "docs/read me.md" },
    { kind: "coordination", coordinationId: "coord-one" },
    { kind: "terminal", terminalId: "term-one", workspaceId: "w-one" },
    { kind: "browser", sessionId: "br-one" },
    { kind: "computer", sessionId: "cs-one" },
    { kind: "plan", scheduleId: "s-one" },
    { kind: "run", runId: "r-one", scheduleId: "s-one" },
    { kind: "assignment", assignmentId: "asgn-1", coordinationId: "coord-1" },
    { kind: "question", questionId: "xq-1" },
    { kind: "report", reportId: "rep-1", assignmentId: "asgn-1" },
    { kind: "worktree_op", operationId: "wtop-1" },
    { kind: "matter", slugOrId: "research", companionId: "companion-1" },
    { kind: "file", workspaceId: "w-one", path: "docs/设计 (1) #2.md", line: 18, col: 7, endLine: 26 },
    { kind: "file", workspaceId: "companionfs_c-1", path: "memory/today.md", anchor: "review" },
    { kind: "file", workspaceId: "specfs_spc-1", path: "tasks.md" },
    { kind: "diff", workspaceId: "w-one", path: "src/foo's (spec).ts", area: "staged" },
  ] as const) {
    const uri = formatRamulusUri({ ...target, hostId });
    expect(uri).not.toContain("private-grant");
    expect(parseRamulusUri(uri)).toEqual({ ...target, hostId: "h-two" });
  }
  const artifact = { kind: "artifact", target: "docs/review (3).md", companionId: "companion-1" } as const;
  expect(parseRamulusUri(formatRamulusUri(artifact))).toEqual(artifact);
});
