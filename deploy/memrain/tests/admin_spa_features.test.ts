/**
 * The admin Features page's registry and helpers (admin/src/lib/features.ts):
 * every card saves a real Settings key, a card's cost line matches the docs'
 * cost column and reads caps that exist, a paid switch waits for the daily
 * limit, locked and guard rows cannot be flipped, and the "needs first" list
 * names only what a loaded report shows missing. No DOM.
 */
import { describe, expect, it } from "bun:test";
import { parseHash } from "../admin/src/lib/route.ts";
import {
  FEATURE_GROUPS,
  advancedHref,
  featureById,
  featureHref,
  stopsWith,
  partsOf,
  switchedOn,
  capReader,
  chosen,
  dailyLimit,
  findZone,
  isHeld,
  isOn,
  missingNeeds,
  quietHours,
  quietLine,
  switchBlock,
  textValue,
  daysValue,
  validDays,
  validHours,
  usd,
  rerankCost,
  zoneChoices,
  zoneValue,
  type NeedsContext,
} from "../admin/src/lib/features.ts";
import type { SettingView } from "../admin/src/lib/settings.ts";
import { daemonView, digestLine, digestWhen, type ConnectorsReport, type DaemonsReport, type DigestBlocker, type DigestState } from "../admin/src/lib/automation.ts";
import { settingDef } from "../src/core/settings-registry.ts";

function s(over: Partial<SettingView>): SettingView {
  return {
    key: "MEMRAIN_RERANK", type: "flag", default: "off (=1 on)", domain: "search", class: "behaviour", scope: "global",
    apply: "restart", risk: "low", paid: false, label: "Reranking", doc: "", value: null, origin: "default", locked: false,
    dbValue: null, dbUpdatedAt: null, dbRevision: null, pendingRestart: false, ...over,
  };
}

const items = FEATURE_GROUPS.flatMap((g) => g.features.flatMap((f) => f.items.map((i) => ({ f, i }))));
const FEATURE_KEYS = items.map(({ i }) => i.key);

describe("features registry", () => {
  it("saves only keys the Settings page knows, each once", () => {
    for (const key of FEATURE_KEYS) expect(settingDef(key)?.key).toBe(key);
    expect(new Set(FEATURE_KEYS).size).toBe(FEATURE_KEYS.length);
  });

  it("has twenty-three cards and no team feature", () => {
    const cards = FEATURE_GROUPS.flatMap((g) => g.features);
    expect(cards.length).toBe(24);
    for (const key of FEATURE_KEYS) expect(key).not.toMatch(/MEMBER|GROUP|TEAM|INVITE|COLLECTION|TENANT|HOSTING/);
  });

  it("gives a price line exactly to the keys the docs mark as paid, built from caps that exist", () => {
    for (const { i } of items) {
      if (i.kind === "amount") continue;
      expect({ key: i.key, priced: Boolean(i.price) }).toEqual({ key: i.key, priced: settingDef(i.key)!.paid });
      const read: string[] = [];
      i.price?.((key, fallback) => { read.push(key); return usd(fallback); });
      for (const key of read) expect(settingDef(key)).not.toBeNull();
    }
  });

  it("shows a free-text row's stored value, never the docs' word for an empty default", () => {
    const names = (over: Partial<SettingView>) => textValue(s({ key: "MEMRAIN_OWNER_NAMES", type: "string", default: "empty", ...over }));
    expect([names({ value: null }), names({ value: "Mark" }), names({ dbValue: "Marky", value: "Mark" })]).toEqual(["", "Mark", "Marky"]);
    // Your names are on My settings, in one place.
    expect(FEATURE_KEYS).not.toContain("MEMRAIN_OWNER_NAMES");
  });

  // Value: protects=the "Keep on the list for (days)" row; fails_when=it shows the docs' wording instead of a number, or
  // a draft that is no day count from 1 to 365 can be saved.
  it("shows a day-count row's number and saves only a day count from 1 to 365", () => {
    const days = (over: Partial<SettingView>) => daysValue(s({ key: "MEMRAIN_LOOPS_FRESH_DAYS", type: "int", default: "`7`", ...over }));
    expect([days({ value: null }), days({ value: "14" }), days({ dbValue: "30", value: "14" }), days({ value: "abc" })]).toEqual(["7", "14", "30", "7"]);
    expect(["1", "7", "365"].every((v) => validDays(v))).toBe(true);
    expect(["0", "366", "-1", "1.5", "", "7d"].some((v) => validDays(v))).toBe(false);
    expect([validDays("3650", 3650), validDays("3651", 3650)]).toEqual([true, false]);
    expect(items.find(({ i }) => i.key === "MEMRAIN_LOOPS_FRESH_DAYS")?.i).toMatchObject({ kind: "days", name: "Keep on the list for (days)", help: expect.any(String) });
  });

  // Value: protects=a page one person reads about their own Memrain; fails_when=a text on it speaks of members, groups or
  // an organisation, or shows a setting's or a model's inner name; why_new=the texts are new; seam=none
  it("speaks to one reader, in whole texts without inner names", () => {
    for (const f of FEATURE_GROUPS.flatMap((g) => g.features)) {
      const texts = [f.name, f.purpose, ...f.what, f.example ?? "", f.reads, f.sees, f.cost, f.off, ...f.items.flatMap((i) => [i.name ?? "", i.help ?? ""])];
      for (const t of [f.name, f.purpose, ...f.what, f.reads, f.sees, f.cost, f.off]) expect(t.trim()).not.toBe("");
      expect({ id: f.id, hit: texts.join(" ").match(/\b(members?|groups?|organi[sz]ation|administrators?|colleagues?|the owner|everybody|Haiku|Sonnet|loops?|daemon|cron|MEMRAIN_\w+)\b/i)?.[0] ?? null })
        .toEqual({ id: f.id, hit: null });
    }
  });

  it("gives every feature its own address and names what stops with it", () => {
    for (const f of FEATURE_GROUPS.flatMap((g) => g.features)) {
      expect(parseHash(featureHref(f.id))).toEqual({ name: "features", param: f.id });
      expect(featureById(f.id)).toBe(f);
    }
    expect([featureById("advice"), featureById(null)]).toEqual([null, null]);
    const on = (key: string, value: string) => s({ key, value });
    const digest = featureById("digest")!;
    expect(stopsWith(digest, [on("MEMRAIN_DIGEST_ADVICE", "1")])).toEqual(["Today's priorities"]);
    expect(stopsWith(digest, [on("MEMRAIN_DIGEST_ADVICE", "0")])).toEqual([]);
  });

  it("links each row to the Settings page searched for its key", () => {
    expect(parseHash(advancedHref("MEMRAIN_RERANK"))).toEqual({ name: "settings", param: "q=MEMRAIN_RERANK" });
  });
});

describe("caps and the daily limit", () => {
  it("reads a cap from the setting, then its documented default, then the code default", () => {
    const caps = capReader([s({ key: "A", value: "0.5" }), s({ key: "B", value: null, default: "2.0" }), s({ key: "C", value: "x", default: "per daemon" })]);
    expect([caps("A", "1"), caps("B", "1"), caps("C", "1"), caps("D", "0.25")]).toEqual(["$0.50", "$2.00", "$1.00", "$0.25"]);
  });

  it("treats blank, malformed and negative limits as unset and 0 as set", () => {
    const at = (value: string | null) => dailyLimit([s({ key: "MEMRAIN_DAILY_BUDGET_USD", type: "string", value })]);
    expect([at(null), at(""), at("abc"), at("-1"), at("0"), at("1.00")]).toEqual([null, null, null, null, 0, 1]);
  });

  it("reads the limit that applies after the restart a saved change waits for", () => {
    const row = (over: Partial<SettingView>) => [s({ key: "MEMRAIN_DAILY_BUDGET_USD", type: "string", default: "off", ...over })];
    expect(dailyLimit(row({ value: null, dbValue: "1.00", pendingRestart: true }))).toBe(1);
    // Reset in Settings, waiting for the restart: no limit from then on, so paid switches stay blocked now.
    expect(dailyLimit(row({ value: "3", dbValue: null, pendingRestart: true }))).toBeNull();
    expect(dailyLimit(row({ value: "3", origin: "env", locked: true, lockReason: "environment", dbValue: null }))).toBe(3);
  });
});

describe("Search quality", () => {
  it("is where the saved links of the two features it took in lead", () => {
    expect([featureById("rerank")?.id, featureById("contextual")?.id, featureById("search-mode")?.name]).toEqual(["search-mode", "search-mode", "Search quality"]);
    expect(FEATURE_GROUPS.flatMap((g) => g.features).filter((f) => f.id === "search-mode")).toHaveLength(1);
  });
});

describe("what a card says about its value", () => {
  it("names the ranking model in use with its own price, and says when the price is unknown", () => {
    const at = (value: string | null, prices: { haiku: number | null; bedrock: number | null }) =>
      rerankCost({ settings: { provider: s({ key: "MEMRAIN_RERANK_PROVIDER", type: "string", default: "haiku", value }) }, cost_per_1000: prices });
    expect(at("bedrock", { haiku: 4, bedrock: 1 })).toContain("Amazon Rerank");
    expect(at("bedrock", { haiku: 4, bedrock: 1 })).toContain("$1");
    expect(at(null, { haiku: 4, bedrock: 1 })).toContain("Haiku (AI model)");
    expect(at("bedrock", { haiku: 4, bedrock: null })).not.toContain("$");
  });

  it("shows the time zone a digest really runs in: its own, the brain's, then the built-in one", () => {
    const own = (value: string | null) => s({ key: "MEMRAIN_DIGEST_TZ", type: "string", default: "MEMRAIN_TIMEZONE, else Europe/Berlin", value });
    const brain = s({ key: "MEMRAIN_TIMEZONE", type: "string", default: "Europe/Berlin", value: "Asia/Tokyo" });
    expect([zoneValue(own("Europe/Paris"), [brain]), zoneValue(own(null), [brain]), zoneValue(own(null), [])]).toEqual(["Europe/Paris", "Asia/Tokyo", "Europe/Berlin"]);
  });
});

describe("Time and quiet hours", () => {
  const zone = (value: string | null) => s({ key: "MEMRAIN_TIMEZONE", type: "string", default: "unset", value });
  const hours = (value: string | null, over: Partial<SettingView> = {}) => s({ key: "MEMRAIN_QUIET_HOURS", type: "string", default: "06:00-08:00", value, ...over });
  const at = (iso: string, z: string | null, h: string | null) => quietLine([zone(z), hours(h)], Date.parse(iso));

  it("says what time it is there and when quiet hours start next", () => {
    expect(at("2026-12-11T13:05:00Z", "Europe/Berlin", null)).toBe("It is 14:05 in Berlin. Quiet hours start tomorrow at 06:00.");
    expect(at("2026-12-11T00:00:00Z", "Asia/Kolkata", null)).toBe("It is 05:30 in Kolkata. Quiet hours start today at 06:00.");
    expect(at("2026-12-11T17:30:00Z", "Pacific/Pago_Pago", null)).toBe("It is 06:30 in Pago Pago. Quiet hours are on until 08:00.");
    expect(at("2026-12-11T03:00:00Z", "America/New_York", "22:00-06:00")).toBe("It is 22:00 in New York. Quiet hours are on until 06:00.");
    expect(at("2026-12-11T10:00:00Z", "Pacific/Kiritimati", "off")).toBe("It is 00:00 in Kiritimati. Nothing pauses; the nightly steps run between 06:00 and 08:00.");
    expect(at("2026-07-10T12:00:00Z", null, null)).toBe("It is 14:00 in Berlin (no time zone chosen). Quiet hours start tomorrow at 06:00.");
  });

  it("offers the default hours again after off, and refuses less than an hour", () => {
    expect(quietHours(hours("off"))).toEqual({ off: true, from: "06:00", to: "08:00" });
    expect(quietHours(hours(null, { dbValue: "22:00-06:00" }))).toEqual({ off: false, from: "22:00", to: "06:00" });
    expect(["22:00-06:00", "23:30-00:30"].map(validHours)).toEqual([true, true]);
    expect(["06:00-06:00", "06:00-06:30", ":-:", "off"].map(validHours)).toEqual([false, false, false, false]);
  });

  it("finds a zone by its city, however it is typed", () => {
    const zones = ["America/New_York", "America/Indiana/Knox", "America/Knox", "Europe/Berlin"];
    expect(["new york", "EUROPE/BERLIN", "america/new york", "Atlantis", ""].map((t) => findZone(t, zones))).toEqual(["America/New_York", "Europe/Berlin", "America/New_York", null, null]);
    // Two zones end in it: the list has to say which.
    expect(findZone("Knox", zones)).toBeNull();
    expect(findZone("Etc/GMT+5", zones)).toBe("Etc/GMT+5");
  });

  it("finds a renamed city by today's name, which browsers do not list", () => {
    const zones = zoneChoices("Europe/Berlin");
    expect(["kolkata", "kyiv", "kathmandu"].map((t) => findZone(t, zones))).toEqual(["Asia/Kolkata", "Europe/Kyiv", "Asia/Kathmandu"]);
  });

  it("the digest shows Berlin, not UTC, while neither zone is set", () => {
    expect(zoneValue(s({ key: "MEMRAIN_DIGEST_TIMEZONE", type: "string", default: "MEMRAIN_TIMEZONE, else Europe/Berlin", value: null }), [zone(null)])).toBe("Europe/Berlin");
  });
});

// Value: protects=the main switch over the overnight parts; fails_when=it shows off while parts run on a brain that
// never set it, forgets a choice, or starts more than Takeaways.
describe("the main switch over parts", () => {
  const overnight = featureById("overnight")!;
  const rows = (on: string[], main: string | null) => overnight.items.map((i) =>
    s({ key: i.key, default: i.key === "MEMRAIN_OVERNIGHT" ? "on (=0 off)" : "off", value: i.key === "MEMRAIN_OVERNIGHT" ? main : on.includes(i.key) ? "1" : null }));
  const at = (on: string[], main: string | null) => { const r = partsOf(overnight, rows(on, main)); return [r.on, r.stopped, r.start.map((i) => i.key)]; };
  const old = ["MEMRAIN_REFLECTIONS", "MEMRAIN_PATTERNS", "MEMRAIN_PROBE_CONTRADICTIONS"];
  it("shows what runs now, keeps each choice while off, and starts only Takeaways when nothing was chosen", () => {
    expect(at(old, null)).toEqual([true, false, old]);
    expect(at(old, "0")).toEqual([false, true, old]);
    expect(at([], null)).toEqual([false, false, ["MEMRAIN_REFLECTIONS"]]);
    expect(at([], "0")).toEqual([false, true, ["MEMRAIN_REFLECTIONS"]]);
    expect(at(["MEMRAIN_AUTO_THINK"], "0")).toEqual([false, true, ["MEMRAIN_AUTO_THINK"]]);
  });
});

describe("switching", () => {
  it("counts a saved change waiting for a restart, but not one the environment overrides", () => {
    expect(isOn(s({ dbValue: "1", pendingRestart: true }))).toBe(true);
    expect(isOn(s({ value: "1", dbValue: "0", pendingRestart: true }))).toBe(false);
    expect(isOn(s({ key: "MEMRAIN_CYCLE", default: "on (=0 off)", value: "0", dbValue: null, pendingRestart: true }))).toBe(true);
    expect(chosen(s({ type: "string", default: "conservative", value: "balanced", dbValue: "tokenmax" }))).toBe("tokenmax");
    expect(chosen(s({ type: "string", default: "conservative" }))).toBe("conservative");
    expect(isOn(s({ value: "0", dbValue: "1", locked: true, lockReason: "environment", origin: "env" }))).toBe(false);
  });

  it("keeps a paid switch off until a daily limit is set, and always lets it go off", () => {
    const paid = s({ paid: true, risk: "step_up" });
    expect(switchBlock(paid, "1", null)).toBe("limit");
    expect(switchBlock(paid, "1", 1)).toBeNull();
    expect(switchBlock(s({ paid: true, value: "1" }), "0", null)).toBeNull();
    expect(switchBlock(s({}), "1", null)).toBeNull();
  });

  it("treats search mode's conservative choice as free", () => {
    const mode = s({ key: "MEMRAIN_SEARCH_MODE", type: "string", paid: true, default: "conservative" });
    expect(switchBlock(mode, "conservative", null)).toBeNull();
    expect(switchBlock(mode, "balanced", null)).toBe("limit");
  });

  it("refuses a locked row and a guard that would loosen", () => {
    expect(switchBlock(s({ locked: true, lockReason: "environment" }), "1", 1)).toBe("locked");
    const guard = (value: string, allowed: string[]) => s({ key: "MEMRAIN_OAUTH_REQUIRE_LOGIN", risk: "guard", value, guardAllowed: allowed });
    expect(switchBlock(guard("1", ["1"]), "0", 1)).toBe("guard");
    expect(switchBlock(guard("0", ["0", "1"]), "1", 1)).toBeNull();
    expect(switchBlock(guard("1", []), "0", 1)).toBe("guard");
    expect(switchBlock(s({ class: "infra" }), "0", 1)).toBe("locked");
  });
});

describe("needs first", () => {
  const card = (id: string) => FEATURE_GROUPS.flatMap((g) => g.features).find((f) => f.id === id)!;
  const connectors = (accounts: Array<{ services: string[]; status?: string }>, kek: string | null = "k1") => ({
    enabled: kek !== null, reason: null, kek_id: kek, sources: [], clients: [],
    providers: [{ id: "google", services: ["gmail", "calendar"], service_kinds: { gmail: ["mailbox"], calendar: ["calendar"] } }],
    accounts: accounts.map((a) => ({ status: "active", member_id: null, ...a })),
  }) as unknown as ConnectorsReport;
  const daemons = (enabled: boolean) => ({ daemons: [{ name: "loops_reply_judge", enabled }] }) as unknown as DaemonsReport;
  const ctx = (over: Partial<NeedsContext>): NeedsContext => ({
    settings: [s({ key: "MEMRAIN_DAEMONS", value: "1" }), s({ key: "MEMRAIN_CONNECTORS_ENABLED", value: "1" })],
    connectors: null, daemons: null, ...over,
  });

  it("names nothing a report that did not load cannot tell", () => {
    expect(missingNeeds(card("replies"), ctx({}))).toEqual([]);
  });

  it("asks for a mailbox, not any account, before the Reply check", () => {
    expect(missingNeeds(card("replies"), ctx({ connectors: connectors([{ services: ["calendar"] }]), daemons: daemons(true) })).map((m) => m.text))
      .toEqual(["a mailbox connected"]);
    expect(missingNeeds(card("replies"), ctx({ connectors: connectors([{ services: ["gmail"], status: "revoked" }]) })).map((m) => m.text))
      .toEqual(["a mailbox connected"]);
    expect(missingNeeds(card("replies"), ctx({ connectors: connectors([{ services: ["gmail"] }]), daemons: daemons(true) }))).toEqual([]);
  });

  it("asks for background tasks and the feature's own task", () => {
    const off = ctx({ settings: [s({ key: "MEMRAIN_DAEMONS", value: "0" })], daemons: daemons(false) });
    expect(missingNeeds(card("replies"), off).map((m) => m.text)).toEqual(["background tasks on", "the “Reply check” task on"]);
    expect(missingNeeds(card("replies"), ctx({ daemons: daemons(true) }))).toEqual([]);
    expect(missingNeeds(card("digest"), off).map((m) => m.text)).toEqual(["background tasks on"]);
  });

  it("counts only the owner's own mailbox, and asks to resume paused background tasks", () => {
    const member = { ...connectors([{ services: ["gmail"] }]) };
    (member.accounts[0] as { member_id: string | null }).member_id = "m1";
    expect(missingNeeds(card("replies"), ctx({ connectors: member })).map((m) => m.text)).toEqual(["a mailbox connected"]);
    const paused = { ...daemons(true), paused_all: { by: "owner", reason: null, at: null } } as unknown as DaemonsReport;
    expect(missingNeeds(card("replies"), ctx({ daemons: paused })).map((m) => m.text)).toEqual(["background tasks resumed"]);
    const one = { daemons: [{ name: "loops_reply_judge", enabled: true, paused: { by: "owner", reason: null, at: null } }] } as unknown as DaemonsReport;
    expect(missingNeeds(card("replies"), ctx({ daemons: one })).map((m) => m.text)).toEqual(["the “Reply check” task resumed"]);
  });

  it("asks for conversation facts and the quarantine write gate before an account's facts", () => {
    const settings = [s({ key: "MEMRAIN_CONNECTORS_ENABLED", value: "1" }), s({ key: "MEMRAIN_FACTS_EXTRACTION", value: null, default: "off" }),
      s({ key: "MEMRAIN_WRITE_GATE_ROWS", type: "string", risk: "guard", default: "flag" }),
      s({ key: "MEMRAIN_WRITE_GATE_EXTERNAL", type: "string", risk: "guard", default: "flag" })];
    expect(missingNeeds(card("account-facts"), ctx({ settings })).map((m) => m.text)).toEqual([
      "Facts from conversations on", "new facts held for your review", "text from outside held for your review",
    ]);
    settings[1] = s({ key: "MEMRAIN_FACTS_EXTRACTION", value: "1" });
    settings[2] = s({ key: "MEMRAIN_WRITE_GATE_ROWS", type: "string", risk: "guard", value: "quarantine" });
    settings[3] = s({ key: "MEMRAIN_WRITE_GATE_EXTERNAL", type: "string", risk: "guard", value: "reject" });
    expect(missingNeeds(card("account-facts"), ctx({ settings }))).toEqual([]);
  });

  it("says what a switched-on feature waits for, with the button that fixes it", () => {
    const off = ctx({ settings: [s({ key: "MEMRAIN_DAEMONS", value: "0" })], daemons: daemons(false) });
    expect(missingNeeds(card("replies"), off).map(({ state, href, fix }) => ({ state, href, fix }))).toEqual([
      { state: "background tasks are off", href: null, fix: { kind: "setting", key: "MEMRAIN_DAEMONS", label: "Turn on background tasks" } },
      { state: "the “Reply check” task is off", href: null, fix: { kind: "task", action: "enable", daemon: "loops_reply_judge", label: "Turn on the “Reply check” task" } },
    ]);
    const paused = { ...daemons(true), paused_all: { by: "owner", reason: null, at: null } } as unknown as DaemonsReport;
    expect(missingNeeds(card("daemons"), ctx({ daemons: paused })).map((m) => m.fix)).toEqual([
      { kind: "task", action: "resume", daemon: "all", label: "Resume all background tasks" },
    ]);
  });

  it("offers no button for what only the server can change", () => {
    const locked = ctx({ settings: [s({ key: "MEMRAIN_DAEMONS", value: "0", locked: true })] });
    expect(missingNeeds(card("replies"), locked).map((m) => [m.fix, m.href !== null])).toEqual([[null, true]]);
    const env = { daemons: [{ name: "loops_reply_judge", enabled: true, env_disabled: true }] } as unknown as DaemonsReport;
    expect(missingNeeds(card("replies"), ctx({ daemons: env })).map((m) => [m.fix, m.href, m.state])).toEqual([[null, "#autonomy", "the “Reply check” task is off on the server"]]);
  });

  it("is held back by a missing need or a missing daily limit, and by nothing else", () => {
    const held = (id: string, ...settings: SettingView[]) => isHeld(card(id), ctx({ settings }));
    const tasks = (value: string) => s({ key: "MEMRAIN_DAEMONS", value });
    const limit = s({ key: "MEMRAIN_DAILY_BUDGET_USD", type: "string", value: "1", default: "" });
    expect(held("digest", tasks("0"), limit)).toBe(true);
    expect(held("digest", tasks("1"), limit)).toBe(false);
    const gated = FEATURE_GROUPS.flatMap((g) => g.features).find((f) => f.items[0]?.gated && !f.needs)!;
    expect(isHeld(gated, ctx({ settings: [] }))).toBe(true);
    expect(isHeld(gated, ctx({ settings: [limit] }))).toBe(false);
    const item = card("digest").items[0]!;
    expect([switchedOn(card("digest"), item, s({ value: "1" })), switchedOn(card("digest"), item, s({ value: "0" }))]).toEqual([true, false]);
  });

  it("names a missing connector key", () => {
    expect(missingNeeds(card("connectors"), ctx({ connectors: connectors([], null) })).map((m) => m.text)).toEqual(["a key on the server that protects account sign-ins"]);
  });
});

describe("the morning digest in words", () => {
  const NOW = Date.parse("2026-12-11T12:00:00Z");
  const state = (over: Partial<DigestState> = {}): DigestState =>
    ({ on: true, blocker: null, to: ["telegram"], last_sent_at: null, next_at: "2026-12-12T06:00:00Z", ...over });
  const blocked = (blocker: DigestBlocker) => digestLine(state({ on: false, blocker, next_at: null }), NOW);

  it("says the time on the clock asked for", () => {
    expect(digestWhen("2026-12-12T06:00:00Z", NOW, "Europe/Berlin")).toBe("tomorrow 07:00");
    // Still the same evening in New York.
    expect(digestWhen("2026-12-12T04:00:00Z", NOW, "America/New_York")).toBe("today 23:00");
    expect(digestWhen("2026-12-04T06:00:00Z", NOW, "Europe/Berlin")).toBe("4 Dec 07:00");
    expect(digestWhen("2026-12-12T06:00:00Z", NOW, "Not/AZone")).toContain(":00");
  });

  it("gives the owner one reason and what to do about it", () => {
    expect(digestLine(state({ to: ["email", "slack", "telegram"] }), NOW)).toStartWith("Yours goes to email, Slack and Telegram. Next: ");
    expect((["feature_off", "not_wanted", "no_destination", "scheduler_off", "task_off", "task_paused"] as const).map(blocked)).toEqual([
      "Not sent: the digest is switched off; turn on Morning digest.",
      "Not sent: you stopped yours; turn it on in My settings.",
      "Not sent: nowhere to send it; check Send to.",
      "Not sent: its background task is off on the server.",
      "Not sent: its background task is off.",
      "Not sent: its background task is paused.",
    ]);
  });

  it("Background tasks: the digest goes by the owner's own switch", () => {
    const row = (enabled: boolean, own: { enabled: boolean | null; paused?: boolean } | null, name = "digest") => daemonView({
      name, enabled, env_disabled: false, paused: null, last_outcome: null, consecutive_failures: 0,
      sources: own === null ? [] : [{ source_id: "operator", enabled: own.enabled, paused: own.paused ? { by: "auto", reason: null, at: null } : null }],
    }, null).label;
    expect(row(false, { enabled: true })).toBe("On");
    expect(row(false, { enabled: null })).toBe("Off");
    expect(row(true, { enabled: false })).toBe("Off");
    expect(row(true, { enabled: null, paused: true })).toBe("Paused");
    expect(row(true, null)).toBe("On");
    expect(row(false, { enabled: true }, "loops_extract")).toBe("Off");
  });
});
