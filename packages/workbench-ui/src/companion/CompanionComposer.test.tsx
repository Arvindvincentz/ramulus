import type { ExecutorInfo, LibraryEntry } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import type { T } from "../i18n.tsx";
import { buildLocalFallbackCommands } from "../workbench/use-slash-commands.ts";
import { resolveCompanionAttachmentCapabilityWarning } from "./CompanionComposer.tsx";

const fakeT: T = ((key: string, params?: Record<string, string | number>) =>
  params?.exec ? `${key}:${params.exec}` : key) as unknown as T;

const baseExec: ExecutorInfo = {
  id: "peer-1~pi",
  name: "Pi",
  kind: "external",
  protocol: "RPC",
  readiness: {
    status: "ready",
    version: "1.10.0",
    binary: "/usr/local/bin/pi",
    message: null,
    loginCommand: null,
    models: [],
  },
  capabilities: {
    permissionRequests: true,
    permissionModes: ["ask", "auto", "full"],
    questions: true,
    plans: true,
    cancel: true,
    steer: true,
    resume: true,
    fork: true,
    modelCatalog: true,
    imageInput: true,
    fileAttachment: true,
    attachments: { images: true, files: false },
  },
};

function makeLibrarySkill(name: string, executor: string, workspaceId: string): LibraryEntry {
  return {
    id: `lib-${name}`,
    revision: 1,
    disabled: false,
    createdAt: 1,
    updatedAt: 1,
    targets: [{ executor, workspaceId }],
    resource: {
      kind: "skill",
      name,
      description: `Skill ${name}`,
      text: `# ${name}`,
    },
  };
}

describe("CompanionComposer attachment capability gate & host-scoped slash command fallback", () => {
  it("allows file attachments when fileAttachment is true even if legacy attachments.files is false", () => {
    const caps = {
      imageInput: true,
      fileAttachment: true,
      attachments: { images: true, files: false },
    };
    expect(resolveCompanionAttachmentCapabilityWarning(caps, "Codex", [{ kind: "file" }], fakeT)).toBeNull();
    expect(
      resolveCompanionAttachmentCapabilityWarning(caps, "Codex", [{ kind: "image" }, { kind: "file" }], fakeT),
    ).toBeNull();
  });

  it("warns when fileAttachment is explicitly false or omitted with legacy attachments.files === false", () => {
    expect(
      resolveCompanionAttachmentCapabilityWarning(
        { imageInput: true, fileAttachment: false, attachments: { images: true, files: true } },
        "NoFiles",
        [{ kind: "file" }],
        fakeT,
      ),
    ).toBe("companion.composer.unsupportedFiles:NoFiles");

    expect(
      resolveCompanionAttachmentCapabilityWarning(
        { attachments: { images: true, files: false } },
        "LegacyExec",
        [{ kind: "file" }],
        fakeT,
      ),
    ).toBe("companion.composer.unsupportedFiles:LegacyExec");

    expect(
      resolveCompanionAttachmentCapabilityWarning(
        { imageInput: false, fileAttachment: false },
        "TextOnly",
        [{ kind: "image" }, { kind: "file" }],
        fakeT,
      ),
    ).toBe("companion.composer.unsupportedBoth:TextOnly");
  });

  it("unscopes host-prefixed executorId for structured library skills and Pi /skill: invokeText", () => {
    const wsId = "peer-1~ws-1";
    const library: LibraryEntry[] = [
      makeLibrarySkill("deploy-check", "codex", wsId),
      makeLibrarySkill("cua-driver", "pi", wsId),
      makeLibrarySkill("code-audit", "claude", wsId),
    ];

    const codexCmds = buildLocalFallbackCommands(
      wsId,
      "peer-1~codex",
      { ...baseExec, id: "peer-1~codex" },
      library,
      fakeT,
    );
    const codexSkill = codexCmds.find((c) => c.source === "library_skill" && c.name === "deploy-check");
    expect(codexSkill).toMatchObject({
      execution: "structured_skill",
    });
    expect(codexSkill?.invokeText).toBeUndefined();

    const piCmds = buildLocalFallbackCommands(wsId, "peer-1~pi", baseExec, library, fakeT);
    const piSkill = piCmds.find((c) => c.source === "library_skill" && c.name === "cua-driver");
    expect(piSkill).toMatchObject({
      execution: "structured_skill",
      invokeText: "/skill:cua-driver",
    });

    const claudeCmds = buildLocalFallbackCommands(
      wsId,
      "peer-1~claude",
      { ...baseExec, id: "peer-1~claude" },
      library,
      fakeT,
    );
    const claudeSkill = claudeCmds.find((c) => c.source === "library_skill" && c.name === "code-audit");
    expect(claudeSkill).toMatchObject({
      execution: "prompt",
    });
    expect(claudeSkill?.invokeText).toBeUndefined();
  });
});
