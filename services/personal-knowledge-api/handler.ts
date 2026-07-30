import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentAuditStore } from "../../packages/agent-core/src/index";
import type { AgentApiSecurityRuntime } from "../agent-api/security";
import type { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import type { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";
import {
  PERSONAL_KNOWLEDGE_DOMAIN,
  PersonalKnowledgeQueryError,
  PersonalKnowledgeQueryService,
  type PersonalKnowledgeQueryRequest,
} from "../../packages/snapshot-knowledge-repository/src/query";

export type PersonalKnowledgeApiRuntime = {
  ingestion: PersonalKnowledgeSnapshotIngestionService;
  query: PersonalKnowledgeQueryService;
  security: AgentApiSecurityRuntime;
  audit: AgentAuditStore;
  synchronization?: PersonalKnowledgeSynchronizationService;
  adminToken?: string;
};

export function createPersonalKnowledgeApiHandler(runtime: PersonalKnowledgeApiRuntime) {
  const adminAttempts = new Map<string, { count: number; resetAt: number }>();
  return async (request: IncomingMessage, response: ServerResponse, traceId: string): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api\/personal-knowledge\/?/, "");
    if (request.method === "OPTIONS") return send(response, 204, undefined, traceId);
    if (path === "status" && request.method === "GET") {
      const info = runtime.ingestion.getActiveSnapshotInfo();
      return send(response, 200, {
        available: Boolean(info),
        ...(info ?? {}),
        sync: runtime.synchronization?.getStatus() ?? { inProgress: false },
      }, traceId);
    }
    if (path.startsWith("admin/")) {
      if (!runtime.adminToken || !runtime.synchronization) return send(response, 503, { error: { code: "ADMIN_SYNC_UNAVAILABLE", message: "Personal Knowledge administration is not configured." }, traceId }, traceId);
      const clientKey = request.socket.remoteAddress ?? "unknown";
      if (!consumeRateLimit(adminAttempts, clientKey, 5, 60_000)) return send(response, 429, { error: { code: "RATE_LIMITED", message: "Personal Knowledge administration rate limit exceeded." }, traceId }, traceId);
      if (!validAdminAuthorization(request.headers.authorization, runtime.adminToken)) return send(response, 401, { error: { code: "ADMIN_AUTH_REQUIRED", message: "A valid internal administration token is required." }, traceId }, traceId);
      if (path === "admin/history" && request.method === "GET") return send(response, 200, { snapshots: runtime.ingestion.listPreviousSnapshots() }, traceId);
      if (path === "admin/rollback" && request.method === "POST") return send(response, 200, { active: await runtime.synchronization.rollback() }, traceId);
      if (path === "admin/sync" && request.method === "POST") {
        const body = await readBody(request, 16 * 1024);
        const validation = validateSyncRequest(body);
        if (validation.error) return send(response, 400, { error: { code: "INVALID_SYNC_REQUEST", message: validation.error }, traceId }, traceId);
        try {
          return send(response, 200, await runtime.synchronization.synchronize(validation.selector!, validation.dryRun), traceId);
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "SYNC_FAILED";
          const status = code === "SYNC_IN_PROGRESS" ? 409 : 422;
          return send(response, status, { error: { code, message: "Personal Knowledge synchronization did not complete." }, traceId }, traceId);
        }
      }
      return send(response, 404, { error: { code: "NOT_FOUND", message: "Personal Knowledge administration route not found." }, traceId }, traceId);
    }
    if (path === "query" && request.method === "POST") {
      const authorization = await runtime.security.authenticator.authenticate(request, traceId);
      const domains = new Set(authorization.principal.domainIds.map((value) => value.toLowerCase()));
      if (!domains.has("*") && !domains.has(PERSONAL_KNOWLEDGE_DOMAIN)) {
        await runtime.audit.append({
          id: `audit.personal.${randomUUID()}`,
          traceId,
          actorId: authorization.principal.id,
          action: "personal_query_rejected",
          resourceIds: ["domain.personal-knowledge"],
          outcome: "denied",
          occurredAt: new Date().toISOString(),
          metadata: { reason: "domain-denied" },
        });
        return send(response, 403, { error: { code: "AUTHORIZATION_DENIED", message: "The principal cannot access the personal-knowledge domain." }, traceId }, traceId);
      }
      const body = await readBody(request, 64 * 1024);
      if (!isRecord(body)) return send(response, 400, { error: { code: "INVALID_REQUEST", message: "Request body must be a JSON object." }, traceId }, traceId);
      try {
        const result = await runtime.query.query(body as PersonalKnowledgeQueryRequest, authorization.principal.id, traceId);
        return send(response, 200, result, traceId);
      } catch (error) {
        if (error instanceof PersonalKnowledgeQueryError) {
          const status = error.code === "SNAPSHOT_UNAVAILABLE" ? 503 : error.code === "DOMAIN_MISMATCH" ? 409 : error.code === "INVALID_REQUEST" ? 400 : 422;
          return send(response, status, { error: { code: error.code, message: error.message }, traceId }, traceId);
        }
        throw error;
      }
    }
    send(response, 404, { error: { code: "NOT_FOUND", message: "Personal Knowledge route not found." }, traceId }, traceId);
  };
}

async function readBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > limit) throw new PersonalKnowledgeQueryError("INVALID_REQUEST", "Request body exceeds the configured limit.");
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function validAdminAuthorization(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7));
  const configured = Buffer.from(expected);
  return supplied.length === configured.length && timingSafeEqual(supplied, configured);
}

function consumeRateLimit(store: Map<string, { count: number; resetAt: number }>, key: string, maximum: number, windowMs: number): boolean {
  const now = Date.now();
  const current = store.get(key);
  if (!current || current.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  current.count += 1;
  return current.count <= maximum;
}

function validateSyncRequest(value: unknown): { selector?: { commitSha?: string; workflowRunId?: number; artifactId?: number }; dryRun: boolean; error?: string } {
  if (!isRecord(value)) return { dryRun: false, error: "Request body must be a JSON object." };
  const allowed = new Set(["commitSha", "workflowRunId", "artifactId", "dryRun"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return { dryRun: false, error: "Request contains unsupported fields." };
  if (value.commitSha !== undefined && (typeof value.commitSha !== "string" || !/^[a-f0-9]{40}$/i.test(value.commitSha))) return { dryRun: false, error: "commitSha must be a full hexadecimal commit SHA." };
  for (const key of ["workflowRunId", "artifactId"] as const) if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || Number(value[key]) < 1)) return { dryRun: false, error: `${key} must be a positive integer.` };
  if (value.dryRun !== undefined && typeof value.dryRun !== "boolean") return { dryRun: false, error: "dryRun must be boolean." };
  if (!value.commitSha && !value.workflowRunId) return { dryRun: false, error: "An immutable commitSha or workflowRunId is required." };
  if (value.artifactId && !value.workflowRunId) return { dryRun: false, error: "artifactId requires workflowRunId." };
  return { selector: { commitSha: value.commitSha as string | undefined, workflowRunId: value.workflowRunId as number | undefined, artifactId: value.artifactId as number | undefined }, dryRun: value.dryRun === true };
}

function send(response: ServerResponse, status: number, payload: unknown, traceId: string): void {
  response.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Trace-Id": traceId,
  });
  response.end(payload === undefined ? undefined : JSON.stringify(payload));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
