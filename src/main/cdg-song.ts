import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import * as yauzl from 'yauzl';
import { CDG_PACKET_BYTES } from '../domain/cdg';
import { useLrcPair } from './lrc-import';
import { mediaIdentityMatches, type MediaIdentity } from './media-verification';
import { readMp3, wrapMp3, type Mp3Audio } from './mp3-audio';
import { openVerifiedMediaFile } from './verified-media-file';

export const AUDIO_LIMIT = 256 * 1024 * 1024, CDG_LIMIT = 32 * 1024 * 1024;
export const MAX_CDG_SONG_SECONDS = 3600;
/** What the library needs to know about a song whose files have been checked. */
export type CdgSource = { /** The file saved in the library: the ZIP, or the CDG of a loose pair. */ path: string; format: 'cdg' | 'cdg-zip';
  fingerprint: string; identity: MediaIdentity; /** The MP3 beside a loose CDG. */ companion?: { path: string; identity: MediaIdentity }; durationSeconds: number;
  /** Where artist and title are parsed from. Inside a ZIP this names its MP3. */ metadataPath: string };
export type CdgSong = CdgSource & { audio: Buffer; audioType: 'audio/mp4' | 'audio/mpeg'; graphics: Buffer };
type LoadedCdg = { source: CdgSource; mp3: Buffer; frames: Mp3Audio; graphics: Buffer };

async function readSource(path: string, limit: number, kind: string, signal: AbortSignal, progress?: () => void): Promise<{ data: Buffer; identity: MediaIdentity }> {
  const named = await lstat(path);
  if (!named.isFile() || named.isSymbolicLink() || !named.size || named.size > limit) throw new Error(`Choose a regular ${kind} file of up to ${limit / 1024 / 1024} MiB.`);
  const identity = { dev: named.dev, ino: named.ino, size: named.size, mtimeMs: named.mtimeMs, ctimeMs: named.ctimeMs };
  const file = await openVerifiedMediaFile(path, identity);
  try {
    const data = Buffer.alloc(identity.size);
    let offset = 0;
    while (offset < data.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(data, offset, Math.min(1024 * 1024, data.length - offset), offset);
      if (!bytesRead) break;
      offset += bytesRead; progress?.();
    }
    const after = await file.stat();
    if (offset !== identity.size || after.size !== identity.size || after.mtimeMs !== identity.mtimeMs || after.ctimeMs !== identity.ctimeMs)
      throw Object.assign(new Error(`The ${kind} changed while it was being read. Wait for sync to finish and retry.`), { code: 'ERR_MEDIA_CHANGED_DURING_READ' });
    return { data, identity };
  } finally { await file.close(); }
}

function listEntries(zip: yauzl.ZipFile, signal: AbortSignal): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const found: yauzl.Entry[] = []; let count = 0;
    const failed = (error: Error) => { zip.removeAllListeners('entry'); reject(error); };
    zip.once('error', failed);
    zip.once('end', () => { zip.removeListener('error', failed); resolve(found); });
    zip.on('entry', (entry: yauzl.Entry) => {
      if (++count > 1000 || signal.aborted) { failed(new Error('ZIP has too many entries or import was cancelled.')); return; }
      const name = entry.fileName;
      if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').some(part => part === '..') || (entry.externalFileAttributes >>> 16 & 0xf000) === 0xa000) {
        failed(new Error('ZIP contains an unsafe path or symbolic link.')); return;
      }
      if (/\.(mp3|cdg)$/i.test(name)) found.push(entry);
      zip.readEntry();
    });
    zip.readEntry();
  });
}

async function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry, limit: number, signal: AbortSignal): Promise<Buffer> {
  if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod) || !entry.uncompressedSize || entry.uncompressedSize > limit) throw new Error('ZIP uses encryption, unsupported compression or exceeds import size limits.');
  const input = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream)));
  const chunks: Buffer[] = []; let bytes = 0, checksum = 0;
  for await (const value of input) {
    signal.throwIfAborted();
    const chunk = value as Buffer;
    if ((bytes += chunk.length) > limit) throw new Error('ZIP entry exceeds size limit.');
    checksum = crc32(chunk, checksum); chunks.push(chunk);
  }
  if (checksum !== entry.crc32) throw new Error('ZIP entry failed its integrity check.');
  return Buffer.concat(chunks, bytes);
}

/** Select exactly one sibling pair. Case-insensitive duplicates are ambiguous. */
export async function resolveCdgPair(selected: string): Promise<{ audio: string; graphics: string }> {
  const extension = extname(selected).toLowerCase();
  if (extension !== '.mp3' && extension !== '.cdg') throw new Error('Choose a CDG, MP3 or ZIP file.');
  const stem = basename(selected, extname(selected)).toLowerCase();
  const siblings = await readdir(dirname(selected));
  const find = (suffix: string) => {
    const matches = siblings.filter(name => name.toLowerCase() === stem + suffix);
    if (matches.length !== 1) throw Object.assign(new Error('A unique MP3 and CDG with the same name must be in the same folder.'), matches.length ? {} : { code: 'ENOENT' });
    return join(dirname(selected), matches[0]);
  };
  const pair = { audio: find('.mp3'), graphics: find('.cdg') };
  for (const [path, limit] of [[pair.audio, AUDIO_LIMIT], [pair.graphics, CDG_LIMIT]] as const) {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > limit) throw new Error('The pair must contain regular files within the import size limits.');
  }
  return pair;
}

/** CDG pairs and ZIPs play from their original files. Everything else here is an LRC pair that needs conversion. */
export async function isDirectCdg(selected: string): Promise<boolean> {
  const extension = extname(selected).toLowerCase();
  return extension === '.zip' || extension === '.cdg' || extension === '.mp3' && !await useLrcPair(selected);
}

/**
 * Read a ZIP or a loose MP3/CDG pair without writing anything to disk. The fingerprint
 * covers the same bytes that are played, so a file replaced meanwhile cannot be played.
 */
export async function readCdgSong(selected: string, signal: AbortSignal, progress?: () => void): Promise<CdgSong> {
  const { source, mp3, frames, graphics } = await loadCdg(selected, signal, progress), wrapped = wrapMp3(mp3, frames);
  return { ...source, audio: wrapped ?? mp3, audioType: wrapped ? 'audio/mp4' : 'audio/mpeg', graphics };
}

/** The same checks and fingerprint as readCdgSong, without preparing audio for playback. */
export async function checkCdgSong(selected: string, signal: AbortSignal): Promise<CdgSource> {
  return (await loadCdg(selected, signal)).source;
}

function loadCdg(selected: string, signal: AbortSignal, progress?: () => void): Promise<LoadedCdg> {
  return extname(selected).toLowerCase() === '.zip' ? readCdgZip(selected, signal, progress) : readCdgPair(selected, signal, progress);
}

/** Whether every file behind an already loaded song is still the one that was read. */
export async function cdgSourceMatches({ path, identity, companion }: CdgSource): Promise<boolean> {
  return await mediaIdentityMatches(path, identity) && (!companion || await mediaIdentityMatches(companion.path, companion.identity));
}

function checkedFrames(mp3: Buffer, graphics: Buffer): Mp3Audio {
  if (graphics.length < CDG_PACKET_BYTES) throw new Error('The CDG file contains no graphics.');
  const frames = readMp3(mp3), { durationSeconds } = frames;
  if (!durationSeconds) throw new Error('The MP3 contains no playable audio.');
  if (durationSeconds > MAX_CDG_SONG_SECONDS) throw new Error('Songs longer than one hour are not supported.');
  return frames;
}

/** The CDG identifies the song, whichever file was selected. Its fingerprint covers both files. */
async function readCdgPair(selected: string, signal: AbortSignal, progress?: () => void): Promise<LoadedCdg> {
  const pair = await resolveCdgPair(selected);
  const graphics = await readSource(pair.graphics, CDG_LIMIT, 'CDG', signal, progress);
  const mp3 = await readSource(pair.audio, AUDIO_LIMIT, 'MP3', signal, progress);
  const hash = createHash('sha256').update('cdg+mp3');
  for (const { data } of [graphics, mp3]) hash.update(createHash('sha256').update(data).digest());
  const frames = checkedFrames(mp3.data, graphics.data);
  return { mp3: mp3.data, frames, graphics: graphics.data, source: { path: pair.graphics, format: 'cdg', fingerprint: hash.digest('hex'), identity: graphics.identity,
    companion: { path: pair.audio, identity: mp3.identity }, durationSeconds: frames.durationSeconds, metadataPath: pair.graphics } };
}

async function readCdgZip(path: string, signal: AbortSignal, progress?: () => void): Promise<LoadedCdg> {
  const { data, identity } = await readSource(path, AUDIO_LIMIT + CDG_LIMIT, 'ZIP', signal, progress);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.fromBuffer(data,
    { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, file) => error ? reject(error) : resolve(file)));
  const entries = await listEntries(zip, signal);
  signal.throwIfAborted();
  const audioEntry = entries.filter(entry => /\.mp3$/i.test(entry.fileName));
  const graphicEntry = entries.filter(entry => /\.cdg$/i.test(entry.fileName));
  if (audioEntry.length !== 1 || graphicEntry.length !== 1 || audioEntry[0].fileName.slice(0, -4).toLowerCase() !== graphicEntry[0].fileName.slice(0, -4).toLowerCase()) throw new Error('ZIP must contain exactly one matching MP3/CDG pair in the same directory.');
  const mp3 = await readEntry(zip, audioEntry[0], AUDIO_LIMIT, signal);
  const graphics = await readEntry(zip, graphicEntry[0], CDG_LIMIT, signal);
  const frames = checkedFrames(mp3, graphics);
  return { mp3, frames, graphics, source: { path, format: 'cdg-zip', fingerprint: createHash('sha256').update(data).digest('hex'), identity,
    durationSeconds: frames.durationSeconds, metadataPath: join(dirname(path), audioEntry[0].fileName) } };
}
