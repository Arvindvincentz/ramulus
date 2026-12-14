import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCliLocalHostEntry } from "./host-service.ts";

describe("resolveCliLocalHostEntry", () => {
  it("honors RAMULUS_HOST_ENTRY override first", () => {
    const override = resolve("/custom/host/main.mjs");
    expect(resolveCliLocalHostEntry(resolve("/any/dir"), { RAMULUS_HOST_ENTRY: override }, () => false)).toBe(override);
  });

  it("resolves packaged Resources/host/main.mjs from Resources/cli and Resources/cli/chunks", () => {
    const packagedHost = resolve("/Applications/Ramulus.app/Contents/Resources/host/main.mjs");
    const exists = (p: string) => p === packagedHost;
    expect(resolveCliLocalHostEntry(resolve("/Applications/Ramulus.app/Contents/Resources/cli"), {}, exists)).toBe(
      packagedHost,
    );
    expect(
      resolveCliLocalHostEntry(resolve("/Applications/Ramulus.app/Contents/Resources/cli/chunks"), {}, exists),
    ).toBe(packagedHost);
  });

  it("resolves monorepo apps/host/src/main.ts from apps/cli/src", () => {
    const devHost = resolve("/repo/apps/host/src/main.ts");
    const exists = (p: string) => p === devHost;
    expect(resolveCliLocalHostEntry(resolve("/repo/apps/cli/src"), {}, exists)).toBe(devHost);
  });
});
