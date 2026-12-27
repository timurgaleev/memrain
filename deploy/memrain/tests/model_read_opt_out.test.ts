/**
 * The one model-read opt-out rule, the none mail tier, the restamp and
 * the tiers preview.
 *
 * Value: protects=every page a model must not read is recognised the same way in TypeScript and in SQL (truth tier,
 * truth facts_extraction, body frontmatter, a file document's frontmatter, a page mirror by its page), an account set
 * to the none tier stores no page for bulk mail no one known wrote while keeping what it stored before, the restamp
 * re-marks stored threads only on an approved plan hash without touching body or watermarks, and the preview counts
 * opted-out pages per phase; fails_when=the SQL and the TypeScript rule drift apart, the none tier stores the thread or
 * deletes an older page, or the restamp writes without the hash or moves content_hash/updated_at;
 * why_new=the per-phase tests prove each phase applies the rule, not that the rule itself is right; seam=none (real
 * sync with recorded Gmail fakes, real SQL on both engines); no_claim=Gmail is an in-process recorded fake; no model is
 * called anywhere.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { gmailFetch, plainMessage, type GmailWorld, type RawMessage } from "./helpers/gmail-fake.ts";
import { GOOGLE_ACCESS_TOKEN } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, setAccountConfig, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { GOOGLE_GMAIL_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { MAIL_TIERS_CONFIG } from "../src/core/connectors/mail-tiers.ts";
import { docOptOutSql, dropOptedOutHits, optOutReason, pageOptOutSql } from "../src/core/model-read-opt-out.ts";
import { applyNoneTier, classifyMailTier } from "../src/core/connectors/mail-tiers.ts";
import { runConnectorsTiers } from "../src/commands/connectors-tiers.ts";
import type { ConnectorContext, MailMessage } from "../src/core/connectors/model.ts";
import { applyTierRestamp, mailAddresses, previewTierRestamp, TierRestampError } from "../src/core/mail-tier-restamp.ts";
import { previewModelReads } from "../src/core/model-read-preview.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const OWNER = "owner@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const DAY = 86_400_000;
const BODY = "Plain words long enough to be a page body worth reading for a phase. ".repeat(3);

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

describe("optOutReason", () => {
  it("names the reason a page or document opts out, and null when it may be read", () => {
    expect(optOutReason({ compiled_truth: { ingest_tier: "record", facts_extraction: false } })).toBe("record");
    expect(optOutReason({ compiled_truth: { ingest_tier: "private" } })).toBe("private");
    expect(optOutReason({ compiled_truth: { ingest_tier: "none" } })).toBe("none");
    expect(optOutReason({ compiled_truth: { facts_extraction: false } })).toBe("facts_extraction");
    expect(optOutReason({ compiled_truth: { facts_extraction: "Off" } })).toBe("facts_extraction");
    expect(optOutReason({ frontmatter: { facts_extraction: "no" } })).toBe("facts_extraction");
    expect(optOutReason({ markdown_body: `---\ntype: note\nfacts_extraction: false\n---\n${BODY}` })).toBe("frontmatter");
    expect(optOutReason({ compiled_truth: { ingest_tier: "full" }, markdown_body: BODY })).toBeNull();
    expect(optOutReason({ compiled_truth: { facts_extraction: true } })).toBeNull();
    // Only the opening frontmatter counts, not a line further down.
    expect(optOutReason({ markdown_body: `${BODY}\nfacts_extraction: false\n` })).toBeNull();
    expect(optOutReason({ markdown_body: `---\ntype: note\n---\nfacts_extraction: false\n` })).toBeNull();
  });
});

function msg(from: string, over: Partial<MailMessage> = {}): MailMessage {
  return {
    id: `m-${from}`, messageIdHeader: null, subject: "s", from: { name: null, email: from }, to: [{ name: null, email: OWNER }], cc: [],
    date: new Date(T0).toISOString(), bodyText: "text", bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [], ...over,
  };
}

describe("restamp header parsing", () => {
  it("reads only the header lines under each message heading, apostrophes included", () => {
    const body = [
      "# Hello", "", "Mail thread · 2 messages", "",
      "## Message 1", "", "From: Pat O'Brien <o'brien@clinic.example>", "To: owner@example.test, Kim <kim@club.example>", "Date: 2026-11-16T10:00:00.000Z", "",
      "Forwarded below.", "From: quoted@else.example", "",
      "## Message 2", "", "From: owner@example.test", "Cc: a@b", "Date: 2026-11-16T11:00:00.000Z", "", "Thanks.", "",
    ].join("\n");
    expect(mailAddresses(body)).toEqual({
      senders: ["o'brien@clinic.example", "owner@example.test"],
      all: ["o'brien@clinic.example", "owner@example.test", "kim@club.example", "owner@example.test", "a@b"],
      unread: [],
    });
  });
});

describe("the none tier rule", () => {
  const ctx = (over: Partial<ConnectorContext> = {}): ConnectorContext => ({
    service: "gmail", accountLabel: OWNER, ownAddresses: [OWNER], mailTiers: "none", knownAddresses: new Set(), ...over,
  });
  const bulk = (m: MailMessage) => m.listUnsubscribe;
  const wide = Array.from({ length: 6 }, (_, i) => ({ name: null, email: `p${i}@example.com` }));
  it("classifies per REF: bulk or wide mail from no one known is none; a known sender, a flag, an owner reply or an unknown lookup is not", () => {
    expect(classifyMailTier(ctx(), [msg("news@shop.example", { listUnsubscribe: true })], [false], bulk)).toBe("none");
    expect(classifyMailTier(ctx(), [msg("boss@corp.example", { to: wide })], [false], bulk)).toBe("none");
    expect(classifyMailTier(ctx({ knownAddresses: new Set(["boss@corp.example"]) }), [msg("boss@corp.example", { to: wide })], [false], bulk)).toBe("full");
    expect(classifyMailTier(ctx(), [msg("news@shop.example", { listUnsubscribe: true, flagged: true })], [false], bulk)).toBe("record");
    expect(classifyMailTier(ctx(), [msg("news@shop.example", { listUnsubscribe: true }), msg(OWNER)], [false, true], bulk)).toBe("full");
    // The owner's own person page does not count as someone known.
    expect(classifyMailTier(ctx({ knownAddresses: new Set([OWNER]) }), [msg("news@shop.example", { listUnsubscribe: true })], [false], bulk)).toBe("none");
    // No lookup (no engine): the none tier stays off.
    expect(classifyMailTier(ctx({ knownAddresses: undefined }), [msg("news@shop.example", { listUnsubscribe: true })], [false], bulk)).toBe("record");
    expect(classifyMailTier(ctx({ mailTiers: "record" }), [msg("news@shop.example", { listUnsubscribe: true })], [false], bulk)).toBe("record");
  });

  it("skips a none thread only when it has a version and no stored page; otherwise it is kept as a record", () => {
    const page = () => ({ externalId: "t", truth: { ingest_tier: "none", facts_extraction: false } as Record<string, unknown> });
    expect(applyNoneTier(page(), "v1", false)).toMatchObject({ externalId: "t", version: "v1", skipped: { code: "mail_tier_none" } });
    for (const [version, stored] of [[null, false], ["v1", true]] as const) {
      const p = page();
      expect(applyNoneTier(p, version, stored)).toBeNull();
      expect(p.truth["ingest_tier"]).toBe("record");
    }
    const full = { externalId: "t", truth: {} as Record<string, unknown> };
    expect(applyNoneTier(full, "v1", false)).toBeNull();
    expect(full.truth).toEqual({});
  });
});

async function gmailAccount(storage: Storage, source: string, config?: Record<string, unknown>): Promise<string> {
  const e = storage.engine();
  await registerSource(e, { id: source, kind: "mailbox", pathPrefix: `${source}/` });
  const account = await createAccount(e, { sourceId: source, provider: "google", services: ["gmail"], principalRef: "admin:operator", accountLabel: OWNER });
  await storeCredential(e, kek, account, { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "1//test-refresh" }, {
    scopes: ["email", GOOGLE_GMAIL_READONLY, "openid"], expiresAt: new Date(T0 + 3_000_000),
  });
  await setAccountEnabled(e, account.id, true);
  if (config) await setAccountConfig(e, account.id, config);
  return account.id;
}

async function sync(storage: Storage, accountId: string, w: GmailWorld, at: number, extraEnv: NodeJS.ProcessEnv = {}): Promise<void> {
  const providers = new ProviderRegistry();
  providers.register(googleProvider());
  const rt = connectorRuntime(storage, {
    kek, providers, fetch: gmailFetch(w), now: () => at, sleep: async () => {},
    env: {
      MEMRAIN_CONNECTORS_ENABLED: "1",
      MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
      MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
      ...extraEnv,
    },
    embedFn: async (t: string) => deterministicEmbed(t),
  });
  const loaded = (await rt.loadAccount(accountId))!;
  expect((await runConnectorSync(storage, loaded, rt.depsFor(loaded))).status).toBe("success");
}

async function items(e: Engine, accountId: string): Promise<Map<string, { page_slug: string | null; last_error: string | null; tier: string | null }>> {
  const rows = (await e.query<{ external_id: string; page_slug: string | null; last_error: string | null; tier: string | null }>(
    `SELECT ci.external_id, ci.page_slug, ci.last_error, p.compiled_truth->>'ingest_tier' AS tier
       FROM connector_items ci LEFT JOIN pages p ON p.slug = ci.page_slug AND p.deleted_at IS NULL
      WHERE ci.account_id = $1`, [accountId])).rows;
  return new Map(rows.map(r => [r.external_id, r]));
}

function newsletter(id: string, thread: string, at: number, from: string, labels: string[] = ["INBOX"]): RawMessage {
  return plainMessage(id, thread, at, { From: from, To: OWNER, Subject: `News ${thread}`, "List-Unsubscribe": "<https://news.example/u>" },
    "This month's deals and the spring catalogue are out now for every subscriber.", labels);
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`model-read opt-out (${name})`, () => {
  it("the SQL rule agrees with the TypeScript rule on pages and on documents", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const cases: Array<{ slug: string; truth: Record<string, unknown>; body: string }> = [
        { slug: "c/record", truth: { ingest_tier: "record", facts_extraction: false }, body: BODY },
        { slug: "c/private", truth: { ingest_tier: "private" }, body: BODY },
        { slug: "c/none", truth: { ingest_tier: "none" }, body: BODY },
        { slug: "c/full-tier", truth: { ingest_tier: "full" }, body: BODY },
        { slug: "c/fe-false", truth: { facts_extraction: false }, body: BODY },
        { slug: "c/fe-string", truth: { facts_extraction: "OFF" }, body: BODY },
        { slug: "c/fe-true", truth: { facts_extraction: true }, body: BODY },
        ...["false", "\"false\"", "no", "off", "0"].map((v, i) => ({ slug: `c/fm-${i}`, truth: {}, body: `---\ntype: meeting\nfacts_extraction: ${v}\n---\n${BODY}` })),
        { slug: "c/fm-true", truth: {}, body: `---\ntype: meeting\nfacts_extraction: true\n---\n${BODY}` },
        { slug: "c/fm-below", truth: {}, body: `${BODY}\nfacts_extraction: false\n` },
        { slug: "c/fm-after-close", truth: {}, body: `---\ntype: note\n---\nfacts_extraction: false\n${BODY}` },
        { slug: "c/fe-zero", truth: { facts_extraction: 0 }, body: BODY },
        { slug: "c/fe-tab", truth: { facts_extraction: "off\t" }, body: BODY },
        { slug: "c/fm-key-case", truth: {}, body: `---\nFacts_Extraction: false\n---\n${BODY}` },
        { slug: "c/fm-trailing", truth: {}, body: `---  \nfacts_extraction: false\n---\n${BODY}` },
        { slug: "c/fm-unclosed", truth: {}, body: `---\nfacts_extraction: false\n${BODY}` },
        { slug: "c/fm-comment", truth: {}, body: `---\nfacts_extraction: false  # draft\n---\n${BODY}` },
        { slug: "c/fm-spaced", truth: {}, body: `---\nfacts_extraction: " false "\n---\n${BODY}` },
        { slug: "c/fm-crlf", truth: {}, body: `---\r\nfacts_extraction: off\r\n---\r\n${BODY}` },
        { slug: "c/plain", truth: {}, body: BODY },
      ];
      for (const c of cases) await putPage(db.storage, { slug: c.slug, type: "note", markdown_body: c.body, compiled_truth: c.truth });
      const rows = (await e.query<{ slug: string; out: boolean }>(
        `SELECT p.slug, ${pageOptOutSql("p")} AS out FROM pages p WHERE p.slug LIKE 'c/%' ORDER BY p.slug`)).rows;
      expect(rows).toHaveLength(cases.length);
      for (const r of rows) {
        const c = cases.find(x => x.slug === r.slug)!;
        expect([r.slug, r.out]).toEqual([r.slug, optOutReason({ compiled_truth: c.truth, markdown_body: c.body }) !== null]);
      }
      // Documents: a file by its own frontmatter, a page mirror by its page.
      await e.query(`INSERT INTO documents (id, source_path, title, frontmatter, source_id) VALUES
        ('f-held', '/vault/held.md', 'h', '{"facts_extraction":"no"}'::jsonb, 'default'),
        ('f-open', '/vault/open.md', 'o', '{}'::jsonb, 'default'),
        ('m-private', 'page://c/private', 'm', '{}'::jsonb, 'default'),
        ('m-plain', 'page://c/plain', 'm', '{}'::jsonb, 'default'),
        ('t-private', 'page-truth://c/private', 't', '{}'::jsonb, 'default')`);
      const docs = new Map((await e.query<{ source_path: string; out: boolean }>(
        `SELECT d.source_path, ${docOptOutSql("d")} AS out FROM documents d`)).rows.map(r => [r.source_path, r.out]));
      expect(docs.get("/vault/held.md")).toBe(true);
      expect(docs.get("/vault/open.md")).toBe(false);
      expect(docs.get("page://c/private")).toBe(true);
      expect(docs.get("page://c/plain")).toBe(false);
      expect(docs.get("page-truth://c/private")).toBe(true);

      await e.query(`DELETE FROM documents WHERE source_path IN ('page://c/private', 'page://c/plain')`);
      const kept = await dropOptedOutHits(e, [{ sourcePath: "page://c/private" }, { sourcePath: "page://c/plain" }, { sourcePath: "/vault/held.md" }, { sourcePath: "/vault/open.md" }]);
      expect(kept.map(h => h.sourcePath)).toEqual(["page://c/plain", "/vault/open.md"]);
    } finally { await db.close(); }
  });

  it("an account on the none tier stores no page for bulk mail no one known wrote; the default account keeps it as a record", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const accountId = await gmailAccount(db.storage, "mail", { [MAIL_TIERS_CONFIG]: "none" });
      await putPage(db.storage, { slug: "people/kim", type: "person", title: "Kim", markdown_body: "Kim runs the club.", compiled_truth: { aliases: ["kim@club.example"] } });
      const w: GmailWorld = {
        messages: [
          newsletter("n1", "t-none", T0 - 3 * DAY, "Shop Weekly <weekly@shop.example>"),
          newsletter("k1", "t-known", T0 - 3 * DAY, "Kim <kim@club.example>"),
          newsletter("s1", "t-starred", T0 - 3 * DAY, "Deals <deals@shop.example>", ["INBOX", "STARRED"]),
          newsletter("r1", "t-replied", T0 - 4 * DAY, "Club News <news@club.example>"),
          plainMessage("r2", "t-replied", T0 - 3 * DAY, { From: `Owner <${OWNER}>`, To: "news@club.example", Subject: "Re: News" }, "Count me in for the spring run.", ["SENT"]),
          plainMessage("h1", "t-human", T0 - 2 * DAY, { From: "Carol <carol@example.com>", To: OWNER, Subject: "Venue" }, "Can you confirm the venue by Friday?"),
        ],
        profile: "profile", history: () => "historyEmpty", calls: [],
      };
      await sync(db.storage, accountId, w, T0);
      const seen = await items(e, accountId);
      expect(seen.get("t-none")).toMatchObject({ page_slug: null });
      expect(seen.get("t-none")!.last_error).toContain("mail_tier_none");
      expect(seen.get("t-known")!.tier).toBe("record");
      expect(seen.get("t-starred")!.tier).toBe("record");
      expect(seen.get("t-replied")).toMatchObject({ tier: null });
      expect(seen.get("t-replied")!.page_slug).not.toBeNull();
      expect(seen.get("t-human")).toMatchObject({ tier: null });
      expect((await e.query(`SELECT 1 FROM pages WHERE title = 'News t-none'`)).rows).toHaveLength(0);

      // The default account stores the same newsletter as a record page.
      const other = await gmailAccount(db.storage, "mail2");
      await sync(db.storage, other, { ...w, messages: [newsletter("n1", "t-none", T0 - 3 * DAY, "Shop Weekly <weekly@shop.example>")], calls: [] }, T0);
      expect((await items(e, other)).get("t-none")!.tier).toBe("record");

    } finally { await db.close(); }
  });

  it("the restamp re-marks stored threads only on the approved plan, keeps body and watermarks, and the preview counts them", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const accountId = await gmailAccount(db.storage, "mail");
      const w: GmailWorld = {
        messages: [
          plainMessage("p1", "t-clinic", T0 - 2 * DAY, { From: "Dr Lee <dr.lee@clinic.example>", To: OWNER, Subject: "Results" }, "Your results are ready; we will go through them on Monday."),
          plainMessage("h1", "t-human", T0 - 2 * DAY, { From: "Carol <carol@example.com>", To: OWNER, Subject: "Venue" }, "Can you confirm the venue by Friday?"),
          plainMessage("q1", "t-quoted", T0 - 2 * DAY, { From: "Dan <dan@example.com>", To: OWNER, Subject: "Fwd" },
            "Passing this on, details are below.\n\nFrom: dr.lee@clinic.example\n\nPlease read it before Monday."),
          plainMessage("a1", "t-alert", T0 - 2 * DAY, { From: "Alerts <noreply@service.example>", To: OWNER, Subject: "Login" }, "A new sign-in to your account happened today."),
          plainMessage("o1", "t-other", T0 - 2 * DAY, { From: "Erin <erin@example.com>", To: OWNER, Subject: "Draft" }, "Here is the draft we talked about last week."),
        ],
        profile: "profile", history: () => "historyEmpty", calls: [],
      };
      await sync(db.storage, accountId, w, T0);
      // The alert was stored as a record by the renderer; strip the mark so the restamp has to find it from the page.
      await e.query(`UPDATE pages SET compiled_truth = compiled_truth - 'ingest_tier' - 'facts_extraction'
                      WHERE slug = (SELECT page_slug FROM connector_items WHERE external_id = 't-alert')`);
      // Someone else marked this one: the restamp leaves it alone.
      await e.query(`UPDATE pages SET compiled_truth = compiled_truth || '{"facts_extraction": false}'::jsonb
                      WHERE slug = (SELECT page_slug FROM connector_items WHERE external_id = 't-other')`);
      const list = { MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@clinic.example" };
      const page = async (thread: string) => (await e.query<{ slug: string; truth: Record<string, unknown>; content_hash: string; updated_at: string; versions: number }>(
        `SELECT p.slug, p.compiled_truth AS truth, p.content_hash, p.updated_at::text AS updated_at,
                (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions
           FROM pages p JOIN connector_items ci ON ci.page_slug = p.slug WHERE ci.external_id = $1`, [thread])).rows[0]!;
      const before = await page("t-clinic");
      expect(before.truth["ingest_tier"]).toBeUndefined();

      const plan = await previewTierRestamp(e, list);
      expect(plan.private_senders_set).toBe(true);
      expect(plan.private_senders_entries).toBe(1);
      expect(plan.changes).toBe(2);
      const bySlug = async (thread: string) => (await page(thread)).slug;
      expect(new Map(plan.items.map(i => [i.slug, [i.from, i.to]]))).toEqual(new Map([
        [await bySlug("t-clinic"), ["full", "private"]],
        [await bySlug("t-alert"), ["full", "record"]],
      ]));
      expect(plan.groups[0]!.skipped).toMatchObject({ marked_otherwise: 1 });
      // A page changed since the preview: the apply refuses and writes nothing.
      await e.query(`UPDATE pages SET compiled_truth = compiled_truth || '{"note": 1}'::jsonb WHERE slug = $1`, [await bySlug("t-clinic")]);
      await expect(applyTierRestamp(e, plan.plan_hash, list)).rejects.toMatchObject({ code: "preview_changed" });
      expect((await page("t-clinic")).truth["ingest_tier"]).toBeUndefined();
      const fresh = await previewTierRestamp(e, list);
      expect(fresh.plan_hash).not.toBe(plan.plan_hash);
      // Nothing written by the preview, nor by an apply without the hash or with another one.
      expect((await page("t-clinic")).truth["ingest_tier"]).toBeUndefined();
      await expect(applyTierRestamp(e, "", list)).rejects.toBeInstanceOf(TierRestampError);
      await expect(applyTierRestamp(e, "0".repeat(64), list)).rejects.toMatchObject({ code: "preview_changed" });
      // A plan made under another list does not apply under this one.
      await expect(applyTierRestamp(e, plan.plan_hash, { MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@other.example" })).rejects.toMatchObject({ code: "preview_changed" });

      const done = await applyTierRestamp(e, fresh.plan_hash, list);
      expect(done.applied).toBe(2);
      expect((await page("t-alert")).truth).toMatchObject({ ingest_tier: "record", facts_extraction: false });
      expect((await page("t-quoted")).truth["ingest_tier"]).toBeUndefined();
      const after = await page("t-clinic");
      expect(after.truth).toMatchObject({ ingest_tier: "private", facts_extraction: false });
      expect(after.content_hash).toBe(before.content_hash);
      expect(after.updated_at).toBe(before.updated_at);
      expect(after.versions).toBe(before.versions + 1);
      expect((await page("t-human")).truth["ingest_tier"]).toBeUndefined();
      expect((await previewTierRestamp(e, list)).changes).toBe(0);

      // With the list unset, a private mark is never lifted.
      const unset = await previewTierRestamp(e, {});
      expect(unset.changes).toBe(0);
      expect(unset.groups[0]!.skipped).toMatchObject({ private_senders_unset: 1 });
      // With the list emptied of the clinic, it is lifted back to full.
      expect((await previewTierRestamp(e, { MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@other.example" })).items.map(i => [i.from, i.to])).toEqual([["private", "full"]]);

      const report = await previewModelReads(e, { MEMRAIN_FACTS_EXTRACTION: "1" });
      const facts = report.phases.find(p => p.phase === "connector_facts")!;
      expect(facts.on).toBe(true);
      expect(facts.by_source).toContainEqual({ source_id: "mail", reason: "private", pages: 1 });
      expect(facts.by_source).toContainEqual({ source_id: "mail", reason: "record", pages: 1 });
      expect(facts.by_source).toContainEqual({ source_id: "mail", reason: "facts_extraction", pages: 1 });
      expect(report.phases.find(p => p.phase === "extract_atoms")!.by_source).toContainEqual({ source_id: "mail", reason: "private", pages: 1 });
      expect(report.mail_tiers).toEqual([
        { source_id: "mail", tier: "full", pages: 3 }, { source_id: "mail", tier: "private", pages: 1 }, { source_id: "mail", tier: "record", pages: 1 },
      ]);

      // The command: --expect without --apply is refused; a stale hash exits 1 with a JSON error; the preview prints no items.
      const logs: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.join(" ")); });
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await runConnectorsTiers({ storage: db.storage, expect: plan.plan_hash, env: list })).toBe(2);
        expect(await runConnectorsTiers({ storage: db.storage, apply: true, expect: plan.plan_hash, json: true, env: list })).toBe(1);
        expect(JSON.parse(logs.at(-1)!)).toMatchObject({ ok: false, error: "preview_changed" });
        expect(await runConnectorsTiers({ storage: db.storage, json: true, env: list })).toBe(0);
        const out = JSON.parse(logs.at(-1)!) as { restamp: Record<string, unknown>; phases: unknown[] };
        expect(out.restamp["plan_hash"]).toMatch(/^[0-9a-f]{64}$/);
        expect(out.restamp["items"]).toBeUndefined();
        expect(out.phases.length).toBeGreaterThan(5);
      } finally { log.mockRestore(); err.mockRestore(); }
    } finally { await db.close(); }
  });
});
