/**
 * The link back to an item's original (core/connectors/source-link.ts).
 *
 *   - every service either has a link or says why not, and a link leaves only
 *     as https on that service's own hosts, short enough and without a user name;
 *   - who gets it: a mail, chat, calendar or meeting link goes only to the
 *     person whose account holds the item, a file's or GitHub's to every
 *     token that may read the page, nothing to the public. The brain has one
 *     owner; the second member here is one a database moved over from Memrain Pro holds;
 *   - it is looked up once for all hits of a search;
 *   - it reaches no prompt, chunk, embedding input or stored chat turn.
 * Value: protects=who may be given a link into a person's own mailbox, and that no model ever sees one; fails_when=another
 * member, a worker's token or the public gets a personal link, a foreign host passes, or a link is stored with a page or a
 * chat turn; why_new=new response field on search, page_get and Ask; seam=none
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, groupReads } from "./helpers/collections.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";
import { countQueries } from "./helpers/query-count.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { CONSUMER_TENANT_ID, MAX_LINK_CHARS, NO_LINK, PROVIDER_TENANT_ID, PROVIDER_USER_ID, SERVICE_PROVIDER, type ConnectorService } from "../src/core/connectors/model.ts";
import { calendarKey } from "../src/core/connectors/google/calendar.ts";
import { googleProvider } from "../src/core/connectors/google/provider.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { renderDriveFile } from "../src/core/connectors/render.ts";
import { slackProvider } from "../src/core/connectors/slack/provider.ts";
import { firefliesProvider } from "../src/core/connectors/fireflies.ts";
import { checkedLink, linkAllowed, linkReaderOf, sourceLink, sourceLinks, type LinkItem, type LinkService } from "../src/core/connectors/source-link.ts";
import type { ChatOwner } from "../src/core/chat/store.ts";
import { indexDocument } from "../src/core/indexer.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { Storage } from "../src/core/storage.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { withSourceUrls as citedLinks } from "../src/http/chat-api.ts";
import { dispatchTool, type DispatchOptions } from "../src/mcp/dispatch.ts";

setDefaultTimeout(120_000);

const item = (externalId: string, over: Partial<LinkItem> = {}): LinkItem => ({ externalId, sourceUrl: null, accountLabel: "alice@example.com", config: {}, ...over });
const SLACK = { [PROVIDER_USER_ID]: "T0EXAMPLE:U0EXAMPLE" };

describe("the link of an item", () => {
  it("is the stored one, else one built from the item's id", () => {
    expect(sourceLink("gmail", item("18c2f0a1b2c3d4e5"))).toBe("https://mail.google.com/mail/?authuser=alice%40example.com#all/18c2f0a1b2c3d4e5");
    const eid = (link: string | null) => Buffer.from(new URL(link!).searchParams.get("eid")!, "base64url").toString();
    expect(eid(sourceLink("google_calendar", item(`${calendarKey("primary")}:ev1`)))).toBe("ev1 alice@example.com");
    expect(eid(sourceLink("google_calendar", item(`${calendarKey("team@example.com")}:ev1`, { config: { calendars: ["team@example.com"] } })))).toBe("ev1 team@example.com");
    expect(sourceLink("google_calendar", item(`${calendarKey("primary")}:ev1`, { sourceUrl: "https://www.google.com/calendar/event?eid=abc" }))).toBe("https://www.google.com/calendar/event?eid=abc");
    expect(sourceLink("outlook_calendar", item("cal1:AAMk/x+y="))).toBe("https://outlook.office365.com/calendar/item/AAMk%2Fx%2By%3D");
    expect(sourceLink("outlook_calendar", item("cal1:AAMk", { config: { [PROVIDER_TENANT_ID]: CONSUMER_TENANT_ID } }))).toBe("https://outlook.live.com/calendar/item/AAMk");
    expect(sourceLink("slack", item("C0EXAMPLE:2026-11-03", { config: SLACK }))).toBe("https://slack.com/app_redirect?team=T0EXAMPLE&channel=C0EXAMPLE");
    expect(sourceLink("slack", item("C0EXAMPLE:2026-11-03", { config: SLACK, sourceUrl: "https://acme.slack.com/archives/C0EXAMPLE/p1730000000000100" }))).toBe("https://acme.slack.com/archives/C0EXAMPLE/p1730000000000100");
    expect(sourceLink("teams_chat", item("19:abc@thread.v2:2026-11-03"))).toBe("https://teams.microsoft.com/l/chat/19%3Aabc%40thread.v2/conversations");
    expect(sourceLink("outlook_mail", item("conv", { sourceUrl: "https://outlook.office365.com/owa/?ItemID=x" }))).toBe("https://outlook.office365.com/owa/?ItemID=x");
    expect(sourceLink("fireflies", item("m1", { sourceUrl: "https://app.fireflies.ai/view/m1" }))).toBe("https://app.fireflies.ai/view/m1");
  });

  it("is missing where the id gives none: an unselected calendar, no workspace, nothing stored", () => {
    for (const [service, it] of [
      ["google_calendar", item(`${calendarKey("other@example.com")}:ev1`)], ["google_calendar", item(`calendar:${calendarKey("primary")}`)],
      ["slack", item("C0EXAMPLE:2026-11-03")], ["slack", item("C0EXAMPLE&x=1:2026-11-03", { config: SLACK })], ["gmail", item("../../x")],
      ["outlook_mail", item("conv")], ["outlook_mail", item("conv", { sourceUrl: "" })], ["fireflies", item("m1")],
      ["google_contacts", item("c1")], ["outlook_contacts", item("c1")], ["teams_transcripts", item("t1")],
    ] as Array<[LinkService, LinkItem]>) expect([service, sourceLink(service, it)]).toEqual([service, null]);
  });

  it("every service the providers declare has a link or says why not, never both", () => {
    const linked: ReadonlySet<ConnectorService> = new Set([
      "gmail", "google_calendar", "google_drive", "outlook_mail", "outlook_calendar", "teams_chat", "onedrive", "sharepoint", "slack", "fireflies",
    ]);
    // Google declares its services without the "google_" their pages carry.
    const google = Object.fromEntries(Object.entries(googleProvider().services).map(([k, v]) => [k === "gmail" ? k : `google_${k}`, v]));
    const declared = { ...google, ...microsoftProvider().services, ...slackProvider().services, ...firefliesProvider().services } as Record<string, { noLink?: string }>;
    for (const service of Object.keys(SERVICE_PROVIDER) as ConnectorService[]) {
      expect([service, declared[service]?.noLink]).toEqual([service, (NO_LINK as Record<string, string>)[service]!]);
      expect([service, declared[service] !== undefined, linked.has(service)]).toEqual([service, true, !(service in NO_LINK)]);
    }
  });

  it("only leaves as https, on the service's own hosts, without a user name or port, and never cut short", () => {
    const good: Array<[LinkService, string]> = [
      ["gmail", "https://mail.google.com/mail/#all/1"], ["outlook_mail", "https://outlook.live.com/owa/?ItemID=1"], ["teams_chat", "https://teams.microsoft.com/l/chat/1/0"],
      ["slack", "https://acme.slack.com/archives/C1/p1"], ["fireflies", "https://app.fireflies.ai/view/1"], ["github", "https://github.com/x/app/pull/1"],
      ["google_drive", "https://docs.google.com/document/d/1/edit"], ["sharepoint", "https://acme.sharepoint.com/sites/x/a.docx"],
    ];
    for (const [service, url] of good) {
      expect(checkedLink(service, url)).toBe(url);
      const host = new URL(url).host;
      for (const bad of [
        url.replace("https:", "http:"), url.replace("https:", "javascript:"), url.replace(host, `someone@${host}`), url.replace(host, `${host}.example.com`),
        url.replace(host, `evil-${host.split(".").slice(-2).join(".")}`), url.replace(host, "example.com"), `${url}${"a".repeat(MAX_LINK_CHARS)}`, "", "not a link", 7, null,
      ]) expect([service, bad, checkedLink(service, bad)]).toEqual([service, bad, null]);
    }
    expect(checkedLink("gmail", "https://mail.google.com:8443/mail/")).toBeNull();
    expect(checkedLink("google_drive", "https://docs.google.com:8443/document/d/1/edit")).toBeNull();
    // A file's link stays with its own provider too.
    expect(checkedLink("google_drive", "https://acme.sharepoint.com/sites/x/a.docx")).toBeNull();
    for (const service of ["onedrive", "sharepoint"] as const) expect(checkedLink(service, "https://docs.google.com/document/d/1/edit")).toBeNull();
    expect(checkedLink("onedrive", "https://1drv.ms/w/abc")).toBe("https://1drv.ms/w/abc");
    expect(checkedLink("google_calendar", "https://www.google.com/url?q=https://example.com")).toBeNull();
    expect(checkedLink("slack", "https://notslack.com/archives/C1")).toBeNull();
  });

  it("a file's page keeps a long link whole and leaves out one that is too long, instead of cutting it", () => {
    const file = (webViewLink: string) => renderDriveFile({ service: "sharepoint", accountLabel: "alice@example.com" }, {
      id: "f1", name: "plan.docx", mimeType: "application/pdf", text: "Plan.", format: "pdf", webViewLink, modifiedTime: "2026-03-05T10:00:00Z", createdTime: null, driveId: null, truncated: false,
    });
    const long = "https://acme.sharepoint.com/sites/x/a.docx?d=".padEnd(900, "a");
    expect(file(long).truth.web_view_link).toBe(long);
    const over = file(long.padEnd(MAX_LINK_CHARS + 1, "a"));
    expect(over.truth.web_view_link ?? null).toBeNull();
    expect(over.body).not.toContain("acme.sharepoint.com");
  });
});

describe("linkAllowed", () => {
  const alice = { memberId: "alice", owner: true };
  const bob = { memberId: "bob", owner: false };
  const PERSONAL: LinkService[] = ["gmail", "google_calendar", "outlook_mail", "outlook_calendar", "teams_chat", "slack", "fireflies"];
  const SHARED: LinkService[] = ["google_drive", "onedrive", "sharepoint", "github"];
  it("gives a personal service's link to the account's own person alone, a file's to any reader, nothing to nobody", () => {
    for (const s of PERSONAL) {
      expect(linkAllowed(alice, { memberId: "alice" }, s)).toBe(true);
      expect(linkAllowed(bob, { memberId: "alice" }, s)).toBe(false);
      expect(linkAllowed(alice, { memberId: "bob" }, s)).toBe(false);
      // An account of no member is the owner's.
      expect(linkAllowed(alice, { memberId: null }, s)).toBe(true);
      expect(linkAllowed(bob, { memberId: null }, s)).toBe(false);
      expect(linkAllowed({ memberId: null, owner: false }, { memberId: null }, s)).toBe(false);
      expect(linkAllowed(alice, null, s)).toBe(false);
      expect(linkAllowed(null, { memberId: "alice" }, s)).toBe(false);
    }
    for (const s of SHARED) {
      expect(linkAllowed(bob, null, s)).toBe(true);
      expect(linkAllowed({ memberId: null, owner: false }, null, s)).toBe(true);
      expect(linkAllowed(null, null, s)).toBe(false);
    }
  });
});

const ORIGIN = "https://acme.example.test";
const THREAD = "18c2f0a1b2c3d4e5";
const GMAIL = `https://mail.google.com/mail/?authuser=alice%40example.com#all/${THREAD}`;
const DOC = "https://docs.google.com/document/d/abc/edit";
const PR = "https://github.com/x/app/pull/7";
const ENV = { MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5" } as const;
const savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
/** What a link into a personal service looks like, wherever it might have leaked to. */
const LEAK = /mail\.google\.com|slack\.com|app\.fireflies\.ai|source_url/;

describe("who is given it", () => {
  let tmp: string;
  let storage: Storage;
  const accounts: Record<string, string> = {};

  async function page(slug: string, source: string, body: string, truth: Record<string, unknown>): Promise<void> {
    await putPage(storage, { slug, source_id: source, title: slug, markdown_body: body, compiled_truth: truth });
    await indexPageIntoSearch(storage, { slug, source_id: source, title: slug, markdown_body: body } as never, { embedFn: deterministicEmbedQuery });
  }
  async function account(name: string, source: string, provider: string, member: string | null, label: string, config: Record<string, unknown> = {}): Promise<void> {
    accounts[name] = (await storage.engine().query<{ id: string }>(
      `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, member_id, account_label, config) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::text::jsonb) RETURNING id`,
      [source, provider, member ? `member:${member}` : "admin:operator", member, label, JSON.stringify(config)])).rows[0]!.id;
  }
  const stored = (name: string, externalId: string, slug: string, url: string | null = null, hash: string | null = "h") => storage.engine().query(
    `INSERT INTO connector_items (account_id, external_id, page_slug, source_url, content_hash) VALUES ($1, $2, $3, $4, $5)`, [accounts[name], externalId, slug, url, hash]);

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    tmp = mkdtempSync(join(tmpdir(), "memrain-source-link-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
    const e = storage.engine();
    for (const id of ["alice", "bob"]) {
      await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
      await seedMember(e, id, { personalSource: `person-${id}` });
    }
    await setOwner(e, "alice");
    await registerSource(e, { id: "shared-mail", kind: "mailbox", pathPrefix: "/shared-mail" });
    await collect(e, "shared", ["shared-mail"]);
    await seedGroup(e, "all");
    for (const id of ["alice", "bob"]) await seedGroupMember(e, "all", id);
    await groupReads(e, "all", ["shared-mail"]);
    await account("google", "shared-mail", "google", "alice", "alice@example.com");
    await account("bobgoogle", "shared-mail", "google", "bob", "bob@example.com");
    await account("slack", "shared-mail", "slack", "alice", "alice@example.com", SLACK);
    await account("operator", "shared-mail", "fireflies", null, "ops@example.com");
    await page("mail/tomatoes", "shared-mail", "Tomato delivery moves to Friday.", { connector: "gmail" });
    await stored("google", THREAD, "mail/tomatoes");
    await page("mail/long", "shared-mail", "Tomato report, first part.", { connector: "gmail" });
    await page("mail/long/part-001", "shared-mail", "Tomato report, second part.", { connector: "gmail", part_of: "mail/long" });
    await stored("google", "aaa1", "mail/long");
    await page("mail/both", "shared-mail", "Tomato thread two people keep.", { connector: "gmail" });
    await stored("google", "bbb1", "mail/both");
    await stored("bobgoogle", "bbb2", "mail/both", null, null);
    await page("chat/day", "shared-mail", "Tomato chat of the day.", { connector: "slack" });
    await stored("slack", "C0EXAMPLE:2026-11-03", "chat/day", "https://acme.slack.com/archives/C0EXAMPLE/p1");
    await page("meeting/one", "shared-mail", "Tomato meeting.", { connector: "fireflies" });
    await stored("operator", "m1", "meeting/one", "https://app.fireflies.ai/view/m1");
    await page("drive/doc", "shared-mail", "Tomato document.", { connector: "google_drive", web_view_link: DOC });
    await page("drive/cut", "shared-mail", "Tomato document with an old cut link.", { connector: "google_drive", web_view_link: `${DOC}?x=`.padEnd(500, "a") });
    await page("gh/pr", "shared-mail", "Tomato pull request.", { provider: "github", url: PR });
    await page("people/contact", "shared-mail", "Tomato contact.", { connector: "outlook_contacts" });
    // A page that only claims to be a mail: no account holds it.
    await page("notes/fake", "shared-mail", "Tomato note.", { connector: "gmail", web_view_link: DOC, url: PR });
    // A page that claims another service than its account's.
    await page("notes/other", "shared-mail", "Tomato mix.", { connector: "gmail" });
    await stored("slack", "ccc1", "notes/other");
  });
  afterAll(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  const token = (memberId?: string, over: Partial<AuthInfo> = {}): AuthInfo => ({
    token: "t", clientId: `c-${memberId ?? "nobody"}`, scopes: ["read"], sourceId: "shared-mail", allowedSources: ["shared-mail"], budgetUsdPerDay: null, isPublic: false,
    ...(memberId ? { memberId } : {}), ...over,
  });
  const tool = async (name: string, args: Record<string, unknown>, opts: DispatchOptions) => {
    const r = await dispatchTool(storage, { name, arguments: args }, { embedQuery: deterministicEmbedQuery, ...opts });
    if (r.isError) throw new Error(r.content[0]!.text);
    return JSON.parse(r.content[0]!.text) as Record<string, any>;
  };
  const SLUGS = ["mail/tomatoes", "mail/long/part-001", "mail/both", "chat/day", "meeting/one", "drive/doc", "drive/cut", "gh/pr", "people/contact", "notes/fake", "notes/other"];
  /** What page_get gives, and what search gives on the same pages: they must agree. */
  const seen = async (opts: DispatchOptions) => {
    const out: Record<string, string> = {};
    for (const slug of SLUGS) {
      const { page: p } = await tool("page_get", { slug }, opts);
      if (p.source_url) out[slug] = p.source_url;
    }
    const { hits } = await tool("search", { q: "tomato", k: 50 }, opts);
    const found = Object.fromEntries(hits.filter((h: any) => h.source_url).map((h: any) => [String(h.sourcePath).replace("page://shared-mail/", ""), h.source_url]));
    for (const [slug, url] of Object.entries(found)) if (SLUGS.includes(slug)) expect([slug, out[slug]]).toEqual([slug, url as string]);
    expect(Object.keys(found).length > 0).toBe(Object.keys(out).length > 0);
    return out;
  };
  const FILES = { "drive/doc": DOC, "gh/pr": PR };
  const at = (label: string, id: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(label)}#all/${id}`;

  it("the person whose accounts they are: their own mail, chat and parts, files, and the owner's unassigned meeting", async () => {
    const own = {
      "mail/tomatoes": GMAIL, "mail/long/part-001": at("alice@example.com", "aaa1"), "mail/both": at("alice@example.com", "bbb1"),
      "chat/day": "https://acme.slack.com/archives/C0EXAMPLE/p1", "meeting/one": "https://app.fireflies.ai/view/m1", ...FILES,
    };
    expect(await seen({ sourceLinks: true, authInfo: token("alice") })).toEqual(own);
    // The admin panel is the owner, and so is a token with the admin scope that names no person.
    expect(await seen({ sourceLinks: true, adminPanel: true })).toEqual(own);
    expect(await seen({ sourceLinks: true, authInfo: token(undefined, { scopes: ["read", "admin"] }) })).toEqual(own);
    expect(await seen({ sourceLinks: true, authInfo: token("bob", { scopes: ["read", "admin"] }) })).toEqual({ ...FILES, "mail/both": at("bob@example.com", "bbb2") });
  });

  it("another member who may read the same pages: files and GitHub, and of a mail both keep, their own copy's link", async () => {
    expect(await seen({ sourceLinks: true, authInfo: token("bob") })).toEqual({ ...FILES, "mail/both": at("bob@example.com", "bbb2") });
  });

  /** The same brain with one enabled member, as every brain this edition set up is. */
  const alone = async (body: () => Promise<void>) => {
    const e = storage.engine();
    await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'bob'`);
    try {
      await body();
    } finally {
      await e.query(`UPDATE members SET status = 'enabled' WHERE id = 'bob'`);
    }
  };

  it("on a brain of one person a token that names nobody is the owner's own; a worker's and an enrolled app's are not", async () => {
    await alone(async () => {
      const own = await seen({ sourceLinks: true, authInfo: token("alice") });
      expect(own["mail/tomatoes"]).toBe(GMAIL);
      expect(await seen({ sourceLinks: true, authInfo: token() })).toEqual(own);
      expect(await seen({ sourceLinks: true, authInfo: token(undefined, { toolSurface: "lookup" }) })).toEqual(FILES);
      expect(await seen({ sourceLinks: true, authInfo: token(undefined, { spendId: "enrollment:e1" }) })).toEqual(FILES);
    });
  });

  it("where several people are served, a token of nobody and a scoped worker's get the files alone, the public nothing", async () => {
    expect(await seen({ sourceLinks: true, authInfo: token() })).toEqual(FILES);
    expect(await seen({ sourceLinks: true, authInfo: token("alice", { toolSurface: "lookup" }) })).toEqual(FILES);
    // An enrolled person whose member nobody bound, on a connector that holds the admin scope.
    expect(await seen({ sourceLinks: true, authInfo: token(undefined, { scopes: ["read", "admin"], spendId: "enrollment:e1" }) })).toEqual(FILES);
    // A brain that serves several people refuses the public outright; one person's answers without a link.
    await alone(async () => {
      const slug = "drive/doc";
      for (const [sees, opts] of [[true, { isPublic: true, authInfo: token("alice") }], [true, { authInfo: token("alice", { isPublic: true }) }], [false, { isPublic: true }]] as const) {
        const found = await tool("search", { q: "tomato", k: 50 }, { sourceLinks: true, ...opts });
        if (!("isPublic" in opts)) expect(found.hits.length).toBeGreaterThan(0);
        const read = await dispatchTool(storage, { name: "page_get", arguments: { slug } }, { sourceLinks: true, ...opts });
        expect(read.isError !== true).toBe(sees);
        expect(JSON.stringify([found, read])).not.toContain("source_url");
      }
    });
  });

  it("a call from inside the process gets none, and only the two routes a person's client calls ask for them", async () => {
    expect(await seen({ authInfo: token("alice") })).toEqual({});
    expect(await seen({ adminPanel: true })).toEqual({});
    const src = join(import.meta.dir, "../src");
    const asking = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && /sourceLinks: true/.test(readFileSync(join(src, f), "utf8"))).sort();
    expect(asking).toEqual(["http/admin-tool.ts", "mcp/http_transport.ts"]);
  });

  it("says in the admin why a contact has no link", async () => {
    const { page: p } = await tool("page_get", { slug: "people/contact" }, { sourceLinks: true, adminPanel: true });
    expect(p.source_note).toBe(NO_LINK.outlook_contacts);
    expect((await tool("page_get", { slug: "people/contact" }, { sourceLinks: true, authInfo: token("alice") })).page.source_note).toBeUndefined();
  });

  it("is looked up once for all hits, 200 pages in one statement", async () => {
    const e = storage.engine();
    const opts = { sourceLinks: true, authInfo: token("alice") };
    const search = await countQueries(e, () => tool("search", { q: "tomato", k: 50 }, opts));
    expect(search.result.hits.length).toBeGreaterThan(5);
    expect(search.sql.filter((s) => s.includes("connector_items"))).toHaveLength(1);
    const slugs = Array.from({ length: 200 }, (_, i) => `mail/bulk-${i}`);
    await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, compiled_truth, source_id) SELECT s, 'note', s, 'x', 'h', '{"connector":"gmail"}'::jsonb, 'shared-mail' FROM unnest($1::text[]) s`, [slugs]);
    await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) SELECT $1, md5(s), s FROM unnest($2::text[]) s`, [accounts.google, slugs]);
    const reader = await linkReaderOf(e, "alice");
    const bulk = await countQueries(e, () => sourceLinks(e, reader, slugs));
    expect(bulk.result.size).toBe(200);
    expect(bulk.count).toBe(1);
    await e.query(`DELETE FROM connector_items WHERE page_slug LIKE 'mail/bulk-%'`);
    await e.query(`DELETE FROM pages WHERE slug LIKE 'mail/bulk-%'`);
  });

  it("Ask shows it beside a citation, live and when the chat is opened again, and it is in no prompt, no chunk and no stored turn", async () => {
    let prompt = "";
    const model: SonnetFn = async (input) => {
      const text = JSON.stringify(input);
      prompt += text;
      const refs = [...new Set(text.match(/page:\/\/[\w./-]+/g) ?? [])];
      return {
        text: JSON.stringify({ answer: `Friday ${refs.map((r) => `[${r}]`).join(" ")}.`, citations: refs.map((ref) => ({ ref, kind: "page" })), gaps: [] }),
        modelId: "eu.anthropic.claude-haiku-5-5", usage: { inputTokens: 800, outputTokens: 100 },
      };
    };
    const admin = async (method: string, path: string, body?: unknown) => {
      const req = new Request(ORIGIN + path, { method, headers: { origin: ORIGIN, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return (await handleAdminApi(req, new URL(req.url), { storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, chatModel: model, embedQuery: deterministicEmbedQuery }))!;
    };
    const cited = (citations: Array<{ slug: string; source_url?: string }>, slug: string) => {
      const c = citations.find((x) => x.slug === slug);
      if (c === undefined) throw new Error(`not cited: ${slug}`);
      return c.source_url;
    };
    const text = await (await admin("POST", "/admin/api/chat", { message: "When does the tomato delivery move?" })).text();
    const events = text.split("\n\n").filter((b) => b.startsWith("event: ")).map((b) => b.split("\n")[0]!.slice(7));
    expect(events.slice(-2)).toEqual(["answer", "done"]);
    const answer = JSON.parse(text.split("\n\n").find((b) => b.startsWith("event: answer"))!.split("\n").slice(1).join("\n").slice(6));
    expect(cited(answer.citations, "mail/tomatoes")).toBe(GMAIL);
    const reopened = await (await admin("GET", `/admin/api/chat/threads/${answer.thread_id}`)).json() as { messages: Array<{ role: string; citations: any[] }> };
    expect(cited(reopened.messages.find((m) => m.citations.length > 0)!.citations, "mail/tomatoes")).toBe(GMAIL);
    expect(prompt).toContain("Tomato delivery");
    expect(prompt).not.toMatch(LEAK);
    const e = storage.engine();
    for (const table of ["chat_messages", "chunks", "pages", "page_versions"]) {
      const rows = (await e.query(`SELECT to_jsonb(t)::text AS row FROM "${table}" t`)).rows as Array<{ row: string }>;
      expect(rows.length).toBeGreaterThan(0);
      expect([table, rows.filter((r) => LEAK.test(r.row))]).toEqual([table, []]);
    }
  });

  it("a page's name on somebody's own document, or on another source's page, leads to no link", async () => {
    const e = storage.engine();
    await registerSource(e, { id: "closed-files", kind: "other", pathPrefix: "/closed-files" });
    const secret = "https://docs.google.com/document/d/closed/edit";
    await page("drive/closed", "closed-files", "Cucumber budget.", { connector: "google_drive", web_view_link: secret });
    const bob = token("bob", { scopes: ["read", "write"], sourceId: "person-bob", allowedSources: ["person-bob", "shared-mail"] });
    await indexDocument(storage, { sourcePath: "page://drive/closed", text: "Cucumber forged words.", sourceId: "person-bob" }, { embedFn: deterministicEmbedQuery, remote: true });
    const found = await tool("search", { q: "cucumber forged", k: 50 }, { sourceLinks: true, authInfo: bob });
    const forged = found.hits.find((h: any) => h.sourcePath === "page://drive/closed");
    expect([forged?.source_id, forged?.source_url]).toEqual(["person-bob", undefined]);
    // Ask cites the same document under the page's name.
    const linked = await citedLinks(e, { key: "member:bob", sourceId: "person-bob", readSources: ["person-bob", "shared-mail"] } as ChatOwner, [
      { citations: ["drive/closed", "drive/doc"].map((slug, n) => ({ n, kind: "page" as const, slug, title: slug })) },
    ]);
    expect(linked[0]!.citations.map((c) => (c as { source_url?: string }).source_url)).toEqual([undefined, DOC]);
    // A page that calls itself a part of Alice's mail, from another source or under a name no part has.
    await page("notes/part", "person-bob", "Cucumber part.", { connector: "gmail", part_of: "mail/tomatoes" });
    await page("mail/tomatoes/part-009", "person-bob", "Cucumber part.", { connector: "gmail", part_of: "mail/tomatoes" });
    await page("notes/near", "shared-mail", "Cucumber part.", { connector: "gmail", part_of: "mail/tomatoes" });
    expect((await sourceLinks(e, await linkReaderOf(e, "alice"), ["notes/part", "mail/tomatoes/part-009", "notes/near"])).size).toBe(0);
  });
});
