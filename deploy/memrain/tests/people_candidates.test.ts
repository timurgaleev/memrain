/**
 * People from the owner's mail and chat: candidates, approval, private pages.
 *
 * Value: protects=only people named in the owner's own mail or chat are proposed (never from a member's mailbox),
 * nothing is written without the owner's approval, the paid step is off, capped and writes only into an owner-only
 * source no member can read; fails_when=a member's mail ranks or names candidates, an unapproved or rejected person
 * gets a page, the page lands in a shared source, or the model is called while off, without a private source, or
 * past the day cap.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { logSpend } from "../src/core/budget.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { handleAdminApprovals } from "../src/http/admin-approvals.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import {
  approvePeopleCandidates,
  decidePeopleCandidate,
  listPeopleCandidates,
  listPeopleDecisions,
  PEOPLE_SYNTH_ROLE,
  peopleSynthDailyCapUsd,
  peopleSynthEnabled,
  rejectPeopleCandidates,
  runPeopleSynthPhase,
} from "../src/core/synthesis/people.ts";

setDefaultTimeout(120000);

let storage: Storage;
let calls = 0;
const sonnet: SonnetFn = async () => {
  calls++;
  return { text: JSON.stringify({ markdown: "Dana Fox runs procurement at the supplier [[mail-o/t1]]." }), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 300, outputTokens: 80 } };
};
const ENV = { MEMRAIN_PEOPLE_SYNTH_SOURCE: "private-people" };

/** Sets the two settings the admin route reads from the process, and puts them back. */
async function withEnv(vars: { MEMRAIN_PEOPLE_SYNTH?: string; MEMRAIN_PEOPLE_SYNTH_SOURCE?: string }, run: () => Promise<void>): Promise<void> {
  const keys = ["MEMRAIN_PEOPLE_SYNTH", "MEMRAIN_PEOPLE_SYNTH_SOURCE"] as const;
  const before = keys.map((k) => process.env[k]);
  const set = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  keys.forEach((k) => set(k, vars[k]));
  try { await run(); } finally { keys.forEach((k, i) => set(k, before[i])); }
}

async function thread(source: string, slug: string, names: Array<[string, string]>): Promise<void> {
  await putPage(storage, { slug, type: "note", title: slug, markdown_body: `Thread with ${names.map((n) => n[1]).join(", ")} about the supplier order.`, source_id: source });
  for (const [target, surface] of names) {
    await storage.engine().query(`INSERT INTO wanted_links (source_id, from_slug, target_slug, surface) VALUES ($1, $2, $3, $4)`, [source, slug, target, surface]);
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(name, () => {
  let db: Awaited<ReturnType<typeof open>>;

  beforeEach(async () => {
    db = await open();
    storage = db.storage;
    calls = 0;
    const e = storage.engine();
    const who = { actor: "test", via: "cli" } as const;
    await registerSource(e, { id: "mail-o", kind: "mailbox", pathPrefix: "/mail-o" });
    await registerSource(e, { id: "mail-k", kind: "mailbox", pathPrefix: "/mail-k" });
    await registerSource(e, { id: "private-people", kind: "vault", pathPrefix: "/private-people" });
    await registerSource(e, { id: "shared", kind: "vault", pathPrefix: "/shared" });
    await setSourceOwnerOnly(e, "private-people", true);
    // Lite adds one member; a database moved over from a team brain can hold several.
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [["owner-p", "kim-p"]]);
    await setOwner(e, "owner-p");
    await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('mail-k', 'kim-p', 'mailbox')`);
    await thread("mail-o", "mail-o/t1", [["people/dana-fox", "Dana Fox"], ["people/solo", "Solo"]]);
    await thread("mail-o", "mail-o/t2", [["people/dana-fox", "Dana Fox"]]);
    for (let i = 0; i < 3; i++) await thread("mail-k", `mail-k/t${i}`, [["people/zed", "Zed"]]);
  });

  afterEach(async () => {
    await db.close();
  });

  it("the admin lists the owner's candidates only while the step is on, takes a yes or no, and refuses anyone else", async () => {
    const call = async (path: string, body?: unknown) => {
      const url = new URL(`http://brain/admin/api/review/${path}`);
      const r = await handleAdminApprovals(new Request(url.href, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), url, storage);
      return { status: r!.status, body: await r!.json() as Record<string, unknown> };
    };
    await withEnv({}, async () => {
      expect((await call("people")).body).toEqual({ enabled: false, blocked: null, people: [], next_cursor: null });
    });
    await withEnv({ MEMRAIN_PEOPLE_SYNTH: "1", ...ENV }, async () => {
      expect((await call("people")).body).toEqual({ enabled: true, blocked: null, people: [{ slug: "people/dana-fox", name: "Dana Fox", mentions: 2 }], next_cursor: null });
      // Zed is named only in a member's mailbox: never offered, never approved.
      expect((await call("people/decide", { slug: "people/zed", decision: "approve" })).status).toBe(404);
      expect((await call("people/decide", { slug: "companies/x", decision: "reject" })).status).toBe(400);
      expect((await call("people/decide", { slug: "people/dana-fox", decision: "maybe" })).status).toBe(400);
      expect(await listPeopleDecisions(storage.engine())).toEqual([]);
      expect((await call("people/decide", { slug: "people/dana-fox", decision: "approve" })).body).toEqual({ status: "approved", blocked: null });
      expect((await call("people")).body.people).toEqual([]);
    });
    expect((await call("links")).body).toEqual({ enabled: false, links: [] });
    expect((await call("links/9999999999999999/dismiss", {})).status).toBe(400);
    expect((await call("links/1/dismiss", {})).status).toBe(404);
    // The ids are 64-bit: one past the 32-bit range is a number like any other.
    for (const slug of ["people/ann", "companies/a", "companies/b"]) await putPage(storage, { slug, type: "note", title: slug, markdown_body: "Works.", source_id: "private-people" });
    await storage.engine().query(`INSERT INTO edge_contradiction_proposals (id, subject_slug, link_type, a_slug, b_slug, evidence_hash, verdict, model_id)
      VALUES (3000000000, 'people/ann', 'works_at', 'companies/a', 'companies/b', 'h', 'conflict', 'm')`);
    expect(await call("links/3000000000/dismiss", {})).toEqual({ status: 200, body: { status: "dismissed" } });
  });

  it("the admin's list pages, searches and polls over one count, and an old list cannot turn a decision around", async () => {
    const call = async (path: string, body?: unknown) => {
      const url = new URL(`http://brain/admin/api/review/${path}`);
      const r = await handleAdminApprovals(new Request(url.href, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), url, storage);
      return { status: r!.status, body: await r!.json() as Record<string, unknown> };
    };
    // 230 people: the first ten named in three threads, the rest in two.
    const e = storage.engine();
    for (let t = 1; t <= 3; t++) {
      await putPage(storage, { slug: `mail-o/many${t}`, type: "note", title: "many", markdown_body: "A long thread.", source_id: "mail-o" });
      await e.query(`INSERT INTO wanted_links (source_id, from_slug, target_slug, surface)
        SELECT 'mail-o', $1, 'people/guest-' || lpad(n::text, 3, '0'), 'Guest ' || n FROM generate_series(1, $2::int) n`, [`mail-o/many${t}`, t === 3 ? 10 : 230]);
    }
    let counts = 0;
    const query = e.query.bind(e);
    e.query = ((sql: string, params?: unknown[]) => { if (sql.includes("GROUP BY w.target_slug HAVING") && sql.includes("ORDER BY")) counts++; return query(sql, params); }) as typeof e.query;
    try {
      await withEnv({ MEMRAIN_PEOPLE_SYNTH: "1", ...ENV }, async () => {
        type Row = { slug: string; mentions: number };
        const seen: Row[] = [];
        let cursor: unknown = null;
        do {
          const { body } = await call(`people?limit=100${cursor === null ? "" : `&cursor=${String(cursor)}`}`);
          seen.push(...body.people as Row[]);
          cursor = body.next_cursor;
        } while (typeof cursor === "string");
        expect(new Set(seen.map((p) => p.slug)).size).toBe(231);
        expect(seen.length).toBe(231);
        expect(seen.map((p) => p.mentions)).toEqual(seen.map((p) => p.mentions).sort((a, b) => b - a));
        expect((await call("people?q=guest%20217")).body.people).toEqual([{ slug: "people/guest-217", name: "Guest 217", mentions: 2 }]);
        expect(counts).toBe(1);
        expect((await call("people?limit=0")).status).toBe(400);

        // Two open lists: the second answer does not undo the first, and nobody outside the list is recorded.
        expect((await call("people/decide", { slug: "people/guest-001", decision: "reject" })).body).toEqual({ status: "rejected" });
        expect(await call("people/decide", { slug: "people/guest-001", decision: "approve" })).toEqual({ status: 409, body: { status: "already_decided" } });
        expect(await call("people/decide", { slug: "people/nobody", decision: "reject" })).toEqual({ status: 404, body: { status: "not_found" } });
        await putPage(storage, { slug: "people/guest-002", type: "person", title: "Guest 2", markdown_body: "Known.", source_id: "private-people" });
        expect(await call("people/decide", { slug: "people/guest-002", decision: "approve" })).toEqual({ status: 409, body: { status: "has_page" } });
        expect((await listPeopleDecisions(e)).map((d) => [d.slug, d.status])).toEqual([["people/guest-001", "rejected"]]);
        const left = (await call("people?limit=500")).body.people as Row[];
        expect(left.some((p) => ["people/guest-001", "people/guest-002"].includes(p.slug))).toBe(false);
        expect(counts).toBe(1);

        await logSpend(e, { operation: "people", costUsd: 0.2, role: PEOPLE_SYNTH_ROLE, outcome: "ok" });
        expect((await call("people")).body.blocked).toBe("daily_limit");
      });
      await withEnv({ MEMRAIN_PEOPLE_SYNTH: "1", MEMRAIN_PEOPLE_SYNTH_SOURCE: "shared" }, async () => {
        expect((await call("people/decide", { slug: "people/guest-003", decision: "approve" })).body).toEqual({ status: "approved", blocked: "no_source" });
      });
    } finally {
      e.query = query;
    }
  });

  it("a page of an older count is refused, not read from the new one", async () => {
    // Value: protects=nobody is skipped or shown twice when new mail moves people between two pages; fails_when=a cursor
    // is applied to another count than its own; why_new=the paging test above stays within one count; seam=none
    const e = storage.engine();
    for (const t of [1, 2]) await thread("mail-o", `mail-o/more${t}`, [["people/amy", "Amy"], ["people/ben", "Ben"], ["people/cal", "Cal"]]);
    const call = async (query: string) => {
      const url = new URL(`http://brain/admin/api/review/people?${query}`);
      return await (await handleAdminApprovals(new Request(url.href), url, storage))!.json() as { people: Array<{ slug: string }>; next_cursor: string | null; expired?: boolean };
    };
    try {
      await withEnv({ MEMRAIN_PEOPLE_SYNTH: "1", ...ENV }, async () => {
        const first = await call("limit=2");
        expect(first.people.map((p) => p.slug)).toEqual(["people/amy", "people/ben"]);
        // A decision does not make a new count.
        await decidePeopleCandidate(e, "people/amy", "rejected");
        expect((await call(`limit=1&cursor=${first.next_cursor}`)).people.map((p) => p.slug)).toEqual(["people/cal"]);
        // New mail names Dana Fox, who was below the first page, and the minute of the old count is over.
        await thread("mail-o", "mail-o/new", [["people/dana-fox", "Dana Fox"]]);
        setSystemTime(new Date(Date.now() + 61_000));
        expect(await call(`limit=2&cursor=${first.next_cursor}`)).toMatchObject({ people: [], next_cursor: null, expired: true });
        const again = await call("limit=2");
        expect(again.people.map((p) => p.slug)).toEqual(["people/dana-fox", "people/ben"]);
        expect(again.expired).toBeUndefined();
        expect((await call(`limit=2&cursor=${again.next_cursor}`)).people.map((p) => p.slug)).toEqual(["people/cal"]);
        expect((await call("cursor=nope")).expired).toBe(true);
      });
    } finally {
      setSystemTime();
    }
  });

  describe("people candidates", () => {
    it("lists people named twice or more in the owner's own mail, never a member's", async () => {
      expect(await listPeopleCandidates(storage.engine())).toEqual([{ slug: "people/dana-fox", name: "Dana Fox", mentions: 2 }]);
    });

    it("approves only current candidates, and a rejection is never proposed again", async () => {
      expect(await approvePeopleCandidates(storage.engine(), ["people/zed", "people/solo", "people/dana-fox"])).toEqual(["people/dana-fox"]);
      expect(await listPeopleCandidates(storage.engine())).toEqual([]);
      expect(await rejectPeopleCandidates(storage.engine(), ["people/dana-fox"])).toEqual(["people/dana-fox"]);
      expect(await listPeopleCandidates(storage.engine())).toEqual([]);
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "rejected", attempts: 0 }]);
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r.approved).toBe(0);
      expect(calls).toBe(0);
    });
  });

  describe("people synthesis", () => {
    it("is off and capped by default", () => {
      expect(peopleSynthEnabled({})).toBe(false);
      expect(peopleSynthDailyCapUsd({})).toBe(0.2);
    });

    it("refuses without an owner-only target source", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      for (const env of [{}, { MEMRAIN_PEOPLE_SYNTH_SOURCE: "shared" }]) {
        const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env });
        expect(r.reason).toContain("owner-only");
      }
      expect(calls).toBe(0);
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
    });

    it("offers only live owner-only sources, and writes nothing into an archived one", async () => {
      const e = storage.engine();
      await registerSource(e, { id: "old-people", kind: "vault", pathPrefix: "/old-people" });
      await e.query(`UPDATE sources SET owner_only = true, archived = true WHERE id = 'old-people'`);
      const url = new URL("http://brain/admin/api/review/people/sources");
      expect(await (await handleAdminApprovals(new Request(url.href), url, storage))!.json()).toEqual({ sources: ["private-people"], problem: null });
      // Asked about the stored one, it says what is wrong with it.
      const now = new URL(`${url.href}?now=old-people`);
      expect(await (await handleAdminApprovals(new Request(now.href), now, storage))!.json())
        .toEqual({ sources: ["private-people"], problem: 'the source "old-people" is archived: choose another one' });
      await approvePeopleCandidates(e, ["people/dana-fox"]);
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: { MEMRAIN_PEOPLE_SYNTH_SOURCE: "old-people" } });
      expect(r.reason).toContain("owner-only");
      expect(calls).toBe(0);
    });

    it("writes an approved person's page into the owner-only source, closed to a member", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r).toMatchObject({ approved: 1, written: 1, errors: [] });
      const row = (await storage.engine().query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = 'people/dana-fox'`)).rows[0];
      expect(row?.source_id).toBe("private-people");
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "written", attempts: 1 }]);
      const kim: AuthInfo = { token: "tok-kim", clientId: "c-kim", scopes: ["read"], isPublic: false, memberId: "kim-p", sourceId: "shared", allowedSources: ["shared", "private-people", "mail-o"] };
      const read = JSON.stringify(await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/dana-fox" } }, { authInfo: kim }));
      expect(read).not.toContain("procurement");
      const own: AuthInfo = { ...kim, token: "tok-own", clientId: "c-own", memberId: "owner-p" };
      expect(JSON.stringify(await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/dana-fox" } }, { authInfo: own }))).toContain("procurement");
      // Nothing more to do on the next run.
      expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).approved).toBe(0);
      expect(calls).toBe(1);
    });

    it("an approved person without usable evidence leaves the run after three tries instead of holding a slot", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      await storage.engine().query(`DELETE FROM wanted_links WHERE target_slug = 'people/dana-fox'`);
      for (let i = 0; i < 3; i++) expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).skippedNoEvidence).toBe(1);
      expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).approved).toBe(0);
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "approved", attempts: 3 }]);
      expect(calls).toBe(0);
    });

    it("writes nothing when the owner withdraws the approval during the model call, and it stays rejected", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const rejecting: SonnetFn = async (input) => {
        await rejectPeopleCandidates(storage.engine(), ["people/dana-fox"]);
        return sonnet(input);
      };
      const r = await runPeopleSynthPhase(storage, { sonnetFn: rejecting, env: ENV });
      expect(r.written).toBe(0);
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
      expect((await listPeopleDecisions(storage.engine()))[0]?.status).toBe("rejected");
    });

    it("writes nothing when the target source stops being owner-only during the model call", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const sharing: SonnetFn = async (input) => {
        await setSourceOwnerOnly(storage.engine(), "private-people", false);
        return sonnet(input);
      };
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sharing, env: ENV });
      expect(r.written).toBe(0);
      expect(r.errors.join(" ")).toContain("no longer owner-only");
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
      expect((await listPeopleDecisions(storage.engine()))[0]?.status).toBe("approved");
    });

    it("fences the mail text as data and keeps the instructions in the system prompt", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      let seen = { system: "", user: "" };
      const capture: SonnetFn = async (input) => { seen = { system: input.system ?? "", user: input.user }; return sonnet(input); };
      await runPeopleSynthPhase(storage, { sonnetFn: capture, env: ENV });
      expect(seen.system).toContain("<data>");
      expect(seen.system).toContain("Return ONLY a JSON object");
      expect(seen.user).toContain("<data>");
      expect(seen.user).not.toContain("Return ONLY");
      expect(seen.user).toContain("supplier order");
    });

    it("makes no call once the day's spend reached its cap", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      await logSpend(storage.engine(), { operation: "people", costUsd: 0.2, role: PEOPLE_SYNTH_ROLE, outcome: "ok" });
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r.budgetExhausted).toBe(true);
      expect(calls).toBe(0);
    });
  });
});
