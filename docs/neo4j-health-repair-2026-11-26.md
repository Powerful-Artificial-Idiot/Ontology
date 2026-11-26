# Neo4j healthcheck and Agent startup repair

Outcome: FIXED - WITH LIMITATIONS. The healthcheck/startup acceptance gates
passed; historical memory growth and intermittent non-probe CPU work remain
unattributed. No rollback was necessary.

## Scope and diagnosis

Production host: `139.196.109.86`. Service: `manufacturing-graph-explorer.service`.
Container: `neo4j-neo4j-1`; Compose project: `neo4j`.

The deployed application remains release
`95a0682d989e02e97216bd1e1ad83671de8de7a9`. This repair does not deploy the newer
local application bundle or change graph data, credentials, Nginx, CMS, SSH, or
other services.

Confirmed on 2026-11-26 (Asia/Shanghai):

- The original authenticated `cypher-shell` healthcheck had a 5-second Docker
  timeout and a 10-second interval. A separately bounded authenticated `RETURN 1`
  succeeded in approximately 8 seconds. Recent scheduled checks timed out with
  exit code -1, despite usable database authentication and queries.
- Before repair the consecutive failure count reached 11,834. The container had
  no restarts and `OOMKilled=false`.
- Samples showed short-lived cypher-shell JVMs alongside the main Neo4j JVM and
  CPU bursts. This demonstrates repeated probe overhead, not that all historical
  CPU load or memory growth was caused by healthchecks. Unbounded orphan-process
  accumulation was not established.
- Ten Agent restarts on November 24 were concentrated during boot while Neo4j
  connections failed. `After=docker.service` did not wait for database readiness.
- Retained logs did not establish OOM; incomplete historical logs cannot exclude
  earlier memory pressure. No swap or memory-limit settings were changed.

## Minimal changes

### Authenticated container readiness

`deploy/neo4j/compose.yml` retains an authenticated Bolt `RETURN 1` probe, not an
HTTP-only or TCP-only check. Credentials are supplied through the existing
environment and are no longer expanded into a password command-line argument.

| Setting | Before | After |
| --- | --- | --- |
| Interval after each check | 10 seconds | 60 seconds |
| Docker timeout | 5 seconds | 20 seconds |
| Internal process timeout | none | 15 seconds, force kill after 2 more seconds |
| Startup grace | 20 seconds | 180 seconds |
| Failure threshold | 12 | 3 |

`exec timeout --kill-after=2s` bounds the check process group before Docker's
outer timeout. The interval reduces repeated Java startup overhead; successful
authentication and query execution remain necessary for healthy status.

### Bounded Agent startup

The systemd unit runs `deploy/scripts/wait-for-neo4j.mjs` after the existing
configuration check and before the unchanged Agent server. The helper uses the
deployed `neo4j-driver`, performs an authenticated read-only `RETURN 1`, and waits
at most 180 seconds. Attempts are sequential, each bounded by 10 seconds, with a
3-second retry delay. Child probes are killed and reaped on deadline or
cancellation. Authentication/configuration failures fail promptly. No automatic
Mock fallback exists. `TimeoutStartSec=210` bounds systemd startup; the existing
runtime connectivity verification and restart policy remain in place.

The helper must be included in future release packages before installing this
unit. Manual `node dist-agent-api/server.mjs` execution bypasses the systemd
startup helper and retains its original fail-fast behavior.

## Production implementation and backup

The actual production Compose file is
`/opt/manufacturing-graph-explorer/current/deploy/neo4j/compose.yml`.
The active unit is `/etc/systemd/system/manufacturing-graph-explorer.service`.
The existing Compose executable is
`/home/deploy/.docker/cli-plugins/docker-compose`.

No existing Neo4j data backup was found in the inspected deployment backup
locations. Before changing configuration, Agent was stopped and Neo4j shut down
cleanly with exit code 0. A cold archive was created and its archive listing and
SHA-256 verified. This is an archive-integrity check, not a restore drill.

Backup directory (root-only, mode 0700):
`/opt/manufacturing-graph-explorer/backups/neo4j-health-20261126`

Contents include:

- `compose.original.yml` and `service.original`;
- `neo4j-data.cold.tar` (541,583,360 bytes);
- `neo4j-data.cold.tar.sha256`;
- `metadata.json`, `baseline.json`, and `observation.json` (sanitized);
- `rollback-image.yml` and `deploy-and-rollback.py`.

Cold archive SHA-256:
`6bb37b5fafcb6dd19a1abe8cbb70dbea533f35484ff813931a23d757fdffae7d`.
The archive contains private database state; do not publish it or add it to Git.

The container was recreated once with the exact existing local image:
`sha256:72b8a12d8f11134cdc690f734e947d1527c5717a22340c89152443a871a7f627`.
Production Compose pins this image ID; no image pull or version upgrade occurred.
The repository template retains its existing `neo4j:5.26-community` tag.

Both original mounts were retained:

- `/data`: named volume `neo4j_neo4j_data`;
- `/logs`: volume `080e010793fe90b4bb7f253a145d5535ef34de6e8b09f6f55f7fd8ce38a57dac`.

Agent started successfully at 14:00:00 CST after 10 startup probe attempts.
Those retries occurred inside `ExecStartPre`, not by restarting the Agent.

## Rollback

Only needed for a regression attributable to this change. From the operator's
workstation, run:

```sh
ssh aliyun-server 'python3 /opt/manufacturing-graph-explorer/backups/neo4j-health-20261126/deploy-and-rollback.py rollback'
```

The saved helper stops Agent, restores the original Compose and unit, reloads
systemd, recreates only the Neo4j service with the original pinned image and
existing volumes, and starts Agent. It does not restore or overwrite graph data.
Expect a short Agent/database outage. The original unhealthy-check behavior and
startup race will return. The newly installed startup script can remain unused.

Do not run a volume deletion, seed, prune, or a database restore as part of this
configuration rollback. The cold backup is a separate last-resort recovery
artifact, not something to restore over a running database.

## Validation

Local validation:

- 9 targeted startup tests: recovery, deadline, authentication fail-fast,
  cancellation, child reaping, mode validation, symlink entrypoint, and redaction.
- Full Vitest: 328 passed, 4 conditional live Neo4j tests skipped. First sandboxed
  attempt was blocked by local socket EPERM; rerun with loopback permitted and
  `MKG_NEO4J_TEST=0` passed. No production database or LLM tests were invoked.
- TypeScript, ESLint, Node syntax, deployment-template checks, and diff whitespace
  checks passed.

Production observation: November 26, 14:00:20-14:10:19 CST, 600 seconds of
observer runtime (598.69 seconds between first and last samples). Ten consecutive
scheduled authenticated checks passed, each taking 6.126-7.459 seconds. There
were no check timeouts, failed checks, container restarts, OOM kills, or unexpected
Agent restarts in this window. A final independent authenticated `RETURN 1`
process also exited successfully.

| Measurement | Before | After |
| --- | --- | --- |
| Health | unhealthy; failure streak 11,834 | healthy; failure streak 0 |
| Recorded scheduled checks | 7 distinct retained checks, all timed out | 10 consecutive successes |
| Container CPU sampled range (one-core %) | 0.26-184.37 | 0.49-121.89 |
| Container CPU sampled median (one-core %) | 48.235 | 0.78 |
| Container memory sampled range | 595.1-789.6 MiB | 503.5-550.6 MiB |
| Container PIDs sampled range (includes threads) | 56-98 | 54-61 |
| Agent restart counter | 10 historical boot restarts | 0 after controlled stop/start |

Before: six snapshots across 28.33 seconds, including retained healthcheck
history. After: 37 snapshots across about ten minutes. These windows and probe
phases differ: medians are not time-weighted CPU averages, and the lower memory
after recreation does not prove a memory leak was fixed. At 14:09:46 a 121.89%
CPU snapshot occurred without a sampled shell JVM; its cause was not established.
The result therefore does not attribute all CPU consumption to healthchecks.

A separate 110.57-second high-frequency process study measured 19.26% average
container CPU (100% means one logical CPU). It included scheduled JVM probes,
unlike sparse idle snapshots. A further 85.60-second parent/child study identified
one `org.neo4j.server.CommunityEntryPoint` and, during each of two checks, a
`CypherShellBoot` parent with a `shell.Main` child. All four short-lived check
processes exited before the study ended. Two simultaneous shell JVMs therefore
represent one probe's launcher/child pair, not overlapping probe generations.

Authenticated read-only counts before and after recreation both returned
93 nodes and 230 relationships. Image and both volume identities matched.
No graph mutation or seed was executed. Static website and CMS health entries
returned HTTP 200; Nginx and CMS stayed active. Agent live and ready endpoints
returned their normal responses. Ports 4175, 7474, and 7687 remain loopback-only.

Git closure: only the two deployment templates, new startup helper, its tests,
and this record were changed by this task. The pre-existing README change was
preserved byte-for-byte (SHA-256
`5695b429c8f2620dff901d92d2a17a5fefd4ac9fd438fdf91a6fa2e27800b837`).
At the end of the production repair, nothing was staged, committed, tagged, or
pushed. The deployed application release pointer itself was not advanced.
In a subsequent request on November 26, the user authorized a local Git baseline
for these five repair files, excluding the existing README change. That baseline
does not authorize a tag, remote push, or another production deployment.

## Remaining boundaries

The current `/health/ready` response uses startup-time Neo4j connectivity flags;
it is not a fresh authenticated query on every request. This repair does not
misrepresent that endpoint as continuous database validation. Authenticated
container probes and the independent read-only checks provide the database
readiness evidence for this repair; runtime repository errors remain errors.

Short observation cannot establish long-term stability or explain the previous
multi-week memory trend. Java probe startup still has a measurable CPU cost;
this change bounds and reduces it rather than eliminating Java probes.
No raw credentials, full environments, provider requests, or authorization
headers are stored in this record. The original production repair did not include
Git publication; the separately authorized local baseline is described above.
