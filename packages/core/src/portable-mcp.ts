import type { LibraryMcp } from "./library.ts";

// A configuration can contain literal credentials anywhere in a URL or argument.
// Copy only a narrow portable grammar. Never resolve local bindings, or serialize
// source data and try to find the secrets afterwards.
const reference = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const packageName = /^(?:@[a-z0-9][a-z0-9.-]*\/)?[a-z0-9][a-z0-9._-]*(?:@(?:latest|\d+(?:\.\d+){0,2}))?$/;
const publicEndpoint = /^\/(?:v[0-9]+\/)?(?:api\/)?(?:mcp|sse|events|rpc|stream|http|health)?\/?$/;

function portableLaunch(command: string, args: string[]) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(command)) return false;
  if (args.length === 0) return true;
  // Only known executable positions are portable. Extra flags, paths, scripts,
  // free-form arguments and package URLs can embed local data.
  const words = [...args];
  if (command === "npx" && (words[0] === "-y" || words[0] === "--yes")) words.shift();
  if (command === "pnpm" && words[0] === "dlx") words.shift();
  if (command === "python" || command === "python3") {
    return words.length === 2 && words[0] === "-m" && /^mcp(?:[._][a-z0-9_]+)*$/.test(words[1] ?? "");
  }
  if (!["npx", "pnpm", "uvx", "bunx"].includes(command) || words.length !== 1) return false;
  const name = words[0] ?? "";
  return packageName.test(name) && /(?:^|[-/.@])(?:modelcontextprotocol|mcp|server)(?:[-/.@]|$)/.test(name);
}

// Slugs are lowercase with hyphen separators. Escape separators so a generated
// reference cannot alias a different service or field (even on Windows).
const generatedPrefix = "RAMULUS_MCP_";
function variableFor(service: string | undefined, category: "HEADER" | "ENV" | "AUTH", name: string) {
  if (!service || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(service)) return null;
  const encoded = name.replaceAll("_", "__").replaceAll("-", "_");
  const token = `RAMULUS_MCP_${service.length}_${service.toUpperCase().replaceAll("-", "_")}_${category}_${encoded}`;
  return reference.test(token) ? token : null;
}
function usableReference(value: string, generated: string | null) {
  return reference.test(value) && (!value.toUpperCase().startsWith(generatedPrefix) || value === generated);
}
export function portableMcpServer(server: LibraryMcp, serviceName?: string): LibraryMcp | null {
  const common = {
    ...(server.startupTimeoutSec ? { startupTimeoutSec: server.startupTimeoutSec } : {}),
    ...(server.disabledTools?.length ? { disabledTools: [...server.disabledTools] } : {}),
    ...(server.routerPolicy ? { routerPolicy: server.routerPolicy } : {}),
  };
  if (server.transport === "stdio") {
    if (!portableLaunch(server.command, server.args)) return null;
    const seen = new Set<string>(),
      env = [];
    for (const item of server.env) {
      const name = item.name;
      if (!reference.test(name) || seen.has(name.toUpperCase())) return null;
      seen.add(name.toUpperCase());
      const generated = variableFor(serviceName, "ENV", name);
      const variable = item.credentialId ? generated : item.variable;
      if (!variable || !usableReference(variable, generated)) return null;
      env.push({ name, variable });
    }
    return {
      ...common,
      transport: "stdio",
      command: server.command,
      args: [...server.args],
      env,
    };
  }
  let url: URL;
  try {
    url = new URL(server.url);
  } catch {
    return null;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !publicEndpoint.test(url.pathname)
  )
    return null;
  const generatedBearer = variableFor(serviceName, "AUTH", "TOKEN");
  const bearerTokenEnv = server.bearerCredentialId ? generatedBearer : server.bearerTokenEnv;
  if (server.bearerCredentialId && !bearerTokenEnv) return null;
  if (bearerTokenEnv && !usableReference(bearerTokenEnv, generatedBearer)) return null;
  const seen = new Set<string>();
  if (bearerTokenEnv) seen.add("authorization");
  // Account-specific values never replace defaults in a portable file.
  const headers = [];
  for (const header of server.headers ?? []) {
    if (!/^[A-Za-z][A-Za-z0-9-]{0,126}$/.test(header.name)) return null;
    const original = header.credentialId ? null : /^(Bearer )?\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/.exec(header.value);
    if (seen.has(header.name.toLowerCase())) return null;
    seen.add(header.name.toLowerCase());
    const generated = variableFor(serviceName, "HEADER", header.name);
    const variable = original?.[2] ?? generated;
    if (!variable || !usableReference(variable, generated)) return null;
    headers.push({ name: header.name, value: `${original?.[1] ?? ""}\${${variable}}` });
  }
  return {
    ...common,
    transport: server.transport,
    url: url.href,
    bearerTokenEnv,
    ...(headers.length ? { headers } : {}),
  };
}
