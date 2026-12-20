/**
 * The morning digest on the brain's clock: the time and the zone come from
 * settings read on every scheduler tick, and the delivery record keeps it to
 * one digest per chat and local day whatever the schedule does.
 * Value: protects=the owner getting the digest at the time and in the zone set in the admin, once a local day, across
 * DST and a changed time; fails_when=a changed time or zone needs a restart, a time change resends the day's digest,
 * or a DST morning fires twice or not at all; why_new=per-target schedules and two live settings; seam=none
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { markConnected, saveBotToken, setBotSwitches } from "../src/core/telegram/store.ts";
import { setDaemonEnabled } from "../src/core/daemons/controls.ts";
import { enqueueDueDaemons } from "../src/core/daemons/scheduler.ts";
import { digestTimeZone, setDigestWanted } from "../src/core/digest/daemon.ts";
import { registerDigestDaemon, runDigestJob, SendPacer } from "../src/core/digest/job.ts";
import { DeferJobError } from "../src/core/jobs/types.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { settingDef } from "../src/core/settings-registry.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const TOKEN = "123456789:AAH-telegram-test-token_abcdefghijklmnop";
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), MEMRAIN_DIGEST: "1" };
const NY = "America/New_York";
const BERLIN = "Europe/Berlin";
const SETTINGS = ["MEMRAIN_DIGEST", "MEMRAIN_DIGEST_TIME", "MEMRAIN_DIGEST_TIMEZONE", "MEMRAIN_TIMEZONE"] as const;
const noSleep = async () => {};

function fakeTelegram() {
  const calls: Array<Record<string, unknown>> = [];
  const fetch: FetchFn = async (_url, init) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 + calls.length } }), { status: 200 });
  };
  return { fetch, sent: () => calls };
}

describe("digest schedule settings", () => {
  it("validates the time and zone, and both apply without a restart", () => {
    expect(validateConfigValue("MEMRAIN_DIGEST_TIME", "06:45")).toEqual({ ok: true, value: "06:45" });
    for (const bad of ["24:00", "7:00", "07:60", "seven"]) expect(validateConfigValue("MEMRAIN_DIGEST_TIME", bad).ok).toBe(false);
    expect(validateConfigValue("MEMRAIN_DIGEST_TIMEZONE", NY)).toEqual({ ok: true, value: NY });
    expect(validateConfigValue("MEMRAIN_DIGEST_TIMEZONE", "Mars/Olympus").ok).toBe(false);
    for (const key of ["MEMRAIN_DIGEST", "MEMRAIN_DIGEST_TIME", "MEMRAIN_DIGEST_TIMEZONE"]) expect(settingDef(key)?.apply).toBe("live");
  });

  it("the brain's zone: its own setting, else MEMRAIN_TIMEZONE, else Berlin", () => {
    expect(digestTimeZone({ MEMRAIN_DIGEST_TIMEZONE: NY, MEMRAIN_TIMEZONE: "Asia/Tokyo" })).toBe(NY);
    expect(digestTimeZone({ MEMRAIN_TIMEZONE: "Asia/Tokyo" })).toBe("Asia/Tokyo");
    expect(digestTimeZone({ MEMRAIN_DIGEST_TIMEZONE: "nowhere" })).toBe(BERLIN);
    expect(digestTimeZone({})).toBe(BERLIN);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`digest schedule (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  const saved = new Map(SETTINGS.map((k) => [k, process.env[k]]));
  const env = { ...ENV, MEMRAIN_DAEMONS: "1" };
  /** The scheduler reads the targets with process.env, as serve does. */
  const tick = async (at: string) => Object.fromEntries((await enqueueDueDaemons(e, new Date(at), { env, log: () => {} }))
    .filter((r) => r.daemon === "digest").map((r) => [r.sourceId, `${r.outcome}${r.window ? ` ${r.window}` : ""}`]));
  const run = (window: string, tg = fakeTelegram()) =>
    runDigestJob(e, { daemon: "digest", sourceId: "operator", window }, { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: new SendPacer(0, () => 0, noSleep), retryDelaysMs: [1] });

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: "person-ora", kind: "vault", pathPrefix: "/person-ora" });
    await addMember(e, "ora", { personalSource: "person-ora" }, OPS);
    await setOwner(e, "ora");
    await saveBotToken(e, TOKEN, "brain_bot", ENV);
    await markConnected(e, "a".repeat(64), "b".repeat(64));
    await setBotSwitches(e, { enabled: true });
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (11, 'approved', '@c11', 'l11', NULL, now())`);
    await setDigestWanted(e, null, true);
    registerDigestDaemon(e, { env: ENV, fetch: fakeTelegram().fetch, sleep: noSleep });
    await setDaemonEnabled(e, { daemon: "digest", by: "test", enabled: true });
    process.env.MEMRAIN_DIGEST = "1";
    process.env.MEMRAIN_DIGEST_TIMEZONE = BERLIN;
    delete process.env.MEMRAIN_DIGEST_TIME;
    delete process.env.MEMRAIN_TIMEZONE;
  });
  afterEach(() => {
    delete process.env.MEMRAIN_DIGEST_TIME;
    process.env.MEMRAIN_DIGEST_TIMEZONE = BERLIN;
  });
  afterAll(async () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await db.close();
  });

  it("at 07:00 in the digest zone, and a zone set in the admin applies at the next tick", async () => {
    expect(await tick("2026-12-13T06:30:00Z")).toEqual({ operator: `queued 2026-12-13T07:00@${BERLIN}` });
    process.env.MEMRAIN_DIGEST_TIMEZONE = NY;
    // 07:30 Berlin is 01:30 New York: yesterday's New York morning is too old to catch up.
    expect(await tick("2026-12-13T06:31:00Z")).toEqual({ operator: `window_too_old 2026-12-12T07:00@${NY}` });
    // 07:05 New York.
    expect(await tick("2026-12-13T12:05:00Z")).toEqual({ operator: `queued 2026-12-13T07:00@${NY}` });
    expect(await tick("2026-12-13T12:06:00Z")).toEqual({ operator: `already_queued 2026-12-13T07:00@${NY}` });
  });

  it("once per local morning across New York's DST changes", async () => {
    process.env.MEMRAIN_DIGEST_TIMEZONE = NY;
    // Spring forward (2027-03-14): 07:00 EDT is 11:00Z; the old 12:00Z finds the same window.
    expect((await tick("2027-03-14T11:01:00Z")).operator).toBe(`queued 2027-03-14T07:00@${NY}`);
    expect((await tick("2027-03-14T12:01:00Z")).operator).toBe(`already_queued 2027-03-14T07:00@${NY}`);
    // Fall back (2026-11-01): 06:01 EST is not yet the morning; 07:00 EST is 12:00Z.
    expect((await tick("2026-11-01T11:01:00Z")).operator).toBe(`window_too_old 2026-10-31T07:00@${NY}`);
    expect((await tick("2026-11-01T12:01:00Z")).operator).toBe(`queued 2026-11-01T07:00@${NY}`);
  });

  it("a time set in the admin applies at the next tick, and never sends the local day twice", async () => {
    process.env.MEMRAIN_DIGEST_TIMEZONE = NY;
    const tg = fakeTelegram();
    expect(await run(`2026-12-15T07:00@${NY}`, tg)).toMatchObject({ day: "2026-12-15", chats: { "11": "sent" } });
    // Moved to 22:00 the same evening in New York (03:05Z the next day; already 12-16 in Berlin).
    process.env.MEMRAIN_DIGEST_TIME = "22:00";
    expect((await tick("2026-12-16T03:05:00Z")).operator).toBe(`queued 2026-12-15T22:00@${NY}`);
    expect(await run(`2026-12-15T22:00@${NY}`, tg)).toMatchObject({ day: "2026-12-15", chats: { "11": "already" } });
    expect(tg.sent()).toHaveLength(1);
  });

  it("a second run of the same local day waits while the first may still be sending, then sends what is missing", async () => {
    // The 07:00 run's call is in flight (its row `sending` just now) when a run for a new time starts.
    await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state) VALUES ('operator', '2026-12-16'::date, 11, 'sending')`);
    const tg = fakeTelegram();
    // Back to the queue, not done: the first call may have failed before it reached Telegram.
    await expect(run(`2026-12-16T07:05@${BERLIN}`, tg)).rejects.toBeInstanceOf(DeferJobError);
    expect(tg.sent()).toHaveLength(0);
    // A minute on, the row is not in flight any more: sent once (the crash rule allows one more call), then never again.
    await e.query(`UPDATE digest_deliveries SET updated_at = now() - interval '2 minutes' WHERE recipient = 'operator' AND day = '2026-12-16'`);
    expect(await run(`2026-12-16T07:05@${BERLIN}`, tg)).toMatchObject({ chats: { "11": "sent" } });
    expect(await run(`2026-12-16T07:05@${BERLIN}`, tg)).toMatchObject({ chats: { "11": "already" } });
    expect(tg.sent()).toHaveLength(1);
  });

  it("catch-up after downtime queues the missed morning once and sends it once", async () => {
    process.env.MEMRAIN_DIGEST_TIME = "06:15";
    // Down from 05:00 to 09:40 Berlin.
    expect((await tick("2026-12-17T08:40:00Z")).operator).toBe(`queued 2026-12-17T06:15@${BERLIN}`);
    expect((await tick("2026-12-17T08:41:00Z")).operator).toBe(`already_queued 2026-12-17T06:15@${BERLIN}`);
    const tg = fakeTelegram();
    expect(await run(`2026-12-17T06:15@${BERLIN}`, tg)).toMatchObject({ chats: { "11": "sent" } });
    expect(await run(`2026-12-17T06:15@${BERLIN}`, tg)).toMatchObject({ chats: { "11": "already" } });
    expect(tg.sent()).toHaveLength(1);
  });
});
