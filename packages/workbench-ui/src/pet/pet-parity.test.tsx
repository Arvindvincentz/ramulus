import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PET_SPECIES, resolvePetPalette } from "@ramulus/pet";
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { classifyPetArtifactPreview, petArtifactIcon } from "./PetArtifactPreviewModal.tsx";
import { contrastRatio, hexLuminance, resolvePetBubbleTone } from "./pet-bubble-tone.ts";
import { buildPetFailureView, extractRawErrorFromNotice } from "./pet-failure.ts";
import { buildQuoteExcerpt, formatQuotedMessage, parseQuotedMessage } from "./pet-reply-quote.ts";
import { findPetMessageMatches } from "./pet-transcript.ts";

describe("Pet Mode Ramulbot parity UI utilities", () => {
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

  it("classifies all Pet artifact preview types and icons accurately", () => {
    expect(classifyPetArtifactPreview({ name: "photo.png", mime: "image/png" })).toBe("image");
    expect(classifyPetArtifactPreview({ name: "spec.pdf", mime: "application/pdf" })).toBe("pdf");
    expect(classifyPetArtifactPreview({ name: "demo.mp4", mime: "video/mp4" })).toBe("video");
    expect(classifyPetArtifactPreview({ name: "voice.mp3", mime: "audio/mpeg" })).toBe("audio");
    expect(classifyPetArtifactPreview({ name: "README.md", mime: "text/markdown" })).toBe("markdown");
    expect(classifyPetArtifactPreview({ name: "page.html", mime: "text/html" })).toBe("html");
    expect(classifyPetArtifactPreview({ name: "report.docx", mime: "application/octet-stream" })).toBe("docx");
    expect(classifyPetArtifactPreview({ name: "budget.xlsx", mime: "application/octet-stream" })).toBe("xlsx");
    expect(classifyPetArtifactPreview({ name: "deck.pptx", mime: "application/octet-stream" })).toBe("pptx");
    expect(classifyPetArtifactPreview({ name: "metrics.csv", mime: "text/csv" })).toBe("csv");
    expect(classifyPetArtifactPreview({ name: "config.json", mime: "application/json" })).toBe("json");
    expect(classifyPetArtifactPreview({ name: "index.ts", mime: "text/plain" })).toBe("code");
    expect(classifyPetArtifactPreview({ name: "archive.bin", mime: "application/octet-stream" })).toBe("binary");

    expect(petArtifactIcon("pdf")).toBe("file");
    expect(petArtifactIcon("video")).toBe("film");
    expect(petArtifactIcon("audio")).toBe("volume");
    expect(petArtifactIcon("html")).toBe("globe");
    expect(petArtifactIcon("code")).toBe("code");
  });

  it("maps raw provider/runtime errors to calm, actionable failure views", () => {
    const extracted = extractRawErrorFromNotice("Turn ended without a public reply (401 Unauthorized).");
    expect(extracted).toEqual({ isMissingReply: true, rawError: "401 Unauthorized" });

    const authView = buildPetFailureView({ errorText: "401 Unauthorized: invalid_api_key" });
    expect(authView.code).toBe("provider_auth");
    expect(authView.canOpenProviders).toBe(true);
    expect(authView.canRetry).toBe(true);

    const unknownView = buildPetFailureView({ status: "unknown", errorText: "Host restarted" });
    expect(unknownView.canCheck).toBe(true);
    expect(unknownView.canRetry).toBe(true);
  });

  it("finds in-conversation search matches across text, artifacts, and refs", () => {
    const messages = [
      {
        messageId: "m1",
        seq: 1,
        petId: "pet_1",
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
        petId: "pet_1",
        hostId: "host_1",
        role: "pet" as const,
        text: formatQuotedMessage(
          { messageId: "m1", author: "You", excerpt: "Please check the release checklist" },
          "All green — attached the final summary PDF.",
        ),
        createdAt: 1_733_256_060_000,
        artifacts: [
          {
            artifactId: "a1",
            petId: "pet_1",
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

    expect(findPetMessageMatches(messages, "")).toEqual([]);
    expect(findPetMessageMatches(messages, "release-notes.md")).toEqual(["m1"]);
    expect(findPetMessageMatches(messages, "q4-release-summary")).toEqual(["m2"]);
    expect(findPetMessageMatches(messages, "release")).toEqual(["m1", "m2"]);
  });

  afterEach(() => {
    cleanup();
  });

  it("derives soft luminous user bubble tones with AAA ink contrast across all Pet species colorways and defers neutral coats to the active theme", () => {
    const alabaster = resolvePetPalette({ speciesId: "ramulus", colorwayId: "alabaster", customCoatColor: null });
    expect(resolvePetBubbleTone(alabaster)).toBeNull();

    const obsidian = resolvePetPalette({ speciesId: "ramulus", colorwayId: "obsidian", customCoatColor: null });
    expect(resolvePetBubbleTone(obsidian)).toBeNull();

    const shiba = resolvePetPalette({ speciesId: "shiba", colorwayId: "red", customCoatColor: null });
    const shibaTone = resolvePetBubbleTone(shiba);
    expect(shibaTone).not.toBeNull();
    if (shibaTone) {
      // Light bubble stays genuinely soft and luminous (never muddy dark brown) with crisp harmonized dark ink.
      expect(hexLuminance(shibaTone.light.bg)).toBeGreaterThanOrEqual(0.75);
      expect(contrastRatio(shibaTone.light.bg, shibaTone.light.ink)).toBeGreaterThanOrEqual(8.5);
      expect(contrastRatio(shibaTone.dark.bg, shibaTone.dark.ink)).toBeGreaterThanOrEqual(8.0);
    }

    for (const species of PET_SPECIES) {
      for (const cw of species.colorways) {
        const tone = resolvePetBubbleTone(cw.palette);
        if (!tone) continue;
        expect(hexLuminance(tone.light.bg)).toBeGreaterThanOrEqual(0.72);
        expect(contrastRatio(tone.light.bg, tone.light.ink)).toBeGreaterThanOrEqual(8.5);
        expect(contrastRatio(tone.dark.bg, tone.dark.ink)).toBeGreaterThanOrEqual(8.0);
      }
    }

    // Extreme user custom coat colors stay soft, editorial, and WCAG-AAA legible in both appearances
    for (const customCoatColor of ["#fff280", "#00ff88", "#ff5c77", "#1e3a8a"]) {
      const customPal = resolvePetPalette({ speciesId: "cat", colorwayId: "ginger", customCoatColor });
      const tone = resolvePetBubbleTone(customPal);
      expect(tone).not.toBeNull();
      if (tone) {
        expect(hexLuminance(tone.light.bg)).toBeGreaterThanOrEqual(0.72);
        expect(contrastRatio(tone.light.bg, tone.light.ink)).toBeGreaterThanOrEqual(8.5);
        expect(contrastRatio(tone.dark.bg, tone.dark.ink)).toBeGreaterThanOrEqual(8.0);
      }
    }
  });

  it("keeps Pet talk stage free of starter cards, defaults Pet composers to capsule form, and seats narrow message actions in-flow", () => {
    const petStreamTsx = readFileSync(resolve(import.meta.dirname, "PetStream.tsx"), "utf8");
    const petStreamCss = readFileSync(resolve(import.meta.dirname, "pet-stream.css"), "utf8");
    const petComposerTsx = readFileSync(resolve(import.meta.dirname, "PetComposer.tsx"), "utf8");
    const petCapsuleMotionTs = readFileSync(resolve(import.meta.dirname, "pet-capsule-motion.ts"), "utf8");

    // 1. Starter prompt cards removed from empty Pet talk sanctuary
    expect(petStreamTsx).not.toContain("pet-starter-grid");
    expect(petStreamCss).not.toContain(".pet-starter-grid");

    expect(petStreamCss).toMatch(/\.dock\.pet-composer-dock\s*>\s*\.dock-in\s*\{[^}]*align-items:\s*stretch;/);

    // 3. Pet composer always defaults to capsule form across Desktop, Tablet, and Mobile (pure-GPU FLIP bloom/fold)
    expect(petComposerTsx).toContain('data-pet-capsule={petCapsuleEnabled ? "true" : undefined}');
    expect(petComposerTsx).toContain("alwaysCompact: true");
    expect(petStreamCss).toContain('.composer.pet-composer[data-pet-capsule="true"]:not([data-pet-expanded="true"])');
    expect(petStreamCss).toContain("border-radius: var(--radius-pill);");
    expect(petStreamCss).toContain("--pet-col-width: var(--reading-width, 780px);");
    expect(petStreamCss).toContain('.pet-talk-stage[data-empty="true"]');
    expect(petCapsuleMotionTs).toContain("translate3d(");
    expect(petCapsuleMotionTs).not.toContain("borderRadius:");

    // 4. Narrow-pane message actions stay borderless and in-flow (never position: absolute floating pill over next content)
    expect(petStreamCss).not.toMatch(/\.pet-msg-side-tools,\s*\.pet-msg-side-meta\s*\{[^}]*position:\s*absolute;/);
    expect(petStreamCss).toContain("@container pane (max-width: 540px)");
  });
});
