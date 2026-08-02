# Personal Knowledge Snapshot Synchronization Runbook

## Configure

Prefer a GitHub App installation token restricted to read-only Actions artifacts
for `Powerful-Artificial-Idiot/MyWay`. A fine-grained personal access token with
the same single-repository read scope is supported only as a transition. Keep all
values in the service environment, never in a `PUBLIC_*` variable or repository:

```text
PERSONAL_KNOWLEDGE_GITHUB_TOKEN
PERSONAL_KNOWLEDGE_GITHUB_OWNER
PERSONAL_KNOWLEDGE_GITHUB_REPOSITORY
PERSONAL_KNOWLEDGE_WORKFLOW
PERSONAL_KNOWLEDGE_ADMIN_TOKEN
MKG_PERSONAL_KNOWLEDGE_RUNTIME_DIR
```

Production startup fails closed when remote synchronization is partially
configured or when synchronization is configured without an admin token. Use a
random administration token of at least 24 characters.

## Dry run

Resolve a full commit SHA to one successful immutable workflow run and artifact,
then perform every validation without promotion:

```bash
npm run personal-knowledge:sync -- \
  --commit <FULL_COMMIT_SHA> \
  --dry-run
```

If a commit has multiple successful reruns, specify the immutable run and
artifact IDs:

```bash
npm run personal-knowledge:sync -- \
  --run-id <RUN_ID> \
  --artifact-id <ARTIFACT_ID> \
  --dry-run
```

## Promote and inspect

Remove `--dry-run` only after reviewing repository, commit, run, artifact, archive
hash, validation, and before/after snapshot output. Check the read-only status:

```bash
curl --fail http://127.0.0.1:<PORT>/api/personal-knowledge/status
```

The unauthenticated status response contains only the public active snapshot
identity and counts. Artifact IDs, synchronization state, tokens, provider
responses, and local paths are excluded.

## Rollback

Call the protected admin rollback endpoint with the internal admin token. Rollback
and synchronization share the filesystem lock, so either operation returns
`SYNC_IN_PROGRESS` while the other is active. Only previously validated immutable
versions can become active.

## Lock recovery

The lock contains an operation ID, start time, operation type, and process ID. A
lock younger than the configured one-hour threshold must not be removed. An old
lock is recovered only after the owning process is confirmed absent; an old lock
whose process is still alive remains active. A recovered lock is renamed to a
timestamped forensic record and the recovery is audited. Investigate the service
process and audit before manually changing any lock file.

## Invalid active recovery

At startup the active pointer and referenced artifact are revalidated. If invalid,
the service tries previous pointers newest-first. If no validated previous version
loads, the Personal Knowledge domain remains unavailable while manufacturing
repositories and APIs continue to start.

## Token rotation and audit

Rotate the GitHub and admin tokens independently in the external service secret
store, then restart the Agent API. Never paste tokens into commands retained by
shell history. Audit records may be inspected by action, immutable commit,
artifact ID, outcome, and failure code. They must not contain Authorization
headers, token values, provider response bodies, archive contents, or local paths.
