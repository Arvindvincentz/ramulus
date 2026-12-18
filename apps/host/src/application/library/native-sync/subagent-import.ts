import { LibraryProfile, PackageSlug } from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";

// Native runtimes can reference unnamed inline MCP definitions as well as
// Library slugs. Keep only portable names, never embedded connection data.
function references(value: unknown) {
  if (!Array.isArray(value)) return [];
  const names = new Set<string>();
  for (const item of value) {
    const name = PackageSlug.safeParse(item);
    if (name.success) names.add(name.data);
  }
  return [...names];
}

export function importNativeSubagent(raw: string, name: string, toml: boolean): LibraryProfile {
  const yaml = toml ? null : parseFrontmatter(raw);
  const field = (key: string) => {
    if (yaml) {
      const val = yaml.data[key];
      return typeof val === "string" ? val.trim() : undefined;
    }
    const val = new RegExp(`^\\s*${key}\\s*=\\s*("(?:\\\\.|[^"\\\\])*")`, "m").exec(raw)?.[1];
    if (!val) return;
    try {
      return (JSON.parse(val) as string).trim();
    } catch {
      return;
    }
  };
  const description = field("description") || name;
  const model = field("model");
  const effort = field(toml ? "model_reasoning_effort" : "effort");
  const skills = references(yaml?.data.skills);
  const mcp = references(yaml?.data.mcpServers);
  const body =
    yaml?.body ??
    /^\s*developer_instructions\s*=\s*"""\r?\n?([\s\S]*?)\r?\n?"""/m.exec(raw)?.[1]?.trim() ??
    field("developer_instructions");
  return LibraryProfile.parse({
    kind: "profile",
    name,
    description: description.slice(0, 256),
    text: body || raw.trim(),
    access: "workspace",
    nativeSubagentEligible: true,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(skills.length ? { optionalLibrarySkills: skills } : {}),
    ...(mcp.length ? { optionalLibraryMcp: mcp } : {}),
  });
}

// Merge only supported metadata at the original destination. Native tool
// restrictions and other provider-specific fields stay in their source file.
export function preserveNativeFields(previous: string, generated: string, toml: boolean): string {
  const raw = previous.replaceAll("\r\n", "\n");
  if (toml) {
    // Codex writes the known settings at the root, before any tables.
    const stripped = raw.replace(/^\s*developer_instructions\s*=\s*"""[\s\S]*?"""[ \t]*(?:#.*)?$/m, "");
    const table = stripped.search(/^[ \t]*\[/m);
    const root = table === -1 ? stripped : stripped.slice(0, table);
    const nested = table === -1 ? "" : stripped.slice(table);
    const rest = (
      root
        .replace(
          /^\s*(?:name|description|model|model_reasoning_effort|developer_instructions)\s*=\s*"(?:\\.|[^"\\\n])*"[ \t]*(?:#.*)?$/gm,
          "",
        )
        .replace(/^# Managed by Ramulus Library$/m, "") + nested
    ).trim();
    return rest ? `${generated}\n${rest}\n` : generated;
  }
  const original = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw)?.[1];
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(generated)?.[1];
  if (!original || !header) return generated;
  const keys = new Set([...header.matchAll(/^([\w-]+):/gm)].map((m) => m[1]));
  const extra = original.split(/\n(?=[\w-]+:)/).filter((block) => {
    const key = /^([\w-]+):/.exec(block)?.[1];
    return !key || !keys.has(key);
  });
  return extra.length ? generated.replace(/^---\n/, () => `---\n${extra.join("\n")}\n`) : generated;
}
