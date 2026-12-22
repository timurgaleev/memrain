/**
 * The List-Unsubscribe endpoint of digest emails (core/email/unsubscribe.ts),
 * public, no cookie: the signed token in the path is the credential.
 *
 *   GET  /email/unsubscribe/<token>   a page with one button; changes nothing
 *   POST /email/unsubscribe/<token>   stops the digest at that address
 *
 * GET never acts: mail scanners and link previews open links. The POST is
 * what a mail client's one-click unsubscribe sends (RFC 8058, body
 * `List-Unsubscribe=One-Click`) and what the page's button sends; neither
 * needs a CSRF token, as the token is the whole capability and only stops
 * mail to the address it was made for. Pages are plain English, `noindex`,
 * never cached, run no script and say nothing about the address or the brain.
 */
import type { Engine } from "../core/engine/interface.ts";
import { unsubscribeKey } from "../core/email/secrets.ts";
import { readUnsubscribeToken, UNSUBSCRIBE_PREFIX } from "../core/email/unsubscribe.ts";
import { pauseEmailDestination } from "../core/email/destinations.ts";
import { readBodyWithCap } from "./body_limit.ts";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const STYLE = `body{font:16px/1.55 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#1b1f24;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6e8eb;background:#14171a}button{color:inherit;background:#1d2126;border-color:#3a4048}}
h1{font-size:1.25rem}.muted{color:#6b7280}
button{font:inherit;margin-top:.75rem;padding:.5rem 1rem;border:1px solid #c4c9d0;border-radius:6px;cursor:pointer}`;

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${title}</title>`
    + `<style>${STYLE}</style></head><body>${body}</body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

const invalid = () => page(404, "Link not valid", `<h1>This link is not valid</h1>`
  + `<p>Check that you opened the whole link from the email. You can also use the unsubscribe link in a newer digest email.</p>`);
const unavailable = () => page(503, "Try again later", `<h1>This could not be done right now</h1><p>Try the link again in a few minutes.</p>`);
const confirm = () => page(200, "Stop the morning digest", `<h1>Stop the morning digest at this address?</h1>`
  + `<p>You will no longer get the morning digest by email here. Nothing else changes, and it can be switched on again in Memrain.</p>`
  + `<form method="post"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit">Stop the digest emails</button></form>`);
const done = () => page(200, "Unsubscribed", `<h1>You are unsubscribed</h1>`
  + `<p>The morning digest will no longer be emailed to this address. It can be switched on again in Memrain.</p>`);

/** The unsubscribe routes; null for any other path. */
export async function handleEmailUnsubscribe(req: Request, url: URL, engine: Engine): Promise<Response | null> {
  if (!url.pathname.startsWith(UNSUBSCRIBE_PREFIX)) return null;
  if (req.method !== "GET" && req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  const token = url.pathname.slice(UNSUBSCRIBE_PREFIX.length);
  const key = await unsubscribeKey(engine);
  if (key === null) return unavailable();
  const read = readUnsubscribeToken(key, token);
  if (read === null) return invalid();
  if (req.method === "GET") return confirm();
  // The one-click body is tiny; anything larger is refused unread past the cap.
  const body = await readBodyWithCap(req, 1024);
  if (!body.ok) return body.response;
  const paused = await pauseEmailDestination(engine, read.destinationId, "unsubscribed", read.matches);
  if (paused === null) return unavailable();
  // A forged or outdated token looks the same as one whose destination is gone: nothing to tell apart.
  return paused ? done() : invalid();
}
