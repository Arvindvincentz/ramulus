---
title: Library, Skills (ramulus-env), MCP & Hooks
description: Assign reusable resources across registered Agents, preview session settings and manage native configuration.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP & Hooks

[简体中文](../../zh-CN/guides/library-and-skills.md)

In **Library**, choose Global or a Workspace, then select the Agent icons beside an item. Open the count to search by name, inspect compatibility or choose a launch profile. **All** applies to the available targets for that resource.

Open **All Agents** and select an Agent or launch profile. Searching narrows the choices without changing the active Agent. The row switches now control assignments to that target. Turn on **Include unassigned** to add resources. A resource available through a shared folder or parent Agent can remain available after you remove its direct assignment.

Use **Effective preview** to switch Agents and workspaces without changing the list filters. **Copy instructions** copies only the assigned Library instructions. **Copy entire file** includes the complete text on disk. The comparison covers only the part managed by Ramulus. Native files may include other content, and the Agent decides what to load.

If Agents sharing a project file need different instructions, open **Conflicts & backups** to adjust their assignments or keep the file local. Replacing local edits requires confirmation and a backup. A manual write or a restored project instruction file stays under local control until you resume automatic writes.

Writes apply to the current checkout by default. You can include unregistered worktrees of the same repository. Turning this off withdraws unchanged managed instruction blocks and stops future updates to other resources. Copies of other resources remain in place. Registered workspaces keep their own settings.

Choose **Assign in bulk** to change the current results or **Multi-select** to build a selection across searches. Shift-click selects a range. Select all and invert apply to matching resources. Select the count to see your picks, including those outside the filter. Changing workspace or Agent clears the selection.

In the assignment panel, select Agents and review which resources will change. **Restore inheritance** removes workspace overrides. Hooks that become active require individual approval. Under **More actions**, you can pause resources globally, turn them off on this host, group Skills, export or remove selected items. Changes run in batches of up to 200 resources. If one fails, review the pending items before continuing.

The group header distinguishes Agents with all eligible items from those with some. Select the summary to fill gaps or remove assignments. A group rename or dissolution includes hidden and paused members. **Check** keeps MCP results visible during selection. Retry failures separately from sign-in requests. **Copy as project configuration** previews saved servers in a supported Agent’s native format. It shows required variables and skips unsafe or incompatible entries. It never writes the project file.

Open a Skill to read its rendered files. Choose **Edit** to change a file. Open an item from **Effective preview** to inspect its version and source, then return to the same list. Creating an instruction set leaves the current set active. Review the affected Agents and files before switching. A saved set may still have pending file changes.

Expand **Discover** under Skills or MCP to preview up to six market results. Choose **Open Market** or press Enter in the search field to continue with the same search and category. Select **In Library** on an installed item to find it in the resource list.

Creation and market installation use the current workspace and selected target. With no Agent selected, Skills and MCP servers default to Library only. Companion sharing is optional for global installations. Plugins require explicit global targets.

Choose **Compare local copy** to inspect the files that differ when a local Skill has the same name as a Library Skill. Keep the original or save a separate unassigned copy. Bulk import skips these variants.

To restrict an item to one launch profile, assign it only to that profile. Parent Agent assignments still apply. The Host stages additional resources privately for new sessions of the selected profile. Use **Effective preview** to check the expected configuration before starting a new session.

## Zero-Install `ramulus-env` vs User `ramulus-skills`

Every Agent launched inside Ramulus is automatically environment-aware through two strictly separated staging mechanisms:

1. **L0 Environment Guidance + Always-on `ramulus-env` System Skill Router** — Injects a compact header (up to 350 estimated tokens, or 700 for Companion Main) with live workspace/repo facts and folds all built-in Ramulus capability Skills (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui`, etc.) behind one top-level `ramulus-env` index Skill (`O(1)` prompt overhead, zero `/` command picker clutter).
2. **Optional User `ramulus-skills` Router** — Keeps your personal and team Skills cleanly partitioned from built-ins so Ramulus capabilities never crowd out your custom Skills (for example inside Codex's 1024-byte description budget).

## Authoring Self-Contained Skills

A Ramulus Skill is a portable folder containing a `SKILL.md` entry file plus optional `references/*.md` files:

```text
my-review-skill/
├── SKILL.md           # Trigger description, workflow rules, and pointers
└── references/
    └── checklist.md   # Loaded progressively on demand
```

Every adapter reports its delivery mode honestly (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback`, or `builtin`). You can also manage Skills and link/copy strategies from the CLI:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Unified MCP Servers & MCP Router

Register stdio, Streamable HTTP, or legacy SSE MCP servers once in Library and bind Vault credentials by ID so tokens never sit in plaintext config files:

```sh
# Add an HTTP or stdio MCP server scoped to specific agents
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Toggle the MCP Router (connect on demand or code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## Native Hooks and configuration files

- **Native Hooks**: Attach command hooks (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) mapped to each Agent's native hook engine where supported (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity and Factory Droid). Hook execution governance remains human-only under Host authority.
- Open **More actions → Native configuration** to manage automatic writes, conflicts and backups. Automatic writes are on by default for installed built-in Agents. Assignments can write to native Agent homes and project files. Turn off **Write native files automatically** before assigning resources if you only want session injection. A write record confirms a past file operation. Check for conflicts and restart the Agent if necessary.
- **Slash commands** and **Native rules** write files for compatible Agents. Review the selected scope, path filters and arguments before saving. **Environment variables** bind a non-secret Host variable named `RAMULUS_EXPORT_…` to a name in the selected launch environment. Use the vault for secrets.
- **Profiles & Suites**: Bundle Instructions, Skills, MCP servers, and starter prompts into shareable **Profiles** and **Suites** (exportable as portable bundles via `ramulus library project export`).
