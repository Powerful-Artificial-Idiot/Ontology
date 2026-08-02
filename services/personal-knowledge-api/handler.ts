import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentAuditStore } from "../../packages/agent-core/src/index";
import type { AgentApiSecurityRuntime } from "../agent-api/security";
import type { PersonalKnowledgeSnapshotIngestionService } from "../../packages/snapshot-knowledge-repository/src/ingestion";
import type { PersonalKnowledgeSynchronizationService } from "../../packages/snapshot-knowledge-repository/src/synchronization";
import {
  PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION,
  validatePublicPersonalKnowledgeQueryRequest,
  type PublicPersonalKnowledgeCitation,
  type PublicPersonalKnowledgeQueryResponse,
  type PublicPersonalKnowledgeSnapshot,
} from "../../packages/personal-knowledge-query-contract/src/index";
import {
  PERSONAL_KNOWLEDGE_DOMAIN,
  PersonalKnowledgeQueryError,
  PersonalKnowledgeQueryService,
  type PersonalEvidenceItem,
  type PersonalKnowledgeQueryRequest,
} from "../../packages/snapshot-knowledge-repository/src/query";

export type PersonalKnowledgeApiRuntime = {
  ingestion: PersonalKnowledgeSnapshotIngestionService;
  query: PersonalKnowledgeQueryService;
  security: AgentApiSecurityRuntime;
  audit: AgentAuditStore;
  synchronization?: PersonalKnowledgeSynchronizationService;
  adminToken?: string;
  publicQueryTimeoutMs?: number;
  publicQueryRateLimit?: number;
};

export function createPersonalKnowledgeApiHandler(runtime: PersonalKnowledgeApiRuntime) {
  if (runtime.adminToken && runtime.adminToken.length < 24) throw new Error("Personal Knowledge administration token must contain at least 24 characters.");
  const adminAttempts = new Map<string, { count: number; resetAt: number }>();
  const publicAttempts = new Map<string, { count: number; resetAt: number }>();
  return async (request: IncomingMessage, response: ServerResponse, traceId: string): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api\/personal-knowledge\/?/, "");
    if (request.method === "OPTIONS") return send(response, 204, undefined, traceId);
    if (path === "status" && request.method === "GET") {
      const info = runtime.ingestion.getActiveSnapshotInfo();
      return send(response, 200, {
        available: Boolean(info),
        ...(info ? publicSnapshot(info) : {}),
      }, traceId);
    }
    if (path === "public-query") {
      if (request.method !== "POST") return send(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Use POST for public knowledge queries." }, traceId }, traceId, { Allow: "POST" });
      const clientKey = publicClientKey(request);
      if (!consumeRateLimit(publicAttempts, clientKey, runtime.publicQueryRateLimit ?? 20, 60_000)) {
        await recordPublicAudit(runtime, traceId, "rate_limited", 0, Date.now(), undefined);
        return send(response, 429, { error: { code: "RATE_LIMITED", message: "Public knowledge query rate limit exceeded." }, traceId }, traceId, { "Retry-After": "60" });
      }
      if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) return send(response, 415, { error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json." }, traceId }, traceId);
      const startedAt = Date.now();
      let body: unknown;
      try {
        body = await readBody(request, 16 * 1024);
      } catch {
        await recordPublicAudit(runtime, traceId, "invalid_request", 0, startedAt, undefined);
        return send(response, 400, { error: { code: "INVALID_REQUEST", message: "Request body exceeds 16 KB." }, traceId }, traceId);
      }
      const validation = validatePublicPersonalKnowledgeQueryRequest(body);
      if (!validation.valid) {
        await recordPublicAudit(runtime, traceId, "invalid_request", 0, startedAt, undefined);
        return send(response, 400, { error: { code: "INVALID_REQUEST", message: validation.message }, traceId }, traceId);
      }
      const info = runtime.ingestion.getActiveSnapshotInfo();
      if (!info?.sourceCommit) {
        const unavailable: PublicPersonalKnowledgeQueryResponse = { contractVersion: PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION, status: "unavailable", message: "The published knowledge snapshot is currently unavailable.", requestId: traceId };
        await recordPublicAudit(runtime, traceId, "unavailable", 0, startedAt, undefined);
        return send(response, 503, unavailable, traceId);
      }
      try {
        const result = await withTimeout(
          runtime.query.query({ domain: PERSONAL_KNOWLEDGE_DOMAIN, question: validation.value.query, limit: validation.value.limit }, "public-research-reader", traceId),
          runtime.publicQueryTimeoutMs ?? 5_000,
        );
        const citations = publicCitations(result.evidencePack.items, info.sourceCommit);
        const snapshot = publicSnapshot(info);
        if (!citations.length || !result.answer.claims.some((claim) => claim.classification === "fact" && claim.citations.length)) {
          const insufficient: PublicPersonalKnowledgeQueryResponse = {
            contractVersion: PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION,
            status: "insufficient_evidence",
            explanation: "No supported claim was found in the published knowledge snapshot.",
            citations,
            snapshot,
            requestId: traceId,
          };
          await recordPublicAudit(runtime, traceId, "insufficient_evidence", citations.length, startedAt, result.plan.operation);
          return send(response, 200, insufficient, traceId);
        }
        const answered: PublicPersonalKnowledgeQueryResponse = {
          contractVersion: PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION,
          status: "answered",
          answer: result.answer.summary,
          citations,
          snapshot,
          requestId: traceId,
        };
        await recordPublicAudit(runtime, traceId, "answered", citations.length, startedAt, result.plan.operation);
        return send(response, 200, answered, traceId);
      } catch (error) {
        if (error instanceof PersonalKnowledgeQueryError && ["EVIDENCE_INSUFFICIENT", "CITATION_INVALID", "UNSUPPORTED_OPERATION"].includes(error.code)) {
          const insufficient: PublicPersonalKnowledgeQueryResponse = {
            contractVersion: PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION,
            status: "insufficient_evidence",
            explanation: "No supported claim was found in the published knowledge snapshot.",
            citations: [],
            snapshot: publicSnapshot(info),
            requestId: traceId,
          };
          await recordPublicAudit(runtime, traceId, "insufficient_evidence", 0, startedAt, "unsupported-or-uncited");
          return send(response, 200, insufficient, traceId);
        }
        const timedOut = error instanceof Error && error.message === "PUBLIC_QUERY_TIMEOUT";
        await recordPublicAudit(runtime, traceId, timedOut ? "timeout" : "unavailable", 0, startedAt, undefined);
        const unavailable: PublicPersonalKnowledgeQueryResponse = { contractVersion: PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION, status: "unavailable", message: timedOut ? "The research query timed out. Please try again." : "The published knowledge service is currently unavailable.", requestId: traceId };
        return send(response, 503, unavailable, traceId);
      }
    }
    if (path.startsWith("admin/")) {
      if (!runtime.adminToken || !runtime.synchronization) return send(response, 503, { error: { code: "ADMIN_SYNC_UNAVAILABLE", message: "Personal Knowledge administration is not configured." }, traceId }, traceId);
      const clientKey = request.socket.remoteAddress ?? "unknown";
      if (!consumeRateLimit(adminAttempts, clientKey, 5, 60_000)) return send(response, 429, { error: { code: "RATE_LIMITED", message: "Personal Knowledge administration rate limit exceeded." }, traceId }, traceId);
      if (!validAdminAuthorization(request.headers.authorization, runtime.adminToken)) return send(response, 401, { error: { code: "ADMIN_AUTH_REQUIRED", message: "A valid internal administration token is required." }, traceId }, traceId);
      if (path === "admin/history" && request.method === "GET") return send(response, 200, { snapshots: runtime.ingestion.listPreviousSnapshots() }, traceId);
      if (path === "admin/rollback" && request.method === "POST") {
        const body = await readAdminBody(request, 16 * 1024).catch(() => undefined);
        if (!body || Object.keys(body).length) return send(response, 400, { error: { code: "INVALID_ROLLBACK_REQUEST", message: "Rollback accepts only an empty JSON object or an empty body." }, traceId }, traceId);
        try {
          return send(response, 200, { active: await runtime.synchronization.rollback() }, traceId);
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "ROLLBACK_FAILED";
          return send(response, code === "SYNC_IN_PROGRESS" ? 409 : 422, { error: { code, message: "Personal Knowledge rollback did not complete." }, traceId }, traceId);
        }
      }
      if (path === "admin/sync" && request.method === "POST") {
        if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) return send(response, 415, { error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json." }, traceId }, traceId);
        const body = await readAdminBody(request, 16 * 1024).catch(() => undefined);
        if (!body) return send(response, 400, { error: { code: "INVALID_SYNC_REQUEST", message: "Request body must be valid JSON within 16 KB." }, traceId }, traceId);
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

async function readAdminBody(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > limit) throw new Error("ADMIN_BODY_TOO_LARGE");
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error("ADMIN_BODY_INVALID");
  return value;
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

function publicClientKey(request: IncomingMessage): string {
  const remoteAddress = request.socket.remoteAddress ?? "unknown";
  if (remoteAddress !== "127.0.0.1" && remoteAddress !== "::1" && remoteAddress !== "::ffff:127.0.0.1") return remoteAddress;
  const forwarded = request.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded.at(-1) : forwarded?.split(",").at(-1);
  const candidate = value?.trim();
  return candidate && /^[a-f0-9:.]{3,64}$/iu.test(candidate) ? candidate : remoteAddress;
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

function send(response: ServerResponse, status: number, payload: unknown, traceId: string, additionalHeaders: Record<string, string> = {}): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Trace-Id": traceId,
    ...additionalHeaders,
  });
  response.end(payload === undefined ? undefined : JSON.stringify(payload));
}

function publicCitations(items: PersonalEvidenceItem[], sourceCommit: string): PublicPersonalKnowledgeCitation[] {
  return items.map((item) => ({
    id: item.personalKnowledge.canonicalId,
    title: item.personalKnowledge.title,
    contentType: item.personalKnowledge.objectType,
    sourceUrl: item.personalKnowledge.sourceUrl,
    sectionTitle: item.personalKnowledge.sectionTitle,
    sourceCommit,
    excerpt: item.excerpt,
  }));
}

function publicSnapshot(info: NonNullable<ReturnType<PersonalKnowledgeSnapshotIngestionService["getActiveSnapshotInfo"]>>): PublicPersonalKnowledgeSnapshot {
  if (!info.sourceCommit) throw new Error("PUBLIC_SNAPSHOT_IDENTITY_MISSING");
  return { schemaVersion: info.schemaVersion, sourceCommit: info.sourceCommit, contentHash: info.contentHash, loadedAt: info.loadedAt, objectCount: info.objectCount, relationCount: info.relationCount };
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("PUBLIC_QUERY_TIMEOUT")), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function recordPublicAudit(runtime: PersonalKnowledgeApiRuntime, traceId: string, outcome: string, resultCount: number, startedAt: number, category: string | undefined): Promise<void> {
  await runtime.audit.append({
    id: `audit.personal-public.${randomUUID()}`,
    traceId,
    actorId: "public-research-reader",
    action: "personal_public_query",
    resourceIds: ["domain.personal-knowledge"],
    outcome: outcome === "answered" ? "completed" : outcome === "rate_limited" || outcome === "invalid_request" ? "denied" : "failed",
    occurredAt: new Date().toISOString(),
    metadata: { category: category ?? "unclassified", resultCount, outcome, latencyMs: Date.now() - startedAt, snapshotVersion: runtime.ingestion.getActiveSnapshotInfo()?.sourceCommit?.slice(0, 12) ?? "unavailable" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
