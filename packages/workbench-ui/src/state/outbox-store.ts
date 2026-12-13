// Durable local offline outbox queue persisted under `ramulus.outbox.v1` in localStorage.
// Holds idempotent `agent.send` messages queued while a Host connection is offline, preserving
// each item's original `commandId` so reconnect flush is safe against duplicate sends.
import { newCommandId } from "@ramulus/client";
import type { AttachmentRef, CommandInput, Mention } from "@ramulus/core";
import { createStore, useStore } from "zustand";

export const OUTBOX_STORAGE_KEY = "ramulus.outbox.v1";

let activeOutboxStorageKey: string | null = OUTBOX_STORAGE_KEY;

/** Scopes offline outbox persistence per Workbench environment (null = memory-only for fixtures/tests). */
export function setOutboxStorageKey(key: string | null): void {
  if (activeOutboxStorageKey === key) return;
  activeOutboxStorageKey = key;
  outboxStore.setState({ byAgent: readStorage(), answersByAgent: readAnswersStorage() });
}

type OutboxMessageStatus = "queued" | "sending" | "failed";

export interface OutboxAnswer {
  /** Idempotent commandId passed to `agent.answer`. */
  id: string;
  agentId: string;
  requestId: string;
  answer: CommandInput<"agent.answer">["answer"];
  /** Human-readable choice/decision label for optimistic queued UI pills. */
  summaryLabel: string;
  queuedAt: number;
  status: OutboxMessageStatus;
  error?: string | null | undefined;
}

interface EnqueueOutboxAnswerInput {
  id?: string | undefined;
  agentId: string;
  requestId: string;
  answer: CommandInput<"agent.answer">["answer"];
  summaryLabel: string;
  queuedAt?: number | undefined;
}

export interface OutboxPendingBlob {
  blobKey: string;
  workspaceId: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  sha256?: string | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  lqip?: string | null | undefined;
}

export interface OutboxMessage {
  /** A previous attempt may already have a durable receipt under the original payload. */
  checkReceipt?: boolean;
  /** Idempotent commandId passed to `agent.send`. */
  id: string;
  agentId: string;
  text: string;
  mentions: Mention[];
  attachments?: AttachmentRef[] | undefined;
  /** Offline-captured attachment blobs persisted in `draftBlobStore` (IDB) for deferred upload on reconnect. */
  pendingBlobs?: OutboxPendingBlob[] | undefined;
  mode?: "queue" | "steer" | undefined;
  queuedAt: number;
  status: OutboxMessageStatus;
  error?: string | null | undefined;
}

interface EnqueueOutboxInput {
  id?: string | undefined;
  agentId: string;
  text: string;
  mentions: Mention[];
  attachments?: AttachmentRef[] | undefined;
  pendingBlobs?: OutboxPendingBlob[] | undefined;
  mode?: "queue" | "steer" | undefined;
  queuedAt?: number | undefined;
}

interface OutboxStoreState {
  byAgent: Record<string, OutboxMessage[]>;
  answersByAgent: Record<string, OutboxAnswer[]>;
  enqueue(input: EnqueueOutboxInput): OutboxMessage;
  markSending(agentId: string, id: string): void;
  markQueued(agentId: string, id: string): void;
  markFailed(agentId: string, id: string, error: string): void;
  remove(agentId: string, id: string): void;
  listForAgent(agentId: string): OutboxMessage[];
  enqueueAnswer(input: EnqueueOutboxAnswerInput): OutboxAnswer;
  markAnswerSending(agentId: string, id: string): void;
  markAnswerQueued(agentId: string, id: string): void;
  markAnswerFailed(agentId: string, id: string, error: string): void;
  removeAnswer(agentId: string, id: string): void;
  removeAnswerByRequest(agentId: string, requestId: string): void;
  listAnswersForAgent(agentId: string): OutboxAnswer[];
  reloadFromStorage(): void;
  clearAll(): void;
}

const EMPTY_OUTBOX: OutboxMessage[] = [];
const EMPTY_ANSWERS: OutboxAnswer[] = [];
const MAX_OUTBOX_PER_AGENT = 50;
const MAX_ANSWERS_PER_AGENT = 12;

function isValidMention(raw: unknown): raw is Mention {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as Mention).kind === "string" &&
    typeof (raw as Mention).ref === "string" &&
    typeof (raw as Mention).label === "string"
  );
}

function isValidPendingBlob(raw: unknown): raw is OutboxPendingBlob {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return (
    typeof o.blobKey === "string" &&
    o.blobKey.length > 0 &&
    typeof o.workspaceId === "string" &&
    o.workspaceId.length > 0 &&
    (o.kind === "image" || o.kind === "file") &&
    typeof o.name === "string" &&
    o.name.length > 0 &&
    typeof o.mime === "string" &&
    o.mime.length > 0
  );
}

function sanitizeStoredItems(raw: unknown): Record<string, OutboxMessage[]> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, OutboxMessage[]> = {};
  const entries = Array.isArray(raw)
    ? (raw as unknown[]).reduce<Record<string, unknown[]>>((acc, item) => {
        if (item && typeof item === "object" && typeof (item as { agentId?: unknown }).agentId === "string") {
          const aid = (item as { agentId: string }).agentId;
          acc[aid] ??= [];
          acc[aid].push(item);
        }
        return acc;
      }, {})
    : (raw as Record<string, unknown>);

  for (const [agentId, list] of Object.entries(entries)) {
    if (!agentId || !Array.isArray(list)) continue;
    const clean: OutboxMessage[] = [];
    const seenIds = new Set<string>();
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      const obj = row as Record<string, unknown>;
      const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
      const text = typeof obj.text === "string" ? obj.text : "";
      const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AttachmentRef[]) : undefined;
      const pendingBlobs = Array.isArray(obj.pendingBlobs) ? obj.pendingBlobs.filter(isValidPendingBlob) : undefined;
      if (!id || seenIds.has(id)) continue;
      if (!text.trim() && !(attachments && attachments.length > 0) && !(pendingBlobs && pendingBlobs.length > 0))
        continue;
      seenIds.add(id);
      const mentions = Array.isArray(obj.mentions) ? obj.mentions.filter(isValidMention) : [];
      const queuedAt = typeof obj.queuedAt === "number" && Number.isFinite(obj.queuedAt) ? obj.queuedAt : Date.now();
      const rawStatus = obj.status;
      // Recover any message interrupted mid-send across a page reload back to `queued` with its original idempotent commandId.
      const status: OutboxMessageStatus = rawStatus === "failed" ? "failed" : "queued";
      const error = status === "failed" && typeof obj.error === "string" ? obj.error : null;
      const mode = obj.mode === "steer" || obj.mode === "queue" ? obj.mode : undefined;
      clean.push({
        ...(rawStatus === "sending" || obj.checkReceipt === true || "syncedDraftRevision" in obj
          ? { checkReceipt: true }
          : {}),
        id,
        agentId,
        text,
        mentions,
        ...(attachments?.length ? { attachments } : {}),
        ...(pendingBlobs?.length ? { pendingBlobs } : {}),
        ...(mode ? { mode } : {}),
        queuedAt,
        status,
        error,
      });
    }
    if (clean.length > 0) {
      out[agentId] = clean.slice(-MAX_OUTBOX_PER_AGENT);
    }
  }
  return out;
}

function readStorage(): Record<string, OutboxMessage[]> {
  try {
    if (!activeOutboxStorageKey || typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(activeOutboxStorageKey);
    if (!raw) return {};
    return sanitizeStoredItems(JSON.parse(raw));
  } catch {
    return {};
  }
}

function writeStorage(byAgent: Record<string, OutboxMessage[]>): void {
  try {
    if (!activeOutboxStorageKey || typeof localStorage === "undefined") return;
    if (Object.keys(byAgent).length === 0) {
      localStorage.removeItem(activeOutboxStorageKey);
    } else {
      localStorage.setItem(activeOutboxStorageKey, JSON.stringify(byAgent));
    }
  } catch {
    // Ignore storage quota / private browsing errors cleanly.
  }
}

function updateAgentList(
  byAgent: Record<string, OutboxMessage[]>,
  agentId: string,
  updater: (list: OutboxMessage[]) => OutboxMessage[],
): Record<string, OutboxMessage[]> {
  const cur = byAgent[agentId] ?? EMPTY_OUTBOX;
  const next = updater(cur);
  if (next === cur) return byAgent;
  const copy = { ...byAgent };
  if (next.length === 0) delete copy[agentId];
  else copy[agentId] = next;
  writeStorage(copy);
  return copy;
}

function answersStorageKey(): string | null {
  return activeOutboxStorageKey ? `${activeOutboxStorageKey}.answers` : null;
}

function isValidAnswerPayload(raw: unknown): raw is CommandInput<"agent.answer">["answer"] {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  if (o.kind === "permission") return typeof o.optionId === "string" && o.optionId.length > 0;
  if (o.kind === "question") return typeof o.answers === "object" && o.answers !== null && !Array.isArray(o.answers);
  return false;
}

function sanitizeStoredAnswers(raw: unknown): Record<string, OutboxAnswer[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, OutboxAnswer[]> = {};
  for (const [agentId, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!agentId || !Array.isArray(list)) continue;
    const clean: OutboxAnswer[] = [];
    const seenRequests = new Set<string>();
    for (const row of list) {
      if (!row || typeof row !== "object") continue;
      const obj = row as Record<string, unknown>;
      const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : null;
      const requestId = typeof obj.requestId === "string" && obj.requestId.trim() ? obj.requestId.trim() : null;
      if (!id || !requestId || seenRequests.has(requestId) || !isValidAnswerPayload(obj.answer)) continue;
      seenRequests.add(requestId);
      const summaryLabel = typeof obj.summaryLabel === "string" ? obj.summaryLabel : "";
      const queuedAt = typeof obj.queuedAt === "number" && Number.isFinite(obj.queuedAt) ? obj.queuedAt : Date.now();
      const status: OutboxMessageStatus = obj.status === "failed" ? "failed" : "queued";
      const error = status === "failed" && typeof obj.error === "string" ? obj.error : null;
      clean.push({ id, agentId, requestId, answer: obj.answer, summaryLabel, queuedAt, status, error });
    }
    if (clean.length > 0) out[agentId] = clean.slice(-MAX_ANSWERS_PER_AGENT);
  }
  return out;
}

function readAnswersStorage(): Record<string, OutboxAnswer[]> {
  try {
    const key = answersStorageKey();
    if (!key || typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    return sanitizeStoredAnswers(JSON.parse(raw));
  } catch {
    return {};
  }
}

function writeAnswersStorage(answersByAgent: Record<string, OutboxAnswer[]>): void {
  try {
    const key = answersStorageKey();
    if (!key || typeof localStorage === "undefined") return;
    if (Object.keys(answersByAgent).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(answersByAgent));
    }
  } catch {
    // Ignore storage quota / private browsing errors cleanly.
  }
}

function updateAgentAnswers(
  answersByAgent: Record<string, OutboxAnswer[]>,
  agentId: string,
  updater: (list: OutboxAnswer[]) => OutboxAnswer[],
): Record<string, OutboxAnswer[]> {
  const cur = answersByAgent[agentId] ?? EMPTY_ANSWERS;
  const next = updater(cur);
  if (next === cur) return answersByAgent;
  const copy = { ...answersByAgent };
  if (next.length === 0) delete copy[agentId];
  else copy[agentId] = next;
  writeAnswersStorage(copy);
  return copy;
}

export const outboxStore = createStore<OutboxStoreState>((set, get) => ({
  byAgent: readStorage(),
  answersByAgent: readAnswersStorage(),

  enqueue(input) {
    const item: OutboxMessage = {
      id: input.id?.trim() || newCommandId(),
      agentId: input.agentId,
      text: input.text,
      mentions: [...input.mentions],
      ...(input.attachments?.length ? { attachments: [...input.attachments] } : {}),
      ...(input.pendingBlobs?.length ? { pendingBlobs: [...input.pendingBlobs] } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      queuedAt: input.queuedAt ?? Date.now(),
      status: "queued",
      error: null,
    };
    set((s) => ({
      byAgent: updateAgentList(s.byAgent, input.agentId, (list) => {
        if (list.some((existing) => existing.id === item.id)) return list;
        return [...list, item].slice(-MAX_OUTBOX_PER_AGENT);
      }),
    }));
    return item;
  },

  markSending(agentId, id) {
    set((s) => ({
      byAgent: updateAgentList(s.byAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "sending" && !item.error) return item;
          changed = true;
          return { ...item, checkReceipt: true, status: "sending" as const, error: null };
        });
        return changed ? next : list;
      }),
    }));
  },

  markQueued(agentId, id) {
    set((s) => ({
      byAgent: updateAgentList(s.byAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "queued" && !item.error) return item;
          changed = true;
          return { ...item, status: "queued" as const, error: null };
        });
        return changed ? next : list;
      }),
    }));
  },

  markFailed(agentId, id, error) {
    set((s) => ({
      byAgent: updateAgentList(s.byAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "failed" && item.error === error) return item;
          changed = true;
          return { ...item, status: "failed" as const, error };
        });
        return changed ? next : list;
      }),
    }));
  },

  remove(agentId, id) {
    set((s) => ({
      byAgent: updateAgentList(s.byAgent, agentId, (list) => {
        const next = list.filter((item) => item.id !== id);
        return next.length === list.length ? list : next;
      }),
    }));
  },

  listForAgent(agentId) {
    return get().byAgent[agentId] ?? EMPTY_OUTBOX;
  },

  enqueueAnswer(input) {
    const item: OutboxAnswer = {
      id: input.id?.trim() || newCommandId(),
      agentId: input.agentId,
      requestId: input.requestId,
      answer: input.answer,
      summaryLabel: input.summaryLabel,
      queuedAt: input.queuedAt ?? Date.now(),
      status: "queued",
      error: null,
    };
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, input.agentId, (list) => {
        const filtered = list.filter((existing) => existing.requestId !== item.requestId && existing.id !== item.id);
        return [...filtered, item].slice(-MAX_ANSWERS_PER_AGENT);
      }),
    }));
    return item;
  },

  markAnswerSending(agentId, id) {
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "sending" && !item.error) return item;
          changed = true;
          return { ...item, status: "sending" as const, error: null };
        });
        return changed ? next : list;
      }),
    }));
  },

  markAnswerQueued(agentId, id) {
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "queued" && !item.error) return item;
          changed = true;
          return { ...item, status: "queued" as const, error: null };
        });
        return changed ? next : list;
      }),
    }));
  },

  markAnswerFailed(agentId, id, error) {
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, agentId, (list) => {
        let changed = false;
        const next = list.map((item) => {
          if (item.id !== id) return item;
          if (item.status === "failed" && item.error === error) return item;
          changed = true;
          return { ...item, status: "failed" as const, error };
        });
        return changed ? next : list;
      }),
    }));
  },

  removeAnswer(agentId, id) {
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, agentId, (list) => {
        const next = list.filter((item) => item.id !== id);
        return next.length === list.length ? list : next;
      }),
    }));
  },

  removeAnswerByRequest(agentId, requestId) {
    set((s) => ({
      answersByAgent: updateAgentAnswers(s.answersByAgent, agentId, (list) => {
        const next = list.filter((item) => item.requestId !== requestId);
        return next.length === list.length ? list : next;
      }),
    }));
  },

  listAnswersForAgent(agentId) {
    return get().answersByAgent[agentId] ?? EMPTY_ANSWERS;
  },

  reloadFromStorage() {
    set({ byAgent: readStorage(), answersByAgent: readAnswersStorage() });
  },

  clearAll() {
    writeStorage({});
    writeAnswersStorage({});
    set({ byAgent: {}, answersByAgent: {} });
  },
}));

export function useOutboxForAgent(agentId: string | undefined): OutboxMessage[] {
  return useStore(outboxStore, (s) => (agentId ? (s.byAgent[agentId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX));
}

export function useOutboxAnswersForAgent(agentId: string | undefined): OutboxAnswer[] {
  return useStore(outboxStore, (s) => (agentId ? (s.answersByAgent[agentId] ?? EMPTY_ANSWERS) : EMPTY_ANSWERS));
}

export function useAllOutboxAnswers(): Record<string, OutboxAnswer[]> {
  return useStore(outboxStore, (s) => s.answersByAgent);
}
