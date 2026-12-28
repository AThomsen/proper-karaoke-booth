import React, { useEffect, useRef, useState } from 'react';
import type { KaraFunAccountStatus } from '../domain/karafun';
import { HostNotice } from './HostNotice';
import { Icon } from './Icon';

export type SubscriptionProvider = 'karafun' | 'partytyme';

type AccountActions = {
  name: 'KaraFun' | 'Party Tyme';
  status: KaraFunAccountStatus;
  disconnect(): Promise<KaraFunAccountStatus>;
};

export function providerSubscription(status: KaraFunAccountStatus) {
  return status.state === 'connected' && !status.reauthenticationRequired
    ? status.subscription ?? 'unknown'
    : 'unknown';
}

export function ProviderSubscriptionStatus({ status, busy, refresh, openPlans }: {
  status: KaraFunAccountStatus;
  busy: boolean;
  refresh?: () => Promise<KaraFunAccountStatus>;
  openPlans?: () => Promise<void>;
}) {
  const [action, setAction] = useState<'check' | 'plans'>();
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  if (status.state !== 'connected' || status.reauthenticationRequired) return null;
  const subscription = providerSubscription(status);
  const run = async (kind: 'check' | 'plans', perform: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction(kind);
    setMessage('');
    try { await perform(); }
    catch { setMessage(kind === 'check' ? 'Could not check the subscription. Try again.' : 'Could not open the plans page. Try again.'); }
    finally { inFlight.current = false; setAction(undefined); }
  };
  return <div className="provider-subscription-status">
    <p role="status">
      {subscription === 'inactive' && <Icon name="warning" />}
      <strong>Subscription:</strong>{' '}
      {subscription === 'active' ? 'Active' : subscription === 'inactive' ? 'Required' : 'Unverified'}
    </p>
    <div className="provider-catalog__actions">
      {subscription === 'inactive' && openPlans && <button type="button" disabled={busy || !!action}
        onClick={() => void run('plans', openPlans)}>View plans</button>}
      {refresh && <button type="button" className="link" disabled={busy || !!action} onClick={() => void run('check', async () => {
        const checked = await refresh();
        setMessage(checked.state === 'connected' && providerSubscription(checked) === 'unknown'
          ? 'Could not verify the subscription. Try again later.' : '');
      })}>{action === 'check' ? 'Checking subscription…' : 'Check subscription'}</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </div>;
}

export function ProviderSubscriptionNotice({ providers, openPlans, restoreFocus }: {
  providers: Partial<Record<SubscriptionProvider, AccountActions>>;
  openPlans: (provider: SubscriptionProvider) => Promise<void>;
  restoreFocus(): void;
}) {
  const [dismissed, setDismissed] = useState<Partial<Record<SubscriptionProvider, number>>>({});
  const [action, setAction] = useState<SubscriptionProvider>();
  const [failure, setFailure] = useState<{ provider: SubscriptionProvider; message: string }>();
  const root = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const karaFunActive = providers.karafun?.status.subscription === 'active';
  const partyTymeActive = providers.partytyme?.status.subscription === 'active';
  useEffect(() => {
    setDismissed(current => {
      const next = { ...current };
      if (karaFunActive) delete next.karafun;
      if (partyTymeActive) delete next.partytyme;
      return next.karafun === current.karafun && next.partytyme === current.partytyme ? current : next;
    });
  }, [karaFunActive, partyTymeActive]);
  const active = (['karafun', 'partytyme'] as const).flatMap(id => {
    const provider = providers[id];
    return provider && providerSubscription(provider.status) === 'inactive' && dismissed[id] !== provider.status.revision
      ? [{ id, ...provider }] : [];
  });
  if (!active.length) return null;
  const run = async (id: SubscriptionProvider, kind: 'plans' | 'disconnect', provider: AccountActions) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction(id);
    setFailure(undefined);
    try {
      if (kind === 'plans') await openPlans(id);
      else {
        await provider.disconnect();
        if (document.activeElement === document.body || root.current?.contains(document.activeElement)) restoreFocus();
      }
    }
    catch {
      setFailure({ provider: id, message: kind === 'plans' ? `Could not open ${provider.name} plans. Try again.`
        : `Could not disconnect ${provider.name}. Try again in Sources.` });
    }
    finally { inFlight.current = false; setAction(undefined); }
  };
  const names = active.map(({ name }) => name).join(' and ');
  return <div ref={root} className="provider-subscription-notice">
    <HostNotice label="Source subscription" title="Subscription required" tone="error"
      message={`${names} reported no active subscription.`}
      onDismiss={() => {
        setDismissed(current => ({ ...current, ...Object.fromEntries(active.map(({ id, status }) => [id, status.revision])) }));
        restoreFocus();
      }}>
      <div className="host-notice__actions provider-subscription-notice__actions">
        {active.map(provider => <div key={provider.id} className="provider-subscription-notice__pair">
          <button type="button" disabled={!!action} onClick={() => void run(provider.id, 'plans', provider)}>View {provider.name} plans</button>
          <button type="button" disabled={!!action} onClick={() => void run(provider.id, 'disconnect', provider)}>Disconnect {provider.name}</button>
        </div>)}
      </div>
      {failure && active.some(provider => provider.id === failure.provider) && <p role="status">{failure.message}</p>}
    </HostNotice>
  </div>;
}
