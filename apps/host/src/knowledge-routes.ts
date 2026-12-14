// HTTP REST routes for Knowledge Sources and Spec queries on the Host.
import {
  type CompanionTokenPrincipal,
  type DeviceGrant,
  KnowledgeDomain,
  KnowledgeRoutes,
  KnowledgeScope,
} from "@ramulus/core";
import type { Context, Hono } from "hono";
import type { AgentPrincipal } from "./application/agents/access.ts";
import { CommandError } from "./application/command-error.ts";
import { visibleKnowledgeSource, visibleWorkspace } from "./connections/scope.ts";
import type { HostInstance } from "./host.ts";

type KnowledgeErrorStatus = 400 | 401 | 403 | 404 | 409 | 500;

export interface KnowledgeRouteHelpers {
  grantOf: (c: Context) => DeviceGrant | null | undefined;
  agentPrincipalOf: (c: Context) => AgentPrincipal | null;
  companionPrincipalOf?: (c: Context) => CompanionTokenPrincipal | null;
  fail: (c: Context, status: KnowledgeErrorStatus, code: string, message: string) => Response;
}

function handleKnowledgeError(c: Context, err: unknown, fail: KnowledgeRouteHelpers["fail"]): Response {
  if (err instanceof CommandError) {
    const status: KnowledgeErrorStatus =
      err.code === "not_found" ? 404 : err.code === "forbidden" ? 403 : err.code === "conflict" ? 409 : 400;
    return fail(c, status, err.code, err.message);
  }
  return fail(c, 500, "internal_error", err instanceof Error ? err.message : String(err));
}

export function registerKnowledgeRoutes<E extends { Variables: Record<string, unknown> }>(
  app: Hono<E>,
  host: HostInstance,
  helpers: KnowledgeRouteHelpers,
): void {
  const { grantOf, agentPrincipalOf, companionPrincipalOf, fail } = helpers;

  const canReadSource = (c: Context, sourceId: string): boolean => {
    const source = host.repo.knowledgeSource(sourceId);
    if (!source) return false;
    const ap = agentPrincipalOf(c);
    if (ap) return host.knowledge.sourceVisibleToAgent(ap, source);
    const pp = companionPrincipalOf?.(c);
    if (pp) {
      if (pp.role !== "main") return false;
      if (source.scope === "global_shared" || !source.workspaceId) return true;
      return host.agentAccess.companionWorkspaceAccessFor(pp, source.workspaceId) !== "none";
    }
    const dg = grantOf(c);
    return !dg || visibleKnowledgeSource(host, dg, source);
  };

  // ── Sources & Search ──
  app.get(KnowledgeRoutes.sources, (c) => {
    try {
      const domainRaw = c.req.query("domain");
      const domain = domainRaw ? KnowledgeDomain.safeParse(domainRaw) : null;
      if (domain && !domain.success) return fail(c, 400, "invalid", "Invalid domain parameter");
      const ap = agentPrincipalOf(c);
      const pp = companionPrincipalOf?.(c);
      const dg = grantOf(c);
      let list = host.knowledge.listSources(domain?.success ? domain.data : undefined, ap);
      if (pp) {
        list = list.filter((source) => canReadSource(c, source.id));
      }
      if (dg) {
        list = list.filter((source) => visibleKnowledgeSource(host, dg, source));
      }
      return c.json(list);
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get(KnowledgeRoutes.search, (c) => {
    try {
      const q = (c.req.query("q") ?? "").trim();
      const domainRaw = c.req.query("domain");
      const scopeRaw = c.req.query("scope");
      const sourceId = c.req.query("sourceId") || undefined;
      const limit = Number.parseInt(c.req.query("limit") ?? "20", 10) || 20;
      const domain = domainRaw ? KnowledgeDomain.safeParse(domainRaw) : null;
      const scope = scopeRaw ? KnowledgeScope.safeParse(scopeRaw) : null;
      if (domain && !domain.success) return fail(c, 400, "invalid", "Invalid domain parameter");
      if (scope && !scope.success) return fail(c, 400, "invalid", "Invalid scope parameter");
      if (sourceId && !canReadSource(c, sourceId))
        return fail(c, 403, "forbidden", "Access denied for this knowledge source");
      const ap = agentPrincipalOf(c);
      const hits = host.knowledge.searchDocuments({
        query: q,
        ...(domain?.success ? { domain: domain.data } : {}),
        ...(scope?.success ? { scope: scope.data } : {}),
        ...(sourceId ? { sourceId } : {}),
        limit,
        principal: ap,
      });
      const dg = grantOf(c);
      const pp = companionPrincipalOf?.(c);
      if (dg || pp) {
        return c.json(hits.filter((h) => canReadSource(c, h.sourceId)));
      }
      return c.json(hits);
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/knowledge/sources/:id/history", async (c) => {
    try {
      const id = c.req.param("id");
      if (!canReadSource(c, id)) return fail(c, 403, "forbidden", "Access denied for this source's version history");
      const limit = Number.parseInt(c.req.query("limit") ?? "30", 10) || 30;
      return c.json(await host.knowledge.getSourceHistory(id, limit, c.req.raw.signal));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/knowledge/sources/:id/promote-preview", (c) => {
    try {
      const id = c.req.param("id");
      if (agentPrincipalOf(c) || companionPrincipalOf?.(c))
        return fail(c, 403, "forbidden", "Publishing to a project repository requires a human operator");
      const targetWorkspaceId = c.req.query("targetWorkspaceId") ?? "";
      const targetSubPath = c.req.query("targetSubPath") ?? "";
      if (!targetWorkspaceId || !targetSubPath) {
        return fail(c, 400, "invalid", "Provide targetWorkspaceId and targetSubPath");
      }
      const grant = grantOf(c);
      if (!canReadSource(c, id) || (grant && !visibleWorkspace(host, grant, targetWorkspaceId))) {
        return fail(c, 403, "forbidden", "Source or target workspace is outside device grant scope");
      }
      return c.json(host.knowledge.previewPromoteSource(id, targetWorkspaceId, targetSubPath));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  // ── Spec Routes ──
  app.get("/api/spec/sources/:id/tree", (c) => {
    try {
      const id = c.req.param("id");
      if (!canReadSource(c, id)) return fail(c, 403, "forbidden", "Access denied for this Spec source");
      return c.json(host.knowledge.getSpecTree(id));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/spec/changes/:id", (c) => {
    try {
      const ch = host.knowledge.getSpecChange(c.req.param("id"));
      if (!canReadSource(c, ch.sourceId)) return fail(c, 403, "forbidden", "Access denied for this Spec change");
      return c.json(ch);
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/spec/sources/:id/doc", (c) => {
    try {
      const sourceId = c.req.param("id");
      if (!canReadSource(c, sourceId)) return fail(c, 403, "forbidden", "Access denied for reading this Spec document");
      const relPath = c.req.query("path") ?? "";
      if (!relPath) return fail(c, 400, "invalid", "Provide path parameter");
      const workingCopyWorkspaceId = c.req.query("workingCopyWorkspaceId") || null;
      const grant = grantOf(c);
      if (grant && workingCopyWorkspaceId && !visibleWorkspace(host, grant, workingCopyWorkspaceId)) {
        return fail(c, 403, "forbidden", "Working copy is outside device grant scope");
      }
      const pp = companionPrincipalOf?.(c);
      if (
        pp &&
        workingCopyWorkspaceId &&
        host.agentAccess.companionWorkspaceAccessFor(pp, workingCopyWorkspaceId) === "none"
      ) {
        return fail(c, 403, "forbidden", "Working copy is outside Companion workspace scope");
      }
      const section = c.req.query("section") || null;
      return c.json(host.knowledge.getSpecDocument(sourceId, relPath, { workingCopyWorkspaceId, section }));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/spec/changes/:id/validate", (c) => {
    try {
      const ch = host.repo.specChange(c.req.param("id"));
      if (!ch) return fail(c, 404, "not_found", "Spec change not found");
      if (!canReadSource(c, ch.sourceId))
        return fail(c, 403, "forbidden", "Access denied for validating this Spec change");
      return c.json(host.knowledge.validateChange(ch.id));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get("/api/spec/changes/:id/archive-preview", (c) => {
    try {
      const ch = host.repo.specChange(c.req.param("id"));
      if (!ch) return fail(c, 404, "not_found", "Spec change not found");
      if (!canReadSource(c, ch.sourceId))
        return fail(c, 403, "forbidden", "Access denied for previewing this Spec archive");
      return c.json(host.knowledge.previewArchiveChange(ch.id));
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });

  app.get(KnowledgeRoutes.specComments, (c) => {
    try {
      const sourceId = c.req.query("sourceId") || undefined;
      const relPath = c.req.query("path") || undefined;
      const changeId = c.req.query("changeId") || undefined;
      const onlyOpen = c.req.query("open") === "1" || c.req.query("open") === "true";
      if (sourceId && !canReadSource(c, sourceId))
        return fail(c, 403, "forbidden", "Access denied for these Spec annotations");
      let list = host.repo.specComments({
        ...(sourceId ? { sourceId } : {}),
        ...(relPath ? { relPath } : {}),
        ...(changeId ? { changeId } : {}),
      });
      list = list.filter((th) => canReadSource(c, th.sourceId));
      if (onlyOpen) list = list.filter((th) => th.status === "open");
      return c.json(list);
    } catch (err) {
      return handleKnowledgeError(c, err, fail);
    }
  });
}
