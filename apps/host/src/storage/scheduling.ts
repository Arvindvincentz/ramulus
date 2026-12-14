import { isWorkRunPending, type Schedule, type WorkRun } from "@ramulus/core";
import type { RunRecord, ScheduleRecord, SchedulingStore } from "../application/scheduling/ports.ts";
import type { Db } from "./db.ts";
import type { Repo } from "./repo.ts";
import { type CorruptRowReporter, safeParseStoredJson } from "./safe-json.ts";

export const SCHEDULING_SCHEMA = `
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
  trigger_id TEXT,
  next_at INTEGER,
  is_deleted INTEGER NOT NULL,
  data TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS schedules_deleted ON schedules(is_deleted);
CREATE INDEX IF NOT EXISTS schedules_companion ON schedules(companion_id) WHERE companion_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS work_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
  trigger_id TEXT,
  schedule_id TEXT REFERENCES schedules(id),
  scheduled_at INTEGER,
  agent_id TEXT REFERENCES agents(id),
  turn_id TEXT UNIQUE REFERENCES turns(id),
  pending INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL),
  UNIQUE (schedule_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS work_runs_pending ON work_runs(created_at, id) WHERE pending = 1;
CREATE INDEX IF NOT EXISTS work_runs_sched_ws_created ON work_runs(schedule_id, workspace_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS work_runs_sched_ws_companion_created ON work_runs(schedule_id, workspace_id, companion_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS work_runs_workspace ON work_runs(workspace_id);
CREATE INDEX IF NOT EXISTS work_runs_companion ON work_runs(companion_id) WHERE companion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_runs_agent ON work_runs(agent_id);
CREATE TABLE IF NOT EXISTS follow_up_authorities (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  authority_id TEXT
);
`;

type Row = { data: string };

function scheduleRecord({ data }: Row, report?: CorruptRowReporter): ScheduleRecord | null {
  const parsed = safeParseStoredJson<ScheduleRecord>(data, "schedules", report);
  return parsed && parsed.schedule ? parsed : null;
}

function runRecord({ data }: Row, report?: CorruptRowReporter): RunRecord | null {
  const parsed = safeParseStoredJson<RunRecord>(data, "work_runs", report);
  return parsed && parsed.run ? parsed : null;
}

export class SchedulingRepo implements SchedulingStore {
  private readonly db: Db;
  private readonly repo: Repo;
  private readonly reportCorruptRow: CorruptRowReporter | undefined;

  constructor(db: Db, repo: Repo, reportCorruptRow?: CorruptRowReporter) {
    this.db = db;
    this.repo = repo;
    this.reportCorruptRow = reportCorruptRow;
  }

  write<T>(operation: () => T): T {
    return this.repo.write(operation);
  }

  afterCommit(effect: () => void): void {
    this.repo.afterCommit(effect);
  }

  schedules(): Schedule[] {
    const rows = this.db.stmt<[], Row>("SELECT data FROM schedules WHERE is_deleted = 0 ORDER BY rowid").all();
    const out: Schedule[] = [];
    for (const row of rows) {
      const rec = scheduleRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec.schedule);
    }
    return out;
  }

  schedule(id: string): ScheduleRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM schedules WHERE id = ?").get(id);
    return row ? scheduleRecord(row, this.reportCorruptRow) : null;
  }

  dueSchedules(now: number): ScheduleRecord[] {
    const rows = this.db
      .stmt<[number], Row>("SELECT data FROM schedules WHERE next_at <= ? ORDER BY next_at, id")
      .all(now);
    const out: ScheduleRecord[] = [];
    for (const row of rows) {
      const rec = scheduleRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec);
    }
    return out;
  }

  saveSchedule(record: ScheduleRecord): void {
    const { schedule } = record;
    const companionId =
      schedule.companionId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.companionId : null);
    const triggerId =
      schedule.triggerId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.triggerId : null);
    this.db
      .stmt<[string, string | null, string | null, string | null, number | null, number, string]>(
        `INSERT INTO schedules (id, workspace_id, companion_id, trigger_id, next_at, is_deleted, data) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         companion_id = excluded.companion_id,
         trigger_id = excluded.trigger_id,
         next_at = excluded.next_at,
         is_deleted = excluded.is_deleted,
         data = excluded.data`,
      )
      .run(
        schedule.id,
        schedule.workspaceId,
        companionId,
        triggerId,
        schedule.nextAt,
        Number(schedule.deletedAt !== null),
        JSON.stringify(record),
      );
    this.repo.schedulingChanged({ type: "schedule.upserted", schedule });
  }

  run(id: string): RunRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM work_runs WHERE id = ?").get(id);
    return row ? runRecord(row, this.reportCorruptRow) : null;
  }

  runForTurn(turnId: string): RunRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM work_runs WHERE turn_id = ?").get(turnId);
    return row ? runRecord(row, this.reportCorruptRow) : null;
  }

  liveRuns(): RunRecord[] {
    const rows = this.db.stmt<[], Row>("SELECT data FROM work_runs WHERE pending = 1 ORDER BY created_at, rowid").all();
    const out: RunRecord[] = [];
    for (const row of rows) {
      const rec = runRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec);
    }
    return out;
  }

  recentRuns(): WorkRun[] {
    const rows = this.db
      .stmt<[], Row>(
        `SELECT data FROM (
         SELECT data, created_at, id, pending,
           row_number() OVER (PARTITION BY schedule_id, workspace_id, companion_id ORDER BY created_at DESC, id DESC) AS pos
         FROM work_runs
       ) WHERE pos <= 50 OR pending = 1 ORDER BY created_at DESC, id`,
      )
      .all();
    const out: WorkRun[] = [];
    for (const row of rows) {
      const rec = runRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec.run);
    }
    return out;
  }

  saveRun(record: RunRecord): void {
    const { run } = record;
    this.db
      .stmt<
        [
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          number | null,
          string | null,
          string | null,
          number,
          number,
          string,
        ]
      >(
        `INSERT INTO work_runs (id, workspace_id, companion_id, trigger_id, schedule_id, scheduled_at, agent_id, turn_id, pending, created_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET agent_id = excluded.agent_id, turn_id = excluded.turn_id,
         pending = excluded.pending, data = excluded.data`,
      )
      .run(
        run.id,
        run.workspaceId,
        run.companionId ?? null,
        run.triggerId ?? null,
        run.scheduleId,
        run.scheduledAt,
        run.agentId,
        run.turnId,
        Number(isWorkRunPending(run)),
        run.createdAt,
        JSON.stringify(record),
      );
    this.repo.schedulingChanged({ type: "run.upserted", run });
  }

  setFollowUpAuthority(itemId: string, authorityId: string | null): void {
    this.db
      .stmt<[string, string | null]>("INSERT INTO follow_up_authorities (item_id, authority_id) VALUES (?, ?)")
      .run(itemId, authorityId);
  }

  followUpAuthority(itemId: string): string | null {
    const row = this.db
      .stmt<[string], { authority_id: string | null }>(
        "SELECT authority_id FROM follow_up_authorities WHERE item_id = ?",
      )
      .get(itemId);
    return row?.authority_id ?? null;
  }

  deleteFollowUpAuthority(itemId: string): void {
    this.db.stmt<[string]>("DELETE FROM follow_up_authorities WHERE item_id = ?").run(itemId);
  }
}
