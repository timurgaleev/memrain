/**
 * Services that read a person's private conversations (one-to-one and group
 * chats) with their own sign-in. The owner's go only into an owner-only
 * source: the connect asks here (oauth-connect.ts), and so does whatever
 * would open such a source again (core/owner-only.ts). A member's go into a
 * source of their own.
 */

/** Each such service, by what a sentence calls it. */
const NAMES: Readonly<Record<string, string>> = { slack_user: "Slack", teams_chat: "Teams" };

export const PRIVATE_CHAT_SERVICES: readonly string[] = Object.keys(NAMES);

export function readsPrivateChats(services: readonly string[]): boolean {
  return services.some((s) => PRIVATE_CHAT_SERVICES.includes(s));
}

/** "Slack" or "Teams", for an account that reads private chats. */
export function privateChatsName(services: readonly string[]): string {
  return NAMES[services.find((s) => PRIVATE_CHAT_SERVICES.includes(s)) ?? ""] ?? "chat";
}
