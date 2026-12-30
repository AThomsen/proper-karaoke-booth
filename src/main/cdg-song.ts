import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import * as yauzl from 'yauzl';
import { CDG_PACKET_BYTES } from '../domain/cdg';
import type { MediaIdentity } from './media-verification';
import { readMp3, wrapMp3 } from './mp3-audio';
import { openVerifiedMediaFile } from './verified-media-file';

export const AUDIO_LIMIT = 256 * 1024 * 1024, CDG_LIMIT = 32 * 1024 * 1024;
export const MAX_CDG_SONG_SECONDS = 3600;
export type CdgSong = { fingerprint: string; identity: MediaIdentity; audio: Buffer; audioType: 'audio/mp4' | 'audio/mpeg'; graphics: Buffer; durationSeconds: number;
  /** Name of the MP3 inside the archive, used for artist and title parsing. */ entryName: string };

async function readArchive(path: string, signal: AbortSignal, progress?: () => void): Promise<{ data: Buffer; identity: MediaIdentity }> {
  const named = await lstat(path);
  if (!named.isFile() || named.isSymbolicLink() || !named.size || named.size > AUDIO_LIMIT + CDG_LIMIT) throw new Error('Choose a regular ZIP smaller than 288 MiB.');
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
      throw Object.assign(new Error('The ZIP changed while it was being read. Wait for sync to finish and retry.'), { code: 'ERR_MEDIA_CHANGED_DURING_READ' });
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

/**
 * Read one MP3/CDG pair without writing anything to disk. The fingerprint covers
 * the same bytes that are unpacked, so a file replaced meanwhile cannot be played.
 */
export async function readCdgZip(path: string, signal: AbortSignal, progress?: () => void): Promise<CdgSong> {
  const { data, identity } = await readArchive(path, signal, progress);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.fromBuffer(data,
    { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, file) => error ? reject(error) : resolve(file)));
  const entries = await listEntries(zip, signal);
  signal.throwIfAborted();
  const audioEntry = entries.filter(entry => /\.mp3$/i.test(entry.fileName));
  const graphicEntry = entries.filter(entry => /\.cdg$/i.test(entry.fileName));
  if (audioEntry.length !== 1 || graphicEntry.length !== 1 || audioEntry[0].fileName.slice(0, -4).toLowerCase() !== graphicEntry[0].fileName.slice(0, -4).toLowerCase()) throw new Error('ZIP must contain exactly one matching MP3/CDG pair in the same directory.');
  const mp3 = await readEntry(zip, audioEntry[0], AUDIO_LIMIT, signal);
  const graphics = await readEntry(zip, graphicEntry[0], CDG_LIMIT, signal);
  if (graphics.length < CDG_PACKET_BYTES) throw new Error('The CDG file contains no graphics.');
  const frames = readMp3(mp3), { durationSeconds } = frames;
  if (!durationSeconds) throw new Error('The MP3 contains no playable audio.');
  if (durationSeconds > MAX_CDG_SONG_SECONDS) throw new Error('Songs longer than one hour are not supported.');
  const wrapped = wrapMp3(mp3, frames);
  return { fingerprint: createHash('sha256').update(data).digest('hex'), identity,
    audio: wrapped ?? mp3, audioType: wrapped ? 'audio/mp4' : 'audio/mpeg', graphics, durationSeconds, entryName: audioEntry[0].fileName };
}
