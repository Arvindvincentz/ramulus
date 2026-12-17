// Host-registered Agent and Computer extension CLI commands.
import { resolveSingleTarget } from "../framework/client.ts";
import { listing } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";

export function registerExtensionCommands(registry: CommandRegistry): void {
  // ── extensions ──
  registry.register({
    family: "extensions",
    view: "list",
    subcommand: "",
    summary: "List Host-registered Agent and Computer extensions",
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const list = (await target.client.listHostExtensions?.()) ?? [];
        const rows = list.map((e) => ({
          id: e.manifest.id,
          kind: e.manifest.kind,
          version: e.manifest.version,
          status: e.readiness?.status ?? "unknown",
          ...e,
        }));
        return {
          ...listing(rows, parsed, env, target.label, (e) => ({
            id: e.id,
            title: e.kind,
            status: e.status,
            version: e.version,
          })),
          renderText: (data) =>
            (data as typeof rows)
              .map((e) => `${e.id.padEnd(28)} ${e.kind.padEnd(10)} v${e.version}  ${e.status}`)
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
}
