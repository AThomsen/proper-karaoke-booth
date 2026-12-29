# Shared karaoke song metadata

Linode III's shared Karaoke Nerds catalog had **64,887 searchable karaoke versions** at revision **11** on December 2, 2026. The dedicated metadata database stores that snapshot alongside the **22,801** diveBar video observations in their own source namespace. It covers one community feed. It holds version-level artist and title listings, brand information and exact YouTube identities where available. KaraBooth also has a separate per-host library and can search connected providers. Those libraries and provider results do not form a combined database of every known karaoke song. [Community catalog](karaokenerds-catalog.md), [source status](source-status.md)

The first shared metadata seed reads one existing Karaoke Nerds MySQL snapshot. It writes a separate database using the same eligibility rules as the public catalog. Each imported row retains the feed's record ID, exact case-sensitive YouTube ID, credited artist, title and brand code. The seed creates karaoke versions only. [Schema](../deploy/song-metadata/schema.sql), [seed](../deploy/song-metadata/seed.ts), [catalog reader](../src/catalog/karaokenerds-mysql-reader.ts)

## Song identities and fields

| Entity | Evidence to retain |
| --- | --- |
| Work | Composition title, language, songwriters, composers and publishers, ISWC or a verified work ID. |
| Original recording | A specific artist performance or edit, including its recording ID or ISRC, primary and featured artist credits, performers, duration, explicit status, BPM or tempo range, and any verified established keys. A cover or remix can have its own recording record. |
| Release | Album, single or edition, date with day/month/year precision, territory, label, catalog number, and release-specific credits. One recording can appear on several releases. |
| Karaoke version | Recorded arrangement and provider identity, producer or label and track code, guide-vocal arrangement, language, duration, BPM value or range, keys or changes by section, vocalist range or part type, intended singer count, exact-version explicit status and independently reviewed maturity. |

Genres, styles and moods can describe any of these entities where there is evidence for that scope. Use structured credit roles and ordered artist credits for featured artists, contributors, singers and arrangements. Preserve tempo units and musical key with mode. Record the version's own values when a karaoke producer transposes, abridges or edits the source song. A feed-added date or video upload date is available separately in the existing catalog and cannot establish an original release date. [MusicBrainz data model](https://musicbrainz.org/doc/MusicBrainz_Database), [community catalog feed](karaokenerds-catalog.md)

Relationships carry review state, source, confidence and observation date. A normalized artist/title match produces a review candidate. Promote a link using an exact external ID or verified corroborating evidence for the recording, work or release. A featured credit, re-recording, remaster, regional edition or translated lyric can change the match. Keep the candidate unresolved when evidence conflicts. [MusicBrainz work relationships](https://musicbrainz.org/doc/How_to_Use_Works)

Optional assertions retain the source, evidence reference, observation date in UTC, confidence from 0 to 100, decision, reuse scope and applicable rights reference or expiry. Multiple sources may disagree, and accepted values remain scoped to the entity they describe. Suggested structured values include a dated release with precision and territory, BPM or minimum and maximum BPM, tonic and mode for each timed key change, standardized credit roles, and a positive intended singer count. Vocalist type describes documented voice parts or arrangement and can stay unknown.

Keep **explicit**, **clean** and **unknown** as distinct states. A missing explicit assertion is unknown as well. Maturity is a separate reviewed TPV scale from 1 to 5, with undefined meaning unknown. Define and document the editorial rubric before entering scores. Family or venue suitability remains a host policy decision. Singer count describes supported parts in the arrangement. Guest assignment and lead-vocal stems do not by themselves establish that count.

## Combining genres

Keep the original source label on each genre assertion. Map clear aliases such as “R&B” and “Rhythm and Blues” to one reviewed canonical term. Keep styles and moods as separate fields and allow several supported genres on an entity. Prefer recording- or release-specific catalog evidence over an artist-wide tag. Keep conflicting observations available for review. A cover or karaoke arrangement may have a different genre. Avoid carrying an artist tag, source genre or broad parent to every version by default.

The read-only [genre report](../deploy/song-metadata/report-genres.sql) counts distinct current entities per accepted term and entity kind. It uses only assertions with a publishable reuse decision and current rights. Multiple agreeing assertions count once. Report separate denominators and unknown coverage when presenting results. Counting work, original recording, release and karaoke version separately keeps the number of covered versions distinct from the number of songs. A fresh Karaoke Nerds seed has no genre findings until reviewed assertions exist.

MusicBrainz names and aliases for genres are part of its CC0 core dataset. The community’s assignments of genres and other tags to recordings and artists are supplementary data under CC BY-NC-SA 3.0 unless separately licensed. Core composition, recording, release and artist identifiers are suitable for a first enrichment pass using the CC0 dumps. Review MusicBrainz's separate API terms before using the hosted service. For publishable genre associations use a licensed source, creator-provided fields with recorded rights, or TPV curation with reviewed evidence. [MusicBrainz database breakdown](https://musicbrainz.org/doc/MusicBrainz_Database), [MusicBrainz data licenses](https://musicbrainz.org/doc/About/Data_License), [API terms](https://musicbrainz.org/doc/MusicBrainz_API), [MetaBrainz data downloads](https://metabrainz.org/datasets/postgres-dumps)

## Lyrics

The metadata store can carry a permissioned reference, language, sync format, territory and expiry. It has no lyric-text column or public read endpoint. A licensed vendor such as Musixmatch can provide an authorized integration subject to the permitted storage, display, timing, attribution, expiry and reporting terms. Creators can supply their own lyrics if reuse is documented. Use LRCLIB as a discovery reference until the rights for the specific use are established. Its software license and accessible API do not grant lyrics republication rights. Keep full and timed text in the licensed delivery path and omit it from the catalog seed, logs, plain metadata exports and generic assertions. [US Copyright Office on compositions and recordings](https://www.copyright.gov/register/pa-sr.html), [Musixmatch official SDK](https://github.com/musixmatch/musixmatch-sdk), [LRCLIB API](https://lrclib.net/docs)

## Bootstrap and verify

Use MySQL 8.0.19 or later and select a **dedicated target database** before applying the schema. The source credential needs only SELECT on the existing catalog. The seed credential needs only SELECT, INSERT and UPDATE on the metadata target. The source and target are separate connections. Provisioning and DDL run under their own target credential. Keep database credentials in an owner-only JSON file outside Git and provide its absolute path in `TPV_SONG_METADATA_CONFIG`. The file has `source` and `target` objects, each with `database`, `user`, optional `password`, and either a local `socketPath` or a loopback `host` and numeric `port`. On Windows restrict the file with its owner ACL. [Existing source deployment](../deploy/karaokenerds-catalog/server/README.md)

From the checkout root with dependencies installed, apply `schema.sql` to the target with the MySQL client. Run the seed and focused tests with the following commands.

```sh
node --import tsx deploy/song-metadata/seed.ts
node --import tsx --test deploy/song-metadata/seed.test.ts
```

The seed never requests the upstream feed. It stores the observed source revision, counts and evidence hash. Importing the same revision and content is a no-op. It rejects a conflicting replay, stale unseen revision or empty searchable projection. Write transactions serialize and a failure rolls back the full target batch. The latest seed marks observations seen in that revision. Previously seen versions and their reviewed assertions stay available for reconciliation. The source catalog and its public reader keep their existing schema.

Set `TPV_SM_TEST_CONFIG` to a private configuration with two empty disposable databases named `tpv_sm_test_*` to also run the native MySQL fixture. The integration test creates all tables and writes only synthetic metadata. Broader ingestion remains operator-controlled. The next coverage increment can add an authorized provider's exact catalog IDs and licensed fields, then independently review matches against work and recording IDs.

## Import diveBar video metadata

Apply [`divebar-schema.sql`](../deploy/song-metadata/divebar-schema.sql) after the base schema in the dedicated metadata database. The offline CSV importer reads a reviewed snapshot with the columns `brand,dj_code,artist,track_name,date_modified,source_path,review`. The configuration uses the existing private target object in `TPV_SONG_METADATA_CONFIG`. The writer needs SELECT, INSERT and UPDATE on the dedicated database. The companion MySQL test uses `TPV_DIVEBAR_TEST_CONFIG` with an empty disposable `tpv_sm_test_*` database.

Run a dry run with the snapshot's reviewed SHA-256 and inspect the insert, update, unchanged and conflict counts. Apply the same file and hash only after the results reconcile.

```sh
node --import tsx deploy/song-metadata/import-divebar.ts --dry-run "$csv" "$sha256"
node --import tsx deploy/song-metadata/import-divebar.ts --apply "$csv" "$sha256"
node --import tsx --test deploy/song-metadata/divebar-csv.test.ts deploy/song-metadata/import-divebar.test.ts
```

A source-scoped, binary path hash identifies each recording. The hash uses the complete normalized relative path, including its directories. Original values stay on the private observation, and the date remains the source's calendar day. Empty optional values stay unknown. The importer opens no media, adds no public URLs and makes no link based on a DJ code or an artist/title match.

Applying a previously imported hash returns its existing receipt. A new batch updates only observations with verified identity in this source namespace and preserves their entity IDs. Omitted records remain available for reconciliation. An identity conflict reports its CSV record number and prevents the entire batch from writing. Reviewed assertions, other sources, and host libraries are independent of the imported observations.

## Review diveBar recordings against Karaoke Nerds

The private crosswalk proposes review candidates from the two current imported snapshots. It checks a known brand alias and the complete artist and title. An instrumental, a different key or another mix in the title stays separate. The diveBar file date is an observation, and a full producer number can be reused. Neither establishes that a local video and a YouTube upload are the same recording.

Apply [`divebar-crosswalk-schema.sql`](../deploy/song-metadata/divebar-crosswalk-schema.sql) after the base and diveBar schemas in the dedicated metadata database. Seed Karaoke Nerds and import diveBar first. Use the existing private `TPV_SONG_METADATA_CONFIG` target. Use the metadata writer permission to lock `tpv_sm_version` while reading the two source snapshots. Crosswalk writes require INSERT on the two crosswalk tables. Read the current source pins from their batch receipts.

```sql
SELECT LOWER(HEX(content_sha256)) AS divebar_sha256, input_count
FROM tpv_sm_divebar_batch
WHERE imported_at = (SELECT MAX(imported_at) FROM tpv_sm_divebar_batch);
SELECT MAX(source_revision) AS karaoke_nerds_revision
FROM tpv_sm_seed_run
WHERE source_key = 'karaoke-nerds';
```

Run a preview with these pins. Check the counts and supply the exact returned `planSha256` to save that review batch.

```sh
node --import tsx deploy/song-metadata/divebar-crosswalk.ts --dry-run "$csv_sha256" "$karaoke_nerds_revision"
node --import tsx deploy/song-metadata/divebar-crosswalk.ts --apply "$csv_sha256" "$karaoke_nerds_revision" "$plan_sha256"
node --import tsx --test deploy/song-metadata/divebar-crosswalk.test.ts
```

Pass `--verified-brand-mappings` as the final argument to both commands to use verified Karaoke Nerds brand names along with the packaged aliases. The same private configuration needs a separate `source` connection with SELECT on `tpv_kn_state` and `tpv_kn_brands`. The source must still be at the target seed revision during preview and apply. The operator reads a consistent, read-only snapshot and records its hash and number of mappings as `verifiedBrandMapping` in the plan and receipt. An already saved receipt can be replayed with the same option after the source moves forward.

Verified display names match normalized labels and the exact combination of that name, a hyphen separator and its explicit upstream code. A label that matches two upstream codes or conflicts with a packaged alias stays unmatched. Other packaged aliases remain available. Producer codes, provider slugs and playback authorization continue to use their verified video-specific paths.

The preview and apply require a complete current snapshot from each source. A newer import between preview and apply requires a new preview. Replaying a saved hash returns its existing receipt, including when the source has advanced. The transactional write stores the source CSV hash, seed run, both unchanged entity IDs and a state of `candidate` or `ambiguous`. A candidate indicates exactly one observed match in the two pinned snapshots. It still requires review. A row can have several ambiguity flags.

| Bit | Evidence that needs review |
| --- | --- |
| 1 | More than one diveBar recording has this brand, artist and title. |
| 2 | More than one Karaoke Nerds video has this brand, artist and title. |
| 4 | Another diveBar observation under the same brand reuses the complete producer number. |
| 8 | The complete producer number's prefix conflicts with the mapped brand. |
| 16 | The diveBar source already marked the row for review. |

Use the private crosswalk table and the stored plan hash to review pairs. The following query excludes raw paths and source metadata.

```sql
SELECT divebar_entity_id, karaoke_nerds_entity_id, state, ambiguity_flags
FROM tpv_sm_divebar_crosswalk
WHERE plan_sha256 = UNHEX('<reviewed plan SHA-256>')
ORDER BY state, divebar_entity_id, karaoke_nerds_entity_id;
```

A confirmed link needs independent video-specific evidence, such as a creator's publication record with the exact YouTube ID and the matching full producer number. An unresolved alternate stays separate. This tool does not update source rows, assertions, public search results, verified producer codes, or tracks used for playback. The six unavailable diveBar shortcuts reported for the original snapshot leave coverage incomplete. Treat unmatched counts as snapshot coverage, and keep all unmatched source rows.

For native fixture checks, set `TPV_DIVEBAR_CROSSWALK_TEST_CONFIG` to a private configuration with an empty disposable `tpv_sm_test_*` database. The test installs the three schemas and exercises concurrent replay with synthetic source rows.

## Enrich Karaoke Nerds for Discover

Start with the current Karaoke Nerds metadata seed. In a repeatable-read snapshot, export artist, title, and the exact video ID as JSON Lines. Pin the seed revision used for the export.

```sql
SELECT JSON_OBJECT('videoId', e.identity_value, 'title', k.title, 'artist', k.artist_credit)
FROM tpv_sm_karaoke_nerds k
JOIN tpv_sm_entity e USING (entity_id)
WHERE k.last_seen_run = (
  SELECT run_id FROM tpv_sm_seed_run WHERE source_key = 'karaoke-nerds'
  ORDER BY source_revision DESC LIMIT 1
)
ORDER BY e.identity_value;
```

Apply [the enrichment schema](../deploy/song-metadata/enrichment-schema.sql) in the dedicated metadata database. The import serializes on the same schema marker as the seed. Preview a manifest, then apply the exact printed SHA-256. Replaying that file returns the saved receipt.

```sh
node --import tsx deploy/song-metadata/enrich-catalog.ts --dry-run evidence.json
node --import tsx deploy/song-metadata/enrich-catalog.ts --apply evidence.json "$sha256"
```

For a complete MusicBrainz search, verify an official CC0 core archive against its SHA-256. Extract `artist_credit`, `recording`, `track`, `medium`, `release`, `release_status`, `release_country`, and `release_unknown_country` from that same archive. Keep the upstream dump off the production database host. Pass the dump timestamp in UTC and the revision used to export the catalog.

```sh
node --import tsx deploy/song-metadata/match-musicbrainz-dump.ts \
  "$revision" catalog.jsonl /path/to/mbdump "$dataset" "$dump_timestamp_utc" evidence.json
```

The matcher checks the complete title and credited artist. It retains punctuation and arrangement qualifiers, folds letter case, and normalizes spacing and typographic quotes. It ignores MusicBrainz video records, marks a second distinct audio recording of the same credit ambiguous, and takes the earliest year on an official release of the exact recording. A title-and-credit match remains a private candidate. Multiple karaoke videos may lead to the same candidate. Missing credits and conflicting matches remain unresolved. Coverage counts represent karaoke videos. External entity counts represent distinct works or recordings.

Use Wikidata inputs from the song work with direct claims and verified performer evidence. Store genre and style as separate lists. AcousticBrainz supplies BPM, keys and positive mood estimates against a known MusicBrainz recording ID. ListenBrainz uses that same identity and stores timestamped listen and listener counts. Missing data stays unknown. The import accepts version 1 JSON manifests with `revision`, `source`, `dataset`, `observedAt`, and `records`. The four source values are `musicbrainz`, `wikidata`, `acousticbrainz`, and `listenbrainz`. Each record has an external `id`, `artist`, `title`, and the optional fields allowed for that source. Consult [the validator](../deploy/song-metadata/enrichment-model.ts). Preserve source evidence and review decisions when resolving candidates.

Prepare provider observations from a MusicBrainz manifest that contains only the intended exact recordings. Each call handles up to 120 recordings in smaller requests and reports the next offset. Use a new output file for each batch. Import the MusicBrainz entities first, then preview and apply the AcousticBrainz and ListenBrainz files.

```sh
node --import tsx deploy/song-metadata/prepare-recording-features.ts acousticbrainz selected-mbids.json audio-evidence.json
node --import tsx deploy/song-metadata/prepare-recording-features.ts listenbrainz selected-mbids.json listens-evidence.json
```

The legacy exporter uses a read-only metadata account and selects confirmed, publishable relationships and accepted, perpetual facts. Frozen inputs explicitly retain `rightsUntil:null` on every fact; missing or timed declarations are rejected by the scheduled build, even if a timed grant has not expired yet. Time-limited facts remain in the database for a separately fresh rights-aware workflow. Conflicting original recordings suppress original BPM, key and popularity at song level. ListenBrainz counts describe one recording. `https://apps.thepropervolume.com/v1/catalog/discover-v1.json` remains the compatible legacy snapshot; its original limits cannot contain the complete current community catalog. Preserve its installed bytes during the manifest rollout below. Selecting a karaoke video still uses the existing queue service.

```sh
node --import tsx deploy/song-metadata/export-discover.ts discover-v1.json
node --import tsx --test deploy/song-metadata/enrichment.test.ts
```

Repeat the seed and source passes as the catalog changes. Add catalog providers under their own namespaces with exact provider identifiers and reviewed reuse terms. Local **Most sung here** uses completed performances from the last 90 days against known video IDs. The host's history stays on the desktop.

## Complete Discover editions and public classification catch-up

The new fixed entry point is `https://apps.thepropervolume.com/v1/catalog/discover-manifest-v1.json`. It describes one complete public edition using `version:1`, an independent SHA-256 `metadataRevision`, decimal-string `catalogRevision`, UTC `generatedAt`, `parts:[{file,sha256,bytes}]`, and `coverage:{songs,recordings,genres,styles,moods,unclassified}`. Each file is named `discover-<its-full-byte-sha256>.json` beside the manifest. Every part independently passes the existing version-1 Discover validator. Bounds are 64 parts, 4 MiB per part, 128 MiB combined, and 250,000 song display groups and recordings in aggregate. Classification counts describe song groups with a nonempty field, not assertion counts or recording versions. Matching catalog credits creates a display group, not proof of one composition or recording identity. Large groups split deterministically at 100 recordings.

On December 29, 2026 the read-only catalog projection at revision 37 contained 65,606 versions and projected to 61,576 display groups. The complete un-enriched baseline required five parts totalling 18,280,021 bytes. These are dated measurements, not a live coverage promise. The older metadata seed and its small reviewed snapshot were independently at revision 16. Advancing the public projection never silently promotes a database candidate or changes that evidence seed.

Each nonempty inferred field carries `metadataEvidence` with a `basis`, `source`, and up to four public typed IDs. Reviewed facts retain their scope and precedence. An exact public title/artist credit can convey classification without binding database identities. Artist-wide evidence is explicitly `artist-fallback`, release evidence is `release-context`, and positive AcousticBrainz mood output is `model-estimate`. A karaoke cover can differ from its reference artist, release or original recording. Unknown and ambiguous data stay unknown; no artist mood, lyrics, audio, private path or host library is uploaded or inferred.

Supported evidence policies are:

- Wikidata CC0 structured P136 labels and observed P279 ancestry. Resolve an exact public English artist label/alias to one QID and MusicBrainz artist ID; ambiguity suppresses the fallback. Broad genres and more specific styles follow the documented observed graph, with no substring or artist-name guesses. Optional exact song/performer queries remain separate. [Wikidata licensing](https://www.wikidata.org/wiki/Wikidata:Licensing), [query API](https://www.wikidata.org/wiki/Wikidata:SPARQL_query_service/API).
- Official monthly Discogs CC0 release XML, pinned by its official full compressed SHA-256 and byte length. The streaming adapter currently accepts conservative single-track, single-artist, non-compilation release context, preserves supporting release/master IDs, and suppresses conflicting credits or labels. It does not assert recording identity or moods. The full scan can take hours; it is a separate bounded refinement, not a raw catalog refresh. [Official bulk downloads and CC0 declaration](https://data.discogs.com/).

The [managed offline Discogs job](../deploy/song-metadata/discogs-managed-job.md) keeps XML parsing under a dedicated credential-free identity and records fixed progress, signal and completion receipts. No partial scan can enter the hourly configuration. A verified root-sealed result uses a separate bounded intake under the normal refresh lock; a busy worker continues running. Fully validated dated credits that are no longer in the public catalog are skipped, while malformed or conflicting evidence still holds. Dump re-pinning and installed sandbox acceptance remain explicit operator steps.
- AcousticBrainz historical CC0 high-level model output against unambiguous normalized public credits in a separately pinned MusicBrainz CC0 core cache. Only positive mood classes with probability at least 0.65 are used; `not_*`, missing, ambiguous and unsupported values are excluded. These are reference-recording estimates, not measurements of karaoke arrangements. The project stopped accepting new submissions, so coverage is intrinsically incomplete. [API contract](https://acousticbrainz.readthedocs.io/api.html), [archive limitations](https://acousticbrainz.org/download).

The optional root-level `artistReferences` in a part contains only `{artist,genres,styles?,metadataEvidence}`. Each nonempty genre/style field has `artist-fallback` evidence from Wikidata or Discogs and typed source IDs. There are at most 100,000 references across the edition; reference-only parts have `songs:[]` and do not inflate manifest coverage. Desktop matches these public artist references to other local songs entirely offline. Local titles, paths and match results never enter the shared edition or requests.

### Build and validate a candidate

Use the fixed loopback private catalog **reader**, not its anonymous rate bucket, to export one consistent current public projection. `catalog-source.ts` follows bounded revision-pinned cursors and returns only public video ID/title/artist/valid brand code. Its bearer file stays owner-only outside Git and is never printed. The reader accepts GET only; this workflow cannot request an upstream refresh. A separate read-only operator export retains only already-reviewed metadata input. Do not give a scheduled job a privileged metadata database profile.

```sh
node --import tsx deploy/song-metadata/catalog-source.ts "$reader_token_file" current-catalog.json
node --import tsx deploy/song-metadata/wikidata-catalog-run.ts \
  --input "$public_catalog" --cache-directory "$private_wikidata_cache" --output "$new_wikidata_result"
node --import tsx deploy/song-metadata/acousticbrainz-catalog.ts \
  --input "$public_catalog" --musicbrainz "$public_core_cache" --musicbrainz-sha256 "$core_cache_sha256" \
  --cache-directory "$private_acoustic_cache" --output "$new_mood_result"
```

Both provider clients have one paced request lane, bounded response size/time, persisted successful and empty caches, and bounded Retry-After recovery. Artist observations use stable normalized public-artist identities; recording features use canonical MBIDs. Inserting or reordering catalog rows does not invalidate fresh observations by shifting query batches. Reads preserve the original observation date and evidence; they never renew freshness. Only missing or expired identities consume the new-network budget. Wikidata caches expire after 30 days by default (configurable from one hour to 90 days); future-dated caches cannot postpone refresh. Invalid provider schemas stop the build. A temporary outage keeps the previous verified public edition. MusicBrainz community genre assignments remain excluded under the separate noncommercial licence; the core cache contains only permitted IDs, credits and dates.

`discover-build.ts` combines permitted source classifications with reviewed facts and every eligible current public version. `discover-shards.ts` creates canonical content-addressed parts; metadataRevision changes with source content, independently of the raw feed revision. `stageDiscoverPublication` writes only a new private bundle. Verify the exact bundle before promotion:

```sh
node --import tsx deploy/song-metadata/discover-publish.ts verify "$bundle_root"
node --import tsx deploy/song-metadata/discover-publish.ts promote \
  "$bundle_root" /var/lib/tpv-catalog-discover "$private_promotion_receipts" \
  "$current_manifest_sha256_or_absent" "$candidate_manifest_sha256"
```

The publisher validates all bytes, evidence, coverage and canonical layout, holds a shared kernel file lock, writes immutable parts first and atomically switches the manifest last. It preserves the legacy snapshot and previous immutable parts. Private rollback receipts live outside the served root. A changed pin, busy lock, unsafe file or unresolved prior intent holds publication. A lost post-commit outcome is **unconfirmed**; do not retry or roll back automatically. Follow the [publisher reconciliation procedure](../deploy/song-metadata/discover-publish.md). No public alias exposes private receipts or caches. Add the narrowly matched [static Apache routes](../deploy/song-metadata/discover-apache.conf) beside the existing legacy route, test the full vhost and use a graceful reload; no relay or raw catalog service restart is needed.

### Scheduled catch-up and rollout gates

The supplied [oneshot service](../deploy/song-metadata/tpv-discover-refresh.service) and [hourly timer](../deploy/song-metadata/tpv-discover-refresh.timer) are installation templates, not evidence of activation. Build the exact reviewed source into `/opt/tpv-discover-refresh/discover-refresh.mjs` as ESM with pinned Node and dependencies. Provision a dedicated nologin `tpv-discover-refresh` identity, root-controlled configuration/input files, private state/caches/receipts, and write authority only over the Discover static root. Verify the real existing reader credential path and install it through systemd `LoadCredential` without transferring or printing its bytes. Keep the service's separate state and promotion receipts on the canonical filesystem, and preserve root-owned runtime/source inputs. Check whole-filesystem backup coverage and restore of static parts plus private receipts before activation.

Install the reviewed [startup adapter](../deploy/song-metadata/discover-start.py) as the root-controlled, non-writable `/opt/tpv-discover-refresh/discover-start.py` beside the Node bundle. The service starts it with `/usr/bin/python3 -I` and creates `/run/tpv-discover-refresh` through `RuntimeDirectory` with mode 0700. A systemd-loaded credential can remain root-owned with a named read ACL for the service. The adapter validates a regular, single-link source owned by root or the current service UID, bounded bytes and token syntax, protected real directory ancestry, stable open-file/path identity and permitted read modes. It atomically creates a current-UID-owned 0400 copy at the fixed runtime credential name, without changing the source. It then replaces itself with the fixed Node command and points only that process's `CREDENTIALS_DIRECTORY` at the private runtime copy. The existing Node reader retains its strict current-owner, owner-only credential validation.

The adapter accepts no command or path override. Its optional `--check` validates and prepares the same runtime copy, reports only success/UID/mode, and does not start Node. It belongs inside the separately approved service installation; do not use it to widen permissions on the catalog credential, copy the bearer into configuration or state, or inspect credential bytes. The systemd runtime copy lasts only for the service invocation. Keep it out of source, public files, durable caches and backup inputs. Keep the adapter, bundle and fixed configuration root-controlled and verify their installed hashes before activation. A custody failure stops before Node starts and emits only a fixed error code.

Run the Linux synthetic custody suite from the checkout root:

```sh
python3 -I -B deploy/song-metadata/discover-start.test.py
```

The suite covers owner copies, root-owned 0440 named-ACL input to a real unprivileged fixture user when run as root, strict modes/links/ancestry, bounded invalid content, descriptor/path drift, interrupted atomic promotion, fixed exec/environment and closed error output. It uses disposable synthetic fixtures and no service credentials or live providers. The root/ACL case requires Linux `libacl`, `runuser` and the fixture `nobody` identity; ordinary Linux users can run the remaining cases. These source checks do not install the adapter or prove a production service activation.

The root-owned configuration (0640, dedicated service group, protected ancestry) is closed JSON:

```json
{"version":1,"mode":"stage","stateDirectory":"/var/lib/tpv-discover-refresh","publicDirectory":"/var/lib/tpv-catalog-discover","reviewedInputFile":"/etc/tpv-discover-refresh/reviewed-inputs.json","musicBrainzFile":"/etc/tpv-discover-refresh/musicbrainz-core-cache.json","musicBrainzSha256":"<64 lowercase hex>"}
```

Use `mode:"stage"` for isolated review; the first candidate places a durable stage hold and cannot loop automatically. `mode:"publish"` requires separately approved installation and real current file/owner/hash checks. `discogsEvidenceFile` may point to one root-controlled verified completed bulk result. `acousticEvidenceFile` may instead supply fixed reviewed mood output; it is mutually exclusive with the pinned core-cache pair. The ordinary worker queries only current public catalog/Wikidata/AcousticBrainz metadata and never the metadata/account databases, Spotify or any host library. The frozen MusicBrainz cache has a dated coverage boundary; refresh that core input through a separately verified official dump/matcher procedure when new recording references are needed.

The worker serializes the entire job, reserves 5 GiB plus candidate/workspace margin, retains durable caches/summary/promotion receipts, and removes only its own completed transient workspace. Cache/work file limits accommodate stable entity observations while byte and allocated-space ceilings remain enforced. It never prunes public historical parts. A crash around promotion leaves a durable pending marker and unresolved receipt; all future jobs hold for explicit operator reconciliation, without age-based clearance. Provider failures preserve the current pointer and resumable query cache. Partial runs that would remove an existing artist classification or exact-MBID mood solely because that unchanged public identity is unobserved hold the whole candidate until catch-up; no old terms are copied into new data, and observed corrections, changed mappings and withdrawn facts remain eligible to clear old classifications. Receipts distinguish candidate and actual served manifest hashes, including an unchanged edition with a new candidate timestamp. Capacity exhaustion also holds the current edition rather than deleting protected history. Review immutable-part storage retention separately; no blind cleanup is installed.

Before enabling the timer, run actual current data through both the old v1 part guards and the new desktop DiscoverCache/DiscoverIndex, including corruption/offline fallback, complete counts, artist references, style/mood evidence and scale measurements. Independently verify public HTTPS MIME/hash/size, private-route denial, unchanged legacy bytes, raw catalog service health, and an isolated restore. Record exact source/data pins and measured coverage; keep Spotify, account features, Live Queue and unrelated release publishing untouched.
