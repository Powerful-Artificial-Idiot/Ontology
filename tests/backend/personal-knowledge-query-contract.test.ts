import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION, validatePublicPersonalKnowledgeQueryRequest } from "../../packages/personal-knowledge-query-contract/src/index";

const schemaBytes = readFileSync(resolve(process.cwd(), "packages/personal-knowledge-query-contract/schemas/1.0.0.schema.json"));
const schema = JSON.parse(schemaBytes.toString("utf8"));
const expectedSemanticSchemaHash = "5ea5ee97cb7448d4ba0d2902903c7e784b41cfc74108ee8f77787d2eb1371b90";

describe("public Personal Knowledge query contract", () => {
  it("pins the versioned schema and validates the strict request surface", () => {
    expect(PERSONAL_KNOWLEDGE_QUERY_CONTRACT_VERSION).toBe("1.0.0");
    expect(createHash("sha256").update(JSON.stringify(schema)).digest("hex")).toBe(expectedSemanticSchemaHash);
    expect(validatePublicPersonalKnowledgeQueryRequest({ query: "find content about Knowledge Engineering", limit: 10 }).valid).toBe(true);
    expect(validatePublicPersonalKnowledgeQueryRequest({ query: "find content", operation: "cypher" }).valid).toBe(false);
  });

  it("accepts the public response and rejects internal Evidence Pack fields", () => {
    const ajv = new Ajv2020({ strict: false, formats: { uri: true, "date-time": true } });
    ajv.addSchema(schema);
    const validate = ajv.getSchema(`${schema.$id}#/$defs/response`)!;
    const response = {
      contractVersion: "1.0.0",
      status: "answered",
      answer: "Supported answer.",
      citations: [{ id: "project.example", title: "Example", contentType: "project", sourceUrl: "https://zhi-yuan.space/projects/example", sourceCommit: "a".repeat(40), excerpt: "Evidence." }],
      snapshot: { schemaVersion: "0.1.0", sourceCommit: "a".repeat(40), contentHash: "b".repeat(64), loadedAt: "2026-07-30T00:00:00.000Z", objectCount: 1, relationCount: 1 },
      requestId: "request-1",
    };
    expect(validate(response)).toBe(true);
    expect(validate({ ...response, evidencePack: { internal: true } })).toBe(false);
  });
});
