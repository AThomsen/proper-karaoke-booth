import { runControlCli } from './cli';
import { isAbsolute, join } from 'node:path';
import { defaultControlProfile } from './cli-config';
import { LocalShowPresenceConsent } from '../main/local-show-presence-consent';
import { saveInstallerProfileDefaults, saveInstallerPhotoChoice } from '../main/installer-profile-defaults';

const args = process.argv.slice(2);

// Private Windows Setup entry point. It runs as the installing Windows user,
// uses only that account's default profile, and does not access show data.
async function main(): Promise<number> {
  if (args[0] === '--setup-local-show-activity') {
    const [, previous, enabled] = args;
    if (process.platform !== 'win32' || !process.env.APPDATA || !isAbsolute(process.env.APPDATA) ||
        args.length !== 3 || !['0', '1'].includes(previous) || !['0', '1'].includes(enabled)) return 2;
    const consent = new LocalShowPresenceConsent(join(defaultControlProfile(), 'local-show-presence.json'));
    consent.applySetupChoice(previous === '1', enabled === '1');
    return 0;
  }
  if (args[0] === '--setup-photo-choice') {
    if (process.platform !== 'win32' || !process.env.APPDATA || !isAbsolute(process.env.APPDATA) ||
        args.length !== 2 || !['0', '1'].includes(args[1])) return 2;
    saveInstallerPhotoChoice(defaultControlProfile(), args[1] !== '1');
    return 0;
  }
  if (args[0] === '--setup-profile-defaults') {
    const [, bypassPhotoReview, shareShowActivity] = args;
    if (process.platform !== 'win32' || !process.env.APPDATA || !isAbsolute(process.env.APPDATA) ||
        args.length !== 3 || !['0', '1'].includes(bypassPhotoReview) || !['0', '1'].includes(shareShowActivity)) return 2;
    const profile = defaultControlProfile();
    const consent = new LocalShowPresenceConsent(join(profile, 'local-show-presence.json'));
    saveInstallerProfileDefaults(profile, {
      photoReviewRequired: bypassPhotoReview !== '1',
      shareIncidents: shareShowActivity === '1' && consent.get(),
    });
    return 0;
  }
  return runControlCli(args);
}

void main().then(code => { process.exitCode = code; }).catch(() => {
  process.stderr.write('Error: The KaraBooth CLI could not start.\n');
  process.exitCode = 1;
});
