/**
 * What the promises extractor read and left out in the last seven days
 * (core/loops/counts.ts), for the owner in the admin. The other members are
 * ones a database moved over from Memrain Pro holds.
 * Value: protects=the owner seeing the numbers of their own accounts only; fails_when=another member's source counts, or a
 * page another member's account put into the owner's, an old row counts, or a value nobody's code wrote adds up;
 * why_new=new read; seam=none
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { promiseCounts } from "../src/core/loops/counts.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

setDefaultTimeout(120_000);

const HOST = "https://brain.example.test";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`promise counts (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  const scan = async (source: string, slug: string, daysAgo: number, dropped: unknown) => {
    await putPage(db.storage, { slug, title: "x", markdown_body: "x", source_id: source });
    await db.storage.engine().query(
      `INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome, dropped, scanned_at) VALUES ($1, $2, 'h', 'empty', $3::text::jsonb, now() - make_interval(days => $4))`,
      [source, slug, JSON.stringify(dropped), daysAgo]);
  };
  const connect = (id: string, source: string, member: string | null, principal = `p-${source}`) => db.storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, member_id) VALUES ($1, $2, 'test', $3, $3, $4)`, [id, source, principal, member]);
  const feed = (account: string, ...slugs: string[]) => db.storage.engine().query(
    `INSERT INTO connector_items (account_id, external_id, page_slug) SELECT $1::uuid, s, s FROM unnest($2::text[]) AS s`, [account, slugs]);
  beforeAll(async () => {
    db = await open();
    const e = db.storage.engine();
    for (const id of ["person-ora", "person-alice", "person-bob", "conn-owner", "conn-alice"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    for (const m of ["ora", "alice", "bob"]) await seedMember(e, m, { personalSource: `person-${m}` });
    await setOwner(e, "ora");
    await connect("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c", "conn-owner", null);
    await connect("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2d", "conn-alice", "alice");
    await scan("person-ora", "ora/a", 1, { misattributed: 2, language_unchecked: 1 });
    await scan("conn-owner", "conn/a", 2, { misattributed: 1 });
    await scan("conn-owner", "conn/b", 3, {});
    await scan("conn-owner", "conn/old", 8, { misattributed: 40 });
    await scan("conn-owner", "conn/odd", 1, { misattributed: "7", not_firm: -3, somebody: 9, invented: 1.5 });
    // Alice connected into the owner's own source: her pages are not the owner's, one both hold is.
    await connect("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2e", "default", "alice");
    await connect("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2f", "default", null, "p-owner");
    await feed("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2e", "mail/hers", "mail/both");
    await feed("6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2f", "mail/both", "mail/mine");
    await scan("default", "mail/hers", 1, { not_firm: 50 });
    for (const slug of ["mail/both", "mail/mine", "notes/no-account"]) await scan("default", slug, 1, { invented: 1 });
    await scan("person-alice", "alice/a", 1, { not_firm: 5 });
    await scan("conn-alice", "conn-alice/a", 1, { not_firm: 100 });
  });
  afterAll(async () => {
    await db.close();
  });
  const OWNER = { days: 7, read: 7, left_out: 7, reasons: [{ reason: "invented", count: 3 }, { reason: "misattributed", count: 3 }, { reason: "language_unchecked", count: 1 }] };

  it("counts the owner's own sources for the owner, over the admin route too", async () => {
    expect(await promiseCounts(db.storage.engine())).toEqual(OWNER as never);
    const r = new Request(`${HOST}/admin/api/promise-counts`, { headers: { origin: HOST } });
    const res = (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true }))!;
    expect(await res.json()).toEqual(OWNER);
    const shut = new Request(`${HOST}/admin/api/promise-counts`);
    expect((await handleAdminApi(shut, new URL(shut.url), { storage: db.storage, requireAdmin: () => false }))!.status).toBe(401);
  });
});
