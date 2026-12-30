// Where sign-in comes back to: the page the session ended on, or the page a link named.
// Only the address of a page the panel has is kept: a pointer, never a credential, so
// nothing from outside can steer where sign-in lands. Kept free of DOM types
// beyond sessionStorage, which a test can stub.
import { isAddress } from "./route.ts";

const KEY = "memrain_return_to";

function returnable(hash: string): boolean {
  const name = /^#\/?([a-z-]+)(?:$|\/)/.exec(hash)?.[1];
  return hash.length <= 2048 && name !== undefined && name !== "login" && name !== "enroll" && isAddress(name);
}

export function rememberReturn(hash: string): void {
  if (!returnable(hash)) return;
  try {
    sessionStorage.setItem(KEY, hash);
  } catch {
    /* storage off: sign-in lands on the start page */
  }
}

/** The kept address, once; null when there is none. */
export function takeReturn(): string | null {
  try {
    const hash = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return hash !== null && returnable(hash) ? hash : null;
  } catch {
    return null;
  }
}

/** To sign-in, and back to this page after it. */
export function toSignIn(): void {
  const { location } = globalThis as unknown as { location: { hash: string } };
  rememberReturn(location.hash);
  location.hash = "#login";
}

/** Told when a call finds the session over. An open page asks for the passkey over itself instead (App.tsx), so typed text stays. */
export const adminSession = { ended: toSignIn };
