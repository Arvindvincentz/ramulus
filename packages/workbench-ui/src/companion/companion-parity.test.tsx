import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { COMPANION_SPECIES, resolveCompanionPalette } from "@ramulus/companion";
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { classifyCompanionArtifactPreview, companionArtifactIcon } from "./CompanionArtifactPreviewModal.tsx";
import { contrastRatio, hexLuminance, resolveCompanionBubbleTone } from "./companion-bubble-tone.ts";
import { buildCompanionFailureView, extractRawErrorFromNotice } from "./companion-failure.ts";
import { buildQuoteExcerpt, formatQuotedMessage, parseQuotedMessage } from "./companion-reply-quote.ts";
import { findCompanionMessageMatches } from "./companion-transcript.ts";

describe("Companion Mode Ramulbot parity UI utilities", () => {
  it("round-trips quote replies cleanly with Markdown compatibility", () => {
    const quote = {
      messageId: "msg-42",
      author: "Mochi",
      excerpt: buildQuoteExcerpt("Let's deploy the release tonight after checks pass."),
    };
    const encoded = formatQuotedMessage(quote, "Sounds good — please run typecheck first!");
    expect(encoded).toContain("> [reply:msg-42|Mochi]");

    const parsed = parseQuotedMessage(encoded);
    expect(parsed.quote).toEqual(quote);
    expect(parsed.body).toBe("Sounds good — please run typecheck first!");

    // Plain non-quoted messages parse with quote: null
    expect(parseQuotedMessage("Hello there")).toEqual({ quote: null, body: "Hello there" });
  });

  it("classifies all Companion artifact preview types and icons accurately", () => {
    expect(classifyCompanionArtifactPreview({ name: "photo.png", mime: "image/png" })).toBe("image");
    expect(classifyCompanionArtifactPreview({ name: "spec.pdf", mime: "application/pdf" })).toBe("pdf");
    expect(classifyCompanionArtifactPreview({ name: "demo.mp4", mime: "video/mp4" })).toBe("video");
    expect(classifyCompanionArtifactPreview({ name: "voice.mp3", mime: "audio/mpeg" })).toBe("audio");
    expect(classifyCompanionArtifactPreview({ name: "README.md", mime: "text/markdown" })).toBe("markdown");
    expect(classifyCompanionArtifactPreview({ name: "page.html", mime: "text/html" })).toBe("html");
    expect(classifyCompanionArtifactPreview({ name: "report.docx", mime: "application/octet-stream" })).toBe("docx");
    expect(classifyCompanionArtifactPreview({ name: "budget.xlsx", mime: "application/octet-stream" })).toBe("xlsx");
    expect(classifyCompanionArtifactPreview({ name: "deck.pptx", mime: "application/octet-stream" })).toBe("pptx");
    expect(classifyCompanionArtifactPreview({ name: "metrics.csv", mime: "text/csv" })).toBe("csv");
    expect(classifyCompanionArtifactPreview({ name: "config.json", mime: "application/json" })).toBe("json");
    expect(classifyCompanionArtifactPreview({ name: "index.ts", mime: "text/plain" })).toBe("code");
    expect(classifyCompanionArtifactPreview({ name: "archive.bin", mime: "application/octet-stream" })).toBe("binary");

    expect(companionArtifactIcon("pdf")).toBe("file");
    expect(companionArtifactIcon("video")).toBe("film");
    expect(companionArtifactIcon("audio")).toBe("volume");
    expect(companionArtifactIcon("html")).toBe("globe");
    expect(companionArtifactIcon("code")).toBe("code");
  });

  it("maps raw provider/runtime errors to calm, actionable failure views", () => {
    const extracted = extractRawErrorFromNotice("Turn ended without a public reply (401 Unauthorized).");
    expect(extracted).toEqual({ isMissingReply: true, rawError: "401 Unauthorized" });

    const authView = buildCompanionFailureView({ errorText: "401 Unauthorized: invalid_api_key" });
    expect(authView.code).toBe("provider_auth");
    expect(authView.canOpenProviders).toBe(true);
    expect(authView.canRetry).toBe(true);

    const unknownView = buildCompanionFailureView({ status: "unknown", errorText: "Host restarted" });
    expect(unknownView.canCheck).toBe(true);
    expect(unknownView.canRetry).toBe(true);
  });

  it("finds in-conversation search matches across text, artifacts, and refs", () => {
    const messages = [
      {
        messageId: "m1",
        seq: 1,
        companionId: "companion_1",
        hostId: "host_1",
        role: "user" as const,
        text: "Please check the release checklist",
        createdAt: 1_733_256_000_000,
        artifacts: [],
        refs: [{ kind: "file" as const, workspaceId: null, path: "docs/release-notes.md" }],
        choices: [],
        turnId: "t1",
        clientCommandId: null,
        matterId: null,
        intent: "answer" as const,
        urgency: "normal" as const,
        sourceKind: "chat" as const,
        sourceLabel: null,
        execSummary: null,
      },
      {
        messageId: "m2",
        seq: 2,
        companionId: "companion_1",
        hostId: "host_1",
        role: "companion" as const,
        text: formatQuotedMessage(
          { messageId: "m1", author: "You", excerpt: "Please check the release checklist" },
          "All green — attached the final summary PDF.",
        ),
        createdAt: 1_733_256_060_000,
        artifacts: [
          {
            artifactId: "a1",
            companionId: "companion_1",
            messageId: "m2",
            turnId: "t1",
            name: "q4-release-summary.pdf",
            mime: "application/pdf",
            sizeBytes: 2048,
            sha256: "b".repeat(64),
            sourceRelPath: null,
            immutableRelPath: "artifacts/a1/q4-release-summary.pdf",
            createdAt: 1_733_256_060_000,
          },
        ],
        refs: [],
        choices: [],
        turnId: "t1",
        clientCommandId: null,
        matterId: null,
        intent: "answer" as const,
        urgency: "normal" as const,
        sourceKind: "chat" as const,
        sourceLabel: null,
        execSummary: null,
      },
    ];

    expect(findCompanionMessageMatches(messages, "")).toEqual([]);
    expect(findCompanionMessageMatches(messages, "release-notes.md")).toEqual(["m1"]);
    expect(findCompanionMessageMatches(messages, "q4-release-summary")).toEqual(["m2"]);
    expect(findCompanionMessageMatches(messages, "release")).toEqual(["m1", "m2"]);
  });

  afterEach(() => {
    cleanup();
  });

  it("derives soft luminous user bubble tones with AAA ink contrast across all Companion species colorways and defers neutral coats to the active theme", () => {
    const alabaster = resolveCompanionPalette({ speciesId: "ramulus", colorwayId: "alabaster", customCoatColor: null });
    expect(resolveCompanionBubbleTone(alabaster)).toBeNull();

    const obsidian = resolveCompanionPalette({ speciesId: "ramulus", colorwayId: "obsidian", customCoatColor: null });
    expect(resolveCompanionBubbleTone(obsidian)).toBeNull();

    const shiba = resolveCompanionPalette({ speciesId: "shiba", colorwayId: "red", customCoatColor: null });
    const shibaTone = resolveCompanionBubbleTone(shiba);
    expect(shibaTone).not.toBeNull();
    if (shibaTone) {
      // Light bubble stays genuinely soft and luminous (never muddy dark brown) with crisp harmonized dark ink.
      expect(hexLuminance(shibaTone.light.bg)).toBeGreaterThanOrEqual(0.75);
      expect(contrastRatio(shibaTone.light.bg, shibaTone.light.ink)).toBeGreaterThanOrEqual(8.5);
      expect(contrastRatio(shibaTone.dark.bg, shibaTone.dark.ink)).toBeGreaterThanOrEqual(8.0);
    }

    for (const species of COMPANION_SPECIES) {
      for (const cw of species.colorways) {
        const tone = resolveCompanionBubbleTone(cw.palette);
        if (!tone) continue;
        expect(hexLuminance(tone.light.bg)).toBeGreaterThanOrEqual(0.72);
        expect(contrastRatio(tone.light.bg, tone.light.ink)).toBeGreaterThanOrEqual(8.5);
        expect(contrastRatio(tone.dark.bg, tone.dark.ink)).toBeGreaterThanOrEqual(8.0);
      }
    }

    // Extreme user custom coat colors stay soft, editorial, and WCAG-AAA legible in both appearances
    for (const customCoatColor of ["#fff280", "#00ff88", "#ff5c77", "#1e3a8a"]) {
      const customPal = resolveCompanionPalette({ speciesId: "cat", colorwayId: "ginger", customCoatColor });
      const tone = resolveCompanionBubbleTone(customPal);
      expect(tone).not.toBeNull();
      if (tone) {
        expect(hexLuminance(tone.light.bg)).toBeGreaterThanOrEqual(0.72);
        expect(contrastRatio(tone.light.bg, tone.light.ink)).toBeGreaterThanOrEqual(8.5);
        expect(contrastRatio(tone.dark.bg, tone.dark.ink)).toBeGreaterThanOrEqual(8.0);
      }
    }
  });

  it("keeps Companion talk stage free of starter cards, defaults Companion composers to capsule form, and seats narrow message actions in-flow", () => {
    const companionStreamTsx = readFileSync(resolve(import.meta.dirname, "CompanionStream.tsx"), "utf8");
    const companionStreamCss = readFileSync(resolve(import.meta.dirname, "companion-stream.css"), "utf8");
    const companionComposerTsx = readFileSync(resolve(import.meta.dirname, "CompanionComposer.tsx"), "utf8");
    const companionCapsuleMotionTs = readFileSync(resolve(import.meta.dirname, "companion-capsule-motion.ts"), "utf8");

    // 1. Starter prompt cards removed from empty Companion talk sanctuary
    expect(companionStreamTsx).not.toContain("companion-starter-grid");
    expect(companionStreamCss).not.toContain(".companion-starter-grid");

    expect(companionStreamCss).toMatch(
      /\.dock\.companion-composer-dock\s*>\s*\.dock-in\s*\{[^}]*align-items:\s*stretch;/,
    );

    // Desktop uses the Companion capsule. Phones use the shared compact composer.
    expect(companionComposerTsx).toContain('data-companion-capsule={companionCapsuleEnabled ? "true" : undefined}');
    expect(companionComposerTsx).toContain("alwaysCompact: true");
    expect(companionComposerTsx).toContain("expandOnFocus: false");
    expect(companionComposerTsx).toContain("overflowTarget.scrollWidth > overflowTarget.clientWidth + 1");
    expect(companionStreamCss).toContain(
      '.composer.companion-composer[data-companion-capsule="true"]:not([data-companion-expanded="true"])',
    );
    expect(companionStreamCss).toContain("border-radius: var(--radius-pill);");
    expect(companionStreamCss).toContain('.companion-talk-stage[data-empty="true"]');
    // The dock and transcript share the pane's measure even for wide/full reading
    // preferences. A separate resting width would move both edges on expansion.
    expect(companionStreamCss).toMatch(
      /\.companion-stream-inner,\s*\.dock\.companion-composer-dock > \.dock-in\s*\{[^}]*max-width: var\(--companion-col-width\);/,
    );
    expect(companionStreamCss).toContain("--companion-measure: var(--reading-width, 780px)");
    expect(companionStreamCss).toContain("--companion-col-width: min(var(--companion-measure), 100cqi");
    expect(companionStreamCss).not.toMatch(
      /\.companion-composer\[data-companion-capsule="true"\](?::not\(\[data-companion-expanded="true"\]\))?\s*\{[^}]*max-width:/,
    );
    expect(companionStreamCss).toMatch(
      /@container pane \(max-width: 520px\)\s*\{\s*\.composer\.companion-composer[^}]*grid-template-areas:\s*"editor editor"\s*"add actions"/,
    );
    expect(companionCapsuleMotionTs).toContain("translate3d(");
    expect(companionCapsuleMotionTs).not.toContain("borderRadius:");

    // 4. Narrow-pane message actions stay borderless and in-flow (never position: absolute floating pill over next content)
    expect(companionStreamCss).not.toMatch(
      /\.companion-msg-side-tools,\s*\.companion-msg-side-meta\s*\{[^}]*position:\s*absolute;/,
    );
    expect(companionStreamCss).toContain("@container pane (max-width: 540px)");
  });

  it("keeps the compact draft marker exclusive to Workbench", () => {
    const shared = readFileSync(resolve(import.meta.dirname, "../styles/rich.css"), "utf8");
    const companion = readFileSync(resolve(import.meta.dirname, "companion-stream.css"), "utf8");
    expect(shared).toContain(".composer:where(:not(.companion-composer))");
    expect(companion).not.toMatch(/data-has-draft[^{}]*data-composer-add[^{}]*::after/);
    expect(shared).toContain(".attach-badge");
  });

  it("shares a bubble width across speakers, quoted replies and recovery actions", () => {
    const css = readFileSync(resolve(import.meta.dirname, "companion-stream.css"), "utf8");
    for (const selector of [
      "companion-msg-user-bubble",
      "companion-msg-bubble",
      "companion-msg-quote-chip",
      "companion-outbox-recovery",
    ]) {
      const rule = new RegExp(`^\\.${selector}\\s*\\{([^}]*)\\}`, "m").exec(css)?.[1];
      expect(rule, selector).toContain("max-width: var(--companion-bubble-width)");
    }
    expect(css).toContain("--companion-measure: 816px");
    expect(css).toContain("--companion-bubble-width: min(74%, 604px)");
    expect(css).toContain("--companion-bubble-width: min(76%, 760px)");
  });

  it("keeps the Companion file sub-tabs balanced when only Files and Artifacts are present", () => {
    const companionPanelCss = readFileSync(resolve(import.meta.dirname, "companion-panel.css"), "utf8");
    expect(companionPanelCss).toMatch(
      /\.companion-panel-subtabs-seg\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(companionPanelCss).not.toMatch(
      /\.companion-panel-subtabs-seg\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/,
    );
  });

  it("anchors empty-stage pat feedback to the portrait center instead of the bubble's static flex position", () => {
    const companionShellCss = readFileSync(resolve(import.meta.dirname, "companion-shell.css"), "utf8");
    const bubbleRule =
      /\.companion-studio-character \.companion-pat-bubble,[\s\S]*?\.companion-empty-stage \.companion-pat-bubble\s*\{([\s\S]*?)\}/.exec(
        companionShellCss,
      )?.[1] ?? "";
    expect(bubbleRule).toContain("left: 50%;");
    expect(bubbleRule).toContain("translate: -50% 0;");
  });
});
