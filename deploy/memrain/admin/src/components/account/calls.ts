/**
 * How an account component talks to the server: passed in, so the components
 * know no address and can be tried without one.
 */
export interface AccountCalls {
  get<T>(id: string, path: string): Promise<T>;
  /** A POST. It asks for the passkey where the server wants it. */
  send<T>(id: string, path: string, body: unknown): Promise<T>;
  /** A sentence for the person, from the error's code. */
  errorText(e: unknown): string;
  codeOf(e: unknown): string | null;
  /** What the refusal carried beside its code (pages, dropped, ...). */
  bodyOf(e: unknown): Record<string, unknown>;
}

/** What a component needs to know of an account. */
export interface PickedAccount {
  id: string;
  label: string;
  provider: string;
  services: string[];
  enabled: boolean;
}
