# Companion capability surface

[简体中文](../../zh-CN/product/companion-capability-surface.md)

This note records the product contract for Companion settings, capabilities, the Companion Market, and the right-sidebar workspace browser.

## Product model

A Companion starts with the complete Host context.

- The Companion uses full permission mode by default.
- The Companion sees and can work across all current and future projects, workspaces, and worktrees on its Host.
- Every active MCP server, Skill, Instruction, and Connector in the Host Library stays mounted for the Companion.
- Computer is enabled by default with background-safe isolation and password fields blocked.
- Explicit legacy disable records remain compatibility exceptions until a migration policy is approved.

The Host remains the authority for authorization, persistence, installation, and execution. The Companion UI does not expose a second workspace permission system.

## Settings

Companion Settings is divided into focused tabs.

| Tab | Purpose |
| --- | --- |
| Identity and voice | Edit the name, tone, appearance, and `SOUL.md` |
| Conversation and executors | Edit models, executors, permission mode, session, and the Companion directory |
| Capabilities | Open the Companion capability surface and Market |
| Lifecycle | Manage pinning, pause, resume, archive, and deletion |

Projects and Worktrees are removed from Settings. Settings also no longer contains workspace attachment actions, workspace access tiers, or a Host workspace policy selector. The Companion directory controls the Companion's own files and remains available in Conversation and executors.

## Capabilities

The dedicated Capabilities surface is per Companion. It shows:

- active MCP servers and Skills with their real Library icons
- continuous mount status
- MCP health and OAuth sign-in recovery when required
- Composio connection state and connected applications
- a direct route to the Companion Market and Host Library

There are no per-item enable switches on this surface. Installing or updating an active resource in the Host Library makes it available to the Companion automatically. An explicit disable record is shown as unavailable and remains a compatibility escape hatch.

## Companion Market

Companion Market is a Companion-specific discovery surface. It uses the Host Library catalog and installation records, while giving the selected Companion a focused view.

- The selected Companion is visible in the page header.
- Recommended, Mounted, and All filters help inspect the catalog.
- Each resource uses the real Library item icon.
- Resource cards describe whether the entry is mounted or available in Library.
- Connector setup opens the existing Composio flow.
- Installation and updates continue to happen in Host Library.

The market does not create a second installation store and does not create per-Companion toggle state for normal active resources.

## Right-sidebar workspace browser

Projects and Worktrees remain available from the right sidebar as a Workbench-style browsing surface. It is a navigation and operating surface rather than a settings form.

- Projects contain their workspaces.
- Worktree families keep their parent and child relationships.
- Workspace rows open Agents, Files, and Changes.
- Users can mention a workspace, open an Agent beside Companion, create a Worktree, and open the workspace in Workbench.
- The sidebar shows one full workspace hierarchy without Read-only, Read & write, Not authorized, or attachment labels.
- The sidebar does not contain bind or unbind controls.

The Files area keeps Files and Artifacts as its sub-tabs. Computer is handled inside the capability context and does not appear as a Files sub-tab.

## Computer defaults

Computer is a built-in Companion capability.

- New Companions start with Computer enabled.
- The default isolation mode is `background_only`.
- Password fields are blocked by default.
- The right-sidebar capability context can show active sessions and readiness.
- Existing persisted `computerScope: null` values remain compatible until an explicit migration decision.

## Ownership and boundaries

| Data | Owner |
| --- | --- |
| MCP, Skill, Instruction, and Connector installation and revisions | Host Library |
| Companion capability projection | Companion capability surface |
| Host authorization and execution | Host |
| Companion private files and memory | Companion directory |
| Workspace browsing and Workbench actions | Right-sidebar workspace browser |

Ramulus capabilities continue to use native entry points. External MCP servers, Skills, Instructions, and Connectors remain managed through the Workspace Library.

## Verification target

The implementation should verify these paths in a fresh isolated fixture.

- Settings has no Projects and Worktrees tab or workspace permission block.
- Settings still opens the per-Companion Capabilities tab.
- Capabilities shows continuous mount state and no per-item switches.
- Companion Market uses real Library icons and keeps installation in Host Library.
- The right-sidebar workspace browser shows the complete project hierarchy without access labels or bind controls.
- Computer is enabled by default for newly created Companions.
