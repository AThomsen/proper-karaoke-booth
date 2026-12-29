import React, { useId, useLayoutEffect, useRef } from 'react';

export type HostTrackAction = { label: string; disabled?: boolean; run(): void };

export function HostTrackDetails({ title, artist, source, notice, actions, onClose }: {
  title: string;
  artist?: string;
  source?: string;
  notice?: string;
  actions: readonly HostTrackAction[];
  onClose(): void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const window = dialog.current;
    window?.showModal();
    heading.current?.focus();
    return () => window?.close();
  }, []);

  return <dialog ref={dialog} className="host-track-details" aria-labelledby={id}
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="host-track-details__layout">
      <div className="host-track-details__body">
        <header>
          <p className="eyebrow">Track details</p>
          <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
          {(artist || source) && <p className="muted">{[artist, source].filter(Boolean).join(' · ')}</p>}
        </header>
        {notice && <p className="muted">{notice}</p>}
        {!!actions.length && <div className="host-track-details__actions" role="group" aria-label="Recording actions">
          {actions.map(action => <button type="button" key={action.label} disabled={action.disabled} onClick={action.run}>{action.label}</button>)}
        </div>}
      </div>
      <footer><button type="button" className="primary" onClick={onClose}>Close</button></footer>
    </div>
  </dialog>;
}
