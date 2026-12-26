# Threads and Worktrees

[简体中文](../../zh-CN/product/thread-worktree-views.md) · [Work model](work-model.md) · [Documentation](../index.md)

**Find the same conversations in two ways.** Someone who remembers the last discussion can look for its title. Someone who remembers where the changes live can browse the checkout. Switching changes navigation and title presentation while keeping the composer, execution directory, permissions and open content intact.

Select the list heading to choose **Threads** or **Worktrees**. The heading names the view. The row above it filters by status. Tablets and desktops show a menu and phones open a bottom sheet. You can also search General settings for “Workbench view” or choose a view in the command palette.

**Threads is the default.** Each device remembers your choice within its app or browser profile. Windows sharing that profile use the same view, even as you resize them. You can keep Worktrees on a computer and Threads on a tablet connected to the same Host.

With window settings control enabled, use `ramulus settings get general.workbenchView --target <id>` to check the preference. Choose `threads` or `worktrees`, or reset to `default` (Threads). The older `general.mobileWorkbenchView` key reads and changes the same view.

## Walk through one project

Start “Plan the back gesture” in `main` and have the Agent create `fix/swipe`. Start “Fix swipe back” and “Cover landscape” in the new worktree. Both views show the same four conversations.

```text
Threads                                  Worktrees
Orbit                                    Orbit
  Fix swipe back         Needs you          main
  Cover landscape        Running              Prepare release notes
  Plan the back gesture  12 min               fix/swipe
  Prepare release notes  Yesterday              Fix swipe back
                                                Cover landscape
                                                Plan the back gesture
```

1. Write half a reply in “Fix swipe back” and click `fix/swipe` next to the title. The sidebar reveals that conversation in Worktrees. Select “Back to threads” to return. A temporary reveal leaves your saved preference untouched.
2. “Plan the back gesture” appears under `fix/swipe` and still runs in `main`. A new thread from this conversation inherits the execution location. Use the plus on a worktree row to specify a different location.
3. To continue in a different folder with context, use the existing transfer wizard and confirm the source, target and file handling. Changing views never creates a worktree, transfers a conversation or changes permissions. Archiving a conversation and removing a worktree also have separate controls.

## Finding your work

| Surface | Threads | Worktrees |
| --- | --- | --- |
| Project | See top-level conversations directly, pinned first and then ordered by recent activity by default. Expand subtasks and attached tools as needed. Collapsed rows retain attention indicators. | Browse folders, nested worktrees, conversations and tools. Empty folders and manual ordering remain available. |
| Reading pane | When a single pane contains only conversations, the title menu lists open threads and lets you switch or close the current one. | The workspace tab strip stays visible. Use the list heading to switch to Threads. |
| Creation | “Start a new thread” opens a draft. The project plus prefers the current conversation’s execution directory within the project and offers a location picker for ambiguous targets. | The folder plus opens the same draft and location picker in that folder. |

In Threads, **Collapse all projects** hides conversations under their project headings and folds the Host sessions group. Click again to restore the previous expansion state. The reading pane stays open. If you manually closed every group, the same button opens them without expanding subtasks. A new filter reveals matches. You can fold those results separately. Clearing the filter restores the previous list.

The views share search, status filters and archive visibility. When multiple Hosts are enabled, the heading menu also lets you group either view by project or Host. Each keeps its own sort order, expansion and scroll position. If filters hide the current conversation, choose “Clear filters and reveal”. Opening a draft, file, terminal or split restores the full tab strip in either view.

## Quick actions

In Threads, hover over a conversation or focus the row with the keyboard to reveal **Archive** and **More**. Touchscreen tablets keep both buttons visible. On a phone, swipe a card left to reveal Pin and Archive. The conversation header also has an Archive button next to More.

Right-click or hold a conversation to act on it without switching away from the current thread. With a row focused, press `Shift+F10`. Click the reading pane title to switch between open conversations, or right-click or hold the title for actions on the current conversation.

Archiving stops active work. Undo brings the conversation back, but does not restart a stopped run. With archived conversations visible, the same button becomes **Restore**.

## Browse worktrees on a phone

With all workspaces in scope, Worktrees groups conversations by project and checkout. Tap a project or branch to fold or expand it. The plus button beside a directory starts a draft there, including in an empty directory. Hold the project or branch name for its actions, or tap the menu beside the directory to manage the workspace. Long press, swipe actions, approvals and subagents remain available inside each group.

Use the top left selector to narrow the list to a single workspace. Its details appear once. A linked conversation opens in its execution directory. For example, after reading “Plan the back gesture” running in `main`, go back to the selected `fix/swipe` list. Switching views preserves the workspace scope and status filter. Filtering expands matching branches. Returning to All restores your folds.

## First use and resizing

On tablets and desktops, the Navigation step highlights two choices. **Threads · Easy to start** puts recent conversations first. **Worktrees · Advanced** groups conversations by project and Git branch for parallel work. Both cards share one example. The highlighted conversation changes position while the unfinished reply stays in place. Arrow keys change the preview. The rail presets below work independently.

On a phone, choose the view on the Ready screen without an extra step. The primary Ready button saves the choice on this device. Threads can start a conversation. Worktrees opens the worktree list. A repeat tour returns to the workbench. Skipping or pressing Escape keeps your previous preference.

The existing [shell tiers](../../../packages/workbench-ui/src/shell/context.ts) control docking on desktops and landscape tablets. The portrait tablet sheet stays open while switching views and expanding folders. Selecting a conversation dismisses it. Narrowing to a phone ends a temporary reveal. Widening restores your saved view with the current conversation selected. Narrowing on the Navigation step shows the phone Ready screen and keeps the same pending choice across resizes.

## Data and state

The [sidebar](../../../packages/workbench-ui/src/workbench/Sidebar.tsx) uses one visible Agent index. Execution uses `agent.workspaceId`. Tree placement uses [sidebarAgentWorktrees](../../../packages/workbench-ui/src/workbench/model/agent-ownership.ts). The [view preference](../../../packages/workbench-ui/src/state/workbench-view.ts) is stored in the local client profile. A temporary reveal stays in the current window’s memory. Both stay outside Host sync. [Stage](../../../packages/workbench-ui/src/shell/Stage.tsx) keeps panes and editors mounted with existing conversation, tab and draft keys.
