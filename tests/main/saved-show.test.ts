import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { applyCommand, createInitialState, type Command, type ShowState } from '../../src/domain/index';
import { DEFAULT_SETTINGS } from '../../src/domain/settings';
import { migrateShowSchema } from '../../src/main/schema-migrations';
import { SavedShow } from '../../src/main/saved-show';
import { Store } from '../../src/main/store';

const run = (state: ShowState, command: Command): ShowState => {
  const result = applyCommand(state, { commandId: `c${state.revision}`, showId: state.showId, hostEpoch: state.hostEpoch,
    expectedRevision: state.revision, actor: { role: 'host', id: 'host' }, command }, DEFAULT_SETTINGS);
  assert.equal(result.outcome.ok, true, JSON.stringify(result.outcome));
  return result.state;
};
const library = () => run(createInitialState('show', 'epoch'), { type: 'addVersion', version: { id: 'v', title: 'Synthetic', artist: 'Example', rating: 'unrated' } });

test('a remembered show ignores later caller changes and any other database text', () => {
  const saved = new SavedShow(), state = library(), value = saved.serialize(state);
  state.singers.push({ id: 'late', name: 'Unsaved' });
  assert.equal(saved.parse(value).singers.length, 0);
  assert.equal(saved.parse(value).versions, state.versions);
  const other = JSON.stringify({ ...state, revision: 99 });
  assert.equal(saved.parse(other).revision, 99);
  assert.deepEqual(saved.parse(value), JSON.parse(value));
});

test('host and guest writes see each other and a failed save leaves the committed show in effect', () => {
  const db = new DatabaseSync(':memory:');
  migrateShowSchema(db);
  const store = new Store<ShowState>(db);
  try {
    let host = library();
    store.save(host);
    const queue = store.openRemoteQueue(() => DEFAULT_SETTINGS, committed => { host = committed; });
    const invitation = queue.createInvitation(60_000);
    const join = (name: string) => queue.join(invitation, randomUUID(), randomBytes(32).toString('base64url'), name, host.revision);
    const versions = host.versions;
    join('Guest One');
    assert.deepEqual(host.singers.map(singer => singer.name), ['Guest One']);
    assert.equal(host.versions, versions);

    host = run(host, { type: 'addSinger', singer: { id: 'host-singer', name: 'Host Singer' } });
    store.save(host);
    const failed = run(host, { type: 'addSinger', singer: { id: 'lost', name: 'Lost' } });
    db.exec("CREATE TRIGGER fail_save AFTER UPDATE ON show_state BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    assert.throws(() => store.save(failed), /synthetic failure/);
    db.exec('DROP TRIGGER fail_save');
    join('Guest Two');
    assert.deepEqual(host.singers.map(singer => singer.name), ['Guest One', 'Host Singer', 'Guest Two']);
    assert.deepEqual(store.load(), JSON.parse(JSON.stringify(host)));
  } finally { store.close(); }
});
