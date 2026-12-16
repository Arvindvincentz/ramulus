import { describe, expect, it } from "vitest";
import {
  detectDevServerFramework,
  evaluateDevServerHttpProbe,
  extractHtmlHeadMeta,
  isRamulusSupervisorCommand,
  parseLsofListening,
  parsePsProcessTable,
  resolveDevServerPresentation,
  shouldIgnoreDevServerCandidate,
} from "./dev-server-discovery.ts";

describe("dev-server discovery rules", () => {
  it("strips HTML comments, scripts, and SVG titles when extracting head metadata", () => {
    const opencodeHtml = `<!doctype html>
      <html>
        <head>
          <!-- data-sm lets the MetaProvider replace this pre-load title with the app's <Title> tags. -->
          <title data-sm>OpenCode</title>
          <!-- <link rel="icon" href="/commented-out.ico" /> -->
          <link rel="icon" type="image/x-icon" href="/icons/prod/favicon.ico" />
        </head>
        <body><svg><title>Icon Title</title></svg></body>
      </html>`;
    expect(extractHtmlHeadMeta(opencodeHtml, "http://127.0.0.1:49374/")).toEqual({
      title: "OpenCode",
      favicon: "http://127.0.0.1:49374/icons/prod/favicon.ico",
    });

    const scriptBeforeTitle = `<html><head><script>const s = "<title>Fake</title>";</script><title>Real &amp; Clean &#x2728;</title></head></html>`;
    expect(extractHtmlHeadMeta(scriptBeforeTitle, "http://127.0.0.1:5173/")).toEqual({
      title: "Real & Clean ✨",
      favicon: null,
    });
  });

  it("filters out Ramulus infrastructure, Agent CLI daemons, proxies, tunnels, and root-cwd LaunchAgents", () => {
    const ws = "/Users/alice/dev/ramulus";
    const noiseCases = [
      // Ramulus Host listener (same PID or main entry)
      {
        pid: 60371,
        process: "node",
        commandLine:
          "/Users/alice/Library/pnpm/node /Applications/Ramulus.app/Contents/Resources/host/main.mjs --port 4317",
        cwd: "/Users/alice/.ramulus",
        host: "127.0.0.1",
        port: 4317,
        workspaceMatch: false,
      },
      {
        pid: 67761,
        process: "node",
        commandLine: "/usr/local/bin/node /Users/alice/dev/ramulus/apps/host/src/main.ts --port 63871",
        cwd: ws,
        host: "127.0.0.1",
        port: 63871,
        workspaceMatch: true,
      },
      // Ramulus Supervisor
      {
        pid: 10501,
        process: "node",
        commandLine: "/usr/local/bin/node /Applications/Ramulus.app/Contents/Resources/app/out/main/supervisor.js {}",
        cwd: "/",
        host: "127.0.0.1",
        port: 61663,
        workspaceMatch: false,
      },
      // agy ACP subprocesses running inside the workspace
      {
        pid: 61648,
        process: "agy",
        commandLine: "/Users/alice/.local/bin/agy acp --disable-telemetry",
        cwd: ws,
        host: "127.0.0.1",
        port: 61640,
        workspaceMatch: true,
      },
      // cloudflared tunnel metrics server
      {
        pid: 61129,
        process: "cloudflared",
        commandLine: "/Users/alice/.ramulus/runtimes/cloudflared/bin/cloudflared tunnel --url http://127.0.0.1:61365",
        cwd: "/Users/alice/.ramulus",
        host: "127.0.0.1",
        port: 20241,
        workspaceMatch: false,
      },
      // Ramulbot Relay in Application Support
      {
        pid: 2327,
        process: "node",
        commandLine: "node /Users/alice/Library/Application Support/Ramulbot Relay/runtime/relay.mjs",
        cwd: "/Users/alice/Library/Application Support/Ramulbot Relay",
        host: "127.0.0.1",
        port: 17820,
        workspaceMatch: false,
      },
      // ZoroCloud Tailscale background helper
      {
        pid: 2316,
        process: "python3.13",
        commandLine: "python3.13 -I -B /Users/alice/Library/Application Support/ZoroCloud-Tailscale-86935/server.py",
        cwd: "/",
        host: "127.0.0.1",
        port: 58945,
        workspaceMatch: false,
      },
      // Hermes gateway spawned during ACP discovery
      {
        pid: 61610,
        process: "python3.14",
        commandLine: "/var/folders/g5/tmp/ramulus-acp-discovery-ImoO5O/tools/python3 -m hermes_cli.main gateway run",
        cwd: "/Users/alice/.hermes/hermes-agent",
        host: "127.0.0.1",
        port: 61871,
        workspaceMatch: false,
      },
      // OpenCode background daemon
      {
        pid: 81681,
        process: "opencode",
        commandLine: "/Users/alice/.local/toolchains/opencode serve --service",
        cwd: "/Users/alice",
        host: "127.0.0.1",
        port: 49374,
        workspaceMatch: false,
      },
    ];

    for (const candidate of noiseCases) {
      expect(shouldIgnoreDevServerCandidate(candidate), `${candidate.process}:${candidate.port}`).toBe(true);
    }

    // Real Vite dev server inside the ramulus repo MUST NOT be ignored!
    expect(
      shouldIgnoreDevServerCandidate({
        pid: 68421,
        process: "node",
        commandLine:
          "node /Users/alice/dev/ramulus/apps/web/node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173",
        cwd: "/Users/alice/dev/ramulus/apps/web",
        host: "127.0.0.1",
        port: 5173,
        workspaceMatch: true,
      }),
    ).toBe(false);

    // Real Next.js dev server in another project MUST NOT be ignored!
    expect(
      shouldIgnoreDevServerCandidate({
        pid: 70001,
        process: "node",
        commandLine: "node /Users/alice/dev/docs-site/node_modules/.bin/next dev -p 3000",
        cwd: "/Users/alice/dev/docs-site",
        host: "127.0.0.1",
        port: 3000,
        workspaceMatch: false,
      }),
    ).toBe(false);
  });

  it("gates HTTP probe responses strictly to real web apps and workspace APIs", () => {
    // Reject non-web / error noise
    expect(
      evaluateDevServerHttpProbe({ status: 400, contentType: "", workspaceMatch: true, isKnownDevServer: false })
        .accept,
    ).toBe(false);
    expect(
      evaluateDevServerHttpProbe({
        status: 401,
        contentType: "application/json",
        workspaceMatch: false,
        isKnownDevServer: false,
      }).accept,
    ).toBe(false);
    expect(
      evaluateDevServerHttpProbe({
        status: 404,
        contentType: "text/plain; charset=utf-8",
        workspaceMatch: false,
        isKnownDevServer: false,
      }).accept,
    ).toBe(false);
    expect(
      evaluateDevServerHttpProbe({
        status: 404,
        contentType: "application/json",
        workspaceMatch: false,
        isKnownDevServer: false,
      }).accept,
    ).toBe(false);
    expect(
      evaluateDevServerHttpProbe({
        status: 200,
        contentType: "application/json",
        workspaceMatch: false,
        isKnownDevServer: false,
      }).accept,
    ).toBe(false);

    // Accept HTML web pages (workspace & other local)
    expect(
      evaluateDevServerHttpProbe({
        status: 200,
        contentType: "text/html; charset=utf-8",
        workspaceMatch: true,
        isKnownDevServer: true,
      }),
    ).toEqual({
      accept: true,
      kind: "web",
    });
    expect(
      evaluateDevServerHttpProbe({
        status: 200,
        contentType: "text/html",
        workspaceMatch: false,
        isKnownDevServer: false,
      }),
    ).toEqual({
      accept: true,
      kind: "web",
    });

    // Accept Vite/Next compile-error overlay in active workspace
    expect(
      evaluateDevServerHttpProbe({
        status: 500,
        contentType: "text/html",
        workspaceMatch: true,
        isKnownDevServer: true,
      }),
    ).toEqual({
      accept: true,
      kind: "web",
    });

    // Accept workspace API returning 200 JSON as kind="api"
    expect(
      evaluateDevServerHttpProbe({
        status: 200,
        contentType: "application/json",
        workspaceMatch: true,
        isKnownDevServer: false,
      }),
    ).toEqual({
      accept: true,
      kind: "api",
    });
  });

  it("detects frameworks, parses ps/lsof output, and formats clean titles and project names", () => {
    expect(detectDevServerFramework("node", "node apps/web/node_modules/vite/bin/vite.js")).toEqual({
      framework: "Vite",
      isKnownDevServer: true,
    });
    expect(detectDevServerFramework("node", "node server.js", { poweredBy: "Next.js" })).toEqual({
      framework: "Next.js",
      isKnownDevServer: true,
    });
    expect(
      detectDevServerFramework(
        "node",
        "/Users/alice/Library/pnpm/nodejs/24.21.0/bin/node /Users/alice/dev/app/server.mjs",
        { poweredBy: "Hono" },
      ),
    ).toEqual({
      framework: "Hono",
      isKnownDevServer: true,
    });
    expect(
      isRamulusSupervisorCommand("node /Applications/Ramulus.app/Contents/Resources/app/out/main/supervisor.js"),
    ).toBe(true);

    const ps = parsePsProcessTable("  68421     1 /usr/local/bin/node vite.js --port 5173\n");
    expect(ps.get(68421)).toEqual({
      pid: 68421,
      ppid: 1,
      commandLine: "/usr/local/bin/node vite.js --port 5173",
    });

    const lsof = parseLsofListening("p12\ncGoogle\\x20Chrome\nn127.0.0.1:9222\np99\ncnode\nn127.0.0.1:5173\n");
    expect(lsof[0]?.process).toBe("Google Chrome");
    expect(lsof[1]?.port).toBe(5173);

    expect(
      resolveDevServerPresentation({
        htmlTitle: null,
        framework: "Vite",
        process: "node",
        cwd: "/Users/alice/dev/ramulus/apps/web",
        workspacePath: "/Users/alice/dev/ramulus",
        workspaceMatch: true,
        port: 5173,
      }),
    ).toEqual({
      title: "apps/web · Vite",
      projectName: "apps/web",
    });

    expect(
      resolveDevServerPresentation({
        htmlTitle: "Docs",
        framework: "Astro",
        process: "node",
        cwd: "/Users/alice/dev/my-docs",
        workspacePath: "/Users/alice/dev/ramulus",
        workspaceMatch: false,
        port: 4321,
      }),
    ).toEqual({
      title: "Docs",
      projectName: "my-docs",
    });
  });

  it("decodes HTML entities in a single pass and strips nested comments in extractHtmlHeadMeta", () => {
    const meta = extractHtmlHeadMeta(
      "<!<!-- nested -->--><head><title>A &amp;lt; B &amp; C</title></head>",
      "http://127.0.0.1:5173",
    );
    expect(meta.title).toBe("A &lt; B & C");
  });
});
