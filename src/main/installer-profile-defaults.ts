import { randomUUID } from 'node:crypto';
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
