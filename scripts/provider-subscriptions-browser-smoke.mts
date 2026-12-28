// Exercises the production desktop renderer with a synthetic preload bridge.
// npm run build:assets && node --import tsx scripts/provider-subscriptions-browser-smoke.mts
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Locator, type Page } from 'playwright-core';
import { createInitialState, type ShowState } from '../src/domain';
import { DEFAULT_SETTINGS } from '../src/domain/settings';
import { DEFAULT_SHORTCUTS } from '../src/domain/shortcuts';

const repo = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const renderer = await realpath(join(repo, 'dist/ui'));
const evidence = join(repo, 'release', 'provider-subscription-ui');
const origin = 'https://karabooth-fixture.invalid';
const mime = new Map([
  ['.html', 'text/html'],
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

type Provider = 'karafun' | 'partytyme';
type Subscription = 'active' | 'inactive' | 'unknown';
type FixtureStatus = {
  state: 'connected' | 'disconnected' | 'expired';
  revision: number;
  persistence: 'os-protected' | 'memory-only';
  subscription?: Subscription;
  premium?: boolean;
  reauthenticationRequired?: boolean;
  message?: string;
};
type FixtureApi = {
  setAccount(provider: Provider, value: FixtureStatus): void;
  appAction(action: string): void;
  openedPlans: Provider[];
  disconnected: Provider[];
  subscriptionChecks: Provider[];
  setRefreshOutcome(provider: Provider, value: FixtureStatus): void;
  setPlanFailure(failed: boolean): void;
  setDisconnectFailure(provider: Provider | null): void;
};
declare global {
  interface Window {
    subscriptionQa: FixtureApi;
  }
}
const healthy = (subscription: Subscription, revision = 1): FixtureStatus => ({
  state: 'connected', revision, persistence: 'os-protected', subscription, premium: subscription === 'active',
});
const expired: FixtureStatus = {
  state: 'expired', revision: 3, persistence: 'os-protected',
  subscription: 'inactive', reauthenticationRequired: true, message: 'Your Party Tyme session needs attention. Sign in again in Sources.',
};
const { version } = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
const initialShow: ShowState = {
  ...createInitialState('demo-show', 'demo-host'),
  versions: [
    { id: 'demo-song-1', title: 'Paper Satellites', artist: 'The Night Lines', rating: 'clean' },
    { id: 'demo-song-2', title: 'Shapes of the City', artist: 'Northern Arcade', rating: 'clean' },
  ],
};
const executablePath = process.env.TPV_QA_CHROME ??
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined);
const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking'] });

async function fixture(theme: 'day' | 'night', compact: boolean, accounts: Record<Provider, FixtureStatus>) {
  const page = await browser.newPage({
    viewport: compact ? { width: 557, height: 429 } : { width: 1440, height: 950 },
    deviceScaleFactor: compact ? 1.4 : 1,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  const consoleErrors: string[] = [];
  const blockedRequests: string[] = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      blockedRequests.push(url.origin);
      return route.abort();
    }
    const file = await realpath(join(renderer, decodeURIComponent(url.pathname)));
    assert.ok(file.startsWith(renderer + sep));
    return route.fulfill({ body: await readFile(file), contentType: mime.get(extname(file)) ?? 'application/octet-stream' });
  });
  const context = {
    state: initialShow,
    settings: {
      ...DEFAULT_SETTINGS,
      appearance: theme,
      accentColor: 'purple' as const,
      boothName: 'KaraBooth Demo',
      hostSetupPending: false,
      providerCatalogEnabled: false,
      sharedCatalogEnabled: false,
      youtubeSearchEnabled: false,
      desktopUpdateMode: 'off' as const,
    },
    shortcuts: DEFAULT_SHORTCUTS, accounts, version,
  };
  const installBridge = ({ state, settings, shortcuts, accounts, version }: typeof context) => {
    type Installations = (status: FixtureStatus) => void;
    const listeners: Record<Provider, Set<Installations>> = { karafun: new Set(), partytyme: new Set() };
    let onAppAction: ((action: string) => void) | undefined;
    let failPlans = false;
    let failDisconnect: Provider | null = null;
    const refreshOutcomes: Partial<Record<Provider, FixtureStatus>> = {};
    const noSubscription = () => () => {};
    const completed = async () => {};
    const qa: FixtureApi = {
      setAccount(provider, value) {
        accounts[provider] = value;
        for (const accept of listeners[provider]) accept(value);
      },
      appAction(action) {
        if (!onAppAction) throw Error('The host action bridge is not attached.');
        onAppAction(action);
      },
      openedPlans: [],
      disconnected: [],
      subscriptionChecks: [],
      setRefreshOutcome(provider, value) { refreshOutcomes[provider] = value; },
      setPlanFailure(failed) { failPlans = failed; },
      setDisconnectFailure(provider) { failDisconnect = provider; },
    };
    window.subscriptionQa = qa;
    const account = (provider: Provider) => ({
      status: async () => accounts[provider],
      subscribe(callback: Installations) {
        listeners[provider].add(callback);
        return () => listeners[provider].delete(callback);
      },
      preparations: async () => [],
      async refreshSubscription() {
        qa.subscriptionChecks.push(provider);
        const outcome = refreshOutcomes[provider];
        if (outcome) {
          delete refreshOutcomes[provider];
          qa.setAccount(provider, outcome);
        }
        return accounts[provider];
      },
      async signOut() {
        if (failDisconnect === provider) throw Error('Synthetic sign-out failure.');
        qa.disconnected.push(provider);
        const disconnected: FixtureStatus = {
          state: 'disconnected', revision: accounts[provider].revision + 1, persistence: 'memory-only', premium: false,
        };
        qa.setAccount(provider, disconnected);
        return disconnected;
      },
    });
    Object.defineProperty(window, 'tpv', { value: {
      karaFun: account('karafun'),
      karaFunMix: { status: async () => null, subscribe: noSubscription },
      partyTyme: account('partytyme'),
      async openProviderPlans(provider: Provider) {
        if (failPlans) throw Error('Synthetic plans link failure.');
        qa.openedPlans.push(provider);
      },
      dropboxCloud: {
        status: async () => ({ state: 'connected', availableVersionIds: [] }),
        subscribe: noSubscription,
      },
      internetSessions: { status: async () => ({ state: 'offline', available: false }), subscribe: noSubscription },
      queueDisplay: { status: async () => ({ visible: false, canMove: false, canPage: false, fullscreen: false, singerVisible: false }), onStatus: noSubscription },
      singerScreens: { preview: async () => null, onPreview: noSubscription },
      imports: { status: async () => null, subscribe: noSubscription },
      cdg: { status: async () => null },
      youtubeSearch: { cancel: completed },
      youtubeDownloads: { status: async () => ({ cachedVersionIds: [] }) },
      getBumpers: async () => ({ tracks: [], status: { status: 'stopped' }, outputReady: true, karaokeActive: false, canStart: false, error: '' }),
      getTimeline: async () => ({ generation: null, position: 0, duration: 0, seekable: false, seeking: false }),
      getAppVersion: async () => version,
      getState: async () => state,
      getCollections: async () => ({ playlists: [], items: [], history: [], imported: { playlists: [], items: [] } }),
      getLibraryFilenames: async () => ({}),
      getMissingLocalMedia: async () => [],
      getShortcuts: async () => ({ shortcuts, path: 'Demo/shortcuts.json' }),
      getSettings: async () => ({ settings, path: 'Demo/settings.json', systemPrefersDark: false, created: false }),
      saveSettings: async (changes: Partial<typeof settings>) => Object.assign(settings, changes),
      subscribe: noSubscription, onSystemDarkMode: noSubscription, onShowNotice: noSubscription,
      onFocusSearch: noSubscription, onSettings: noSubscription, onShortcuts: noSubscription,
      onBumperState: noSubscription, onTimeline: noSubscription,
      onAppAction(listener: (action: string) => void) { onAppAction = listener; return () => { onAppAction = undefined; }; },
      appReady: completed, updateMenuContext: completed,
    } });
  };
  // tsx keeps function names via this helper when serializing a callback.
  await page.addInitScript({ content: '(() => { const __name = fn => fn; (' +
    installBridge.toString() + ')(' + JSON.stringify(context) + '); })()' });
  await page.goto(origin + '/src/renderer/index.html');
  try {
    await page.getByRole('heading', { name: /^Song Library/ }).waitFor({ timeout: 5000 });
  } catch (error) {
    throw new Error('The desktop host did not mount. ' + JSON.stringify({ errors, consoleErrors,
      headings: await page.getByRole('heading').allTextContents() }), { cause: error });
  }
  await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
  return { page, errors, blockedRequests };
}

const subscriptionNotice = (page: Page) => page.getByRole('region', { name: 'Source subscription', exact: true });
const reauthNotice = (page: Page) => page.getByRole('region', { name: 'Source sign-in', exact: true });
const card = (page: Page, provider: 'KaraFun' | 'Party Tyme') => page.getByRole('region', { name: provider + ' account', exact: true });
const providerPlans = (notice: Locator, provider: 'KaraFun' | 'Party Tyme') => notice.getByRole('button', { name: 'View ' + provider + ' plans', exact: true });
const disconnect = (notice: Locator, provider: 'KaraFun' | 'Party Tyme') => notice.getByRole('button', { name: 'Disconnect ' + provider, exact: true });

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' });
}

async function openSourceCards(page: Page) {
  await page.evaluate(() => window.subscriptionQa.appAction('showSources'));
  await page.getByRole('heading', { name: 'Sources', exact: true }).waitFor();
  await card(page, 'KaraFun').evaluate(element => {
    element.scrollIntoView({ block: 'start' });
    const panel = element.closest('.main-panel');
    if (panel) panel.scrollTop -= 16;
  });
}

async function receivesPointer(locator: Locator) {
  return locator.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    return element.contains(hit);
  });
}

async function checkTransportClearance(notice: Locator, page: Page) {
  const noticeBounds = await notice.boundingBox();
  const transportBounds = await page.getByLabel('Playback controls', { exact: true }).boundingBox();
  assert.ok(noticeBounds && transportBounds && noticeBounds.y + noticeBounds.height < transportBounds.y,
    'Leave spacing between the subscription alert and Playback controls.');
}

try {
  await mkdir(evidence, { recursive: true });
  const night = await fixture('night', false, { karafun: healthy('active'), partytyme: healthy('inactive') });
  const { page } = night;
  const notice = subscriptionNotice(page);
  await notice.getByRole('alert').waitFor();
  await openSourceCards(page);
  await card(page, 'KaraFun').getByText(/Subscription: Active/i).waitFor();
  await card(page, 'Party Tyme').getByText(/Subscription: Required/i).waitFor();
  assert.equal(await card(page, 'KaraFun').getByText('Signed In', { exact: true }).count(), 1);
  assert.equal(await card(page, 'Party Tyme').getByText('Signed In', { exact: true }).count(), 1);
  assert.equal(await reauthNotice(page).count(), 0);
  assert.equal(await providerPlans(notice, 'KaraFun').count(), 0);
  assert.equal(await disconnect(notice, 'KaraFun').count(), 0);
  assert.equal(await notice.evaluate(element => element.classList.contains('host-notice--error')), true);
  await checkTransportClearance(notice, page);
  await capture(page, 'sources-subscription-night');
  await providerPlans(notice, 'Party Tyme').focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.evaluate(() => window.subscriptionQa.openedPlans), ['partytyme']);
  await notice.getByRole('alert').waitFor();

  // One authenticated session can gain a subscription without signing out.
  await page.evaluate(status => window.subscriptionQa.setRefreshOutcome('partytyme', status), healthy('active'));
  await card(page, 'Party Tyme').getByRole('button', { name: 'Check subscription', exact: true }).click();
  await card(page, 'Party Tyme').getByText(/Subscription: Active/i).waitFor();
  await notice.waitFor({ state: 'detached' });

  // An unavailable check is unknown, and never promotes a new red alert.
  await page.evaluate(status => window.subscriptionQa.setRefreshOutcome('partytyme', status), healthy('unknown'));
  await card(page, 'Party Tyme').getByRole('button', { name: 'Check subscription', exact: true }).click();
  await card(page, 'Party Tyme').getByText(/Subscription: Unverified/i).waitFor();
  assert.equal(await notice.count(), 0);
  await page.evaluate(status => window.subscriptionQa.setAccount('partytyme', status), healthy('inactive', 2));
  await notice.getByRole('alert').waitFor();
  await disconnect(notice, 'Party Tyme').click();
  await notice.waitFor({ state: 'detached' });
  await card(page, 'Party Tyme').getByText('Not Signed In', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.subscriptionQa.disconnected), ['partytyme']);
  await page.evaluate(({ karafun, partytyme }) => {
    window.subscriptionQa.setAccount('karafun', karafun);
    window.subscriptionQa.setAccount('partytyme', partytyme);
  }, { karafun: { ...healthy('unknown', 3), message: 'Subscription check is temporarily unavailable.' }, partytyme: expired });
  await card(page, 'KaraFun').getByText(/Subscription: Unverified/i).waitFor();
  await card(page, 'Party Tyme').getByText('Sign-In Expired', { exact: true }).waitFor();
  await reauthNotice(page).getByRole('alert').waitFor();
  assert.equal(await notice.count(), 0);
  assert.equal(await providerPlans(reauthNotice(page), 'Party Tyme').count(), 0);
  await capture(page, 'sources-subscription-unverified-night');
  await card(page, 'KaraFun').getByRole('button', { name: 'Check subscription', exact: true }).click();
  await card(page, 'KaraFun').getByText('Could not verify the subscription. Try again later.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.subscriptionQa.subscriptionChecks), ['partytyme', 'partytyme', 'karafun']);
  assert.deepEqual(night.errors, []);
  assert.deepEqual(night.blockedRequests, []);
  await page.close();

  const standardDay = await fixture('day', false, { karafun: healthy('inactive'), partytyme: healthy('active') });
  await openSourceCards(standardDay.page);
  await subscriptionNotice(standardDay.page).getByRole('alert').waitFor();
  await card(standardDay.page, 'KaraFun').getByText(/Subscription: Required/i).waitFor();
  await card(standardDay.page, 'Party Tyme').getByText(/Subscription: Active/i).waitFor();
  await checkTransportClearance(subscriptionNotice(standardDay.page), standardDay.page);
  await capture(standardDay.page, 'sources-subscription-day');
  assert.deepEqual(standardDay.errors, []);
  assert.deepEqual(standardDay.blockedRequests, []);
  await standardDay.page.close();

  const day = await fixture('day', true, { karafun: healthy('inactive'), partytyme: healthy('inactive') });
  const compact = day.page;
  const compactNotice = subscriptionNotice(compact);
  const songLibrary = compact.getByRole('heading', { name: /^Song Library/ });
  await providerPlans(compactNotice, 'KaraFun').waitFor();
  await providerPlans(compactNotice, 'Party Tyme').waitFor();
  const headingWithAlert = await songLibrary.boundingBox();
  await compact.evaluate(status => {
    window.subscriptionQa.setAccount('karafun', status);
    window.subscriptionQa.setAccount('partytyme', status);
  }, healthy('active', 2));
  await compactNotice.waitFor({ state: 'detached' });
  assert.deepEqual(await songLibrary.boundingBox(), headingWithAlert,
    'Subscription notices must leave the compact library geometry unchanged.');
  await compact.evaluate(status => {
    window.subscriptionQa.setAccount('karafun', status);
    window.subscriptionQa.setAccount('partytyme', status);
  }, healthy('inactive', 3));
  await providerPlans(compactNotice, 'KaraFun').waitFor();
  await songLibrary.evaluate(element => element.scrollIntoView({ block: 'center' }));
  await capture(compact, 'source-subscription-workspace-day-compact');
  assert.ok(await receivesPointer(songLibrary), 'Unpaid sources must leave the compact Song Library heading visible.');
  assert.ok(await receivesPointer(compact.getByRole('button', { name: 'Play/Pause', exact: true })),
    'Unpaid sources must leave the compact playback controls visible.');
  await compactNotice.evaluate(element => element.scrollIntoView({ block: 'center' }));
  for (const button of [providerPlans(compactNotice, 'KaraFun'), disconnect(compactNotice, 'KaraFun'),
    providerPlans(compactNotice, 'Party Tyme'), disconnect(compactNotice, 'Party Tyme')]) {
    const bounds = await button.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.x >= 0 && bounds.y + bounds.height <= 429 && bounds.x + bounds.width <= 557,
      'Each action must fit the compact viewport.');
    assert.ok(await receivesPointer(button), 'Each compact action must receive pointer input.');
  }
  await checkTransportClearance(compactNotice, compact);
  assert.equal(await compact.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await capture(compact, 'source-subscription-alert-day-compact');
  await compact.evaluate(() => window.subscriptionQa.setPlanFailure(true));
  await providerPlans(compactNotice, 'KaraFun').click();
  await compactNotice.getByRole('status').waitFor();
  assert.deepEqual(await compact.evaluate(() => window.subscriptionQa.openedPlans), []);
  await compact.evaluate(() => window.subscriptionQa.setPlanFailure(false));
  await providerPlans(compactNotice, 'KaraFun').click();
  assert.deepEqual(await compact.evaluate(() => window.subscriptionQa.openedPlans), ['karafun']);
  await compact.evaluate(() => window.subscriptionQa.setDisconnectFailure('karafun'));
  await disconnect(compactNotice, 'KaraFun').click();
  await compactNotice.getByRole('status').waitFor();
  assert.deepEqual(await compact.evaluate(() => window.subscriptionQa.disconnected), []);
  await compact.evaluate(() => window.subscriptionQa.setDisconnectFailure(null));
  await disconnect(compactNotice, 'KaraFun').click();
  await providerPlans(compactNotice, 'KaraFun').waitFor({ state: 'detached' });
  await providerPlans(compactNotice, 'Party Tyme').waitFor();
  assert.deepEqual(await compact.evaluate(() => window.subscriptionQa.disconnected), ['karafun']);
  assert.deepEqual(day.errors, []);
  assert.deepEqual(day.blockedRequests, []);
  console.log('Provider subscription UI passed with the compiled renderer, synthetic accounts, and zero external requests.');
} finally {
  await browser.close();
}
