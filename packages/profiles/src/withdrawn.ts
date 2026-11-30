/**
 * R26-1 (P-2a fix round 1): the ONE check that decides whether a profile or a collection is withdrawn (erased).
 *
 * A target is withdrawn from the moment a `key.destroyed` event names it (Architecture 5.7 step 1), whether or not its
 * keys are destroyed yet, and a collection is also withdrawn when its owner profile is. Every product path calls this
 * function: the import refusal, the public collection projection (`collection list`, also with `--reveal`), the
 * prompt-policy writes and the model-prompt gate. No other code repeats this rule.
 *
 * It reads only the private copy of the erased sets that `loadVaultProfileState` took for `state` at replay time, so a
 * caller that changes the public `erasedProfiles` / `erasedCollections` afterwards changes nothing. A state that did
 * not come from `loadVaultProfileState` has no such copy: every target is withdrawn (fail closed).
 */
import { replayedErasures } from './policy-registry.ts';
import type { ProfileId, VaultProfileState } from './types.ts';
import { profileOfCollection } from './validation.ts';

/** A profile (`{ profile }`), a collection (`{ collection }`, the full `<profile>/...` name), or both. */
export interface WithdrawnTarget {
  readonly profile?: ProfileId;
  readonly collection?: string;
}

export function isTargetWithdrawn(state: VaultProfileState, target: WithdrawnTarget): boolean {
  const erased = replayedErasures(state);
  if (erased === undefined) return true;
  const owners = [target.profile, target.collection === undefined ? undefined : profileOfCollection(target.collection)];
  if (owners.some(owner => owner !== undefined && erased.erasedProfiles.has(owner))) return true;
  return target.collection !== undefined && erased.erasedCollections.has(target.collection);
}
