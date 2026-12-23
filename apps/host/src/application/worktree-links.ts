import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { canLinkWorktreeAgent, type Item, type Workspace } from "@ramulus/core";
import { z } from "zod";
import type { CommandStore } from "./ports.ts";

const evidenceKey = "worktree.creationEvidence";
const maxAge = 7 * 24 * 60 * 60 * 1000;

const evidence = z.object({
  path: z.string().max(4096),
  branch: z.string(),
  repoKey: z.string(),
  agentId: z.string(),
  itemId: z.string(),
  started: z.number(),
  completed: z.number(),
  consumed: z.boolean(),
});
type Evidence = z.infer<typeof evidence>;

export function worktreeAddInput(input: unknown, platform: NodeJS.Platform = process.platform) {
  if (!input || typeof input !== "object" || !("command" in input)) return null;
  const raw = input.command;
  if (typeof raw !== "string" || raw.length > 32768 || !raw.includes("worktree add")) return null;
  if (raw.indexOf("worktree add") !== raw.lastIndexOf("worktree add")) return null;
  const command = raw.replace(/^(?:\/[\w/-]+\/)?(?:zsh|bash|sh) -l?c '([\s\S]*)'$/, "$1");
  const variables = new Map<string, string>();
  const expand = (word: string) => {
    let value = "";
    for (const token of word.matchAll(/\$[A-Za-z_]\w*|[^$]+|\$/g)) {
      value += variables.get(token[0]) ?? token[0];
      if (value.length > 4096) return "";
    }
    return value;
  };
  for (const part of command.split(/;|\n|&&/)) {
    const line = part.trim();
    if (!line || /^(?:set [-\w ]+|umask \d+|(?:cd|mkdir -p) (?:"[\w./$-]+"|[\w./$-]+))$/.test(line)) continue;
    if (/^(?:export\s+)?[A-Za-z_]\w*=/.test(line)) {
      for (const word of line.replace(/^export\s+/, "").split(/\s+/)) {
        const assignment = /^([A-Za-z_]\w*)=(?:"([\w./$:-]+)"|([\w./$:-]+))$/.exec(word);
        if (!assignment?.[1]) return null;
        const value = expand(assignment[2] ?? assignment[3] ?? "");
        if (!value) return null;
        variables.set(`$${assignment[1]}`, value);
      }
      continue;
    }
    const match =
      /^git(?:\.exe)? worktree add (?:--(?:no-track|quiet) )*-b ([\w./-]+) (?:"([^"]+)"|'([^']+)'|([^\s;]+))(?:\s+[\w./-]+)?$/.exec(
        line,
      );
    if (!match?.[1]) return null;
    const path = match[3] ?? expand(match[2] ?? match[4] ?? "");
    if (platform === "win32") {
      // Require a drive or an explicit UNC share. Never guess a drive or evaluate
      // batch or PowerShell expressions when attributing a checkout to an Agent.
      if (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path)) return null;
      if (path.length > 4096 || /[$%`!^&<>|*?[\]"']/.test(path)) return null;
      return { branch: match[1], path: win32.resolve(path) };
    }
    if (path.length > 4096 || !isAbsolute(path) || /[$`<>|\\*?[\]"']/.test(path)) return null;
    return { branch: match[1], path: resolve(path) };
  }
  return null;
}

export class WorktreeLinks {
  private readonly repo: CommandStore;
  private readonly now: () => number;
  private recent: Evidence[];

  constructor(repo: CommandStore, now: () => number) {
    this.repo = repo;
    this.now = now;
    const saved = repo.getKv?.(evidenceKey);
    const parsed = evidence.array().safeParse(saved);
    const cutoff = now() - maxAge;
    this.recent = parsed.success ? parsed.data.filter((entry) => entry.started >= cutoff).slice(-128) : [];
    if (saved && (!parsed.success || parsed.data.length !== this.recent.length)) {
      repo.write(() => repo.setKv?.(evidenceKey, this.recent));
    }
  }

  observe(item: Item) {
    if (item.kind !== "tool_call" || item.toolKind !== "execute" || item.status !== "completed" || item.exitCode !== 0)
      return;
    const parsed = worktreeAddInput(item.input);
    if (!parsed || this.recent.some((entry) => entry.itemId === item.id)) return;
    const now = this.now();
    if (item.createdAt < now - maxAge || this.repo.worktreeDiscoverySettings().mode === "off") return;
    const agent = this.repo.agent(item.agentId);
    if (!agent || agent.archived || agent.parentId) return;
    const home = this.repo.workspace(agent.workspaceId);
    if (!home?.git || home.archived || home.unavailable) return;
    this.recent = this.recent.filter((entry) => entry.started > now - maxAge).slice(-127);
    this.recent.push({
      ...parsed,
      repoKey: home.git.repoKey,
      agentId: agent.id,
      itemId: item.id,
      started: item.createdAt,
      completed: item.completedAt ?? now,
      consumed: false,
    });
    this.repo.write(() => this.repo.setKv?.(evidenceKey, this.recent));
    const registered = this.repo.workspaceByPath(home.hostId, parsed.path);
    if (registered) this.tryLink(registered);
  }

  tryLink(event: Workspace) {
    if (!event.worktree || !this.recent.some((entry) => !entry.consumed && entry.path === event.path)) return;
    const workspace = this.repo.workspace(event.id);
    if (!workspace?.worktree || workspace.archived || workspace.unavailable || workspace.primary || !workspace.git)
      return;
    const matches = this.recent.filter(
      (entry) =>
        !entry.consumed &&
        entry.path === workspace.path &&
        entry.branch === workspace.branch &&
        entry.repoKey === workspace.git?.repoKey &&
        entry.started >= this.now() - maxAge,
    );
    if (!matches.length || this.repo.worktreeDiscoverySettings().mode === "off") return;
    let birthtime: number;
    try {
      const marker = lstatSync(join(workspace.path, ".git"));
      if (!marker.isFile() || !marker.birthtimeMs) return;
      birthtime = marker.birthtimeMs;
    } catch {
      return;
    }
    const valid = matches.filter((entry) => birthtime >= entry.started - 1000 && birthtime <= entry.completed + 1000);
    const first = valid[0];
    if (!first) return;
    const agent = this.repo.agent(first.agentId);
    this.repo.write(() => {
      for (const entry of matches) entry.consumed = true;
      this.repo.setKv?.(evidenceKey, this.recent);
      if (
        workspace.createdByAgentId ||
        workspace.linkedAgentId ||
        !agent ||
        valid.some((entry) => entry.agentId !== first.agentId) ||
        !canLinkWorktreeAgent(workspace, agent, this.repo.workspace(agent.workspaceId))
      )
        return;
      this.repo.saveWorkspace({ ...workspace, linkedAgentId: agent.id });
    });
  }
}
