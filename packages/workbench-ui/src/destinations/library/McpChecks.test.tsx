import { createHostStore } from "@ramulus/client";
import type { LibraryEntry, McpHealthReport } from "@ramulus/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { summarizeChecks, useMcpChecks } from "./McpChecks.tsx";

function server(id: string): LibraryEntry {
  return {
    id,
    revision: 1,
    createdAt: 1,
    targets: [],
    resource: {
      kind: "mcp",
      name: id,
      server: { transport: "http", url: "https://example.org/mcp", bearerTokenEnv: null },
    },
  };
}
function report(entryId: string, status: McpHealthReport["status"] = "ok"): McpHealthReport {
  return { entryId, status, checkedAt: 1, step: "done", latencyMs: 5, error: null, tools: [], name: entryId };
}
function setup(rows: LibraryEntry[]) {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client);
  const check = vi.spyOn(client, "libraryMcpCheck");
  const { result, rerender } = renderHook(({ key, online, entries }) => useMcpChecks(entries, key, online), {
    initialProps: { key: "A", online: true, entries: rows },
    wrapper: ({ children }: { children: ReactNode }) => <HostProvider store={store}>{children}</HostProvider>,
  });
  return {
    check,
    result,
    rerender,
    close() {
      cleanup();
      store.stop();
      client.dispose();
    },
  };
}
it("deduplicates requests and retries only actionable failures from a partial response", async () => {
  const rows = ["ok", "auth", "timeout", "missing", "error", "off"].map(server);
  const off = rows.at(-1);
  if (off) off.offHere = true;
  const { check, result, close } = setup(rows);
  try {
    check.mockResolvedValueOnce([
      report("ok"),
      report("auth", "needs_auth"),
      report("timeout", "timeout"),
      report("error", "error"),
      report("extraneous"),
    ]);
    await act(async () => {
      await result.current.check([]);
      await result.current.check(["off", "deleted"]);
    });
    expect(check).not.toHaveBeenCalled();
    const ids = rows.map((e) => e.id);
    await act(async () => {
      await Promise.all([result.current.check(ids), result.current.check(ids.slice(0, 5))]);
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(result.current.reports.has("extraneous")).toBe(false);
    const summary = summarizeChecks(result.current.round ?? new Map(), rows);
    expect(summary.counts).toMatchObject({ ok: 1, needs_auth: 1, timeout: 1, error: 1, missing: 1, skipped: 1 });
    expect(summary.issues).toEqual(["auth", "timeout", "missing", "error"]);
    check.mockResolvedValueOnce(summary.retry.map((id) => report(id)));
    await act(async () => {
      await result.current.check(summary.retry);
    });
    expect(check.mock.calls.at(-1)?.[0]).toEqual(["timeout", "missing", "error"]);
  } finally {
    close();
  }
});
it("cancels and isolates stale results across host changes, revision bumps and reconnect", async () => {
  const rows = [server("same")];
  const { check, result, rerender, close } = setup(rows);
  try {
    let release: (results: McpHealthReport[]) => void = () => {};
    check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    let request: Promise<void> | undefined;
    act(() => {
      request = result.current.check(["same"]);
    });
    expect(result.current.checking.has("same")).toBe(true);
    rerender({ key: "B", online: true, entries: rows });
    check.mockResolvedValueOnce([report("same", "timeout")]);
    await act(async () => {
      await result.current.check(["same"]);
      release([report("same")]);
      await request;
    });
    expect(result.current.reports.get("same")?.status).toBe("timeout");
    rerender({ key: "B", online: false, entries: rows });
    await act(async () => {
      await result.current.check(["same"]);
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(result.current.reports.get("same")?.status).toBe("timeout");
    rerender({ key: "B", online: true, entries: rows.map((e) => ({ ...e, revision: 2 })) });
    expect(result.current.reports.has("same")).toBe(false);
  } finally {
    close();
  }
});

it("does not leave a healthy badge on an omitted response or restore stale data after a revision change", async () => {
  const rows = [server("ok")];
  const { check, result, rerender, close } = setup(rows);
  try {
    check.mockResolvedValueOnce([report("ok")]).mockResolvedValueOnce([]);
    await act(async () => result.current.check(["ok"]));
    expect(result.current.reports.get("ok")?.status).toBe("ok");
    await act(async () => result.current.check(["ok"]));
    expect(result.current.reports.get("ok")).toBeUndefined();
    expect(result.current.round?.get("ok")?.status).toBe("missing");
    rerender({ key: "A", online: true, entries: [{ ...server("ok"), revision: 4 }] });
    expect(summarizeChecks(result.current.round ?? new Map(), [{ ...server("ok"), revision: 4 }]).retry).toEqual([]);
  } finally {
    close();
  }
});
