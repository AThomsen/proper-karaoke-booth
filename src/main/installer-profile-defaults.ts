import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type InstallerProfileDefaults = { photoReviewRequired: boolean; shareIncidents: boolean };
const receiptName = 'windows-setup-defaults.json';

function profileSettingsExist(directory: string): boolean {
  try { lstatSync(join(directory, 'settings.json')); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Setup runs as the installing account. Its choices apply only to a new profile. */
export function saveInstallerProfileDefaults(directory: string, defaults: InstallerProfileDefaults): void {
  if (profileSettingsExist(directory)) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('The KaraBooth profile directory is unavailable.');
  const receipt = join(directory, receiptName);
  const temporary = receipt + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, ...defaults }) + '\n', { flag: 'wx', mode: 0o600 });
    if (!profileSettingsExist(directory)) renameSync(temporary, receipt);
  } finally {
    try { unlinkSync(temporary); } catch { /* No staged receipt remains. */ }
  }
}

export function readInstallerProfileDefaults(directory: string): InstallerProfileDefaults | undefined {
  try {
    const receipt = join(directory, receiptName);
    const info = lstatSync(receipt);
    if (!info.isFile() || info.size > 256) return;
    const value = JSON.parse(readFileSync(receipt, 'utf8'));
    if (value?.version === 1 && typeof value.photoReviewRequired === 'boolean' && typeof value.shareIncidents === 'boolean')
      return { photoReviewRequired: value.photoReviewRequired, shareIncidents: value.shareIncidents };
  } catch { /* A missing or unreadable receipt leaves the safe defaults in place. */ }
}

export function clearInstallerProfileDefaults(directory: string): void {
  try { unlinkSync(join(directory, receiptName)); } catch { /* Saved settings take precedence over an old receipt. */ }
}

const photoReceipt = 'windows-photo-choice.json';
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

/** Stage just an interactive upgrade choice. Never replace a live app's settings. */
export function saveInstallerPhotoChoice(directory: string, photoReviewRequired: boolean): void {
  const path = join(directory, 'settings.json');
  if (!lstatSync(directory).isDirectory() || !lstatSync(path).isFile()) throw new Error('Invalid profile.');
  const raw = readFileSync(path, 'utf8');
  const settings = JSON.parse(raw);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid settings.');
  const destination = join(directory, photoReceipt);
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, expected: digest(raw), photoReviewRequired }), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, destination);
  } finally { try { unlinkSync(temporary); } catch { /* Committed or not staged. */ } }
}

/** A subsequent manual preference change wins over any pending installer choice. */
export function takeInstallerPhotoChoice(directory: string, raw: string): boolean | undefined {
  const path = join(directory, photoReceipt);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 256) return;
    const value = JSON.parse(readFileSync(path, 'utf8'));
    unlinkSync(path);
    if (value?.version === 1 && value.expected === digest(raw) && typeof value.photoReviewRequired === 'boolean')
      return value.photoReviewRequired;
  } catch { /* Keep the working profile on an absent or malformed receipt. */ }
}
