# Managed offline Discogs verification

This is an operator-controlled metadata job. It reads an already downloaded,
official SHA-pinned CC0 release dump and a frozen public-catalog JSONL export.
It downloads no recordings, uses no provider/account credentials or database,
and does not restart the relay, rooms, or the normal hourly Discover worker.
Its results remain release-context genre/style candidates, not recording/work
identity or song-level truth. Unknown and conflicting classifications remain
unknown under the existing reviewed projection policy.

The earlier generic CLI exit did not establish a parser failure. Read-only
diagnostics passed the complete-release failure window through the original
extractor. Do not increase a parser limit or publish partial evidence on that
basis. The typed receipts below distinguish an abort, pin, parser, I/O, output,
capacity or supervisor failure on a subsequent complete run.

## Installation and authority

Install the reviewed Python supervisor as root-owned, non-writable
`/opt/tpv-discogs-extract/discogs-job.py`, with its bundled extractor at
`/opt/tpv-discogs-extract/discogs-bulk.mjs`. The fixed Node executable is
`/opt/tpv-discover-refresh/node`. Build the extractor from the reviewed source:

```sh
npx --no-install esbuild deploy/song-metadata/discogs-bulk.ts --bundle --platform=node --format=esm --outfile=release/discogs-bulk.mjs
```

Provision a dedicated system identity **tpv-discogs-extract**, with its own
group, `/nonexistent` home and no login shell. Give it no credentials, account
or database grants, or access to live Discover state. Do not reuse the hourly
worker identity. Only its per-attempt `work` directory belongs to this parser
identity. The existing **tpv-discover-refresh** group receives read access only
to the final root-sealed metadata file.

The supervisor stays root to open the pinned private archive, acquire a kernel
lock, drop the parser's supplementary groups/GID/UID and seal a verified result.
Both units intentionally use systemd's default root identity without an explicit
`User=root`: on the validated systemd 255 sandbox the explicit setting reduced
the live capability set despite the same bounding set. No ambient capability
is added. After dropping identity, the parser must prove exact UID/GID, empty
supplementary groups, zero effective/permitted/ambient capabilities and active
no-new-privileges before XML execution. The bounded intake read helper likewise
proves zero capabilities before it can receive or read a file list.
It never decompresses or parses XML. It passes an existing read-only gzip file
descriptor as stdin; no chmod, ownership or ACL change is made to that source.
The child environment contains only PATH, locale, timezone, `/nonexistent` HOME
and its private TMPDIR. It inherits no credentials or arbitrary Node options.

The service has no network namespace access, blocks raw device opens and masks
live Discover/catalog credential, database and state paths. Device metadata
remains visible for the exact UUID/mountpoint check; `PrivateDevices=yes` would
hide `/dev/disk/by-uuid` and break that check. Root's explicit capabilities are
limited to UID/GID dropping, ownership, private-file reading and signalling its
owned parser tree. The dropped parser retains none of those capabilities.

Before production use, rehearse the exact service sandbox with a fictional
gzip/catalog/config in an isolated transient unit. Prove both the unprivileged
stdin parse and final seal, source non-readability by pathname, credential/state
denials, network denial, matching mount identity, timeout, descendant quiescence,
and no public or database writes. Source tests are not that installed proof.

## Pinned configuration and admission

Use `discogs-job.config.example.json` only as a template; all zero pins and the
example byte lengths must be replaced from verified receipts. Install the
closed config at `/etc/tpv-discogs-extract/config.json`, root-owned with protected
canonical parents, no symlinks, no group/world writes, and one link.

Record the exact source dump date, compressed SHA/bytes, the frozen public
catalog revision and JSONL SHA/bytes, extractor and Node SHA values, expected
volume UUID, and an explicit attempt number. The gzip path must be canonical
on `/mnt/TPV-App-Storage`, with the pin as its filename. The supervisor checks
that exact mounted ext4 device through the held descriptor's kernel mount ID,
trusted directory ancestry and five
GiB plus 512 MiB free on root, job state and the source volume **before** job
writes. A read-only service-namespace bind is permitted because the source is
read-only; verify the host's intended writable mount separately before launch.
Stacked entries are resolved by the visible descriptor's mount ID, never by
choosing an arbitrary matching path. An open mount/source descriptor prevents an ordinary unmount; privileged
forced or lazy unmount is outside that guarantee.

The public catalog input is bounded to 64 MiB. It is hash-checked while copied
to the isolated child before its leaf directory is transferred to the parser.
It must contain public metadata only, never a host library, account, or token.
Candidate output is bounded to 128 MiB and all generated job work, logs and
the projected root sealing copy must fit 256 MiB. There is no automatic pruning.
Unexpected or oversized work holds the job for operator reconciliation.

A persistent root-owned empty `extract.flock` uses nonblocking kernel `flock`.
The child retains that same open-file-description lock, so supervisor death
cannot admit a second scan while its child remains. Never unlink or age-bypass
this file. A prior unconfirmed `active.json`, a recorded attempt, an existing
completed input, or unresolved intake marker also prevents another scan.
An explicit operator-reviewed new attempt is required after a failed attempt;
changing an attempt number does not reconcile an unconfirmed run.

## Managed execution and receipts

Use the installed `tpv-discogs-extract.service`, not a chat/PTY session. Its
fixed command is:

```text
/usr/bin/python3 -I /opt/tpv-discogs-extract/discogs-job.py
```

The wrapper deadline is at most six hours and covers preparation, child parse,
verification and sealing. systemd's six-hour startup deadline plus its bounded
30-second stop grace is the hard outer cgroup fence. The wrapper records a
fixed timeout or received signal, sends TERM once, then KILL after its bounded
grace. A subreaper and kernel pidfds track only its own descendant tree,
including detached helpers; a remaining helper blocks success. `KillMode` is
`control-group`, `TasksMax` is 64, CPU is capped at 75%, swap at zero, and memory
at one GiB. The relay/hourly worker are separate services and are not stopped.

The extractor accepts the usual six arguments; `-` in the gzip position means
stdin. It still requires complete gzip/CRC, XML and full compressed SHA checks
before candidate output. Stderr is structured JSONL with a closed failure code,
safe counters, and fixed signal/resource labels. No source text, raw exception
or path is logged. A signal can leave a verified private file without a success
receipt; that file is **not** eligible for intake.

Job state is under `/var/lib/tpv-discogs-extract/<inputKey>/attempt-N/`:

- `intent.json`: root-owned durable input/config pins before child launch.
- `child.json`: parser process and OS identity metadata.
- `progress.jsonl`: bounded, redacted and durable child receipts.
- `work/`: only the dedicated parser's private public-metadata input/output.
- `terminal.json`: authoritative wrapper outcome, exit/signal/deadline,
  full-stream verification flags, hashes and byte counts.
- `evidence.json`: a separate, final root-owned single-link `0440` copy whose
  group is the existing Discover worker. Its root-owned parent prevents parser
  replacement after sealing.

Root creates a pending intake marker only after the completed terminal receipt
and active record are durable. Nonzero exit, malformed diagnostics, absent
verified/complete phase, partial source consumption, changed source descriptor,
wrong output hash, unsafe ownership, pending links or unconfirmed quiescence
produce a hold. A power loss or KILL before the receipt completes remains an
unconfirmed intent, not a success. Retain systemd's exit/signal/OOM result with
the job receipt. Do not infer a precise cause from the older generic exit.

## Verified intake and normal hourly publication

The separate root intake service verifies the exact completed job receipt,
source pins, frozen public catalog, sealed candidate and field-specific support.
Its fixed Node entry point has no command passthrough. It proves the final
file is readable under the real Discover identity with supplementary groups
dropped. Intake's minimal root capability mask is `0xEB` (file custody and lock
operations, UID/GID dropping and termination of that bounded read-proof child).
Extraction uses `0xE5`; neither dropped child retains root capabilities. The
intake service cannot call a publisher, provider, relay or database.

`OnSuccess` starts intake once. If the normal hourly `refresh.flock` is busy,
intake does not stop that worker: the timer can retry at ten-minute intervals,
at most twelve busy attempts and two hours. A hard or uncertain result creates
an `intake-closed.json` marker, which prevents further command execution while
preserving pending evidence. No age clears uncertainty. A confirmed intake
changes **only** `discogsEvidenceFile` in the root-controlled hourly config,
using the exact prior config hash and a durable intent/outcome receipt under
that shared nonblocking lock. The hourly worker rechecks its frozen config
under the lock before exporting data or contacting providers.

The bulk scan creates no intake marker while parsing, so its hours of work
leave hourly refresh independent. Once a verified result is pending, subsequent
hourly invocations hold before provider/catalog calls if either the fixed
root-owned pending or closed marker exists. An already running hourly invocation
finishes normally. The last verified public edition stays available throughout
the bounded intake retries or an explicit operator reconciliation hold.

Do not require the current live catalog revision to equal an older dump/export
revision. Dated, fully validated Discogs credits absent from the current public
catalog are skipped, counted, and never republished. Malformed, duplicate,
conflicting or incorrectly supported source rows still hold. The next ordinary
hourly run applies the reviewed projection and independently protects public
manifest promotion; intake does not publish a partial or stale public snapshot.

For a later monthly dump or reviewed extractor update, explicitly download and
verify the legitimate CC0 archive through the existing bounded cache process,
export/pin a new public catalog, update only the reviewed root job config, and
run a new managed input. This is not an automatic monthly Discogs refresh and
makes no promise of complete classification coverage. Keep original pins,
receipts and source archives under their separately approved retention policy.
