/**
 * The admin Settings page's pure helpers (admin/src/lib/settings.ts): how a
 * setting's state and origin read to a non-technical owner, what search and
 * the filters keep, the per-class counts, and the related pages search points
 * to (credential grants among them), how each row may be edited, the client's
 * mirror of the value rules, and how a refused write and an audit entry read.
 * No DOM.
 */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import {
  auditChange,
  capSettings,
  choiceLabel,
  defaultText,
  classCounts,
  draftProblem,
  editMode,
  filterSettings,
  writeErrorText,
  groupSettings,
  lockText,
  originLabel,
  relatedHits,
  stateText,
  uptimeText,
  versionParts,
  type SettingView,
} from "../admin/src/lib/settings.ts";

function s(over: Partial<SettingView>): SettingView {
  return {
    key: "MEMRAIN_RERANK", type: "flag", default: "off (=1 on)", domain: "search", class: "behaviour", scope: "global",
    apply: "restart", risk: "low", paid: false, label: "Reranking", doc: "A setting.",
    value: null, origin: "default", locked: false, dbValue: null, dbUpdatedAt: null, pendingRestart: false,
    ...over,
  };
}

describe("stateText", () => {
  it("reads a flag as ON or OFF, from its value or its documented default", () => {
    expect(stateText(s({ value: "1", origin: "db" }))).toEqual({ text: "ON", tone: "on" });
    expect(stateText(s({ value: "0", origin: "env" }))).toEqual({ text: "OFF", tone: "off" });
    expect(stateText(s({}))).toEqual({ text: "OFF", tone: "off" });
    expect(stateText(s({ default: "on (=0 off)" }))).toEqual({ text: "ON", tone: "on" });
  });

  it("says an empty pin is empty rather than guessing", () => {
    expect(stateText(s({ value: "", origin: "env_empty" }))).toEqual({ text: "Empty", tone: "muted" });
  });

  it("shows a secret only as set or not set", () => {
    expect(stateText(s({ class: "secret", type: "string", set: true }))).toEqual({ text: "Set", tone: "on" });
    expect(stateText(s({ class: "secret", type: "string", set: false }))).toEqual({ text: "Not set", tone: "off" });
  });

  it("shows other values as they are, and the default text when none is set", () => {
    expect(stateText(s({ type: "int", value: "24", origin: "db" }))).toEqual({ text: "24", tone: "value" });
    expect(stateText(s({ type: "int", default: "48" }))).toEqual({ text: "48", tone: "value" });
    expect(stateText(s({ type: "string", default: null }))).toEqual({ text: "Built-in", tone: "muted" });
  });
});

describe("defaultText", () => {
  it("shows the value of a documented default, and says so in words when the default is not one", () => {
    expect(defaultText("900000 (15m)")).toBe("900000");
    expect(defaultText("`07:00`")).toBe("07:00");
    expect(defaultText("(unset)")).toBe("Not set");
    expect(defaultText("MEMRAIN_TIMEZONE, else Europe/Berlin")).toBe("Automatic");
    expect(defaultText(null)).toBe("Built-in");
  });
});

describe("origin and lock copy", () => {
  it("names every origin in plain words", () => {
    expect(originLabel(s({}))).toBe("Default");
    expect(originLabel(s({ origin: "db" }))).toBe("Changed here");
    expect(originLabel(s({ origin: "db", setAtInstall: true }))).toBe("Set at install");
    expect(originLabel(s({ origin: "env", locked: true, lockReason: "environment" }))).toBe("Fixed by the server; cannot be changed here");
    expect(originLabel(s({ origin: "env_empty", locked: true, lockReason: "environment" }))).toBe("Fixed by the server; cannot be changed here");
    expect(originLabel(s({ locked: true, lockReason: "env_only" }))).toBe("Fixed by the server; cannot be changed here");
    expect(originLabel(s({ class: "secret", locked: true, lockReason: "secret" }))).toBe("Secret");
  });

  it("explains a shadowed row and the way out", () => {
    const t = lockText(s({ origin: "env_empty", value: "", locked: true, lockReason: "environment", dbValue: "1" }));
    expect(t).toContain("value saved here (1) is not used");
    expect(t).toContain(".env");
    expect(lockText(s({}))).toBeNull();
    expect(lockText(s({ class: "secret", locked: true, lockReason: "secret", source: "memex/memrain-public-bearer" }))).toContain("memex/memrain-public-bearer");
  });
});

describe("filters and search", () => {
  const list = [
    s({ doc: "Two-pass rerank with Haiku." }),
    s({ key: "MEMRAIN_ALERT_SOURCE_UNREAD", label: "Alert: a source nobody reads", domain: "alerts", doc: "Raises a notice.", origin: "db", value: "0", pendingRestart: true }),
    s({ key: "MEMRAIN_PG_POOL_MAX", label: "Postgres pool max", domain: "system", class: "infra", locked: true, lockReason: "env_only", type: "int" }),
    s({ key: "MEMRAIN_PUBLIC_BEARER", label: "Public bearer", domain: "security", class: "secret", locked: true, lockReason: "secret", set: true }),
    s({ key: "MEMRAIN_TEST_PGLITE_TEMPLATE", label: "Test", domain: "other", class: "dead" }),
    s({ key: "MEMRAIN_PUBLIC_WRITE", label: "Public write", domain: "security", risk: "guard", origin: "env", value: "0", locked: true, lockReason: "environment" }),
  ];

  it("hides dead settings and matches label, key and help text, case-insensitively", () => {
    expect(filterSettings(list, "all", "").map((x) => x.key)).not.toContain("MEMRAIN_TEST_PGLITE_TEMPLATE");
    expect(filterSettings(list, "all", "nobody").map((x) => x.key)).toEqual(["MEMRAIN_ALERT_SOURCE_UNREAD"]);
    expect(filterSettings(list, "all", "pg_pool").map((x) => x.key)).toEqual(["MEMRAIN_PG_POOL_MAX"]);
    expect(filterSettings(list, "all", "HAIKU").map((x) => x.key)).toEqual(["MEMRAIN_RERANK"]);
    // A whole key means that one setting, never one whose help or name only mentions it; the start of a key lists what starts so.
    const pair = [s({ key: "MEMRAIN_AUTO_THINK", doc: "Answers MEMRAIN_AUTO_THINK_QUESTIONS." }), s({ key: "MEMRAIN_AUTO_THINK_QUESTIONS" })];
    const keys = (of: SettingView[], q: string) => filterSettings(of, "all", q).map((x) => x.key);
    expect(keys(pair, "MEMRAIN_AUTO_THINK_QUESTIONS")).toEqual(["MEMRAIN_AUTO_THINK_QUESTIONS"]);
    expect(keys(pair, "memrain_auto_think")).toEqual(["MEMRAIN_AUTO_THINK"]);
    expect(keys(pair, "MEMRAIN_AUTO_")).toEqual(["MEMRAIN_AUTO_THINK", "MEMRAIN_AUTO_THINK_QUESTIONS"]);
    expect(keys(pair.slice(0, 1), "MEMRAIN_AUTO_THINK_QUESTIONS")).toEqual([]);
    // Typed, the start of a key finds it; a link that names a setting this version lacks finds nothing, never its neighbour.
    expect(keys(pair.slice(1), "MEMRAIN_AUTO_THINK")).toEqual(["MEMRAIN_AUTO_THINK_QUESTIONS"]);
    const linked = (q: string) => filterSettings(pair.slice(1), "all", q, q).map((x) => x.key);
    expect([linked("MEMRAIN_AUTO_THINK"), linked("MEMRAIN_AUTO_")]).toEqual([[], ["MEMRAIN_AUTO_THINK_QUESTIONS"]]);
  });

  it("keeps what each filter names", () => {
    expect(filterSettings(list, "changed", "").map((x) => x.key)).toEqual(["MEMRAIN_ALERT_SOURCE_UNREAD", "MEMRAIN_PUBLIC_WRITE"]);
    expect(filterSettings(list, "locked", "").map((x) => x.key)).toEqual(["MEMRAIN_PG_POOL_MAX", "MEMRAIN_PUBLIC_BEARER", "MEMRAIN_PUBLIC_WRITE"]);
    expect(filterSettings(list, "pending", "").map((x) => x.key)).toEqual(["MEMRAIN_ALERT_SOURCE_UNREAD"]);
  });

  it("counts settings per class, guards apart from the rest of behaviour", () => {
    expect(classCounts(list)).toEqual({ behaviour: 2, guard: 1, infra: 1, secret: 1, hidden: 1 });
  });

  it("groups by domain in a fixed order, with secrets last in their own group", () => {
    const groups = groupSettings(filterSettings(list, "all", ""));
    expect(groups.map((g) => g.id)).toEqual(["alerts", "search", "security", "system", "secrets"]);
    expect(groups.find((g) => g.id === "secrets")?.items.map((x) => x.key)).toEqual(["MEMRAIN_PUBLIC_BEARER"]);
  });
});

describe("related pages", () => {
  it("points a search for grants at Apps", () => {
    const hit = relatedHits("grants")[0];
    expect(hit?.route).toBe("agents");
    expect(hit?.note).toContain("set on Apps");
  });

  it("points per-account fact extraction at Connections, and finds nothing for an empty query", () => {
    expect(relatedHits("facts").map((h) => h.route)).toContain("connections");
    expect(relatedHits("  ")).toEqual([]);
  });

  it("routes #settings", () => {
    expect(parseHash("#settings")).toEqual({ name: "settings", param: null });
    expect(buildHash({ name: "settings", param: null })).toBe("#settings");
  });
});

describe("editing", () => {
  // Value: protects=the page never offers an edit the server must refuse, and words each refusal;
  // fails_when=a locked, secret or host-only guard row shows a control, or an error code reads raw;
  // why_new=the page was read-only; seam=none
  it("offers a control only where the admin may write", () => {
    expect(editMode(s({ type: "flag" }))).toBe("toggle");
    expect(editMode(s({ type: "int", key: "MEMRAIN_WORKER_DRAIN_MS" }))).toBe("input");
    expect(editMode(s({ locked: true, lockReason: "environment", origin: "env" }))).toBe("none");
    expect(editMode(s({ class: "secret", locked: true, lockReason: "secret" }))).toBe("none");
    expect(editMode(s({ class: "dead" }))).toBe("none");
    expect(editMode(s({ risk: "guard", type: "flag", guardAllowed: ["0"] }))).toBe("choice");
    expect(editMode(s({ risk: "guard", type: "string", guardAllowed: [] }))).toBe("host");
  });

  it("names a flag's values in words", () => {
    expect(choiceLabel(s({ type: "flag" }), "1")).toBe("On");
    expect(choiceLabel(s({ type: "flag" }), "0")).toBe("Off");
    expect(choiceLabel(s({ type: "string" }), "quarantine")).toBe("quarantine");
  });

  it("mirrors the server's value rules before a round trip", () => {
    const int = s({ type: "int", key: "MEMRAIN_WORKER_DRAIN_MS" });
    expect(draftProblem(int, "8000")).toBeNull();
    expect(draftProblem(int, "8s")).toBe("Enter a whole number.");
    expect(draftProblem(s({ type: "string", key: "MEMRAIN_DAILY_BUDGET_USD" }), "five")).toBe("Enter a dollar amount of 0 or more.");
    expect(draftProblem(s({ type: "string", key: "MEMRAIN_SEARCH_MODE" }), " ")).toBe("Enter a value, or reset it to the default.");
    expect(draftProblem(s({ type: "string", key: "MEMRAIN_SEARCH_MODE" }), "a\nb")).toBe("Keep it on one line.");
  });

  it("words each refusal the server can return", () => {
    expect(writeErrorText({ error: "conflict", message: "", current: { value: "balanced", revision: 4 } }))
      .toBe("Someone changed this since the page loaded. It is now balanced.");
    expect(writeErrorText({ error: "conflict", message: "", current: { value: null, revision: null } }))
      .toBe("Someone changed this since the page loaded. It is now back to its default.");
    expect(writeErrorText({ error: "invalid", message: "MEMRAIN_X requires a safe integer" })).toBe("MEMRAIN_X requires a safe integer.");
    expect(writeErrorText({ error: "guard_loosen_refused", message: "Loosening it is done on the host" })).toBe("Loosening it is done on the host.");
  });

  it("reads an audit entry as old → new, a missing side as the default", () => {
    expect(auditChange({ action: "set", old_value: null, new_value: "0" })).toBe("default → 0");
    expect(auditChange({ action: "unset", old_value: "balanced", new_value: null })).toBe("balanced → default");
    expect(auditChange({ action: "set", old_value: "1", new_value: "0" })).toBe("1 → 0");
  });
});

// Value: protects=the owner finds alert switches on Notifications and every cap on Autonomy, and reads
// the running build in words; fails_when=a selector drops an alert, a notification switch or a cap
// family, or the stamp's commit is misread; why_new=these rows lived only on Settings; seam=none
describe("settings shown on their own pages", () => {
  const list = [
    s({ key: "MEMRAIN_ALERT_SOURCE_UNREAD", domain: "alerts" }),
    s({ key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", domain: "alerts", type: "int" }),
    s({ key: "MEMRAIN_NOTIFICATIONS_RETENTION_DAYS", domain: "cycle", type: "int" }),
    s({ key: "MEMRAIN_NOTIFY_WEBHOOK_URL", domain: "system", class: "infra", locked: true, lockReason: "env_only" }),
    s({ key: "MEMRAIN_ALERT_OLD", domain: "alerts", class: "dead" }),
    s({ key: "MEMRAIN_DAILY_BUDGET_USD", domain: "spend", type: "string" }),
    s({ key: "MEMRAIN_DAEMON_CONNECTOR_SYNC_MAX_USD_PER_DAY", domain: "spend", type: "string", scope: "per_daemon" }),
    s({ key: "MEMRAIN_SPEND_PATH_DEEP_SYNTH_MAX_USD_PER_DAY", domain: "spend", type: "string", scope: "per_spend_path" }),
    s({ key: "MEMRAIN_CHAT_BUDGET_USD", domain: "chat", type: "string" }),
  ];

  it("puts the brain-wide budget first, then every daemon and paid-path cap, on Autonomy", () => {
    expect(capSettings(list).map((x) => x.key)).toEqual([
      "MEMRAIN_DAILY_BUDGET_USD", "MEMRAIN_DAEMON_CONNECTOR_SYNC_MAX_USD_PER_DAY", "MEMRAIN_SPEND_PATH_DEEP_SYNTH_MAX_USD_PER_DAY",
    ]);
  });

  it("points searches for alerts and caps at their pages", () => {
    expect(relatedHits("alerts").map((h) => h.route)).toContain("notifications");
    expect(relatedHits("caps").map((h) => h.route)).toContain("autonomy");
  });

  it("reads the version stamp: release, commit, commits after it, local changes", () => {
    expect(versionParts("v0.45.0-2-gc83fb5d-dirty")).toEqual({ version: "v0.45.0", commit: "c83fb5d", ahead: 2, dirty: true });
    expect(versionParts("v0.45.0")).toEqual({ version: "v0.45.0", commit: null, ahead: 0, dirty: false });
    expect(versionParts("c83fb5d")).toEqual({ version: "untagged", commit: "c83fb5d", ahead: 0, dirty: false });
    expect(versionParts("dev")).toEqual({ version: "dev", commit: null, ahead: 0, dirty: false });
  });

  it("says how long Memrain has been up in words", () => {
    const at = Date.parse("2026-12-08T10:00:00Z");
    expect(uptimeText("2026-12-08T10:00:00Z", at + 30_000)).toBe("under a minute");
    expect(uptimeText("2026-12-08T10:00:00Z", at + 12 * 60_000)).toBe("12 min");
    expect(uptimeText("2026-12-08T10:00:00Z", at + (3 * 60 + 5) * 60_000)).toBe("3 h 5 min");
    expect(uptimeText("2026-12-08T10:00:00Z", at + 3 * 3_600_000)).toBe("3 h");
    expect(uptimeText("2026-12-08T10:00:00Z", at + (50 * 60) * 60_000)).toBe("2 d 2 h");
  });

  it("opens the change history of one setting from #settings/<key>", () => {
    expect(parseHash(buildHash({ name: "settings", param: "MEMRAIN_ALERT_DISK_LOW" }))).toEqual({ name: "settings", param: "MEMRAIN_ALERT_DISK_LOW" });
  });
});
