export const PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION = "1.0.0" as const;

export type PublicPersonalKnowledgeQueryRequest = {
  query: string;
  limit?: number;
};

export type PublicPersonalKnowledgeCitation = {
  id: string;
  title: string;
  contentType: string;
  sourceUrl: string;
  sectionTitle?: string;
  sourceCommit: string;
  excerpt: string;
};

export type PublicPersonalKnowledgeSnapshot = {
  schemaVersion: string;
  sourceCommit: string;
  contentHash: string;
  loadedAt: string;
  objectCount: number;
  relationCount: number;
};

type PublicResponseBase = {
  contractVersion: typeof PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION;
  requestId: string;
};

export type PublicPersonalKnowledgeQueryResponse =
  | (PublicResponseBase & { status: "answered"; answer: string; citations: PublicPersonalKnowledgeCitation[]; snapshot: PublicPersonalKnowledgeSnapshot })
  | (PublicResponseBase & { status: "insufficient_evidence"; explanation: string; citations: PublicPersonalKnowledgeCitation[]; snapshot: PublicPersonalKnowledgeSnapshot })
  | (PublicResponseBase & { status: "unavailable"; message: string });

export function validatePublicPersonalKnowledgeQueryRequest(value: unknown): { valid: true; value: PublicPersonalKnowledgeQueryRequest } | { valid: false; message: string } {
  if (!isRecord(value)) return { valid: false, message: "Request body must be a JSON object." };
  if (Object.keys(value).some((key) => key !== "query" && key !== "limit")) return { valid: false, message: "Request contains unsupported fields." };
  if (typeof value.query !== "string" || value.query.trim().length < 2 || value.query.trim().length > 500) return { valid: false, message: "query must contain 2 to 500 characters." };
  if (value.limit !== undefined && (!Number.isInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 10)) return { valid: false, message: "limit must be an integer from 1 to 10." };
  return { valid: true, value: { query: value.query.trim(), limit: value.limit as number | undefined } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
