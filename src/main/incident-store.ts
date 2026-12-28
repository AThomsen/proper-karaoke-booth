import { DatabaseSync } from 'node:sqlite';
import type { Incident, IncidentCategory } from '../shared/incidents';
import { INTERNET_QUEUE_ORIGIN } from '../remote/internet-session-control';

type Entry = Pick<Incident,'category'|'name'|'details'> & Partial<Pick<Incident,'associated_user'|'room_name'|'user'|'track_details'>>;
export type IncidentUpload = (category: IncidentCategory, version: string) => Promise<boolean>;

export const sendIncidentCount: IncidentUpload = async (category, appVersion) => {
  const response = await fetch(INTERNET_QUEUE_ORIGIN + '/v1/diagnostics/incidents', {
    method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, category, appVersion, platform: process.platform }),
  });
  await response.body?.cancel();
  return response.status === 204;
};

// Deliberately separate from the portable show. No client credential or raw
// event fields are passed to the upload function.
export class IncidentStore {
  private readonly db: DatabaseSync;
  private closed = false;
  constructor(path: string, private version: string, private upload: IncidentUpload = sendIncidentCount) {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, category TEXT NOT NULL, name TEXT NOT NULL, details TEXT NOT NULL,
      app_version TEXT NOT NULL, room_name TEXT, user TEXT, associated_user TEXT, issue_id INTEGER,
      track_details TEXT CHECK(track_details IS NULL OR json_type(track_details)='object'),
      user_feedback TEXT NOT NULL DEFAULT '', sharing TEXT NOT NULL DEFAULT 'private');
      UPDATE incidents SET sharing='unavailable' WHERE sharing='pending';
      CREATE TABLE IF NOT EXISTS host_run (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER);`);
  }
  begin(): boolean {
    const unclean = !!this.db.prepare('SELECT 1 FROM host_run WHERE id=1').get();
    this.db.prepare('INSERT OR REPLACE INTO host_run VALUES(1, ?)').run(Date.now());
    return unclean;
  }
  record(entry: Entry, share = false): number {
    const id = Number(this.db.prepare(`INSERT INTO incidents
      (created_at,category,name,details,app_version,room_name,user,associated_user,track_details,sharing)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), entry.category, entry.name.slice(0,120), entry.details.slice(0,4000),
        this.version, entry.room_name ?? null, entry.user ?? null, entry.associated_user ?? null,
        entry.track_details ? JSON.stringify(entry.track_details) : null, share ? 'pending' : 'private').lastInsertRowid);
    if (share) void Promise.resolve().then(() => this.upload(entry.category, this.version)).catch(() => false).then(ok => {
      if (!this.closed) this.db.prepare('UPDATE incidents SET sharing=? WHERE id=?').run(ok ? 'sent' : 'unavailable', id);
    }).catch(() => { /* A lost response is never replayed. */ });
    return id;
  }
  count(): number {
    return this.closed ? 0 : Number(this.db.prepare('SELECT COUNT(*) AS total FROM incidents').get()?.total ?? 0);
  }
  list(page: number): Incident[] {
    return this.db.prepare('SELECT * FROM incidents ORDER BY id DESC LIMIT 10 OFFSET ?').all(10 * page)
      .map(row => ({ ...row, track_details: row.track_details ? JSON.parse(String(row.track_details)) : null }) as Incident);
  }
  update(id: number, field: 'user_feedback'|'issue_id', value: string | number): boolean {
    const sql = field === 'issue_id' ? 'UPDATE incidents SET issue_id=? WHERE id=?' : 'UPDATE incidents SET user_feedback=? WHERE id=?';
    return !!this.db.prepare(sql).run(value, id).changes;
  }
  close(clean: boolean) {
    if (this.closed) return;
    if (clean) this.db.exec('DELETE FROM host_run');
    this.closed = true;
    this.db.close();
  }
}

// Each call corresponds to a completed, non-cancelled load. Merely reading a
// cached failure or displaying the next-song notice must never spend an attempt.
export class PreparationFailures {
  private counts = new Map<string, number>();
  reset(key?: string) { if (key) this.counts.delete(key); else this.counts.clear(); }
  failed(key: string) {
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count >= 3;
  }
}

export class PlaybackWatchdog {
  private last?: { generation: string; position: number; sample: number; changed: number };
  observe(generation: string | undefined, position: number, now: number) {
    const last = this.last;
    if (!generation || !Number.isFinite(position)) { this.last = undefined; return false; }
    if (!last || last.generation !== generation || Math.abs(position - last.position) > .05 ||
        now < last.sample || now - last.sample > 5000) {
      this.last = { generation, position, sample: now, changed: now };
      return false;
    }
    last.sample = now;
    if (now - last.changed < 30000) return false;
    this.last = undefined;
    return true;
  }
}
