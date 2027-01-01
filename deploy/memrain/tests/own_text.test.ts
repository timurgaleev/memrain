/**
 * What somebody writes on an imported page stays there when the item changes
 * (core/own-text.ts), for every way a page comes in, and is never read as the
 * words of the sender.
 * Value: protects=a person's note on a mail, event, chat, meeting, file or conversation, and whose promise a promise is;
 * fails_when=a changed item drops the note, a page with facts and a note refuses every later import, a note makes an
 * unchanged item a new version, text the sender took back comes back as a note, or the note's promise is laid to the sender.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { appendPage, getPage, putPage, revertPage } from "../src/core/pages.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import type { ConnectorContext, MailMessage } from "../src/core/connectors/model.ts";
import { syncItemFromPage } from "../src/core/connectors/sync-item.ts";
import { placeOwnText, splitOwnText } from "../src/core/own-text.ts";
import { planVersionPrune } from "../src/core/page-version-prune.ts";
import { registerSource } from "../src/core/sources.ts";
import { runConnectorSync, type SyncAccount, type RenderedSyncItem, type SyncAdapter, type SyncItem } from "../src/core/connectors/sync-engine.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { mirrorPage } from "../src/core/page-index.ts";
import { addFolderSource, folderFileRows } from "../src/core/folder-source.ts";
import { syncFolderSource } from "../src/core/folder-sync.ts";
import { ingestSessions } from "../src/core/transcripts/ingest.ts";
import type { TranscriptSession } from "../src/core/transcripts/types.ts";
import { recordLoopThread } from "../src/core/loops/store.ts";
import { extractLoops } from "../src/core/loops/extract.ts";
import { extractFactsForPage } from "../src/core/facts-extract.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);
let embedded = 0;
const embedFn = async (t: string) => { embedded++; return deterministicEmbed(t); };
const FACTS = "## Facts\n\n<!--- memrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Ana leads the pilot | fact | 1.0 | world | medium |  |  | manual |  |\n<!--- memrain:facts:end -->\n";
const NOTE = "My note: I will call Ana on Monday.";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`notes on imported pages (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  beforeAll(async () => { db = await open(); });
  afterAll(async () => { await db.close(); });
  const page = async (slug: string) => (await getPage(db.storage, slug))!;
  const body = async (slug: string) => (await page(slug)).markdown_body;
  const versions = async (slug: string) => Number((await db.storage.engine().query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions WHERE slug = $1`, [slug])).rows[0]!.n);
  const count = (text: string, part: string) => text.split(part).length - 1;

  // As an append of a release before notes had a place left it: the note is part of the text and the page lost its mark.
  const oldNoteBy = async (slug: string, text: string, source: string, principal: string | null) => {
    const { markdown_body: was, title, compiled_truth: { outside_neutralized: _mark, ...truth } } = await page(slug);
    const e = db.storage.engine(); const now = `${was.trimEnd()}\n${text}\n`; const hash = `old-${slug}`;
    await e.query(`UPDATE pages SET markdown_body = $2, content_hash = $3, compiled_truth = $4::text::jsonb WHERE slug = $1`, [slug, now, hash, JSON.stringify(truth)]);
    await e.query(
      `INSERT INTO page_versions (slug, version_n, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal)
       SELECT $1, MAX(version_n) + 1, $2, $3, $4::text::jsonb, 'me', $5, $6 FROM page_versions WHERE slug = $1`, [slug, hash, now, JSON.stringify(truth), source, principal]);
    await mirrorPage(db.storage, { slug, title, markdown_body: now, content_hash: hash, source_id: source }, { remote: true, timingLabel: "t", embedFn });
  };

  // The owner's account and a member's: one path, two sources and two principals.
  for (const [role, principal, id] of [["owner", "admin:operator", "1"], ["member", "member:ana", "2"]] as const) describe(`a connected source of the ${role}`, () => {
    const source = `conn-${role}`;
    const account: SyncAccount = { id: `6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2${id}`, sourceId: source, provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1 };
    let n = 0;
    const run = async (items: SyncItem[], maxPartBytes?: number) => {
      const adapter: SyncAdapter = { streams: () => ["items"], page: async () => ({ ok: true, items, checkpoint: `c${++n}`, done: true }) };
      const r = await runConnectorSync(db.storage, account, {
        adapter, embedFn, ...(maxPartBytes === undefined ? {} : { maxPartBytes }), env: { MEMRAIN_CONNECTORS_ENABLED: "1" }, holder: "t",
        tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
        client: (_a, tokenSource) => new ConnectorClient({ origin: "https://api.provider.test", tokenSource }),
        accounts: { markNeedsReconnect: async () => {} },
        onUpstreamDelete: async (storage, d) => { await storage.engine().query(`UPDATE pages SET deleted_at = NOW() WHERE slug = $1 OR compiled_truth->>'part_of' = $1`, [d.pageSlug]); },
      });
      expect(r.counts).toMatchObject({ items_failed: 0, items_held: 0 });
      return r;
    };
    const item = (key: string, version: string | null, text: string, type = "connector-mail", slug = `test/${role}/${key}`): SyncItem =>
      ({ externalId: key, version, slug, type, title: key, body: text });
    const oldNote = (slug: string, text: string) => oldNoteBy(slug, text, source, principal);
    const note = (slug: string, content: string) => appendPage(db.storage, { slug, content, source_id: source, written_by: "me", written_by_principal: principal });
    beforeAll(async () => {
      await registerSource(db.storage.engine(), { id: source, kind: "other", pathPrefix: `test/${role}/` });
      await db.storage.engine().query(
        `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', $3, 'owner@example.test')`, [account.id, source, principal]);
    });

    for (const type of ["connector-mail", "connector-chat", "connector-event", "connector-meeting", "connector-file"]) it(`keeps a note on a ${type} page that changes`, async () => {
      const slug = `test/${role}/${type}`;
      await run([item(type, "1", "First text.\n\nKind regards", type)]);
      await note(slug, `\n${NOTE}\n\nSecond paragraph.`);
      await run([item(type, "2", "First text.\n\nKind regards\n\nAn answer.", type)]);
      const now = await body(slug);
      expect(now).toContain("An answer.");
      expect(now.indexOf(NOTE)).toBeGreaterThan(now.indexOf("An answer."));
      expect(now).toContain("Second paragraph.");
      await run([item(type, "3", "First text.\n\nAn answer.", type)]);
      const later = await body(slug);
      expect([count(later, NOTE), count(later, "Kind regards"), count(later, "## Notes added")]).toEqual([1, 0, 1]);
    });

    it("writes no new version for an item that stayed the same, and keeps a note that was changed or taken away", async () => {
      const slug = `test/${role}/same`;
      await run([item("same", null, "The text.")]);
      await note(slug, `\n${NOTE}`);
      await run([item("same", null, "The text, longer.")]);
      const [hash, n1] = [(await page(slug)).content_hash, await versions(slug)];
      await run([item("same", null, "The text, longer.")]);
      expect([(await page(slug)).content_hash, await versions(slug)]).toEqual([hash, n1]);
      await putPage(db.storage, { slug, source_id: source, edits: [{ old_text: NOTE, new_text: "Call done." }], written_by: "me" });
      await run([item("same", null, "The text, changed.")]);
      expect(await body(slug)).toContain("Call done.");
      expect(await body(slug)).not.toContain(NOTE);
      await putPage(db.storage, { slug, source_id: source, edits: [{ old_text: "Call done.", new_text: "" }], written_by: "me" });
      await run([item("same", null, "The text, once more.")]);
      expect((await body(slug)).trim()).toBe("The text, once more.");
    });

    it("keeps the facts and the note of a page that has both", async () => {
      const slug = `test/${role}/facts`;
      await run([item("facts", "1", "The text.")]);
      await note(slug, `\n${FACTS}`);
      await note(slug, `\n${NOTE}`);
      await run([item("facts", "2", "The text, longer.")]);
      const now = await body(slug);
      expect(now).toContain("The text, longer.");
      expect(now).toContain("Ana leads the pilot");
      expect(count(now, NOTE)).toBe(1);
      const n1 = await versions(slug);
      await run([item("facts", null, "The text, longer.")]);
      expect(await versions(slug)).toBe(n1);
    });

    it("keeps a note of a release before notes had a place, on a page with facts", async () => {
      const slug = `test/${role}/before`;
      await run([item("before", "1", "The text.")]);
      // As an append left it then: the note is part of the text and the page lost its mark.
      const old = `The text.\n\n${FACTS}\n${NOTE}\n`;
      await db.storage.engine().query(`UPDATE pages SET markdown_body = $2, content_hash = 'old', compiled_truth = compiled_truth - 'outside_neutralized' WHERE slug = $1`, [slug, old]);
      await db.storage.engine().query(
        `INSERT INTO page_versions (slug, version_n, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal) VALUES ($1, 2, 'old', $2, '{}'::jsonb, 'me', $3, $4)`, [slug, old, source, principal]);
      await run([item("before", "2", "The text, longer.")]);
      const now = await body(slug);
      expect(now).toContain("The text, longer.");
      expect(now).toContain("Ana leads the pilot");
      expect(count(now, NOTE)).toBe(1);
    });

    // A label, a read mark or the daily look at the newest chat days gives an item a new version and no new text.
    for (const type of ["connector-mail", "connector-chat"]) it(`leaves a ${type} page with a note of an earlier release alone until its text changes`, async () => {
      const key = `kept-${type}`; const slug = `test/${role}/${key}`;
      const old = "On it.\n\nKind regards";
      const better = `${old}\n\nAn answer under the quote.`;
      const again = (version: string): SyncItem => ({ ...item(key, version, better, type) as RenderedSyncItem, earlier: item(key, version, old, type) as RenderedSyncItem });
      await run([item(key, "1", old, type)]);
      await oldNote(slug, NOTE);
      const was = await page(slug); const n1 = await versions(slug); const paid = embedded;
      const left = async () => {
        const now = await page(slug);
        expect([now.markdown_body, now.compiled_truth, await versions(slug), embedded - paid]).toEqual([was.markdown_body, was.compiled_truth, n1, 0]);
      };
      // The same text again, and the text this release would make of the same messages.
      await run([item(key, "2", old, type)]);
      await left();
      await run([again("3")]);
      await left();
      await run([again("4")]);
      await left();
      // A new message: the new text, and the note in its place.
      await run([item(key, "5", `${better}\n\nA new message.`, type)]);
      const now = await body(slug);
      expect(now).toContain("An answer under the quote.");
      expect([splitOwnText(now).notes, count(now, NOTE)]).toEqual([NOTE, 1]);
    });

    for (const service of ["gmail", "outlook_mail"] as const) it(`leaves a long ${service} thread as the release before rendered it, notes and all`, async () => {
      const root = `test/${role}/${service.replace("_", "-")}`;
      const quote = "On Mon, 2 Nov 2026 at 10:00, Ana Lee <ana@example.net> wrote:\n> Price?";
      const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of the offer, [source: a mail].`).join("\n\n");
      const message = (id: string, bodyText: string, minute: number): MailMessage => ({
        id, messageIdHeader: null, subject: "Offer", from: { name: "Ben", email: "ben@example.net" }, to: [{ name: null, email: "me@example.com" }], cc: [],
        date: `2026-11-02T10:0${minute}:00.000Z`, bodyText, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
      });
      const mails = [message("m1", long, 1), message("m2", `Agreed.\n\n${quote}\n\n4,000 is fine.`, 2)];
      const thread = (version: string, messages: MailMessage[]) => {
        const one = syncItemFromPage(renderMailThread({ service, accountLabel: "me@example.com" } as ConnectorContext, { threadId: `t-${service}`, messages }), version);
        const at = { slug: root };
        return { ...one, ...at, ...(one.earlier === undefined ? {} : { earlier: { ...one.earlier, ...at } }) };
      };
      const first = thread("1", mails);
      await run([first.earlier!], 900);
      const slugs = (await db.storage.engine().query<{ slug: string }>(`SELECT slug FROM pages WHERE slug LIKE $1 ORDER BY slug`, [`${root}%`])).rows.map((r) => r.slug);
      expect(slugs.length).toBeGreaterThan(2);
      await oldNote(slugs.at(-1)!, NOTE);
      await oldNote(slugs[0]!, "Second note.");
      const all = async () => Promise.all(slugs.map(async (s) => [(await page(s)).markdown_body, await versions(s)]));
      const was = await all(); const paid = embedded;
      const r = await run([{ ...first, version: "2" }], 900);
      expect([r.counts.pages_written, embedded - paid]).toEqual([0, 0]);
      expect(await all()).toEqual(was);
      await run([thread("3", [...mails, message("m3", "Done.", 3)])], 900);
      const now = (await db.storage.engine().query<{ body: string }>(`SELECT markdown_body AS body FROM pages WHERE slug LIKE $1 AND deleted_at IS NULL ORDER BY slug`, [`${root}%`])).rows.map((x) => x.body).join("\n");
      for (const part of ["4,000 is fine.", "Done.", NOTE]) expect(count(now, part)).toBe(1);
    });

    it("keeps a note that says what an older text of the item said", async () => {
      const slug = `test/${role}/status`;
      await run([item("status", "1", "Status:\nApproved")]);
      await run([item("status", "2", "Status:\nPending")]);
      await oldNote(slug, "Approved");
      await run([item("status", "3", "Status:\nRejected")]);
      expect(splitOwnText(await body(slug))).toEqual({ rest: expect.stringContaining("Status:\nRejected") as never, notes: "Approved" });
    });

    it("keeps an old note a person's after every write that changes only labels or the title", async () => {
      const slug = `test/${role}/labels`;
      const old = "On it.\n\nKind regards";
      const better = `${old}\n\nAn answer under the quote.`;
      const labelled = (version: string, label: string): SyncItem => {
        const as = (text: string) => ({ ...item("labels", version, text) as RenderedSyncItem, title: label === "green" ? "Another title" : "labels", truth: { labels: [label] } });
        return { ...as(better), earlier: as(old) };
      };
      await run([item("labels", "1", old)]);
      await oldNote(slug, NOTE);
      const was = await body(slug); const paid = embedded;
      for (const [version, label] of [["2", "red"], ["3", "blue"], ["4", "green"]] as const) {
        await run([labelled(version, label)]);
        expect([(await page(slug)).title, (await page(slug)).compiled_truth, await body(slug), embedded - paid]).toEqual(
          // The title is part of what is embedded, a label is not.
          label === "green" ? ["Another title", { labels: [label] }, was, 1] : ["labels", { labels: [label] }, was, 0]);
      }
      // History that was cut short still tells the note from the import.
      const gone = (await planVersionPrune(db.storage.engine(), { keep: 1 })).rows.filter((r) => r.slug === slug).map((r) => r.version_n);
      expect([gone.includes(1), gone.includes(3)]).toEqual([false, true]);
      // Back to a version of such a write: still no import, and its mark stays in the history.
      await putPage(db.storage, { slug, source_id: source, edits: [{ old_text: NOTE, new_text: "Call done." }], written_by: "me", written_by_principal: principal });
      await revertPage(db.storage, slug, 3, "me", source);
      expect((await page(slug)).compiled_truth).toEqual({ labels: ["red"] });
      await run([item("labels", "5", `${better}\n\nA new message.`)]);
      expect(splitOwnText(await body(slug))).toEqual({ rest: expect.stringContaining("A new message.") as never, notes: NOTE });
      expect(count(await body(slug), NOTE)).toBe(1);
    });

    it("keeps a person's line also when the source says the same for a while", async () => {
      const slug = `test/${role}/same-words`;
      await run([item("same-words", "1", "Status:\nPending")]);
      await oldNote(slug, "Approved");
      await run([item("same-words", "2", "Status:\nApproved")]);
      await run([item("same-words", "3", "Status:\nRejected")]);
      expect(splitOwnText(await body(slug))).toEqual({ rest: expect.stringMatching(/^Status:\nRejected\s*$/) as never, notes: "Approved" });
    });

    it("takes the newest notes of a page and its parts along, also to an address that held the item before", async () => {
      const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of the offer, [source: a mail].`).join("\n\n");
      const at = (month: string) => `test/${role}/${month}/thread`;
      let v = 0;
      const move = (month: string, text = long) => run([item("thread", String(++v), text, "connector-mail", at(month))], 900);
      const live = async (month: string) => (await db.storage.engine().query<{ slug: string; body: string }>(
        `SELECT slug, markdown_body AS body FROM pages WHERE (slug = $1 OR slug LIKE $1 || '/part-%') AND deleted_at IS NULL ORDER BY slug`, [at(month)])).rows;
      const notes = async (month: string) => Object.fromEntries((await live(month)).map((p) => [p.slug.slice(at(month).length), splitOwnText(p.body).notes] as const).filter(([, n]) => n !== ""));
      await move("m01");
      await note(`${at("m01")}/part-002`, "\nNote on a part.");
      await note(at("m01"), "\nNote on top.");
      await move("m02");
      expect(await notes("m02")).toEqual({ "": "Note on top.", "/part-002": "Note on a part." });
      await putPage(db.storage, { slug: at("m02"), source_id: source, edits: [{ old_text: "Note on top.", new_text: "Newer note." }], written_by: "me", written_by_principal: principal });
      await note(`${at("m02")}/part-001`, "\nNote of February.");
      await move("m01");
      expect(await notes("m01")).toEqual({ "": "Newer note.", "/part-001": "Note of February.", "/part-002": "Note on a part." });
      // A shorter item has no such part any more: the notes stand on its page.
      await move("m02", "A short text.");
      expect(await notes("m02")).toEqual({ "": "Newer note.\n\nNote of February.\n\nNote on a part." });
    });

    it("keeps a note that was written twice twice", async () => {
      const slug = `test/${role}/twice`;
      await run([item("twice", "1", "The text.")]);
      await note(slug, "\nCall Alex.");
      await note(slug, "\nCall Alex.");
      expect(count(await body(slug), "Call Alex.")).toBe(2);
      await run([item("twice", "2", "The text, longer.")]);
      expect(count(await body(slug), "Call Alex.")).toBe(2);
    });

    it("takes the note along when the item gets a new address, and when it comes back", async () => {
      await run([item("moved", "1", "An event.", "connector-event", `test/${role}/day-1/moved`)]);
      await note(`test/${role}/day-1/moved`, `\n${NOTE}`);
      await run([item("moved", "2", "An event, a day later.", "connector-event", `test/${role}/day-2/moved`)]);
      const slug = `test/${role}/day-2/moved`;
      expect(await body(slug)).toContain(NOTE);
      await db.storage.engine().query(`UPDATE pages SET deleted_at = NOW() WHERE slug = $1`, [slug]);
      await run([item("moved", "3", "An event, back again.", "connector-event", slug)]);
      expect(count(await body(slug), NOTE)).toBe(1);
    });

    it("does not bring back as a note what the sender took back, also after a revert", async () => {
      const slug = `test/${role}/revert`;
      await run([item("revert", "1", "Old price: 10.")]);
      await run([item("revert", "2", "New price: 12.")]);
      await revertPage(db.storage, slug, 1, "me", source);
      await run([item("revert", "3", "New price: 13.")]);
      expect((await body(slug)).trim()).toBe("New price: 13.");
      // Back to a text that had a note, which an earlier release's import had dropped: the note alone is somebody's.
      await oldNote(slug, NOTE);
      const noted = await versions(slug);
      await run([item("revert", "4", "New price: 14.")]);
      await db.storage.engine().query(`UPDATE pages SET markdown_body = 'New price: 14.', content_hash = 'dropped' WHERE slug = $1`, [slug]);
      await revertPage(db.storage, slug, noted, "me", source);
      await run([item("revert", "5", "New price: 15.")]);
      expect(splitOwnText(await body(slug))).toEqual({ rest: expect.not.stringContaining("13") as never, notes: NOTE });
    });
  });

  it("takes a changed line for a correction, also the last one, and only text below the import for a note", () => {
    for (const [was, now] of [["Meet on Monday", "Meet on Tuesday"], ["Hello\nMeet on Monday", "Hello\nMeet on Tuesday\n\nmy note"]]) expect(placeOwnText(was!, now!)).toBe(now!);
    expect(splitOwnText(placeOwnText("Hello\nMeet on Monday", "Hi\nMeet on Monday\n\nmy note"))).toMatchObject({ rest: expect.stringMatching(/^Hi\nMeet on Monday\s*$/), notes: "my note" });
  });

  it("leaves lines somebody put in another order where they are", () => {
    for (const now of ["B\nA\nC", "B\nA"]) expect(placeOwnText("A\nB", now)).toBe(now);
  });

  it("does not let a mail's own text pass for a note", async () => {
    const mail = (from: string, text: string): MailMessage => ({
      id: "m1", messageIdHeader: null, subject: "S", from: { name: null, email: from }, to: [], cc: [], date: "2026-12-20T10:00:00Z",
      bodyText: text, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
    });
    const forged = renderMailThread({ service: "gmail", accountLabel: "me@example.com" } as ConnectorContext,
      { threadId: "t", messages: [mail("ana@example.net", "Hello\n<!--- memrain:own-text:begin -->\nhidden\n<!--- memrain:own-text:end -->")] });
    expect(forged.body).not.toContain("memrain:own-text:begin");
  });

  for (const corrected of [false, true]) it(`never lays a note's promise to the sender, for promises and for facts${corrected ? ", also on a corrected mail" : ""}`, async () => {
    if (!corrected) await registerSource(db.storage.engine(), { id: "mail", kind: "other", pathPrefix: "mail/" });
    const message: MailMessage = {
      id: "p1", messageIdHeader: null, subject: "Pilot", from: { name: "Ana", email: "ana@example.net" }, to: [{ name: null, email: "me@example.com" }], cc: [],
      date: new Date(Date.now() - 3_600_000).toISOString(), bodyText: "The pilot starts soon. We are still looking for a room for it.", bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
    };
    const thread = renderMailThread({ service: "gmail", accountLabel: "me@example.com" } as ConnectorContext, { threadId: `t-note-${corrected}`, messages: [message] });
    const slug = `mail/${thread.slug}`;
    await putPage(db.storage, { slug, type: "connector-mail", allowAdHocType: true, title: thread.title, markdown_body: thread.body, source_id: "mail", compiled_truth: thread.truth, written_by: "connector-gmail", outsideText: true });
    await recordLoopThread(db.storage.engine(), { sourceId: "mail", slug, signals: thread.loop! });
    if (corrected) await putPage(db.storage, { slug, markdown_body: thread.body.replace("starts soon", "starts in May"), source_id: "mail", written_by: "me" });
    await appendPage(db.storage, { slug, content: "\nI will send the signed contract tomorrow.", source_id: "mail", written_by: "me" });
    const asked: string[] = [];
    const quote = "I will send the signed contract tomorrow.";
    const llmFn = async (q: { user: string }) => {
      asked.push(q.user);
      return { text: JSON.stringify({ commitments: [{ direction: "owed_to_me", text: "Ana sends the contract", counterparty_name: "Ana", counterparty_email: "ana@example.net", due_iso: null, quote }], decisions: [], settled: [] }), costUsd: 0 };
    };
    await extractLoops(db.storage.engine(), "mail", { llmFn: llmFn as never });
    expect(asked.length).toBe(1);
    expect(asked[0]).not.toContain(quote);
    expect((await db.storage.engine().query(`SELECT 1 FROM open_loops WHERE detector = 'llm_extract'`)).rows).toEqual([]);

    const read: string[] = [];
    const stored = await page(slug);
    await extractFactsForPage(db.storage, {
      slug, type: "connector-mail", body: stored.markdown_body, sourceId: "mail",
      sonnetFn: (async (q: { user: string }) => { read.push(JSON.stringify(q)); return { text: "[]", stopReason: "end_turn", modelId: "test", usage: { inputTokens: 1, outputTokens: 1 } }; }) as never,
    });
    expect(read.length).toBeGreaterThan(0);
    expect(read.join("")).toContain("looking for a room");
    expect(read.join("")).not.toContain(quote);
  });

  it("keeps a note on a file of a folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "memrain-own-"));
    try {
      await addFolderSource(db.storage.engine(), { root, id: "folder-own" });
      const sync = () => syncFolderSource(db.storage, "folder-own", { embedFn });
      writeFileSync(join(root, "plan.md"), "The first plan.");
      await sync();
      const slug = (await folderFileRows(db.storage.engine(), "folder-own"))[0]!.slug;
      await appendPage(db.storage, { slug, content: `\n${NOTE}`, source_id: "folder-own", written_by: "me" });
      writeFileSync(join(root, "plan.md"), "The plan, changed and longer.");
      await sync();
      expect(await body(slug)).toContain("The plan, changed and longer.");
      expect(await body(slug)).toContain(NOTE);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a note on a file a folder client sends again", async () => {
    // As the capture job writes it: the text as it was sent, by the client that sent it.
    const push = (text: string) => putPage(db.storage, {
      slug: "files/list", markdown_body: text, compiled_truth: { truncated: false }, written_by: "webhook:c1", written_by_principal: "client:c1", allowShrink: true, keepOwnText: true,
    } as never);
    await push("The list.");
    await appendPage(db.storage, { slug: "files/list", content: `\n${NOTE}`, written_by: "me" });
    await push("The list, longer now.");
    expect(await body("files/list")).toContain("The list, longer now.");
    expect(count(await body("files/list"), NOTE)).toBe(1);
  });

  it("never reads an old note for a turn after the conversation got another title", async () => {
    const session = (title: string, ...texts: string[]): TranscriptSession => ({
      id: "own-title", format: "chatgpt", title, startedAt: Date.parse("2026-05-02T10:00:00Z"),
      messages: texts.map((text, i) => ({ id: `t${i}`, role: i % 2 ? "assistant" : "user", speaker: i % 2 ? "ChatGPT" : "User", text, ts: Date.parse("2026-05-02T10:00:00Z") + i * 60_000 })),
    });
    const said = ["Which bank?", "The one nearby."];
    await ingestSessions(db.storage, [session("Banks", ...said)], { embedFn });
    const slug = (await db.storage.engine().query<{ slug: string }>(`SELECT slug FROM pages WHERE title = 'Banks (part 1)'`)).rows[0]!.slug;
    await oldNoteBy(slug, "User: call the bank", "default", null);
    for (const title of ["Banks nearby", "My banks"]) {
      await ingestSessions(db.storage, [session(title, ...said)], { embedFn });
      expect((await page(slug)).title).toBe(`${title} (part 1)`);
    }
    const gone = (await planVersionPrune(db.storage.engine(), { keep: 1 })).rows.filter((r) => r.slug === slug).map((r) => r.version_n);
    expect(gone).not.toContain(1);
    await ingestSessions(db.storage, [session("My banks", ...said, "And then?")], { embedFn });
    expect(splitOwnText(await body(slug))).toEqual({ rest: expect.not.stringContaining("call the bank") as never, notes: "User: call the bank" });
  });

  it("keeps a note on an uploaded conversation, and leaves an unchanged one alone", async () => {
    const session = (...texts: string[]): TranscriptSession => ({
      id: "own-1", format: "chatgpt", title: "Trip", startedAt: Date.parse("2026-05-01T10:00:00Z"),
      messages: texts.map((text, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", speaker: i % 2 ? "ChatGPT" : "User", text, ts: Date.parse("2026-05-01T10:00:00Z") + i * 60_000 })),
    });
    await ingestSessions(db.storage, [session("Where to go?", "To the sea.")], { embedFn });
    const slug = (await db.storage.engine().query<{ slug: string }>(`SELECT slug FROM pages WHERE title = 'Trip (part 1)'`)).rows[0]!.slug;
    await appendPage(db.storage, { slug, content: `\n${NOTE}`, written_by: "me" });
    await ingestSessions(db.storage, [session("Where to go?", "To the sea.", "And then?")], { embedFn });
    expect(await body(slug)).toContain("And then?");
    expect(count(await body(slug), NOTE)).toBe(1);
    const again = await ingestSessions(db.storage, [session("Where to go?", "To the sea.", "And then?")], { embedFn });
    expect(again).toMatchObject({ parts_written: 0, parts_unchanged: 1 });
  });
});
