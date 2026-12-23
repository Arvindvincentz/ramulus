import type { ItemOf } from "@ramulus/core";
import type { AgentRuntimeStore } from "../ports.ts";

type Card = ItemOf<"subagent">;
interface RepairStore
  extends Pick<AgentRuntimeStore, "agent" | "items" | "write" | "saveAgent" | "saveItem" | "deleteItem"> {
  legacyCodexSubagentCards(): Card[];
  hasCodexSpawn(agentId: string, turnId: string, callId: string, order: number): boolean;
  firstAgentMessagePair(agentId: string): { userText: string | null };
}

const controlTitles = new Set([
  "wait",
  "waitAgent",
  "spawnAgent",
  "resumeAgent",
  "sendInput",
  "sendMessage",
  "followupTask",
  "listAgents",
  "interruptAgent",
  "closeAgent",
]);

/**
 * Older Codex sessions projected a call ID before the thread ID arrived. Keep the
 * thread and its transcript intact. Archive only an untouched, brief-only stub
 * and retire its redundant parent card in the same transaction.
 */
export function repairCodexSubagents(repo: RepairStore) {
  const turns = new Map<string, Card[]>();
  for (const card of repo.legacyCodexSubagentCards()) {
    if (!card.turnId) continue;
    const turn = turns.get(card.turnId);
    if (turn) turn.push(card);
    else turns.set(card.turnId, [card]);
  }
  if (!turns.size) return;
  repo.write(() => {
    for (const [turnId, cards] of turns) {
      const stubs = cards.filter((c) => c.subagentId === c.parentToolCallId);
      const threads = cards.filter((c) => c.subagentId !== c.parentToolCallId);
      for (const stub of stubs) {
        if (!stub.childAgentId || stub.status !== "completed" || stub.summary) continue;
        const placeholder = repo.agent(stub.childAgentId);
        if (
          !placeholder ||
          placeholder.executor !== "codex" ||
          placeholder.archived ||
          placeholder.pinned ||
          placeholder.titleSource === "user" ||
          placeholder.state !== "done" ||
          placeholder.parentId !== stub.agentId ||
          placeholder.nativeSubagent?.nativeId !== stub.subagentId ||
          placeholder.nativeSubagent.parentToolCallId !== stub.subagentId
        )
          continue;

        const items = repo.items(placeholder.id);
        const brief = items[0];
        if (
          items.length !== 1 ||
          brief?.kind !== "user_message" ||
          !brief.text.trim() ||
          brief.attachments?.length ||
          brief.mentions.length
        )
          continue;

        // A follow-up could overwrite the spawn link. In that case require the old
        // stub → spawn tool → thread order, a unique brief and a control title.
        const linked = threads.filter((c) => c.parentToolCallId === stub.subagentId);
        const matches = linked.length
          ? linked
          : threads.filter(
              (c) =>
                c.order === stub.order + 2 &&
                controlTitles.has(c.title) &&
                stubs.every((other) => other === stub || other.title !== stub.title) &&
                !stubs.some((other) => other.subagentId === c.parentToolCallId),
            );
        const card = matches[0];
        if (matches.length !== 1 || !card?.childAgentId || card.agentId !== stub.agentId) continue;
        if (!linked.length && !repo.hasCodexSpawn(stub.agentId, turnId, stub.subagentId, stub.order + 1)) continue;
        const child = repo.agent(card.childAgentId);
        if (
          !child ||
          child.archived ||
          child.executor !== "codex" ||
          child.parentId !== stub.agentId ||
          child.nativeSubagent?.nativeId !== card.subagentId ||
          child.nativeSubagent.ownerAgentId !== placeholder.nativeSubagent.ownerAgentId ||
          repo.firstAgentMessagePair(child.id).userText !== brief.text
        )
          continue;

        const title = child.titleSource !== "user" && controlTitles.has(child.title) ? stub.title : child.title;
        const parentToolCallId = stub.subagentId;
        repo.saveAgent({ ...child, title, nativeSubagent: { ...child.nativeSubagent, parentToolCallId } });
        repo.saveItem({ ...card, title, parentToolCallId });
        repo.saveAgent({ ...placeholder, archived: true, archivedAt: Date.now() });
        if (!repo.deleteItem(stub.agentId, stub.id)) throw new Error("Missing Codex placeholder card");
      }
    }
  });
}
