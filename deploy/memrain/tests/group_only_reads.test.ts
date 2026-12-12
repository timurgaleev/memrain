/**
 * Mail, calendar, drive and chat sources (GROUP_ONLY_SOURCE_KINDS) and
 * meeting and transcript sources (UNSHARED_SOURCE_KINDS) are read only through
 * a grant that names them (collections included), never because they are
 * federated, and not because a group's collection holds them. An unscoped read by anyone but the owner
 * (the static public bearer, a key bound to no one, a member's unscoped key)
 * leaves them out, while the operator and the owner's own key keep reading
 * them as before. Notes stay readable.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { groupReads } from "./helpers/collections.ts";
import { addFact } from "../src/core/facts.ts";
import { recordConceptPageOrigins } from "../src/core/owner-only.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };
const SOURCES = [
  { id: "files", kind: "drive" },
  { id: "inbox", kind: "mailbox" },
  { id: "cal", kind: "calendar" },
  { id: "chats", kind: "chat" },
  { id: "meet", kind: "meeting" },
  { id: "calls", kind: "transcript" },
  { id: "notes", kind: "vault" },
] as const;

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`group-only source reads ${engine.name}`, () => {
  type Opts = Parameters<typeof dispatchTool>[2];
  const auth = (memberId?: string, extra: Partial<AuthInfo> = {}): AuthInfo =>
    ({ token: "t", clientId: memberId ?? "loose", scopes: ["read"], isPublic: false, ...(memberId ? { memberId } : {}), ...extra });
  const ALL = SOURCES.map((s) => s.id).sort();

  /** A brain holding one page per source; the sources whose page a caller opens by slug or finds by an unqualified search. */
  async function brain(team: boolean) {
    const db = await engine.open();
    const e = db.storage.engine();
    for (const s of SOURCES) {
      await registerSource(e, { id: s.id, kind: s.kind, pathPrefix: `${s.id}/` });
      await putPage(db.storage, { slug: `${s.id}/doc`, markdown_body: `Text marker-${s.id}-end here`, source_id: s.id });
    }
    if (team) {
      for (const m of ["ora", "mia", "gus"]) await seedMember(e, m, {}, OPS);
      await setOwner(e, "ora");
      await seedGroup(e, "finance");
      await seedGroupMember(e, "finance", "gus");
      await groupReads(e, "finance", ["files", "chats"]);
    }
    const call = async (name: string, args: Record<string, unknown>, opts: Opts) => {
      const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
      return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
    };
    const readable = async (opts: Opts) => {
      const out: string[] = [];
      for (const s of SOURCES) {
        const got = !(await call("page_get", { slug: `${s.id}/doc`, source_id: s.id }, opts)).isError;
        const unqualified = !(await call("page_get", { slug: `${s.id}/doc` }, opts)).isError;
        const hits = ((await call("search_exact", { phrase: `marker-${s.id}-end` }, opts)).body.hits ?? []) as Array<{ slug: string }>;
        const listed = ((await call("page_list", {}, opts)).body.pages ?? []) as Array<{ slug: string }>;
        if (got || unqualified || hits.length > 0 || listed.some((p) => p.slug === `${s.id}/doc`)) out.push(s.id);
      }
      return out.sort();
    };
    return { db, readable };
  }

  describe("one-person brain", () => {
    let b: Awaited<ReturnType<typeof brain>>;
    beforeAll(async () => { b = await brain(false); });
    afterAll(async () => { await b.db.close(); });

    it("the operator reads every source", async () => {
      expect(await b.readable({})).toEqual(ALL);
    });

    it("the public bearer and a key bound to no one read no mail, calendar, drive, chat, meeting or transcript", async () => {
      expect(await b.readable({ isPublic: true })).toEqual(["notes"]);
      expect(await b.readable({ authInfo: auth() })).toEqual(["notes"]);
    });

    it("a grant that names a drive or a meeting source reads it", async () => {
      expect(await b.readable({ authInfo: auth(undefined, { allowedSources: ["files", "notes"] }) })).toEqual(["files", "notes"]);
      expect(await b.readable({ authInfo: auth(undefined, { allowedSources: ["meet", "notes"] }) })).toEqual(["meet", "notes"]);
    });
  });

  describe("team brain", () => {
    let b: Awaited<ReturnType<typeof brain>>;
    beforeAll(async () => { b = await brain(true); });
    afterAll(async () => { await b.db.close(); });

    it("the operator and the owner's unscoped key read every source", async () => {
      expect(await b.readable({})).toEqual(ALL);
      expect(await b.readable({ authInfo: auth("ora") })).toEqual(ALL);
    });

    it("a member's key that names no source reads no drive, chat or call transcript, not even through a group's collection", async () => {
      expect(await b.readable({ authInfo: auth("mia") })).toEqual(["notes"]);
      // gus is in finance, whose collection holds files and chats: a key that names no source still does not open them.
      expect(await b.readable({ authInfo: auth("gus") })).toEqual(["notes"]);
    });

    it("a grant that names a mailbox reads it", async () => {
      expect(await b.readable({ authInfo: auth("mia", { allowedSources: ["inbox", "notes"] }) })).toEqual(["inbox", "notes"]);
    });

    it("the public bearer reads none of them", async () => {
      expect((await b.readable({ isPublic: true })).filter((s) => s !== "notes")).toEqual([]);
    });
  });
  // Value: protects=rows derived from a closed source and stored in an open one (a fact from a mail page, a concept
  // page built from a drive page) are hidden with their origin from the same callers, on a one-person brain too;
  // fails_when=a public bearer or an unshared member key reads them through the open source.
  describe("rows derived from a closed source", () => {
    async function derivedBrain(team: boolean) {
      const db = await engine.open();
      const e = db.storage.engine();
      for (const s of [{ id: "inbox", kind: "mailbox" }, { id: "files", kind: "drive" }, { id: "notes", kind: "vault" }] as const) {
        await registerSource(e, { id: s.id, kind: s.kind, pathPrefix: `${s.id}/` });
      }
      await putPage(db.storage, { slug: "inbox/thread", markdown_body: "Bob is moving to Lisbon", source_id: "inbox" });
      await putPage(db.storage, { slug: "files/plan", markdown_body: "Relocation plan", source_id: "files" });
      await putPage(db.storage, { slug: "people/bob", type: "person", markdown_body: "Bob", source_id: "notes" });
      await addFact(db.storage, { entity_slug: "people/bob", fact: "from mail", visibility: "world", source_id: "notes", source_slug: "inbox/thread" });
      await addFact(db.storage, { entity_slug: "people/bob", fact: "from notes", visibility: "world", source_id: "notes", source_slug: "people/bob" });
      const atom = await e.query<{ id: number }>(
        `INSERT INTO synth_atoms (atom_key, source_ref, source_kind, source_hash, title, body, atom_type, concepts, model_id)
         VALUES ('k1', 'files/plan', 'page', 'h', 'Relocation', 'Bob relocates', 'fact', '[]'::jsonb, 'm') RETURNING id`);
      await e.query(`INSERT INTO synth_concepts (concept_slug, title, narrative, tier, atom_count, model_id) VALUES ('relocation', 'Relocation', 'n', 'T3', 1, 'm')`);
      await e.query(`INSERT INTO synth_concept_atoms (concept_slug, atom_id) VALUES ('relocation', $1)`, [atom.rows[0]!.id]);
      await putPage(db.storage, { slug: "concepts/relocation", type: "concept", markdown_body: "Relocation conceptmarker", source_id: "notes" });
      await recordConceptPageOrigins(e, "relocation");
      if (team) {
        for (const m of ["ora", "mia", "gus"]) await seedMember(e, m, {}, OPS);
        await setOwner(e, "ora");
        await seedGroup(e, "finance");
        await seedGroupMember(e, "finance", "gus");
        await groupReads(e, "finance", ["files", "inbox"]);
      }
      const call = async (name: string, args: Record<string, unknown>, opts: Opts) => {
        const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
        return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
      };
      /** What of the derived rows a caller reads: the mail fact, the concept page. */
      const sees = async (opts: Opts) => {
        // By the slug a fact came from: the public ingress redacts fact text.
        const facts = ((await call("entity_facts", { entity_slug: "people/bob" }, opts)).body.facts ?? []) as Array<{ source_slug: string }>;
        const recall = ((await call("entity_recall", { slug: "people/bob" }, opts)).body.facts ?? []) as Array<{ source_slug: string }>;
        const page = !(await call("page_get", { slug: "concepts/relocation" }, opts)).isError;
        const hits = ((await call("search_exact", { phrase: "conceptmarker" }, opts)).body.hits ?? []) as unknown[];
        return {
          mailFact: [...facts, ...recall].some((f) => f.source_slug === "inbox/thread"),
          notesFact: facts.some((f) => f.source_slug === "people/bob"),
          concept: page || hits.length > 0,
        };
      };
      return { db, sees };
    }

    it("on a one-person brain the public bearer and a key bound to no one read neither; the operator reads both", async () => {
      const b = await derivedBrain(false);
      try {
        for (const opts of [{ isPublic: true }, { authInfo: auth() }] as Opts[]) {
          expect(await b.sees(opts)).toEqual({ mailFact: false, notesFact: true, concept: false });
        }
        expect(await b.sees({})).toEqual({ mailFact: true, notesFact: true, concept: true });
      } finally { await b.db.close(); }
    });

    it("on a team brain a member's key that names no source reads neither, even through a group's collection; the owner reads both", async () => {
      const b = await derivedBrain(true);
      try {
        expect(await b.sees({ authInfo: auth("mia") })).toEqual({ mailFact: false, notesFact: true, concept: false });
        expect(await b.sees({ authInfo: auth("ora") })).toEqual({ mailFact: true, notesFact: true, concept: true });
        expect(await b.sees({ authInfo: auth("gus") })).toEqual({ mailFact: false, notesFact: true, concept: false });
      } finally { await b.db.close(); }
    });
  });
});
