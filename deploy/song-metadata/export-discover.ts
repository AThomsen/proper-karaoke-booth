import { isOperatorEntrypoint } from './operator-entrypoint';
import { createPool, type Pool, type RowDataPacket } from 'mysql2/promise';
import { writeFile } from 'node:fs/promises';
import { DISCOVER_MAX_BYTES, parseDiscoverSnapshot } from '../../src/domain/discover';
import { readMetadataTargetConfiguration } from './metadata-config';
import { fullDiscoverProjection, reviewedDiscoverProjection, type CatalogVersion, type DiscoverBinding,
  type DiscoverFact, type DiscoverPopularity, type DiscoverProjectionInput, type ReviewedCreditClassification } from './discover-projection';
import { createDiscoverPublication } from './discover-shards';

export { fullDiscoverProjection, reviewedDiscoverProjection, discoverCreditKey, withCurrentDiscoverCatalog } from './discover-projection';
export { createDiscoverPublication } from './discover-shards';
export type { CatalogVersion, DiscoverBinding, DiscoverFact, DiscoverPopularity, DiscoverProjectionInput, ReviewedCreditClassification,
  DiscoverMetadataEvidence, DiscoverEvidence, DiscoverArtistReference, ExportDiscoverSnapshot, ExportDiscoverSong } from './discover-projection';

const clauses = [
  "r.decision = 'confirmed'", "r.reuse_scope = 'publishable'",
  "r.relation IN ('performance_of', 'based_on_recording')", "r.subject_kind = 'karaoke_version'",
].join(' AND ');

/** Existing reviewed-only API, including its original whole-snapshot validation. */
export function discoverProjection(revision: string, bindings: readonly DiscoverBinding[], facts: readonly DiscoverFact[], popularity: readonly DiscoverPopularity[]) {
  const catalog = [...new Map(bindings.map(binding => [binding.youtubeId, binding])).values()];
  const snapshot = reviewedDiscoverProjection({ revision, catalog, bindings, facts, popularity });
  if (!parseDiscoverSnapshot(snapshot)) throw new Error('Reviewed Discover projection exceeds its format or contains invalid metadata.');
  return snapshot;
}

/** Reads the full current seed and its independently reviewed facts under one consistent snapshot. */
export async function readDiscoverInput(pool: Pool): Promise<DiscoverProjectionInput> {
  const connection = await pool.getConnection();
  try {
    await connection.query('START TRANSACTION READ ONLY');
    const [runs] = await connection.query<RowDataPacket[]>(
      "SELECT CAST(source_revision AS CHAR) AS revision, run_id FROM tpv_sm_seed_run WHERE source_key = 'karaoke-nerds' ORDER BY source_revision DESC LIMIT 1");
    if (!runs[0]) throw new Error('The current Karaoke Nerds seed is unavailable.');
    const [catalog] = await connection.execute<(CatalogVersion & RowDataPacket)[]>(
      'SELECT e.identity_value AS youtubeId, CAST(e.entity_id AS CHAR) AS videoEntityId, k.title, k.artist_credit AS artist, k.brand_code AS brandCode ' +
      'FROM tpv_sm_karaoke_nerds k JOIN tpv_sm_entity e USING (entity_id) ' +
      "WHERE k.last_seen_run = ? AND e.identity_namespace = 'youtube' ORDER BY e.identity_value", [runs[0].run_id]);
    const [bindings] = await connection.execute<(DiscoverBinding & RowDataPacket)[]>(
      'SELECT e.identity_value AS youtubeId, CAST(e.entity_id AS CHAR) AS videoEntityId, k.title, k.artist_credit AS artist, k.brand_code AS brandCode, ' +
      'r.object_kind AS kind, CAST(r.object_id AS CHAR) AS objectId, o.identity_namespace AS namespace, o.identity_value AS externalId ' +
      'FROM tpv_sm_karaoke_nerds k JOIN tpv_sm_entity e USING (entity_id) JOIN tpv_sm_relationship r ON r.subject_id = k.entity_id ' +
      "JOIN tpv_sm_entity o ON o.entity_id = r.object_id WHERE k.last_seen_run = ? AND e.identity_namespace = 'youtube' AND " +
      clauses + ' ORDER BY e.identity_value, r.object_id', [runs[0].run_id]);
    const [facts] = await connection.execute<(DiscoverFact & RowDataPacket)[]>(
      'SELECT CAST(a.entity_id AS CHAR) AS objectId, a.field_name AS field, CAST(a.value_json AS CHAR CHARACTER SET utf8mb4) AS value, a.source_key AS source ' +
      "FROM tpv_sm_assertion a WHERE a.decision = 'accepted' AND a.reuse_scope = 'publishable' " +
      'AND (a.rights_until IS NULL OR a.rights_until > UTC_TIMESTAMP(3)) AND (' +
      "(a.field_name IN ('title','artist_credit','genre','style','mood','release_date','bpm','keys') AND EXISTS (" +
      'SELECT 1 FROM tpv_sm_relationship r JOIN tpv_sm_karaoke_nerds k ON k.entity_id = r.subject_id WHERE r.object_id = a.entity_id AND k.last_seen_run = ? AND ' +
      clauses + ")) OR (a.field_name IN ('producer_track_code','duration_seconds','bpm','keys','genre','style','mood') AND EXISTS (" +
      'SELECT 1 FROM tpv_sm_karaoke_nerds k WHERE k.entity_id = a.entity_id AND k.last_seen_run = ?))) ' +
      'ORDER BY a.entity_id, a.field_name, a.source_key, a.assertion_key', [runs[0].run_id, runs[0].run_id]);
    const [popularity] = await connection.execute<(DiscoverPopularity & RowDataPacket)[]>(
      "SELECT CAST(p.entity_id AS CHAR) AS objectId, CAST(p.listens AS CHAR) AS listens, CAST(p.listeners AS CHAR) AS listeners, " +
      "CONCAT(LEFT(DATE_FORMAT(p.observed_at, '%Y-%m-%dT%H:%i:%s.%f'), 23), 'Z') AS observedAt " +
      'FROM tpv_sm_recording_popularity p WHERE p.observed_at = (SELECT MAX(p2.observed_at) FROM tpv_sm_recording_popularity p2 ' +
      "WHERE p2.entity_id = p.entity_id AND p2.source_key = 'listenbrainz') AND p.source_key = 'listenbrainz'");
    return { revision: runs[0].revision, catalog, bindings, facts, popularity };
  } finally {
    try { await connection.rollback(); }
    catch { connection.destroy(); }
    finally { connection.release(); }
  }
}

export const readDiscoverInputs = readDiscoverInput;

export async function readDiscoverPublication(pool: Pool, generatedAt: string, credits: readonly ReviewedCreditClassification[] = []) {
  const input = await readDiscoverInput(pool);
  return createDiscoverPublication(fullDiscoverProjection(input, credits), reviewedDiscoverProjection(input), generatedAt);
}

/** Old callers still receive one bounded v1 snapshot; large catalogs retain the reviewed projection. */
export async function readDiscoverProjection(pool: Pool) {
  const publication = await readDiscoverPublication(pool, new Date().toISOString());
  if (!publication.legacy) throw new Error('No compatible legacy Discover snapshot fits the supported limits; preserve the installed legacy snapshot.');
  return publication.legacy.snapshot;
}

async function main() {
  const [output] = process.argv.slice(2);
  if (!output || process.argv.length !== 3) throw new Error('Provide a new Discover snapshot output filename.');
  const pool = createPool(readMetadataTargetConfiguration(process.env.TPV_SONG_METADATA_CONFIG));
  try {
    const snapshot = await readDiscoverProjection(pool);
    const data = Buffer.from(JSON.stringify(snapshot) + '\n');
    if (data.length > DISCOVER_MAX_BYTES) throw new Error('Discover snapshot exceeds the supported byte limit.');
    await writeFile(output, data, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ catalogRevision: snapshot.catalogRevision, songs: snapshot.songs.length,
      recordings: snapshot.songs.reduce((count, song) => count + song.recordings.length, 0) }));
  } finally { await pool.end(); }
}

if (isOperatorEntrypoint(import.meta.url, 'export-discover'))
  main().catch(error => { console.error(error instanceof Error && !('sql' in error) ? error.message :
    'Discover export failed. Check the private metadata configuration and schema.'); process.exitCode = 1; });
