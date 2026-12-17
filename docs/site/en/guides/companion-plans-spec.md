---
title: Companion, Plans (Schedules & Webhooks) & Spec
description: Turn live Host state into an expressive companion with Companion, automate recurring or webhook-triggered work in Plans, and review changes cleanly with Spec.
section: guides
order: 4
---

# Companion, Plans (Schedules & Webhooks) & Spec

[简体中文](../../zh-CN/guides/companion-plans-spec.md)

Beyond interactive coding threads, Ramulus ships three first-class destinations that keep projects organized before, during, and between coding sessions.

## Companion — A Living Partner Grounded in Real State

The default Companion is named **Ramulus**, and you can create additional role-focused Companions (such as a Code Reviewer, Monitor, or Researcher). Rather than a decorative gimmick, Companion observes real Host and Agent activity, keeps a dedicated personal Workspace (`role: companion`), collaborates with Workbench tabs in split panes without duplicating sessions, and can triage updates, delegate cross-Host tasks, or coordinate background follow-ups on your behalf.

- **Conversation** shows a short activity update in place of the name while the Companion works. On a phone, tap Companion in the bottom bar, then choose a portrait or conversation. Swipe left on a row to pin it. Touch and hold a pinned portrait to unpin it. In a chat, tap the upper-left arrow or swipe right to return to the list. The upper-right sidebar button opens the inspector. Tap the name or current activity for search and settings. Use the model icon in the composer to switch models and Stop to interrupt the current reply.
- **Execution permissions** default to Full access on a new Host. Use Companion settings to choose a more restricted mode. Existing settings and workspace grants are preserved.
- **Strictly private single-Companion memory**: Each Companion keeps its own three-tier Markdown memory (`MEMORY.md`, `memory/<topic>.md`, `memory/.archive/YYYY-MM.md`) strictly private to that single Companion instance—never shared across Companions or Workbench Agents—recalled natively via L0 `MEMORY.md` delivery and Agentic Search, with silent background maintenance, 1-click snapshot rollback, and conflict alerts only on high-risk contradictions or pinned edits.
- **Strict trust boundary & Library bindings**: Companion turns execute under an explicit `companion_turn` actor with untrusted-content isolation and human-only approval gates on sensitive actions. Reusable MCP servers, Skills, and Connectors live in the top-level **Library** and are enabled per Companion via toggles.
- **Guided creation, friendly watches & delegation**: Personalize Companion's role template, appearance, standing rules, reactive watches (`triggers/<slug>.yaml`), and cross-Companion delegations via guided wizards, while keeping recurring scheduled automations cleanly in **Plans**.

## Plans — Scheduled Automations & Webhooks

**Plans** lets your Host execute recurring or event-driven engineering workflows even while your Desktop window is closed:

- **IANA timezone-aware cadences**: Schedule hourly, daily, weekday, or weekly runs targeting either an existing Agent or a fresh Agent template inside a specific Workspace. Daylight-saving transitions are handled deterministically (repeated local times use the first instant; nonexistent local times are skipped).
- **Downtime recovery policies**: Choose whether a Host waking up after sleep skips missed occurrences or runs the most recent eligible occurrence.
- **Public Webhook ingress**: When paired with a self-hosted Relay (or upcoming Ramulus Cloud), expose scoped `POST /hooks/:publicHookId` webhooks that bridge GitHub, CI, or monitoring events straight into your local Host without exposing your home IP.
- **Shared slots & honest Run history**: Interactive and scheduled runs share Host execution slots cleanly, with separate queue, admission, and native outcome records.

```sh
# Inspect Plans and trigger or review Runs via CLI
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — Lightweight & Enhanced Specification Workflow

**Spec** bridges the gap between vague ideas and clean pull requests:

- **Dual-mode storage**: Keep personal/cross-project Specs globally or store project-scoped Specs right inside your repository so teammates and Agents share one source of truth.
- **Planning Boundary inline review**: Draft or revise a Spec with an Agent under an explicit `spec` scope fence—reviewing proposed requirements, architecture trade-offs, and tasks inline before authorizing implementation code edits.
- **Knowledge promotion**: Verified design decisions stay human-approved under Host authority so unreviewed drafts never silently overwrite settled conventions.
