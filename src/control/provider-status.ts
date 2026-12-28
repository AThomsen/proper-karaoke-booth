import type { KaraFunAccountStatus } from '../domain/karafun';
import type { PartyTymeStatus } from '../domain/partytyme';

function subscriptionStatus(status: KaraFunAccountStatus | undefined) {
  return {
    state: status?.state ?? 'unavailable',
    subscription: status?.state === 'connected' ? status.subscription ?? 'unknown' : 'unknown',
  } as const;
}

/** Project account and subscription status without copying private or display-only fields. */
export function projectProviderSubscriptionStatus(karaFun: KaraFunAccountStatus | undefined, partyTyme: PartyTymeStatus | undefined) {
  return {
    karaFun: subscriptionStatus(karaFun),
    partyTyme: { ...subscriptionStatus(partyTyme), premium: partyTyme?.premium === true },
  };
}
