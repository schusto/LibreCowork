/**
 * MM-111 defect 4: per-user persistence of the review panel's group size.
 *
 * Deliberately minimal: window.localStorage with a LOCAL key constant, not
 * the central LocalStorageKeys enum in librechat-data-provider. Adding an
 * enum member means touching a shared package for one component-local
 * preference; the handover allows the local constant and this keeps the
 * change inside MemoryReview. Key shape: `mm_review_group_max:<user.id>`.
 *
 * No-auth decision (noted per the handover): when there is no user id the
 * panel SKIPS persistence entirely rather than falling back to a shared key
 * — a shared key would leak one user's preference into another's session on
 * a shared machine.
 *
 * Every access is defensive: localStorage can throw (Safari private mode,
 * sandboxed iframes) and test environments may stub it away.
 */
const KEY_PREFIX = 'mm_review_group_max:';

function storageKey(userId: string | undefined): string | null {
  return userId ? `${KEY_PREFIX}${userId}` : null;
}

/** Read the persisted group size for `userId`; null when absent/invalid/
 *  unreadable (the caller then falls back to its corpus-derived default). */
export function readGroupMax(userId: string | undefined): number | null {
  const key = storageKey(userId);
  if (!key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Persist the group size for `userId`; a no-op without a user id or when
 *  localStorage is unavailable. Callers clamp before writing. */
export function writeGroupMax(userId: string | undefined, value: number): void {
  const key = storageKey(userId);
  if (!key || !Number.isFinite(value)) return;
  try {
    window.localStorage.setItem(key, String(Math.trunc(value)));
  } catch {
    // Persistence is best-effort; a failed write never breaks the panel.
  }
}
