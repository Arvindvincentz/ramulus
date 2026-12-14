import { describe, expect, it } from "vitest";
import { classifyCompanionFailure } from "./failure.ts";

describe("classifyCompanionFailure", () => {
  it("classifies provider quota / billing errors", () => {
    expect(classifyCompanionFailure("402 insufficient_quota: billing balance exhausted").code).toBe("provider_quota");
    expect(classifyCompanionFailure("You exceeded your current quota").code).toBe("provider_quota");
  });

  it("classifies authentication errors", () => {
    expect(classifyCompanionFailure("401 Unauthorized: invalid_api_key").code).toBe("provider_auth");
    expect(classifyCompanionFailure("OAuth token expired — please re-login").code).toBe("provider_auth");
  });

  it("classifies rate limit errors and extracts retry-after delay", () => {
    const res = classifyCompanionFailure("429 Too Many Requests: rate_limit exceeded. Retry-After: 12");
    expect(res.code).toBe("provider_rate_limit");
    expect(res.retryAfterMs).toBe(12_000);
  });

  it("classifies network, executor, workspace, permission, cancelled, and silent failures", () => {
    expect(classifyCompanionFailure("fetch failed: ECONNRESET").code).toBe("provider_network");
    expect(classifyCompanionFailure("503 service unavailable").code).toBe("provider_unavailable");
    expect(classifyCompanionFailure("ENOENT: claude binary not found").code).toBe("executor_not_ready");
    expect(classifyCompanionFailure("workspace_unavailable: directory missing").code).toBe("workspace_unavailable");
    expect(classifyCompanionFailure("permission denied by policy").code).toBe("permission_denied");
    expect(classifyCompanionFailure("aborted by user", { status: "cancelled" }).code).toBe("cancelled");
    expect(classifyCompanionFailure("", { status: "completed", publicDelivery: "missing" }).code).toBe(
      "silent_no_reply",
    );
    expect(classifyCompanionFailure("something unexpected happened").code).toBe("unknown");
    expect(
      classifyCompanionFailure("Cannot read properties of undefined (reading 'executor')", {
        status: "failed",
        publicDelivery: "missing",
      }).code,
    ).toBe("unknown");
  });
});
