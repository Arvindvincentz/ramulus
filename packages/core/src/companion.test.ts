import { describe, expect, it } from "vitest";
import { createDefaultCompanionInstanceConfig } from "./companion.ts";
import { ComputerScope } from "./computer.ts";

describe("Companion instance defaults", () => {
  it("enables the safe Computer scope for newly created Companions", () => {
    const config = createDefaultCompanionInstanceConfig({
      companionId: "companion_test",
      hostId: "host_test",
      dataEpoch: "epoch_test",
      workspacePath: "/tmp/companion-test",
    });

    expect(config.computerScope).toEqual(ComputerScope.parse({ blockPasswordFields: true }));
  });
});
