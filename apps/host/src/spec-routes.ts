// Minimal HTTP REST routes for Specs on the Host (4 read endpoints; file I/O uses `/api/workspaces/:id/file`).
import { type CompanionTokenPrincipal, type DeviceGrant, SpecRoutes, SpecScope } from "@ramulus/core";
import type { Context, Hono } from "hono";
import type { AgentPrincipal } from "./application/agents/access.ts";
import { CommandError } from "./application/command-error.ts";
import { visibleSpec } from "./connections/scope.ts";
import type { HostInstance } from "./host.ts";

type SpecErrorStatus = 400 | 401 | 403 | 404 | 409 | 500;

export interface SpecRouteHelpers {
  grantOf: (c: Context) => DeviceGrant | null | undefined;
  agentPrincipalOf: (c: Context) => AgentPrincipal | null;
  companionPrincipalOf?: (c: Context) => CompanionTokenPrincipal | null;
  fail: (c: Context, status: SpecErrorStatus, code: string, message: string) => Response;
}

function handleSpecError(c: Context, err: unknown, fail: SpecRouteHelpers["fail"]): Response {
  if (err instanceof CommandError) {
    const status: SpecErrorStatus =
      err.code === "not_found" ? 404 : err.code === "forbidden" ? 403 : err.code === "conflict" ? 409 : 400;
    return fail(c, status, err.code, err.message);
  }
  return fail(c, 500, "internal_error", err instanceof Error ? err.message : String(err));
}

export function registerSpecRoutes<E extends { Variables: Record<string, unknown> }>(
  app: Hono<E>,
  host: HostInstance,
  helpers: SpecRouteHelpers,
): void {
  const { grantOf, agentPrincipalOf, companionPrincipalOf, fail } = helpers;

  const canReadSpec = (c: Context, specId: string): boolean => {
    const spec = host.repo.spec(specId);
    if (!spec) return false;
    const ap = agentPrincipalOf(c);
    if (ap) return host.specs.specVisibleToAgent(ap, spec);
    const cp = companionPrincipalOf?.(c);
    if (cp) {
      if (cp.role !== "main") return false;
      if (spec.scope === "global" || !spec.workspaceId) return true;
      return host.agentAccess.companionWorkspaceAccessFor(cp, spec.workspaceId) !== "none";
    }
    const dg = grantOf(c);
    return !dg || visibleSpec(host, dg, spec);
  };

  app.get(SpecRoutes.specs, (c) => {
    try {
      const ap = agentPrincipalOf(c);
      const cp = companionPrincipalOf?.(c);
      const dg = grantOf(c);
      let list = host.specs.listSpecs(ap);
      if (cp) list = list.filter((s) => canReadSpec(c, s.id));
      if (dg) list = list.filter((s) => visibleSpec(host, dg, s));
      return c.json(list);
    } catch (err) {
      return handleSpecError(c, err, fail);
    }
  });

  app.get(SpecRoutes.specSearch, (c) => {
    try {
      const q = (c.req.query("q") ?? "").trim();
      const scopeRaw = c.req.query("scope");
      const scope = scopeRaw ? SpecScope.safeParse(scopeRaw) : null;
      if (scope && !scope.success) return fail(c, 400, "invalid", "Invalid scope parameter");
      const limit = Number.parseInt(c.req.query("limit") ?? "30", 10) || 30;
      const ap = agentPrincipalOf(c);
      const hits = host.specs.searchSpecs({
        query: q,
        ...(scope?.success ? { scope: scope.data } : {}),
        limit,
        principal: ap,
      });
      const dg = grantOf(c);
      const cp = companionPrincipalOf?.(c);
      return c.json(dg || cp ? hits.filter((h) => canReadSpec(c, h.specId)) : hits);
    } catch (err) {
      return handleSpecError(c, err, fail);
    }
  });

  app.get("/api/specs/:id", (c) => {
    try {
      const id = c.req.param("id");
      if (!canReadSpec(c, id)) return fail(c, 404, "not_found", `Spec not found: ${id}`);
      return c.json(host.specs.requireSpec(id));
    } catch (err) {
      return handleSpecError(c, err, fail);
    }
  });

  app.get("/api/specs/:id/files", (c) => {
    try {
      const id = c.req.param("id");
      if (!canReadSpec(c, id)) return fail(c, 404, "not_found", `Spec not found: ${id}`);
      const workingCopyWorkspaceId = c.req.query("workingCopyWorkspaceId") || null;
      return c.json(host.specs.getSpecFiles(id, workingCopyWorkspaceId));
    } catch (err) {
      return handleSpecError(c, err, fail);
    }
  });

  app.get("/api/specs/:id/validate", (c) => {
    try {
      const id = c.req.param("id");
      if (!canReadSpec(c, id)) return fail(c, 404, "not_found", `Spec not found: ${id}`);
      return c.json(host.specs.validateSpecById(id));
    } catch (err) {
      return handleSpecError(c, err, fail);
    }
  });
}
