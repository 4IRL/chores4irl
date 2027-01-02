// Shapes shared by `useMe` (App.tsx) and the chore-link resolver.

/**
 * What a household switch ended with. `forbidden` is a 403, `unauthorized` a 401, `offline` a thrown
 * request. `superseded`: a newer switch or recovery started while this one was out, so its answer was
 * discarded and nothing was applied.
 */
export type SwitchResult = 'ok' | 'forbidden' | 'unauthorized' | 'offline' | 'failed' | 'superseded';

/** Where `me` came from: the network, or the last cached copy. */
export type MeSource = 'network' | 'cache';

/**
 * What a quiet `/api/me` refresh ended with. `superseded`: a household switch or revocation recovery
 * started after it was sent, so its answer was discarded. `http`: any HTTP error other than a 403.
 */
export type RefreshResult = 'ok' | 'revoked' | 'superseded' | 'http' | 'offline';

/** The part of `me` the resolver reads. */
export interface MeShape {
  currentHouseholdId: number;
  memberships: { householdId: number }[];
}
