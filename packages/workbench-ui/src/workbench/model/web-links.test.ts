import { describe, expect, it } from "vitest";
import { isDevelopmentUrl, webTarget, webUrl } from "./web-links.ts";

describe("web link placement", () => {
  it("only handles ordinary web links", () => {
    for (const url of ["file:///tmp/data", "ramulus://agent/1", "javascript:alert(0)", "bad"])
      expect(webUrl(url)).toBeNull();
    for (const url of [
      "http://localhost:5173",
      "https://127.0.0.1",
      "http://[::1]:8080",
      "http://app.localhost",
      "http://0.0.0.0:8080",
    ])
      expect(isDevelopmentUrl(new URL(url))).toBe(true);
    expect(isDevelopmentUrl(new URL("https://localhost.example.com"))).toBe(false);
  });
  it("honors one-time choices before the device preference and automatic detection", () => {
    const dev = new URL("http://localhost:5173"),
      site = new URL("https://example.org");
    expect(webTarget(dev, "auto")).toBe("internal");
    expect(webTarget(site, "auto")).toBe("external");
    expect(webTarget(site, "auto", { server: true })).toBe("internal");
    expect(webTarget(dev, "external")).toBe("external");
    expect(webTarget(site, "internal", { target: "external" })).toBe("external");
    expect(webTarget(site, "external", { target: "internal" })).toBe("internal");
  });
});
