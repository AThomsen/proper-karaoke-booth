# Discover bundle publication

This operator tool stages and promotes public metadata only. It does not read the
catalog database, fetch provider data, change Apache, enable an app feature, run a
service, delete old parts or replace `discover-v1.json`.

Create a publication with `createDiscoverPublication(full, reviewed, generatedAt)`.
`full` may include bounded, labelled `artistReferences`; reference-only v1 parts
have an empty `songs` array. `metadataRevision` covers the exact ordered hash parts,
including artist references, while coverage counts song display groups and their
recording versions separately.

The TypeScript API is:

```ts
const staged = await stageDiscoverPublication(newPrivateBundleRoot, publication);
await validateDiscoverBundle(staged.root);
const result = await promoteDiscoverBundle({
  bundleRoot: staged.root,
  outputRoot: existingServedDirectory,
  receiptDirectory: existingPrivateReceiptDirectory,
  expectedManifestSha256: pinnedInstalledHashOrNull,
  expectedCandidateManifestSha256: staged.manifestSha256,
  expectedOwnerUid: knownOutputDirectoryOwnerUid,
});
```

Use physical absolute paths with no symlink component. Candidate staging creates a
new mode-0700 directory under an existing trusted directory; it refuses reuse.
The served root must exist, have the pinned owner and have no group or world write
permission. The receipt directory must already be private (0700), owned by the
operator and outside the served root. Inputs must be regular, single-link files
with trusted owners and no group or world write permission. The default expected
owner is the current process UID. A root operator may explicitly pin a known
service-owned output directory.

Use one dedicated promotion-receipt directory for this served root. Keep refresh
job summaries and provider reports elsewhere. `assertDiscoverReceiptsReconciled`
checks it before every promotion; hourly/manual coordinators must also call this
preflight before treating an unchanged revision as complete. A partial receipt,
missing retained evidence or an unconfirmed outcome blocks subsequent promotion
without an age-based escape.

Validation reads only `discover-manifest-v1.json` and its exact hash-named part
files. Candidate directories cannot contain extra files. Every part must be a
valid legacy v1 snapshot, at most 4 MiB; the entire publication is bounded to 64
parts, 128 MiB, 250,000 songs and recording versions, and 100,000 artist
references. The tool rebuilds canonical parts using the authoritative projection
validators to verify the exact bytes, evidence types, global uniqueness,
`metadataRevision` and coverage. A changed source bundle or installed manifest
requires a new explicit validation and hash pin.

Promotion holds the persistent `.discover-publish.flock` using the shared Linux
kernel-lock helper. It never infers that a lock is stale from its age and never
unlinks the lock file. A process exit or crash releases the kernel lease. Every
mutation caller must retain its lease through the final directory fsync. The
helper's `assertHeld()` checks descriptor/path identity and custody; abort does
not release a lease behind an active caller's back.

The publisher saves `intent.json`, exact `prior-manifest.json` when present, and
exact `prior-legacy-v1.json` when present in a new private receipt directory. It
fsyncs these before public writes. New part files are fully written and fsynced,
then installed without overwriting an existing hash name. Existing hash names
must contain exactly the expected bytes. Only after all parts, the input bundle,
the legacy file and the expected current manifest have been rechecked does it
atomically rename the new manifest and fsync the served directory. Files are
published as 0444. Old parts and the installed legacy file are always retained.

`outcome.json` records a confirmed `published` or `unchanged` result. A failure
before manifest replacement records `not-promoted`; already installed immutable
parts remain harmless and are not pruned. A failure after attempting manifest
replacement is `UNCONFIRMED`: inspect the installed hash and private receipt
before another action. The tool never automatically rolls back or retries.
Restoring an old manifest is a separate reviewed, hash-pinned operator action;
the retained old parts and exact prior bytes support that review.

Only a root-owned `reconciliation.json` can release an incomplete receipt hold.
After independently inspecting the installed manifest and exact private intent,
an operator can create this fixed record inside that receipt directory:

```json
{"version":1,"resolution":"published","intentSha256":"EXACT_INTENT_SHA256","observedManifestSha256":"EXACT_CANDIDATE_MANIFEST_SHA256","reconciledAt":"2026-12-29T12:00:00.000Z"}
```

`not-promoted` is the other permitted resolution, and must pin the original
expected manifest hash (or JSON null for an originally absent manifest). The
record must be root-owned and not group/world writable. Mode 0444 or root-owned
0640 with the worker group permits a worker to read it without granting the
worker write authority. The helper checks the exact intent hash and never
creates or updates a reconciliation record automatically. Keep all original
failure evidence. A separate root-controlled job marker, when configured by the
coordinator, also needs its own verified operator reconciliation.

The bounded CLI exposes verification and explicit promotion:

```sh
node --import tsx deploy/song-metadata/discover-publish.ts verify /absolute/private/bundle
node --import tsx deploy/song-metadata/discover-publish.ts promote /absolute/private/bundle /absolute/public/root /absolute/private/receipts CURRENT_SHA_OR_absent CANDIDATE_SHA OWNER_UID
```

Use `absent` only after independently verifying that no manifest is installed.
No production paths are defaults. Source tests use disposable directories and
synthetic data; passing them does not authorize a live publication.
