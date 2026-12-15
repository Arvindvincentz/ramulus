// Optional enterprise/managed Host policy enforcement & non-blocking audit helpers.
// Strictly no-op when `policyProvider` / `auditSink` are undefined (default OSS behavior).
import {
  BrowserRoutes,
  type Command,
  ComputerRoutes,
  type HostAuditRecord,
  type HostAuditSink,
  type HostPolicyProvider,
  PERMISSION_MODE_RANK,
  type PermissionMode,
} from "@ramulus/core";

export type PolicyDecision = { allowed: true } | { allowed: false; code: string; message: string };

const ALLOWED: PolicyDecision = { allowed: true };

const READ_ONLY_SAFE_COMMANDS = new Set<Command["type"]>(["agent.markRead", "companion.markRead"]);

/** Non-blocking audit sink emitter: swallows both sync throws and rejected promises. */
export function emitHostAudit(
  sink: HostAuditSink | undefined,
  record: Omit<HostAuditRecord, "timestamp"> & { timestamp?: number },
): void {
  if (!sink) return;
  try {
    const result = sink.record({
      timestamp: record.timestamp ?? Date.now(),
      ...record,
    });
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch(() => {
        // Audit sink failures must never disrupt Host availability.
      });
    }
  } catch {
    // Audit sink failures must never disrupt Host availability.
  }
}

function extractCommandMetadata(cmd: Command): {
  executors: string[];
  permissionModes: PermissionMode[];
  workspaceId?: string;
} {
  const executors: string[] = [];
  const permissionModes: PermissionMode[] = [];
  let workspaceId: string | undefined;

  if ("workspaceId" in cmd && typeof cmd.workspaceId === "string") {
    workspaceId = cmd.workspaceId;
  } else if ("targetWorkspaceId" in cmd && typeof cmd.targetWorkspaceId === "string") {
    workspaceId = cmd.targetWorkspaceId;
  }

  switch (cmd.type) {
    case "agent.create":
      executors.push(cmd.executor);
      permissionModes.push(cmd.permissionMode);
      break;
    case "agent.delegate":
      if (cmd.executor) executors.push(cmd.executor);
      permissionModes.push(cmd.permissionMode);
      break;
    case "assignment.apply":
      for (const node of cmd.nodes) {
        if (node.executor) executors.push(node.executor);
        permissionModes.push(node.permissionMode);
      }
      break;
    case "agent.handoff":
      if (cmd.executor) executors.push(cmd.executor);
      if (cmd.permissionMode) permissionModes.push(cmd.permissionMode);
      break;
    case "agent.fork":
      if (cmd.targetExecutor) executors.push(cmd.targetExecutor);
      break;
    case "agent.configure":
      if (cmd.executor) executors.push(cmd.executor);
      permissionModes.push(cmd.permissionMode);
      break;
    case "agent.switchExecutor":
      if (cmd.executor) executors.push(cmd.executor);
      if (cmd.permissionMode) permissionModes.push(cmd.permissionMode);
      break;
    case "agent.importNativeSession":
      permissionModes.push(cmd.permissionMode);
      break;
    case "schedule.create":
    case "schedule.update":
      if (cmd.spec.target.kind === "new") {
        executors.push(cmd.spec.target.executor);
        permissionModes.push(cmd.spec.target.permissionMode);
      }
      break;
    case "companion.create":
      if (cmd.mainExec?.executor) executors.push(cmd.mainExec.executor);
      if (cmd.workerExec?.executor) executors.push(cmd.workerExec.executor);
      if (cmd.permissionMode) permissionModes.push(cmd.permissionMode);
      break;
    case "spec.dispatch":
      if (cmd.executor) executors.push(cmd.executor);
      if (cmd.permissionMode) permissionModes.push(cmd.permissionMode);
      break;
    default:
      break;
  }

  return {
    executors,
    permissionModes,
    ...(workspaceId ? { workspaceId } : {}),
  };
}

/** Evaluates optional Host policy baseline and `checkAction` hook against a parsed Command. */
export function checkCommandPolicy(provider: HostPolicyProvider | undefined, cmd: Command): PolicyDecision {
  if (!provider) return ALLOWED;
  const baseline = provider.getBaseline();
  const { executors, permissionModes, workspaceId } = extractCommandMetadata(cmd);

  if (baseline) {
    if (
      baseline.readOnlyEnforced &&
      !READ_ONLY_SAFE_COMMANDS.has(cmd.type) &&
      !(cmd.type === "agent.reconcileUnknown" && cmd.mode === "check")
    ) {
      return {
        allowed: false,
        code: "policy_read_only",
        message: "Mutating commands are blocked while Host policy enforces read-only mode",
      };
    }

    if (baseline.disableComputer && cmd.type.startsWith("computer.")) {
      return {
        allowed: false,
        code: "policy_computer_disabled",
        message: "Computer use is disabled by Host policy",
      };
    }

    if (baseline.disableBrowser && cmd.type.startsWith("browser.")) {
      return {
        allowed: false,
        code: "policy_browser_disabled",
        message: "Browser use is disabled by Host policy",
      };
    }

    if (baseline.disallowedExecutors?.length) {
      const blocked = new Set(baseline.disallowedExecutors);
      for (const executor of executors) {
        if (blocked.has(executor)) {
          return {
            allowed: false,
            code: "policy_executor_disallowed",
            message: `Executor "${executor}" is disallowed by Host policy`,
          };
        }
      }
    }

    if (baseline.maxPermissionMode) {
      const maxRank = PERMISSION_MODE_RANK[baseline.maxPermissionMode];
      for (const mode of permissionModes) {
        if (PERMISSION_MODE_RANK[mode] > maxRank) {
          return {
            allowed: false,
            code: "policy_permission_exceeded",
            message: `Permission mode "${mode}" exceeds Host policy maximum "${baseline.maxPermissionMode}"`,
          };
        }
      }
    }
  }

  if (provider.checkAction) {
    const decision = provider.checkAction({
      action: cmd.type,
      ...(executors[0] ? { executor: executors[0] } : {}),
      ...(permissionModes[0] ? { permissionMode: permissionModes[0] } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    });
    if (!decision.allowed) return decision;
  }

  return ALLOWED;
}

/** Evaluates route-level policy guards (Computer, Browser, Public Hooks) when `policyProvider` is injected. */
export function checkRoutePolicy(provider: HostPolicyProvider | undefined, path: string): PolicyDecision {
  if (!provider) return ALLOWED;
  const baseline = provider.getBaseline();
  if (!baseline) return ALLOWED;

  if (baseline.disableComputer && (path === ComputerRoutes.base || path.startsWith(`${ComputerRoutes.base}/`))) {
    return {
      allowed: false,
      code: "policy_computer_disabled",
      message: "Computer routes are disabled by Host policy",
    };
  }

  if (baseline.disableBrowser && (path === BrowserRoutes.base || path.startsWith(`${BrowserRoutes.base}/`))) {
    return {
      allowed: false,
      code: "policy_browser_disabled",
      message: "Browser routes are disabled by Host policy",
    };
  }

  if (baseline.disablePublicHooks && /^\/api\/hooks\/public\/[^/]+$/.test(path)) {
    return {
      allowed: false,
      code: "policy_public_hooks_disabled",
      message: "Public hooks are disabled by Host policy",
    };
  }

  return ALLOWED;
}
