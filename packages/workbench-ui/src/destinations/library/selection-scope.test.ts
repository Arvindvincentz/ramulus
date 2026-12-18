import type { LibraryEntry } from "@ramulus/core";
import { expect, it } from "vitest";
import { assignmentPlan, changeSelection, groupCoverage, groupedRows, selectRange } from "./bulk.ts";

const agents = ["codex", "claude"].map((id) => ({ id, name: id, logo: id, installed: true }));
const skill = (id: string, group?: string, enabled = false): LibraryEntry => ({
  id,
  revision: 1,
  createdAt: 1,
  ...(group ? { group } : {}),
  resource: { kind: "skill", name: id, text: id, description: id },
  targets: enabled ? agents.map((a) => ({ executor: a.id, workspaceId: null })) : [],
});
const a = skill("api-review", "review", true),
  b = skill("layout-audit", "review"),
  c = skill("ui-review", "review", true);
const d = skill("docs-check"),
  e = skill("release-notes"),
  f = skill("test-plan");
const rows = [a, d, b, e, f, c];

it("counts complete and partial coverage per Agent, preserving the original resource order", () => {
  const coverage = (list: LibraryEntry[]) => groupCoverage(list, agents, null, null, false);
  expect(coverage([a, b, c])).toMatchObject({ full: 0, partial: 2, adjustable: 2 });
  expect(coverage([a, c])).toMatchObject({ full: 2, partial: 0 });
  expect(coverage([b])).toMatchObject({ full: 0, partial: 0, adjustable: 2 });
  expect(coverage([{ ...a, offHere: true }])).toMatchObject({ full: 0, partial: 0, adjustable: 0 });
  expect(
    groupCoverage([b], [{ ...(agents[0] as (typeof agents)[number]), installed: false }], null, null, false),
  ).toMatchObject({ full: 0, partial: 0, adjustable: 0 });
  const plans = agents.map((agent) => assignmentPlan([a, b, c], agent, null, null, false));
  expect(plans.map((plan) => plan.enable)).toEqual([[b], [b]]);
  expect(plans.map((plan) => plan.disable)).toEqual([
    [a, c],
    [a, c],
  ]);
});

it("keeps selection order in the ordinary, filtered, selected-only and inactive views", () => {
  const base = groupedRows(rows, true);
  expect(base.ordered).toEqual([a, b, c, d, e, f]);
  expect(base.ungrouped).toEqual([d, e, f]);
  const ids = (base.grouped[0]?.[1] ?? []).map((row) => row.id);
  const picks = selectRange(new Set([c.id]), ids, a.id, c.id);
  expect(
    groupedRows(
      rows.filter((row) => picks.has(row.id)),
      true,
    ).ordered,
  ).toEqual([a, b, c]);
  const matches = rows.filter((row) => row.id.includes("review")).map((row) => row.id);
  const inverted = changeSelection(picks, matches, "invert");
  expect([...inverted]).toEqual([b.id]);
  expect(
    selectRange(
      new Set([a.id]),
      base.ungrouped.map((row) => row.id),
      f.id,
      a.id,
    ),
  ).toEqual(new Set([a.id, f.id]));
  const paused = groupedRows([{ ...e, offHere: true }, a, b, { ...d, disabled: true }, c], true);
  expect(paused.active).toEqual([a, b, c]);
  expect(paused.inactive.map((row) => row.id)).toEqual([e.id, d.id]);
});

it("keeps inherited coverage separate from the workspace overrides to restore", () => {
  const local = [
    { ...a, targets: [...a.targets, { executor: "codex", workspaceId: "A", mode: "disable" as const }] },
    { ...b, targets: [{ executor: "codex", workspaceId: "A" }] },
    c,
  ];
  const [agent] = agents;
  if (!agent) throw Error("Missing sample agent");
  const here = assignmentPlan(local, agent, "A", null, false);
  expect(here.inherit.map((entry) => entry.id)).toEqual([a.id, b.id]);
  expect(here.enable.map((entry) => entry.id)).toEqual([a.id]);
  expect(here.disable.map((entry) => entry.id)).toEqual([b.id, c.id]);
  expect(assignmentPlan(local, agent, "B", null, false).inherit).toEqual([]);
});
