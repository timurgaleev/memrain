/**
 * A fake Slack workspace for connector tests: the OAuth v2 token exchange,
 * auth.test, auth.revoke and the Web API methods the Slack adapter and the
 * channel picker read, shaped after the documented responses (HTTP 200 with
 * `ok: false` for application errors). Nothing leaves the process; every
 * request is recorded so a test can assert what was asked.
 *
 * Tokens are assembled at runtime so no token-shaped literal sits in the tree.
 */
import type { FetchFn } from "../../src/core/connectors/client.ts";

type Json = Record<string, unknown>;

export const SLACK_BOT_TOKEN = ["xoxb", "fake", "bot", "token", "for", "tests"].join("-");
export const SLACK_TEAM = { id: "T0FAKETEAM", name: "Example Team" };
export const SLACK_PUBLIC_SCOPE = "channels:history,channels:read,users:read";
/** The user scopes a member's own Slack connect asks for, as Slack lists them back. */
export const SLACK_USER_SCOPE = "channels:history,channels:read,groups:history,groups:read,im:history,im:read,mpim:history,mpim:read,users:read";

/** A person's user token, assembled at run time so no token-shaped literal sits in the tree. */
export function slackUserToken(userId: string): string {
  return ["xoxp", "fake", "user", userId.toLowerCase()].join("-");
}

/** A person's refresh token under token rotation. */
export function slackRefreshToken(userId: string): string {
  return ["xoxe", "1", "fake", "refresh", userId.toLowerCase()].join("-");
}

/** The code the fake's token exchange answers with `userId`'s own user token. */
export function slackUserCode(userId: string): string {
  return `fake-slack-user-${userId}`;
}

export interface SlackMessage {
  ts: string;
  user?: string;
  text?: string;
  subtype?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  edited?: { ts: string };
  bot_id?: string;
  files?: Array<{ name?: string }>;
}

export interface SlackChannel {
  name: string;
  is_private?: boolean;
  is_member?: boolean;
  /** A direct message; `user` is the other person in it. */
  is_im?: boolean;
  user?: string;
  /** A group direct message. */
  is_mpim?: boolean;
}

/** Someone in the workspace who connects with her own user token. */
export interface SlackPerson {
  username: string;
  /** The conversations she is in, as users.conversations lists them. */
  conversations: string[];
}

export interface SlackCall {
  method: string;
  params: URLSearchParams;
  authorization: string | null;
}

export interface SlackWorld {
  channels: Record<string, SlackChannel>;
  /** Top-level messages per channel, as conversations.history lists them. */
  messages: Record<string, SlackMessage[]>;
  /** Replies per `<channel>:<parent ts>`, without the parent. */
  replies?: Record<string, SlackMessage[]>;
  users?: Record<string, { name: string; real_name?: string; is_bot?: boolean; deleted?: boolean }>;
  /** The `scope` the token exchange grants, and auth.test reports in X-OAuth-Scopes. */
  scope?: string;
  /** Answer this method with HTTP 429 and this Retry-After (seconds): `times` times, or every time. */
  rateLimit?: { method: string; retryAfter: string; times?: number };
  /** Answer this many conversations.history reads of a channel's UTC day (YYYY-MM-DD) with an empty, successful page. */
  blankHistory?: { channel: string; day: string; times: number };
  /** A free workspace past its limit: history before this instant is hidden, and every history answer says is_limited. */
  visibleFrom?: string;
  /** List conversations.history this many messages a page, with a next_cursor, instead of all at once. */
  historyPageSize?: number;
  /** People with user tokens (slackUserToken), by Slack user id. */
  people?: Record<string, SlackPerson>;
  /** The `scope` a user grant carries (authed_user.scope and auth.test's X-OAuth-Scopes); SLACK_USER_SCOPE by default. */
  userScope?: string;
  /** Token rotation on: a user grant also carries a refresh token and expires in 12 hours; auth.revoke takes only an access token. */
  rotation?: boolean;
  /** Called on every request before it is answered, to change the world in the middle of a run. */
  fetchHook?: (method: string, authorization: string | null) => void;
  calls: SlackCall[];
}

/** A Slack timestamp for an ISO instant, with a sequence number so two messages never share one. */
export function slackTs(isoTime: string, seq = 0): string {
  return `${Math.floor(Date.parse(isoTime) / 1000)}.${String(seq).padStart(6, "0")}`;
}

function ok(body: Json, headers?: Record<string, string>): Response {
  return Response.json({ ok: true, ...body }, headers ? { headers } : undefined);
}

function fail(error: string): Response {
  return Response.json({ ok: false, error });
}

function window(messages: readonly SlackMessage[], q: URLSearchParams): SlackMessage[] {
  const oldest = Number(q.get("oldest") ?? "0");
  const latest = Number(q.get("latest") ?? `${Number.MAX_SAFE_INTEGER}`);
  // Newest first, as Slack lists history.
  return messages.filter(m => Number(m.ts) >= oldest && Number(m.ts) <= latest).sort((a, b) => Number(b.ts) - Number(a.ts));
}

export function slackFetch(world: SlackWorld): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    const authorization = new Headers(init.headers).get("authorization");
    const form = typeof init.body === "string" ? new URLSearchParams(init.body) : null;
    const method = url.pathname.replace(/^\/api\//, "");
    const params = new URLSearchParams(url.searchParams);
    for (const [k, v] of form ?? []) params.set(k, v);
    world.calls.push({ method, params, authorization });
    world.fetchHook?.(method, authorization);
    if (url.origin !== "https://slack.com") return new Response("not found", { status: 404 });

    if (method === "oauth.v2.access") {
      const code = params.get("code") ?? "";
      if (params.get("grant_type") === "refresh_token") {
        const id = Object.keys(world.people ?? {}).find((u) => params.get("refresh_token") === slackRefreshToken(u));
        if (id === undefined) return fail("invalid_refresh_token");
        return ok({ access_token: slackUserToken(id), token_type: "user", refresh_token: slackRefreshToken(id), expires_in: 43200, team: SLACK_TEAM });
      }
      if (code.startsWith("fake-slack-user-") && !params.has("code_verifier")) {
        const id = code.slice("fake-slack-user-".length);
        if (world.people?.[id] === undefined) return fail("invalid_code");
        // A grant of user scopes only: no bot token, the person's own token under authed_user.
        return ok({
          app_id: "AFAKEAPP01", team: SLACK_TEAM, enterprise: null, is_enterprise_install: false,
          authed_user: {
            id, scope: world.userScope ?? SLACK_USER_SCOPE, access_token: slackUserToken(id), token_type: "user",
            ...(world.rotation ? { refresh_token: slackRefreshToken(id), expires_in: 43200 } : {}),
          },
        });
      }
      if (code !== "fake-slack-code") return fail("invalid_code");
      // An app that has not opted into PKCE in its settings (the setup guide never asks for it).
      if (params.has("code_verifier")) return fail("pkce_not_allowed");
      return ok({
        access_token: SLACK_BOT_TOKEN, token_type: "bot", scope: world.scope ?? SLACK_PUBLIC_SCOPE,
        bot_user_id: "UBOTFAKE01", app_id: "AFAKEAPP01", team: SLACK_TEAM, enterprise: null,
        authed_user: { id: "UOWNER0001" },
      });
    }
    // auth.revoke takes the access token; a refresh token is not one Slack accepts there.
    if (method === "auth.revoke" && Object.keys(world.people ?? {}).some((id) => authorization === `Bearer ${slackRefreshToken(id)}`)) return fail("invalid_auth");
    const person = Object.entries(world.people ?? {}).find(([id]) => authorization === `Bearer ${slackUserToken(id)}`);
    if (authorization !== `Bearer ${SLACK_BOT_TOKEN}` && person === undefined) return fail("invalid_auth");
    const limit = world.rateLimit;
    if (limit?.method === method && (limit.times === undefined || limit.times-- > 0)) {
      return new Response(JSON.stringify({ ok: false, error: "ratelimited" }), { status: 429, headers: { "retry-after": limit.retryAfter } });
    }
    const scopes = { "x-oauth-scopes": person ? world.userScope ?? SLACK_USER_SCOPE : world.scope ?? SLACK_PUBLIC_SCOPE };
    if (person) {
      const [userId, who] = person;
      if (method === "auth.test") return ok({ url: "https://example-team.slack.com/", team: SLACK_TEAM.name, team_id: SLACK_TEAM.id, user: who.username, user_id: userId }, scopes);
      if (method === "users.conversations") {
        const types = (params.get("types") ?? "public_channel").split(",");
        const kind = (c: SlackChannel) => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private ? "private_channel" : "public_channel");
        const channels = who.conversations.filter((id) => world.channels[id] && types.includes(kind(world.channels[id]!))).map((id) => {
          const c = world.channels[id]!;
          return c.is_im
            ? { id, created: 1, is_im: true, is_org_shared: false, user: c.user, is_user_deleted: false, priority: 0 }
            : { id, name: c.name, is_channel: !c.is_mpim && !c.is_private, is_group: c.is_private === true, is_im: false, is_mpim: c.is_mpim === true, is_private: c.is_private === true || c.is_mpim === true, is_archived: false };
        });
        return ok({ channels, response_metadata: { next_cursor: "" } });
      }
      // A user token reads only the conversations its person is in.
      const channel = params.get("channel");
      if ((method === "conversations.history" || method === "conversations.replies") && channel !== null && !who.conversations.includes(channel)) return fail("not_in_channel");
    }
    switch (method) {
      case "auth.test":
        return ok({ url: "https://example-team.slack.com/", team: SLACK_TEAM.name, team_id: SLACK_TEAM.id, user: "memrain", user_id: "UBOTFAKE01", bot_id: "BFAKEBOT01" }, scopes);
      case "auth.revoke":
        return ok({ revoked: true });
      case "conversations.info": {
        const id = params.get("channel") ?? "";
        const ch = world.channels[id];
        if (!ch) return fail("channel_not_found");
        return ok({ channel: { id, name: ch.name, is_channel: true, is_private: ch.is_private === true, is_member: ch.is_member !== false, is_archived: false } });
      }
      case "conversations.list": {
        const types = (params.get("types") ?? "public_channel").split(",");
        const channels = Object.entries(world.channels)
          .filter(([, c]) => types.includes(c.is_private ? "private_channel" : "public_channel"))
          .map(([id, c]) => ({ id, name: c.name, is_private: c.is_private === true, is_member: c.is_member !== false, is_archived: false, num_members: 3 }));
        return ok({ channels, response_metadata: { next_cursor: "" } });
      }
      case "conversations.history": {
        const id = params.get("channel") ?? "";
        const ch = world.channels[id];
        if (!ch) return fail("channel_not_found");
        if (ch.is_member === false) return fail("not_in_channel");
        const blank = world.blankHistory;
        const dayStart = Date.parse(`${blank?.day}T00:00:00Z`) / 1000;
        if (blank?.channel === id && Number(params.get("oldest")) === dayStart && blank.times-- > 0) return ok({ messages: [], has_more: false, response_metadata: { next_cursor: "" } });
        const visible = Date.parse(world.visibleFrom ?? "1970-01-01T00:00:00Z") / 1000;
        const listed = window((world.messages[id] ?? []).filter(m => Number(m.ts) >= visible), params);
        const size = world.historyPageSize;
        if (world.visibleFrom !== undefined) return ok({ messages: listed.slice(0, Number(params.get("limit") ?? "100")), has_more: false, is_limited: true, response_metadata: { next_cursor: "" } });
        if (size === undefined) return ok({ messages: listed, has_more: false, response_metadata: { next_cursor: "" } });
        const from = Number(params.get("cursor") || "0");
        const next = from + size < listed.length ? String(from + size) : "";
        return ok({ messages: listed.slice(from, from + size), has_more: next !== "", response_metadata: { next_cursor: next } });
      }
      case "conversations.replies": {
        const id = params.get("channel") ?? "";
        const ts = params.get("ts") ?? "";
        const parent = (world.messages[id] ?? []).find(m => m.ts === ts);
        if (!parent) return fail("thread_not_found");
        return ok({ messages: [parent, ...(world.replies?.[`${id}:${ts}`] ?? [])], has_more: false, response_metadata: { next_cursor: "" } });
      }
      case "users.info": {
        const id = params.get("user") ?? "";
        const u = world.users?.[id];
        if (!u) return fail("user_not_found");
        return ok({ user: { id, name: u.name, real_name: u.real_name ?? u.name, deleted: u.deleted === true, is_bot: u.is_bot === true, profile: { display_name: u.name, real_name: u.real_name ?? u.name } } });
      }
      default:
        return fail("unknown_method");
    }
  };
}

/** The Web API methods a recorded run called, in order, with their channel when they named one. */
export function slackCalls(world: SlackWorld, method: string): URLSearchParams[] {
  return world.calls.filter(c => c.method === method).map(c => c.params);
}

export type { Json };
