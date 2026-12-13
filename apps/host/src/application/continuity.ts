// Cross-device reading position and recent tabs.
import { type ReadAnchor, RecentTabEntry } from "@ramulus/core";
import type { Db } from "../storage/db.ts";

const MAX_RECENT_TABS = 64;

interface ReadAnchorRow {
  agent_id: string;
  last_read_turn_id: string | null;
  updated_at: number;
}

interface RecentTabRow {
  tab_key: string;
  kind: string;
  title: string;
  workspace_id: string | null;
  device_name: string | null;
  updated_at: number;
}

export class ContinuityService {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  getReadAnchor(agentId: string): ReadAnchor | null {
    const row = this.db
      .stmt<[string], ReadAnchorRow>(
        "SELECT agent_id, last_read_turn_id, updated_at FROM agent_read_anchors WHERE agent_id = ?",
      )
      .get(agentId);
    if (!row) return null;
    return {
      agentId: row.agent_id,
      lastReadTurnId: row.last_read_turn_id,
      updatedAt: row.updated_at,
    };
  }

  saveReadAnchor(agentId: string, lastReadTurnId: string | null): ReadAnchor {
    const updatedAt = Math.trunc(this.now());
    this.db
      .stmt<[string, string | null, number]>(
        `INSERT INTO agent_read_anchors (agent_id, last_read_turn_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           last_read_turn_id = excluded.last_read_turn_id,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, lastReadTurnId, updatedAt);
    return {
      agentId,
      lastReadTurnId,
      updatedAt,
    };
  }

  listRecentTabs(isWorkspaceVisible?: (workspaceId: string) => boolean): RecentTabEntry[] {
    const rows = this.db
      .stmt<[number], RecentTabRow>(
        `SELECT tab_key, kind, title, workspace_id, device_name, updated_at
         FROM recent_tabs
         ORDER BY updated_at DESC, tab_key ASC
         LIMIT ?`,
      )
      .all(MAX_RECENT_TABS);
    const out: RecentTabEntry[] = [];
    for (const row of rows) {
      if (row.workspace_id !== null && isWorkspaceVisible && !isWorkspaceVisible(row.workspace_id)) continue;
      const parsed = RecentTabEntry.safeParse({
        key: row.tab_key,
        kind: row.kind,
        title: row.title,
        workspaceId: row.workspace_id,
        deviceName: row.device_name,
        updatedAt: row.updated_at,
      });
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  }

  saveRecentTabs(
    tabs: readonly RecentTabEntry[],
    isWorkspaceVisible?: (workspaceId: string) => boolean,
  ): RecentTabEntry[] {
    const validated = tabs.slice(0, MAX_RECENT_TABS).map((tab) => RecentTabEntry.parse(tab));
    this.db
      .transaction(() => {
        if (!isWorkspaceVisible) {
          this.db.stmt("DELETE FROM recent_tabs").run();
        } else {
          const existing = this.db
            .stmt<[], { tab_key: string; workspace_id: string | null }>("SELECT tab_key, workspace_id FROM recent_tabs")
            .all();
          const del = this.db.stmt<[string]>("DELETE FROM recent_tabs WHERE tab_key = ?");
          for (const row of existing) {
            if (row.workspace_id === null || isWorkspaceVisible(row.workspace_id)) {
              del.run(row.tab_key);
            }
          }
        }
        const upsert = this.db.stmt<[string, string, string, string | null, string | null, number]>(
          `INSERT INTO recent_tabs (tab_key, kind, title, workspace_id, device_name, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(tab_key) DO UPDATE SET
             kind = excluded.kind,
             title = excluded.title,
             workspace_id = excluded.workspace_id,
             device_name = excluded.device_name,
             updated_at = excluded.updated_at`,
        );
        for (const tab of validated) {
          upsert.run(tab.key, tab.kind, tab.title, tab.workspaceId, tab.deviceName, tab.updatedAt);
        }
        // Keep bounded storage size across all devices.
        this.db
          .stmt<[number]>(
            `DELETE FROM recent_tabs WHERE tab_key NOT IN (
               SELECT tab_key FROM recent_tabs ORDER BY updated_at DESC, tab_key ASC LIMIT ?
             )`,
          )
          .run(MAX_RECENT_TABS * 2);
      })
      .immediate();
    return this.listRecentTabs(isWorkspaceVisible);
  }
}
