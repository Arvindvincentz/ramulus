import { Command, CompanionRoutes, DEFAULT_COMPUTER_SETTINGS, HostAccessRoutes, Routes } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import type { CommandStore } from "../ports.ts";
import { AgentAccessService } from "./access.ts";

const companionId = "companion-one";
const review = { companionId, turnId: "review", role: "main", memoryReview: true } as const;
const commandId = "command-1";
const relPath = "memory/notes.md";
const write = {
  type: "companion.memory.write",
  commandId,
  companionId,
  relPath,
  content: "Notes",
  tier: "warm",
  mode: "replace",
} as const;
const archive = { type: "companion.memory.archive", commandId, companionId, relPath } as const;
const silence = { type: "companion.turn.silence", commandId, companionId, opId: "silence-1", reason: "done" } as const;
const schedule = { type: "schedule.run", commandId, scheduleId: "schedule-1", revision: 1 } as const;
const forbidden = { status: 403, code: "companion_scope_forbidden" };

function createAccess() {
  return new AgentAccessService({
    repo: { computerSettings: () => DEFAULT_COMPUTER_SETTINGS, peerHosts: () => [] } as unknown as CommandStore,
    hostId: "test",
    hostName: "Test",
    hostOrigin: () => "http://localhost",
  });
}

describe("Companion memory review access", () => {
  it("allows only scoped memory updates and silence, including across command domains", () => {
    const access = createAccess();
    const { principal } = access.issueCompanionToken(review);
    expect(access.isCompanionMemoryReview(review.turnId)).toBe(true);
    expect(principal).not.toHaveProperty("memoryReview");
    for (const cmd of [write, archive, silence]) {
      expect(access.checkCompanionCommand(principal, cmd)).toBeNull();
      expect(access.checkCompanionCommand(principal, { ...cmd, companionId: "other" })).toMatchObject(forbidden);
    }
    for (const cmd of [
      { ...silence, turnId: "other" },
      { type: "companion.memory.delete", commandId, companionId, relPath },
      { type: "companion.memory.pin", commandId, companionId, relPath, pinned: true },
      { type: "companion.publish", commandId, companionId, intent: "answer", text: "Hello", opId: "publish-1" },
      { type: "spec.create", commandId, title: "Draft" },
      schedule,
    ]) {
      expect(access.checkCompanionCommand(principal, Command.parse(cmd)), cmd.type).toMatchObject(forbidden);
    }
  });

  it.each([{ readOnly: true }, { untrustedSource: true }, { grantCap: "readonly_triage" as const }])(
    "preserves read-only restrictions for %o",
    (restriction) => {
      const access = createAccess();
      const { principal } = access.issueCompanionToken({ ...review, ...restriction });
      expect(access.checkCompanionCommand(principal, write)).toMatchObject(forbidden);
      expect(access.checkCompanionCommand(principal, archive)).toMatchObject(forbidden);
      expect(access.checkCompanionCommand(principal, silence)).toBeNull();
    },
  );

  it("never grants Main privileges to a worker or keeps review access after revocation", () => {
    const access = createAccess();
    const { principal } = access.issueCompanionToken({ ...review, role: "worker", workerId: "worker-1" });
    expect(access.allowsCompanionRoute(principal, "GET", CompanionRoutes.companionMemory(companionId))).toBe(false);
    for (const cmd of [write, archive, silence]) {
      expect(access.checkCompanionCommand(principal, cmd)).toMatchObject(forbidden);
    }
    access.revokeCompanionTurn(review.turnId);
    expect(access.isCompanionMemoryReview(review.turnId)).toBe(false);
    expect(access.allowsCompanionRoute(principal, "POST", Routes.commands)).toBe(false);
  });

  it("keeps CLI reads and command receipts scoped to the current Companion", () => {
    const access = createAccess();
    const { principal } = access.issueCompanionToken(review);
    const allows = (method: string, path: string) => access.allowsCompanionRoute(principal, method, path);
    expect(allows("POST", Routes.commands)).toBe(true);
    expect(allows("GET", Routes.commands)).toBe(false);
    for (const path of [
      Routes.context,
      HostAccessRoutes.receipt(commandId),
      CompanionRoutes.companionTurnContext(companionId),
      CompanionRoutes.companionMemory(companionId),
      CompanionRoutes.companionMemoryFile(companionId),
      CompanionRoutes.companionMemoryRuns(companionId),
    ]) {
      expect(allows("GET", path), path).toBe(true);
      expect(allows("POST", path), path).toBe(false);
    }
    for (const path of [
      `${HostAccessRoutes.receipt(commandId)}/extra`,
      CompanionRoutes.companions,
      CompanionRoutes.companionTurnContext("other"),
      CompanionRoutes.companionMemoryFile("other"),
      `${CompanionRoutes.companionMemory(companionId)}/extra`,
      CompanionRoutes.companionMessages(companionId),
      CompanionRoutes.companionFiles(companionId),
      Routes.snapshot,
      Routes.events,
      "/api/workspaces/workspace-1/files",
      "/api/browser/sessions",
      "/api/computer/sessions",
    ]) {
      expect(allows("GET", path), path).toBe(false);
    }
    expect(allows("DELETE", CompanionRoutes.companionMemoryFile(companionId))).toBe(false);
    expect(allows("POST", "/api/browser/sessions")).toBe(false);
  });

  it("keeps unrelated workspace and runtime details out of CLI context", () => {
    const access = createAccess();
    const { principal } = access.issueCompanionToken(review);
    const context = access.buildActorContext({
      kind: "companion_turn",
      authorityId: "test",
      companionPrincipal: principal,
      hostVersion: "test",
      dataEpoch: "test",
      instanceId: "test",
    });
    expect(context.actor).toMatchObject({ companionId, turnId: review.turnId });
    expect(context.scope).toMatchObject({ allowedProjectIds: [], allowedWorkspaceIds: [], computerScope: null });
    expect(context.runtimeSurfaces).toEqual({ terminals: [], browsers: [], computers: [] });
  });

  it("rebinds the same warm token in both directions and rejects stale requests", () => {
    const access = createAccess();
    const chat = { companionId, turnId: "chat", role: "main" } as const;
    const { token, principal } = access.issueCompanionToken(chat);
    const header = `Ramulus-Agent ${token}`;
    expect(access.checkCompanionCommand(principal, schedule)).toBeNull();
    const restricted = access.rebindCompanionTurn(chat.turnId, review);
    expect(restricted).toBeTruthy();
    if (!restricted) return;
    expect(access.verifyCompanionHeader(header)).toBe(restricted);
    expect(access.isCompanionMemoryReview(review.turnId)).toBe(true);
    expect(access.checkCompanionCommand(restricted, schedule)).toMatchObject(forbidden);
    expect(access.allowsCompanionRoute(restricted, "GET", Routes.snapshot)).toBe(false);
    const next = access.rebindCompanionTurn(review.turnId, { ...chat, turnId: "next" });
    expect(next).toBeTruthy();
    if (!next) return;
    expect(access.verifyCompanionHeader(header)).toBe(next);
    expect(access.isCompanionMemoryReview(review.turnId)).toBe(false);
    expect(access.isCompanionMemoryReview(next.turnId)).toBe(false);
    expect(access.checkCompanionCommand(restricted, schedule)).toMatchObject(forbidden);
    expect(access.allowsCompanionRoute(restricted, "GET", Routes.snapshot)).toBe(false);
    expect(access.checkCompanionCommand(next, schedule)).toBeNull();
    expect(access.allowsCompanionRoute(next, "GET", Routes.snapshot)).toBe(true);
  });
});
