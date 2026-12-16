import type { Agent, ItemOf, RequestAnswer } from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { AgentRuntimeStore } from "../ports.ts";

type Question = ItemOf<"question">;

/** Validate before consuming a native request. An empty map preserves legacy and optional form semantics. */
export function resolveQuestion(item: Question, answer: RequestAnswer): Question {
  if (answer.kind !== "question") throw new CommandError("invalid", "Answer type mismatch");
  if (answer.answers === null) {
    if (!item.skipPolicy) throw new CommandError("invalid", "This prompt cannot be skipped");
    return { ...item, status: "cancelled", skipped: true, answers: null };
  }
  const ids = Object.keys(answer.answers);
  const offered = new Set(item.questions.map((question) => question.id));
  if (ids.some((id) => !offered.has(id))) throw new CommandError("invalid", "Unknown question ID");
  const stored = { ...answer.answers };
  let skipped = 0;
  for (const question of item.questions) {
    const provided = Object.hasOwn(answer.answers, question.id);
    const values = provided ? (answer.answers[question.id] ?? []) : [];
    if (provided && !values.length && item.skipPolicy) {
      if (item.skipPolicy !== "individual")
        throw new CommandError("invalid", "This request only supports skipping all questions");
      skipped++;
      continue;
    }
    if ((question.required ?? (item.skipPolicy === "individual" || ids.length > 0)) && values.length === 0)
      throw new CommandError("invalid", "A required answer is missing");
    if (!question.multiSelect && values.length > 1)
      throw new CommandError("invalid", "This question accepts one answer");
    for (const value of values) {
      if (!value.trim()) throw new CommandError("invalid", "An answer cannot be blank");
      if (question.fieldKind === "number" && !Number.isFinite(Number(value)))
        throw new CommandError("invalid", "This question requires a number");
      if (
        !question.allowOther &&
        question.options.length > 0 &&
        !question.options.some((option) => option.label === value)
      )
        throw new CommandError("invalid", "Option was not offered by the Agent");
    }
    if (question.fieldKind === "secret" && values.length) stored[question.id] = ["••••••"];
  }
  if (skipped && skipped === ids.length) throw new CommandError("invalid", "Skip the entire request explicitly");
  return { ...item, status: "answered", answers: stored };
}

export function sameQuestionSession(agent: Agent, question: Question): boolean {
  return (
    !!question.replyTo &&
    question.replyTo.executor === agent.executor &&
    question.replyTo.executor === agent.nativeRef?.executor &&
    question.replyTo.nativeId === agent.nativeRef.nativeId
  );
}

/** Keep the prompt quoted and each answer beside its question, even for repeated titles or reordered answer keys. */
export function messageReplyText(resolved: Question): string {
  const parts: string[] = [];
  for (const q of resolved.questions) {
    const answers = resolved.answers?.[q.id];
    if (!answers?.length) continue;
    if (q.fieldKind === "secret") throw new CommandError("invalid", "A secret cannot be sent as a message");
    parts.push(`> ${q.prompt.replace(/\r?\n/g, "\n> ")}\n\n${answers.join("\n")}`);
  }
  if (!parts.length) throw new CommandError("invalid", "A message reply cannot be empty");
  return parts.join("\n\n");
}

export function expireMessageQuestions(repo: Pick<AgentRuntimeStore, "openRequests" | "saveItem">, agentId: string) {
  for (const item of repo.openRequests(agentId)) {
    if (item.kind === "question" && item.mode === "message")
      repo.saveItem({ ...item, status: "expired", replyPending: false });
  }
}
