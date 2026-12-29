import React from 'react';
import type { SongResult } from './unified-song-results';
import type { CatalogRequestTrack } from '../domain/catalog-request';
import '../styles/host-track-details.scss';

export type HostTrackReference = {
  versionId?: string;
  requestId?: string;
  title: string;
  artist?: string;
  result?: SongResult;
};
export type OpenHostTrack = (track: HostTrackReference, trigger: HTMLButtonElement) => void;
export type OpenCatalogHostTrack = (track: CatalogRequestTrack, trigger: HTMLButtonElement) => void;

export function HostTrackTitle({ track, onOpen }: { track: HostTrackReference; onOpen?: OpenHostTrack }) {
  if (!onOpen) return <>{track.title}</>;
  return <button type="button" className="host-track-title" aria-haspopup="dialog" title={track.title}
    onDoubleClick={event => event.stopPropagation()}
    onClick={event => {
      event.stopPropagation();
      onOpen(track, event.currentTarget);
    }}>{track.title}</button>;
}
