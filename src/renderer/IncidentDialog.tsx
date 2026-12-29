import React, { useEffect, useRef, useState } from 'react';
import type { Incident, IncidentAction } from '../shared/incidents';
import type { InvalidTrack } from '../domain/invalid-tracks';
import { invalidRecording } from '../domain/invalid-tracks';
import { streamingSourceLabel } from '../domain/streaming-source';
import type { ShowState } from '../domain';
import { HostTrackTitle, type OpenHostTrack } from './HostTrackTitle';

export type SupportPanel = 'incidents' | 'invalid';
export function IncidentDialog({ panel, state, selected, onOpenTrack, close }: {
  panel: SupportPanel; state: ShowState; selected: string; onOpenTrack?: OpenHostTrack; close(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const invalid = panel === 'invalid';
  const [page, setPage] = useState(0);
  const [refresh, reload] = useState(0);
  const [rows, setRows] = useState<Incident[]>([]);
  const [tracks, setTracks] = useState<InvalidTrack[]>([]);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [choice, select] = useState(selected);
  const [working, setWorking] = useState(false);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    window.tpv.incidentWindow(!invalid);
    const stop = window.tpv.onIncidentChange(() => reload(n => n + 1));
    return () => { stop(); dialog.close(); window.tpv.incidentWindow(false); };
  }, [invalid]);
  useEffect(() => {
    let active = true;
    void window.tpv.incidentAction({ operation: invalid ? 'invalid.list' : 'incidents.list', page }).then(reply => {
      if (!active) return;
      if (invalid) setTracks(reply as InvalidTrack[]); else setRows(reply as Incident[]);
    }).catch(() => { if (active) setError('Could not load the local records.'); });
    return () => { active = false; };
  }, [refresh, page, invalid, state.invalidTracks?.length]);
  async function save(command: IncidentAction) {
    setWorking(true); setError('');
    try {
      await window.tpv.incidentAction(command);
      if (command.operation === 'incidents.add') setAdding(false);
      if (command.operation === 'invalid.add') select('');
      setPage(0); reload(n => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save the change.'); }
    finally { setWorking(false); }
  }
  const matches = [];
  if (invalid) {
    const needle = search.toLocaleLowerCase().trim();
    for (const v of state.versions) {
      if (v.removedFromLibrary || v.source?.provider === 'singa' || invalidRecording(state, v)) continue;
      if (v.id === choice || matches.length < 50 && (v.title + ' ' + v.artist).toLocaleLowerCase().includes(needle)) matches.push(v);
      if (matches.length >= 50 && (!choice || matches.some(v => v.id === choice))) break;
    }
  }
  return <dialog ref={ref} className="settings-dialog support-panel" aria-labelledby="support-title"
    onCancel={event => { event.preventDefault(); if (!working) close(); }}>
    <header>
      <h2 id="support-title">{invalid ? 'Invalid Tracks' : 'Incident Logs'}</h2>
      {!invalid && <button onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Add Incident'}</button>}
    </header>
    <section className="support-body">
      {error && <p role="alert">{error}</p>}
      {invalid ? <>
        <p>Hide a specific recording from search and remove its queued turns. Other versions and the original file are kept.</p>
        <div className="support-fields">
          <label>Find a saved recording<input type="search" value={search} onChange={e => { setSearch(e.target.value); select(''); }} /></label>
          <label>Recording and source<select value={choice} onChange={e => select(e.target.value)}>
            <option value="">Choose a recording…</option>
            {matches.map(v => <option key={v.id} value={v.id}>{v.title} · {v.artist} · {streamingSourceLabel(v.source)} · {v.djCode || v.trackNumber || v.id.slice(-8)}</option>)}
          </select></label>
          <button disabled={working || !choice || !matches.some(v => v.id === choice)}
            onClick={() => void save({ operation: 'invalid.add', versionId: choice })}>Mark Invalid</button>
        </div>
        {!tracks.length && <p>No invalid tracks on this page.</p>}
        {tracks.map(track => <article key={track.id}><strong><HostTrackTitle track={{ versionId: track.id, title: track.title, artist: track.artist }} onOpen={onOpenTrack} /></strong> · {track.artist}
          <p>{track.service === 'local' ? 'Local file' : track.service} · {({ manual: 'Marked manually', preparation: 'Preparation failed', decoder: 'Decoding failed', stall: 'Playback stalled' })[track.reason]} · {new Date(track.at).toLocaleString()}</p>
          <button disabled={working} onClick={() => void save({ operation: 'invalid.restore', versionId: track.id })}>Restore to Search</button>
        </article>)}
      </> : <>
        <p>These details stay on this computer. Developer sharing sends only the incident category, app version and platform.</p>
        {adding && <form onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void save({ operation: 'incidents.add', name: String(data.get('name')), details: String(data.get('details')) });
        }}>
          <label>Incident name<input required maxLength={120} name="name" /></label>
          <label>What happened?<textarea required name="details" rows={3} maxLength={2000} /></label>
          <button className="primary" disabled={working}>Save Incident</button>
        </form>}
        {!rows.length && !adding && <p>No incidents on this page.</p>}
        {rows.map(row => <article key={row.id}>
          <strong>{row.name}</strong>
          <p>{new Date(row.created_at).toLocaleString()} · v{row.app_version} · {row.track_details?.service ?? 'Desktop'} · Summary {row.sharing}</p>
          <details><summary>Details and feedback</summary>
            <p>{row.details}</p>
            {row.room_name && <p>Room · {row.room_name}</p>}
            {row.associated_user && <p>Singer · {row.associated_user}</p>}
            {row.track_details && <pre>{JSON.stringify(row.track_details, null, 2)}</pre>}
            <form onSubmit={e => {
              e.preventDefault();
              void save({ operation: 'incidents.feedback', id: row.id, feedback: String(new FormData(e.currentTarget).get('text')) });
            }}>
              <label>Private feedback<textarea maxLength={2000} rows={3} name="text" defaultValue={row.user_feedback} /></label>
              <button disabled={working}>Save Feedback</button>
              <button type="button" onClick={() => void window.tpv.incidentDraft(row.id)}>Draft GitHub Issue…</button>
              <p>Opens a public issue draft. Private feedback stays on this computer.</p>
            </form>
            <form onSubmit={e => {
              e.preventDefault();
              void save({ operation: 'incidents.issue', id: row.id, issueId: Number(new FormData(e.currentTarget).get('id')) });
            }}>
              <label>GitHub issue number<input required min={1} type="number" name="id" defaultValue={row.issue_id ?? ''} /></label>
              <button disabled={working}>Link Issue</button>
            </form>
          </details>
        </article>)}
      </>}
    </section>
    <footer>
      <button disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
      <button disabled={(invalid ? tracks : rows).length < 10} onClick={() => setPage(page + 1)}>Next</button>
      <button className="primary" onClick={close} disabled={working}>Close</button>
    </footer>
  </dialog>;
}
