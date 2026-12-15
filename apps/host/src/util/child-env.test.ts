import { describe, expect, it } from "vitest";
import { runHookDryRun } from "../application/library/hook-test.ts";
import { stripHostInternalChildEnv } from "./child-env.ts";

describe("stripHostInternalChildEnv", () => {
  it("strips Host-internal Electron and supervisor variables while preserving user environment", () => {
    const cleaned = stripHostInternalChildEnv(
      {
        PATH: "/usr/bin",
        CUSTOM_VAR: "keep",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_CHANNEL_FD: "4",
        NODE_CHANNEL_SERIALIZATION_MODE: "json",
        RAMULUS_MANAGED_INSTANCE_ID: "inst-1",
        RAMULUS_MANAGED_MAINTENANCE: "1",
        RAMULUS_MANAGED_HOST_ID: "host-1",
        RAMULUS_AGENT_TOKEN: "tok-1",
      },
      ["RAMULUS_AGENT_TOKEN"],
    );
    expect(cleaned).toEqual({
      PATH: "/usr/bin",
      CUSTOM_VAR: "keep",
    });
  });

  it("strips Host-internal variables from Library Hook dry-run subprocesses", async () => {
    const result = await runHookDryRun(
      {
        kind: "hook",
        name: "Env Check",
        event: "on-prompt",
        matcher: "",
        command:
          'printf "%s|%s|%s|%s" "$ELECTRON_RUN_AS_NODE" "$RAMULUS_MANAGED_MAINTENANCE" "$RAMULUS_HOOK_DRY_RUN" "$KEEP_HOOK_VAR"',
        timeout: 5,
      },
      process.cwd(),
      {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        KEEP_HOOK_VAR: "ok",
        ELECTRON_RUN_AS_NODE: "1",
        RAMULUS_MANAGED_MAINTENANCE: "1",
        RAMULUS_MANAGED_INSTANCE_ID: "inst-1",
        RAMULUS_MANAGED_HOST_ID: "host-1",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe("||1|ok");
  });
});
