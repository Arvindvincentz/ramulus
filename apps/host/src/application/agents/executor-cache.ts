// Host-local, atomic snapshots of accepted discovery results. Readiness can expire
// without terminating the lifetime of a catalog from the same account.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AgentCapabilities, type ExecutorInfo, Readiness } from "@ramulus/core";
import { z } from "zod";

const CachedExecutor = z.object({
  readiness: Readiness,
  capabilities: AgentCapabilities,
  probedAt: z.number().nonnegative(),
  binaryMtimeMs: z.number().nullable(),
  binarySize: z.number().nullable(),
  scope: z.string().optional(),
  loginSessionId: z.string().optional(),
  recheck: z.boolean().optional(),
  // Keep the time of an inconclusive attempt independent of the last verified catalog.
  attempt: z
    .object({
      at: z.number().nonnegative(),
      reason: z.enum(["failed", "empty", "reduced"]),
      status: z.enum(["ready", "partial", "error"]),
      probeFailure: Readiness.shape.probeFailure,
    })
    .optional(),
  hidden: z.boolean().optional(),
  reduction: z.string().optional(),
});
export type CachedExecutor = z.infer<typeof CachedExecutor>;

const CacheFile = z.object({
  version: z.literal(3),
  managedRoot: z.string().nullable(),
  // Validate each adapter separately. One malformed record cannot drop its peers.
  entries: z.record(z.string(), z.unknown()),
});

export function binaryMatches(entry: CachedExecutor): boolean {
  const path = entry.readiness.binary;
  if (!path) return true;
  try {
    const info = statSync(path);
    return info.isFile() && info.mtimeMs === entry.binaryMtimeMs && info.size === entry.binarySize;
  } catch {
    return false;
  }
}

export class ExecutorCache {
  private readonly records = new Map<string, CachedExecutor>();
  private readonly pending = new Map<string, unknown>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private dirty = false;
  private readonly path: string | null;
  private readonly root: string | null;

  loginSessionId: string | undefined;

  constructor(path: string | null, root: string | null, loginSessionId?: string) {
    this.loginSessionId = loginSessionId;
    this.path = path;
    this.root = root;
    if (!path) return;
    try {
      const file = CacheFile.parse(JSON.parse(readFileSync(path, "utf8")));
      if (file.managedRoot !== root) return;
      for (const [id, entry] of Object.entries(file.entries)) this.pending.set(id, entry);
    } catch {
      // First launch or an unreadable file. Discovery rebuilds the snapshot.
    }
  }

  restore(id: string, scope: string | undefined, now: number): CachedExecutor | undefined {
    const raw = this.pending.get(id);
    this.pending.delete(id);
    if (!raw) return;
    const parsed = CachedExecutor.safeParse(raw);
    if (!parsed.success) return;
    const entry = parsed.data;
    if (
      entry.scope !== scope ||
      entry.probedAt > now + 60_000 ||
      entry.readiness.probeFailure ||
      entry.readiness.catalogFallback
    )
      return;
    if (
      !["ready", "partial", "needs-login", "not-installed"].includes(entry.readiness.status) &&
      !(entry.attempt && entry.readiness.status === "error" && !entry.readiness.models.length)
    )
      return;
    this.records.set(id, entry);
    return entry;
  }

  get(id: string): CachedExecutor | undefined {
    return this.records.get(id);
  }

  forget(id: string): void {
    this.pending.delete(id);
    if (this.records.delete(id)) this.changed();
  }

  accept(
    info: ExecutorInfo,
    probedAt: number,
    scope: string | undefined,
    binary: { mtimeMs: number; size: number } | null,
  ): void {
    this.records.set(info.id, {
      readiness: {
        ...info.readiness,
        ...(info.auth ? { auth: info.auth } : {}),
        ...(info.environment !== undefined ? { environment: info.environment } : {}),
      },
      capabilities: info.capabilities,
      probedAt,
      scope,
      loginSessionId: this.loginSessionId,
      binaryMtimeMs: binary?.mtimeMs ?? null,
      binarySize: binary?.size ?? null,
    });
    this.changed();
  }

  // A failed probe or a first reduction only changes the recheck policy.
  // Keep the previous timestamp, installation fingerprint and complete model list.
  hide(id: string): void {
    const previous = this.records.get(id);
    if (!previous || previous.hidden) return;
    this.records.set(id, { ...previous, recheck: true, hidden: true, attempt: undefined, reduction: undefined });
    this.changed();
  }

  retain(id: string, attempt: NonNullable<CachedExecutor["attempt"]>, reduction?: string): void {
    const previous = this.records.get(id);
    if (!previous) return;
    this.records.set(id, {
      ...previous,
      loginSessionId: this.loginSessionId,
      recheck: true,
      reduction,
      hidden: false,
      attempt,
    });
    this.changed();
  }

  enrich(info: ExecutorInfo): void {
    const entry = this.records.get(info.id);
    if (!entry || info.readiness.catalogFallback || info.readiness.probeFailure || entry.recheck) return;
    entry.readiness = {
      ...entry.readiness,
      models: info.readiness.models,
      modelRevision: info.readiness.modelRevision,
    };
    entry.capabilities = info.capabilities;
    this.changed();
  }

  private changed(): void {
    if (!this.path) return;
    this.dirty = true;
    // Checkpoint completed probes even if a later CLI stalls. Coalesce bursts.
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), 750);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const path = this.path;
    if (!path || !this.dirty) return this.writes;
    this.dirty = false;
    this.writes = this.writes.then(async () => {
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        const payload = JSON.stringify({
          version: 3,
          managedRoot: this.root,
          entries: Object.fromEntries(this.records),
        });
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(tmp, payload, { mode: 0o600, flush: true });
        await rename(tmp, path);
      } catch (error) {
        this.dirty = true;
        console.warn("[executors] catalog checkpoint failed", (error as NodeJS.ErrnoException).code);
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
    return this.writes;
  }
}
