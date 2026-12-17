import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createDesktopDeepLinkManager, extractDeepLinksAndFilesFromArgv, parseDesktopDeepLink } from "./deep-links.ts";

describe("Desktop deep links, argv extraction, and cold-launch queue", () => {
  it("parses supported ramulus:// deep links cleanly", () => {
    expect(parseDesktopDeepLink("ramulus://pair#code-123")).toEqual({
      url: "ramulus://pair#code-123",
      pairCode: "code-123",
    });
    expect(parseDesktopDeepLink("ramulus://pair?code=pair_456")).toEqual({
      url: "ramulus://pair?code=pair_456",
      pairCode: "pair_456",
    });
    expect(parseDesktopDeepLink("ramulus://invite#eyJhIjoxfQ")).toEqual({
      url: "ramulus://invite#eyJhIjoxfQ",
      invite: "ramulus-invite:eyJhIjoxfQ",
    });
    expect(parseDesktopDeepLink("ramulus://invite#ramulus-invite:tok_abc")).toEqual({
      url: "ramulus://invite#ramulus-invite:tok_abc",
      invite: "ramulus-invite:tok_abc",
    });
    expect(parseDesktopDeepLink("ramulus://invite?token=tok_query")).toEqual({
      url: "ramulus://invite?token=tok_query",
      invite: "ramulus-invite:tok_query",
    });
    expect(parseDesktopDeepLink("ramulus://host/host_alpha")).toEqual({
      url: "ramulus://host/host_alpha",
      hostId: "host_alpha",
    });
    expect(parseDesktopDeepLink("ramulus://agent/host_1/agent_2")).toEqual({
      url: "ramulus://agent/host_1/agent_2",
      hostId: "host_1",
      agentId: "agent_2",
    });
    expect(parseDesktopDeepLink("ramulus://agent/agent_only")).toEqual({
      url: "ramulus://agent/agent_only",
      agentId: "agent_only",
    });
    expect(parseDesktopDeepLink("ramulus://plan/s-nightly")).toEqual({
      url: "ramulus://plan/s-nightly",
      scheduleId: "s-nightly",
    });
    expect(parseDesktopDeepLink("ramulus://session/native/codex/019d9276-63aa-7f43-8a6b-111111111111")).toEqual({
      url: "ramulus://session/native/codex/019d9276-63aa-7f43-8a6b-111111111111",
    });
    expect(parseDesktopDeepLink("ramulus://coordination/cord-42")).toEqual({
      url: "ramulus://coordination/cord-42",
    });
    expect(parseDesktopDeepLink("ramulus://run/r-9")).toEqual({
      url: "ramulus://run/r-9",
    });
    expect(parseDesktopDeepLink("ramulus://auth/callback?code=rmc_123&state=st_abc")).toEqual({
      url: "ramulus://auth/callback?code=rmc_123&state=st_abc",
      cloudAuthCode: "rmc_123",
      cloudAuthState: "st_abc",
    });
    expect(parseDesktopDeepLink("ramulus://auth/callback?linked=github")).toEqual({
      url: "ramulus://auth/callback?linked=github",
      cloudAuthLinked: "github",
    });
    expect(parseDesktopDeepLink("ramulus://device?code=ABCD-EFGH")).toEqual({
      url: "ramulus://device?code=ABCD-EFGH",
      cloudDeviceCode: "ABCD-EFGH",
    });
    expect(parseDesktopDeepLink("ramulus://auth/callback")).toBeNull();
    const callback = "ramulus-nightly://auth/callback?code=rmc_nightly&state=st_nightly";
    expect(parseDesktopDeepLink(callback, "ramulus-nightly")).toMatchObject({
      cloudAuthCode: "rmc_nightly",
      cloudAuthState: "st_nightly",
    });
    expect(parseDesktopDeepLink(callback)).toBeNull();
    expect(parseDesktopDeepLink("ramulus://auth/callback?code=rmc_regular", "ramulus-nightly")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://device")).toBeNull();
  });

  it("normalizes the Nightly protocol before delivering deep links to Workbench", () => {
    expect(parseDesktopDeepLink("ramulus-nightly://pair#nightly-code", "ramulus-nightly")).toEqual({
      url: "ramulus://pair#nightly-code",
      pairCode: "nightly-code",
    });
    expect(parseDesktopDeepLink("ramulus://pair#stable-code", "ramulus-nightly")).toBeNull();

    const extracted = extractDeepLinksAndFilesFromArgv(["electron", "ramulus-nightly://pair#nightly-code"], {
      skipScriptArg: true,
      protocolScheme: "ramulus-nightly",
    });
    expect(extracted.deepLinks).toEqual([{ url: "ramulus://pair#nightly-code", pairCode: "nightly-code" }]);

    const manager = createDesktopDeepLinkManager({ protocolScheme: "ramulus-nightly" });
    expect(manager.enqueueDeepLink("ramulus-nightly://host/nightly-host")).toEqual({
      url: "ramulus://host/nightly-host",
      hostId: "nightly-host",
    });
    expect(manager.consumePendingDeepLinks()).toEqual([{ url: "ramulus://host/nightly-host", hostId: "nightly-host" }]);
  });

  it("rejects non-ramulus schemes, malformed URLs, control chars, and empty targets", () => {
    expect(parseDesktopDeepLink("")).toBeNull();
    expect(parseDesktopDeepLink("https://example.com/pair#123")).toBeNull();
    expect(parseDesktopDeepLink("file:///etc/passwd")).toBeNull();
    expect(parseDesktopDeepLink("javascript:alert(1)")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://pair")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://invite")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://host/")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://agent/")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://unknown/foo")).toBeNull();
    expect(parseDesktopDeepLink("ramulus://pair#abc\ndef")).toBeNull();
    expect(parseDesktopDeepLink(`ramulus://invite#${"a".repeat(20_000)}`)).toBeNull();
  });

  it("extracts deep links and file/directory paths from packaged and unpackaged argv", () => {
    const sampleFile = resolve("/Users/tester/notes.md");
    const packaged = extractDeepLinksAndFilesFromArgv([
      "/Applications/Ramulus.app/Contents/MacOS/Ramulus",
      "--allow-file-access-from-files",
      "-psn_0_12345",
      "ramulus://agent/host_1/agent_9",
      "ramulus://unknown/ignored",
      "/Users/tester/workspace",
      pathToFileURL(sampleFile).href,
      "C:\\Users\\tester\\project",
      "relative/ignored.txt",
    ]);
    expect(packaged.deepLinks).toEqual([
      { url: "ramulus://agent/host_1/agent_9", hostId: "host_1", agentId: "agent_9" },
    ]);
    expect(packaged.filePaths).toEqual(["/Users/tester/workspace", sampleFile, "C:\\Users\\tester\\project"]);

    const unpackaged = extractDeepLinksAndFilesFromArgv(
      ["/path/to/electron", "/path/to/out/main/index.js", "--dev", "ramulus://pair#xyz", "/tmp/report.pdf"],
      { skipScriptArg: true },
    );
    expect(unpackaged.deepLinks).toEqual([{ url: "ramulus://pair#xyz", pairCode: "xyz" }]);
    expect(unpackaged.filePaths).toEqual(["/tmp/report.pdf"]);
  });

  it("buffers cold-launch deep links and open-file events until drained, then pushes live", () => {
    const deliveredLinks: unknown[] = [];
    const deliveredFiles: unknown[] = [];
    let windowAvailable = true;

    const mgr = createDesktopDeepLinkManager({
      maxBuffered: 3,
      onDeepLink: (payload) => {
        if (!windowAvailable) return false;
        deliveredLinks.push(payload);
        return true;
      },
      onOpenFile: (payload) => {
        if (!windowAvailable) return false;
        deliveredFiles.push(payload);
        return true;
      },
    });

    // Cold launch: buffered before renderer drains
    expect(mgr.isReady()).toBe(false);
    mgr.enqueueDeepLink("ramulus://pair#first");
    mgr.enqueueDeepLink("ramulus://host/h1");
    mgr.enqueueOpenFile("/tmp/project", true);
    mgr.enqueueOpenFile("/tmp/readme.md", false);
    expect(deliveredLinks).toHaveLength(0);
    expect(deliveredFiles).toHaveLength(0);
    expect(mgr.pendingCounts()).toEqual({ deepLinks: 2, openFiles: 2 });

    // Drain marks manager ready and empties queues
    expect(mgr.consumePendingDeepLinks()).toEqual([
      { url: "ramulus://pair#first", pairCode: "first" },
      { url: "ramulus://host/h1", hostId: "h1" },
    ]);
    expect(mgr.consumePendingOpenFiles()).toEqual([
      { path: "/tmp/project", isDirectory: true },
      { path: "/tmp/readme.md", isDirectory: false },
    ]);
    expect(mgr.isReady()).toBe(true);
    expect(mgr.pendingCounts()).toEqual({ deepLinks: 0, openFiles: 0 });

    // Live delivery once ready
    mgr.enqueueDeepLink("ramulus://agent/a42");
    mgr.enqueueOpenFile("/tmp/file.txt", false);
    expect(deliveredLinks).toEqual([{ url: "ramulus://agent/a42", agentId: "a42" }]);
    expect(deliveredFiles).toEqual([{ path: "/tmp/file.txt", isDirectory: false }]);

    // If window is temporarily unavailable or closed, buffers again with bounded capacity
    windowAvailable = false;
    mgr.enqueueDeepLink("ramulus://host/h2");
    mgr.enqueueDeepLink("ramulus://host/h3");
    mgr.enqueueDeepLink("ramulus://host/h4");
    mgr.enqueueDeepLink("ramulus://host/h5");
    expect(mgr.consumePendingDeepLinks().map((item) => item.hostId)).toEqual(["h3", "h4", "h5"]);

    const resetSpy = vi.fn();
    mgr.markNotReady();
    expect(mgr.isReady()).toBe(false);
    expect(resetSpy).not.toHaveBeenCalled();
  });
});
