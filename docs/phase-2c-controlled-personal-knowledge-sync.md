# Phase 2C - Controlled Personal Knowledge Sync and Public Query

Phase 2C keeps the Personal website and Manufacturing Graph Explorer in separate repositories. The website publishes immutable, governed GitHub Actions artifacts. The Agent downloads an explicitly selected artifact, validates it, promotes it atomically, and serves a bounded read-only query projection.

## Controlled artifact synchronization

- GitHub App installation token is the preferred production credential. A fine-grained PAT scoped only to `MyWay` Actions read access is a transition option.
- Selection requires an immutable full commit SHA or explicit run/artifact identity.
- Archive size, entry count, expanded size, path traversal, symbolic links, redirects, content type, timeout, and authentication scope are bounded.
- Validation order is checksums, schema hash, manifest, snapshot schema/version/content hash, source commit, diagnostics, repository reconstruction, and smoke query.
- Candidate promotion uses the existing atomic active/previous model. A filesystem lock serializes sync and rollback, and restart recovery validates active before loading it.
- CLI and authenticated administration operations are documented in `docs/personal-knowledge-sync-runbook.md`.

## Public query boundary

The browser-facing endpoint is:

```text
POST /api/personal-knowledge/public-query
Content-Type: application/json
{ "query": "What projects relate to Knowledge Engineering?", "limit": 8 }
```

Contract `1.0.0` is defined in `packages/personal-knowledge-query-contract`. The portal pins a byte-identical JSON Schema fixture by SHA-256.

Controls:

- POST and JSON only;
- 16 KB body, 2-500 character query, maximum limit 10;
- fixed `personal-knowledge` domain and server-side allowlisted planner;
- bounded timeout and rate limit;
- same-origin proxy, with no wildcard CORS grant;
- strict Citation Validator remains the publication gate;
- unknown, unsupported, or uncited claims become `insufficient_evidence`;
- public response excludes source paths, Evidence Pack, Structured Trace, audit records, artifact IDs, and credentials.

The audit event stores request ID, governed query category, result count, outcome, latency, and snapshot prefix. Full visitor query persistence is disabled.

## Deliberate limits

There is no LLM, vector search, Neo4j dependency, webhook synchronization, multi-turn memory, public write-back, or production deployment in this phase. The manufacturing knowledge repository remains independent if Personal Knowledge is unavailable.
