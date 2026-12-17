import { describe, expect, it } from "vitest";
import { Host } from "./model.ts";

describe("Host compatibility metadata", () => {
  const baseHost = {
    id: "host_12345678",
    name: "Local Host",
    kind: "local" as const,
    status: "online" as const,
    version: "1.2.3-nightly.4",
  };

  it("accepts optional compatibility and full build SHA metadata", () => {
    expect(
      Host.parse({
        ...baseHost,
        compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] },
        buildSha: "a".repeat(40),
      }),
    ).toMatchObject({
      compatibility: { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] },
      buildSha: "a".repeat(40),
    });
  });

  it("keeps the metadata optional for existing Host summaries", () => {
    expect(Host.parse(baseHost)).toMatchObject(baseHost);
    expect(() => Host.parse({ ...baseHost, buildSha: "short" })).toThrow();
  });
});
