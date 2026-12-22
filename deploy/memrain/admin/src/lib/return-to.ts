// A digest item link opened without a session comes back to that item after
// sign-in. Only a digest item route is kept: a pointer, never a credential,
// so nothing else (and nothing from outside) can steer where sign-in lands.
// Kept free of DOM types beyond sessionStorage, which a test can stub.

const KEY = "memrain_return_to";
const DIGEST_ITEM = /^#\/?digest\/item\/[A-Za-z0-9_-]{16}$/;

export function isDigestItemHash(hash: string): boolean {
  return DIGEST_ITEM.test(hash);
}

export function rememberReturn(hash: string): void {
  if (!isDigestItemHash(hash)) return;
  try {
    sessionStorage.setItem(KEY, hash);
  } catch {
    /* storage off: sign-in lands on the start page */
  }
}

/** The kept digest item route, once; null when there is none. */
export function takeReturn(): string | null {
  try {
    const hash = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return hash !== null && isDigestItemHash(hash) ? hash : null;
  } catch {
    return null;
  }
}
