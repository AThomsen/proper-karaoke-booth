import type { ShowState } from '../domain/index';

/** Structural equality for plain values that arrive over IPC. */
function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || !left || !right || Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && left.length !== (right as unknown[]).length) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) &&
    same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

export function retainUnchanged<T>(current: T, next: T): T {
  return same(current, next) ? current : next;
}

/** Every show update carries a fresh copy of the library. Keep the copy already in
 * use unless its songs or rules changed, so queue edits do not rebuild song lists. */
export function receiveShow(current: ShowState | null, next: ShowState): ShowState {
  if (!current) return next;
  if (next.revision < current.revision) return current;
  return { ...next, versions: retainUnchanged(current.versions, next.versions), policy: retainUnchanged(current.policy, next.policy),
    ...(next.invalidTracks ? { invalidTracks: retainUnchanged(current.invalidTracks, next.invalidTracks) } : {}) };
}
