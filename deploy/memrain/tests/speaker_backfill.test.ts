/**
 * `memrain speaker backfill`: stored mail threads and transcript parts that
 * prove the owner's speaker get speaker_owner, through preview and an apply
 * pinned to the preview's hash. The apply writes one page version per page
 * under the importer's own writer and leaves the body, content_hash and
 * updated_at alone, so no extraction watermark moves and readSpeakerOwner
 * honors the marker exactly as on a freshly imported page.
 *
 * Value: protects=the backfill of owner attribution onto pages stored before
 * the importers stamped it; fails_when=an apply lands after the page changed,
 * a page loses its history or re-opens for paid extraction, an unprovable page
 * (two own-address messages, Outlook, a Claude Code session, a non-importer
 * writer) is stamped, or the stamped marker is not honored; why_new=the
 * importer stamp (speaker_owner_stamp.test.ts) covers only new writes;
 * seam=none.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { MailMessage } from "../src/core/connectors/model.ts";
import { CONNECTOR_PAGE_TYPES, renderMailThread } from "../src/core/connectors/render.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { readSpeakerOwner } from "../src/core/speaker-owner.ts";
import { applySpeakerBackfill, previewSpeakerBackfill } from "../src/core/speaker-backfill.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(120_000);

const ACCOUNT = "ora@example.org";
const ACCOUNT_ID = "aaaaaaaa-0000-4000-8000-00000000a001";
const OUTLOOK_ID = "aaaaaaaa-0000-4000-8000-00000000a002";

const mail = (owner: boolean, i: number): MailMessage => ({
  id: `m${i}`, messageIdHeader: `<a${i}@example.net>`, subject: "Plan",
  from: owner ? { name: "Ora Lee", email: ACCOUNT } : { name: "Bob Stone", email: "bob@example.net" },
  to: [{ name: null, email: owner ? "bob@example.net" : ACCOUNT }], cc: [], date: `2026-10-03T09:0${i}:00.000Z`,
  bodyText: `Note ${i} about the launch.`, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
});

/** A thread as the connector stored it before the marker existed: no message says sent or not. */
async function storedThread(storage: Storage, threadId: string, owners: boolean[], opts: { service?: "gmail" | "outlook_mail"; writer?: string } = {}) {
  const service = opts.service ?? "gmail";
  const page = renderMailThread({ service, accountLabel: ACCOUNT }, { threadId, messages: owners.map(mail), labels: ["SENT", "INBOX"] });
  expect(page.truth["speaker_owner"]).toBeUndefined();
  await putPage(storage, { slug: page.slug, type: CONNECTOR_PAGE_TYPES.mail, allowAdHocType: true, markdown_body: page.body,
    compiled_truth: page.truth, written_by: opts.writer ?? `connector-${service === "gmail" ? "google" : "microsoft"}`, source_id: "mail" });
  await storage.engine().query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, $2, $3)`,
    [service === "gmail" ? ACCOUNT_ID : OUTLOOK_ID, threadId, page.slug]);
  return page.slug;
}

async function transcriptPart(storage: Storage, slug: string, format: string, body: string, writer = "transcripts-ingest") {
  await putPage(storage, { slug, type: "conversation", allowAdHocType: true, markdown_body: body,
    compiled_truth: { conversation_id: "c1", format, part: 1 }, written_by: writer });
}

async function seed(storage: Storage) {
  const e = storage.engine();
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
  await e.query(`INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label)
                 VALUES ($1, 'mail', 'google', '{gmail}', 'p1', $2), ($3, 'mail', 'microsoft', '{outlook_mail}', 'p2', $2)`,
  [ACCOUNT_ID, ACCOUNT, OUTLOOK_ID]);
  const one = await storedThread(storage, "thr-one", [false, true, false]);
  const two = await storedThread(storage, "thr-two", [true, false, true]);
  const outlook = await storedThread(storage, "thr-out", [false, true], { service: "outlook_mail" });
  const forged = await storedThread(storage, "thr-cli", [false, true], { writer: "cli" });
  await transcriptPart(storage, "transcripts/chatgpt/c1-p1", "chatgpt", "[09:00] User: I moved the launch to May.\n  It slipped.\n\n[09:01] ChatGPT: Noted.\n\n[09:02] User: And I own the budget.\n");
  await transcriptPart(storage, "transcripts/claude-code/s1-p1", "claude-code", "User: I prefer Postgres.\n\nClaude: Noted.\n");
  return { one, two, outlook, forged };
}

const versions = async (storage: Storage, slug: string) => (await storage.engine().query<{ version_n: number; written_by: string; change_reason: string | null }>(
  `SELECT version_n, written_by, change_reason FROM page_versions WHERE slug = $1 ORDER BY version_n`, [slug])).rows;
const row = async (storage: Storage, slug: string) => (await storage.engine().query<{ content_hash: string; updated_at: string; markdown_body: string; marker: unknown }>(
  `SELECT content_hash, updated_at::text AS updated_at, markdown_body, compiled_truth->'speaker_owner' AS marker FROM pages WHERE slug = $1`, [slug])).rows[0]!;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`speaker backfill (${name})`, () => {
  it("previews what each page proves, refuses a changed preview, and stamps without touching the body or extraction", async () => {
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      const { one, two, outlook, forged } = await seed(storage);
      const p = await previewSpeakerBackfill(e);
      expect(p.items.map((i) => [i.slug, i.marker])).toEqual([
        [one, { label: `Ora Lee <${ACCOUNT}>`, basis: "gmail_sent", turns: 1 }],
        ["transcripts/chatgpt/c1-p1", { label: "User", basis: "export_user", turns: 2 }],
      ]);
      expect(p.groups).toEqual([
        { source_id: "default", kind: "transcript", eligible: 1, skipped: { session_unproven: 1 } },
        { source_id: "mail", kind: "mail", eligible: 1, skipped: { sent_unproven: 1, outlook_no_sent_evidence: 1, untrusted_writer: 1 } },
      ]);
      expect(p.plan_hash).toMatch(/^[0-9a-f]{64}$/);
      expect((await previewSpeakerBackfill(e)).plan_hash).toBe(p.plan_hash);

      // A page that changes after the preview refuses the whole apply; nothing is written.
      const before = { versions: await versions(storage, one), row: await row(storage, one) };
      const truth = (await e.query<{ t: Record<string, unknown> }>(`SELECT compiled_truth AS t FROM pages WHERE slug = $1`, ["transcripts/chatgpt/c1-p1"])).rows[0]!.t;
      await putPage(storage, { slug: "transcripts/chatgpt/c1-p1", compiled_truth: { ...truth, title: "Launch" }, written_by: "transcripts-ingest" });
      await expect(applySpeakerBackfill(e, p.plan_hash)).rejects.toMatchObject({ code: "preview_changed" });
      expect({ versions: await versions(storage, one), row: await row(storage, one) }).toEqual(before);
      await expect(applySpeakerBackfill(e, "nothex")).rejects.toMatchObject({ code: "expect_required" });

      // Watermarks the extraction phases read: they must still match after the stamp.
      await e.query(`INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome) VALUES ('mail', $1, $2, 'v1', 'zero_yield')`,
        [one, before.row.content_hash]);
      const fresh = await previewSpeakerBackfill(e);
      const r = await applySpeakerBackfill(e, fresh.plan_hash);
      expect(r.applied).toBe(2);
      const after = await row(storage, one);
      expect(after).toEqual({ ...before.row, marker: { label: `Ora Lee <${ACCOUNT}>`, basis: "gmail_sent", turns: 1 } });
      expect(await versions(storage, one)).toEqual([...before.versions,
        { version_n: before.versions.length + 1, written_by: "connector-google", change_reason: "speaker_owner backfill" }]);
      expect((await e.query(`SELECT 1 FROM facts_backfill_scans WHERE slug = $1 AND content_hash = $2`, [one, after.content_hash])).rows).toHaveLength(1);
      expect(await readSpeakerOwner(e, { slug: one, source_id: "mail" })).toMatchObject({ status: "trusted" });
      expect(await readSpeakerOwner(e, { slug: "transcripts/chatgpt/c1-p1", source_id: "default" }))
        .toMatchObject({ status: "trusted", marker: { label: "User", basis: "export_user", turns: 2 } });
      for (const slug of [two, outlook, forged, "transcripts/claude-code/s1-p1"]) expect((await row(storage, slug)).marker).toBeNull();

      // Applied pages carry the marker now, so a new preview no longer lists them.
      const again = await previewSpeakerBackfill(e);
      expect(again.eligible).toBe(0);
      expect(again.groups.find((g) => g.kind === "mail")!.skipped).toEqual({ sent_unproven: 1, outlook_no_sent_evidence: 1, untrusted_writer: 1 });
    } finally {
      await db.close();
    }
  });
});
