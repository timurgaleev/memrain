// The words of the screen where an app asks to be let in. Kept free of DOM and
// React so the root test runner can load it.

export interface PendingApproval {
  handle?: string;
  redirect_to: string | null;
  resource?: string | null;
  client_id?: string | null;
  client_name?: string | null;
  redirect_uri?: string | null;
  scope?: string | null;
  /** The client's write source; non-empty options = the owner may pick another (a client nobody configured yet). */
  source_choice?: { current: string | null; options: string[] } | null;
}

/** The origin a callback would deliver the code to: the part worth reading. An app's own scheme (cursor://…) has none, so it shows whole. */
export function originOf(uri?: string | null): string | null {
  if (!uri) return null;
  try {
    const { origin } = new URL(uri);
    return origin === "null" ? uri : origin;
  } catch {
    return uri;
  }
}

const MAY: Record<string, string> = {
  read: "Read your notes",
  write: "Save new notes and change the ones in its source",
  admin: "Manage your brain: change settings and apps",
  agent: "Run background jobs",
};

/** What the asked scope lets the app do, one line each; a word this list does not know is shown as it is, never hidden. */
export function mayDo(scope: string | null | undefined): string[] {
  const words = new Set((scope ?? "").split(/\s+/).filter(Boolean));
  if (words.size === 0) return ["The app did not say what it needs"];
  // Write includes read, admin includes both (core/scope.ts), whether or not the app asked for them by name.
  if (words.has("admin")) words.add("write");
  if (words.has("write")) words.add("read");
  const known = Object.keys(MAY).filter((w) => words.has(w)).map((w) => MAY[w]!);
  return [...known, ...[...words].filter((w) => !Object.hasOwn(MAY, w)).map((w) => `Other access it asked for: ${w}`)];
}
