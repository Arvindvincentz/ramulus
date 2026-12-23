import type { Assignment, CompanionSummary } from "@ramulus/core";
import { expect, it } from "vitest";
import { assignmentCompanion } from "./companion-ref.ts";

it("resolves only the unique originating Companion in the same Host, epoch and grant", () => {
  const key = `${encodeURIComponent(JSON.stringify(["h", "epoch", "grant"]))}~`;
  const source = {
    fromAgent: { agentId: `${key}operator`, hostId: "h", dataEpoch: "epoch" },
    fromCompanionId: "pet",
  } as Assignment;
  const pet = {
    companionId: `${key}pet`,
    name: "Owl",
    hostId: "h",
    dataEpoch: "epoch",
    status: "active",
  } as CompanionSummary;
  expect(assignmentCompanion(source, [pet])).toBe(pet);
  expect(
    assignmentCompanion({ ...source, fromAgent: { ...source.fromAgent, agentId: `${key}companion%3Apet` } }, [pet]),
  ).toBe(pet);
  expect(assignmentCompanion(source, [])).toBeUndefined();
  expect(assignmentCompanion(source, [pet, pet])).toBeUndefined();
  expect(assignmentCompanion({ ...source, fromCompanionId: undefined }, [pet])).toBeUndefined();
  for (const patch of [
    { hostId: "other" },
    { dataEpoch: "old" },
    { companionId: "other~pet" },
    { companionId: "%ZZ~pet" },
    { name: "" },
  ]) {
    expect(assignmentCompanion(source, [{ ...pet, ...patch }])).toBeUndefined();
  }
});
