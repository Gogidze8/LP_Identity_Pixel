# Pixel identity project

Read `DEPLOYMENT.txt` and `docs/HANDOFF.md` before operations. The standalone
migration is in progress; `docs/STANDALONE.md` describes the target architecture.
Do not mistake staged Compose/env files for the running deployment. Until verified
cutover, do not broadly recreate services or start another resolver. Record actual
completion in `state/standalone-ready.json`; never manufacture a readiness marker.

Owns the three existing browser identity legs (li, fxf, td), identity HTTP capture,
replay, graph resolver and monitoring. The requested final Compose owns ClickHouse,
initialization, capture, worker, ingress and backup. IP/forms/company/partner API
live in /projects/LP_IP2Company. No cross-project source imports or symlinks.

Preserve provider JavaScript behavior, UUID/u validation, geo gate, pppid/run/browser
association and raw hash case. Browser and capture paths perform no graph enrichment;
only the resolver does. Only cdn.rktad.com and fortnum.leadpipe.com enter this collector;
IP/form hosts are rejected before capture. No form capture is served here. Provider
and browser identifiers stay unchanged; private database credentials are separate.

The user authorized independent copies of graph/reference, identity history and
results into this Compose's dedicated ClickHouse. The old capture and host databases
remain shared infrastructure and their originals must be preserved. Never recreate
rktad-backend casually: the IP partner queue firewall depends on its actual bridge.
Do not drop shared history, source data, grants or other accounts. Any legacy consumer
bridge is an inbound compatibility adapter, not a reason to keep runtime DB dependencies.

Credentials in secrets are private and must not enter Git, logs, command arguments
or images. Never print them. Use config files or HTTP authentication headers. The
B2 management credential is separate from the new bucket-scoped runtime credential;
never load management credentials into backup jobs or include them in archives.

Worker owns the original five-minute replay/resolver/monitor schedule and daily03:17
backfill, with preserved state/progress.json and backfill scheduling state. No identity
host cron remains. Completed checkpoint windows require acknowledged results; never
reset progress to hide lag. Provider yield/consumer scan-limit alerts predate the split
and remain visible. After changing deployment state, update DEPLOYMENT.txt and the
handoff so another agent can distinguish completed work from unfinished work.
