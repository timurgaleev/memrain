/**
 * The settings registry (core/settings-registry.ts): one definition per typed
 * config key, each classified so the admin never shows a secret value and
 * never offers the database a key only the environment may set. Also pins the
 * generated help text (settings-docs.generated.ts) to docs/CONFIGURATION.md.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_KEY_TYPES } from "../src/core/runtime-config-schema.ts";
import { ENV_ONLY_KEYS, NEVER_STORED_KEYS } from "../src/core/runtime-config.ts";
import { GUARD_KEYS, settingDef, settingsRegistry } from "../src/core/settings-registry.ts";
import { renderSettingsDocs } from "../scripts/gen-settings-docs.ts";

const ROOT = join(import.meta.dir, "..");
const DOC = join(ROOT, "..", "..", "docs", "CONFIGURATION.md");

describe("settings registry", () => {
  const defs = settingsRegistry();
  const byKey = new Map(defs.map((d) => [d.key, d]));

  it("has exactly one definition per typed config key", () => {
    expect(defs.length).toBe(new Set(defs.map((d) => d.key)).size);
    expect([...byKey.keys()].sort()).toEqual(Object.keys(CONFIG_KEY_TYPES).sort());
    for (const d of defs) expect(d.type).toBe(CONFIG_KEY_TYPES[d.key]!);
  });

  it("keeps every env-only key out of the behaviour class", () => {
    for (const k of ENV_ONLY_KEYS) {
      expect(["infra", "secret"]).toContain(settingDef(k)?.class ?? `unregistered ${k}`);
    }
  });

  it("classes every never-stored key as a secret", () => {
    for (const k of NEVER_STORED_KEYS) {
      expect(settingDef(k)?.class ?? `unregistered ${k}`).toBe("secret");
    }
  });

  it("marks every guard key as a guard", () => {
    expect(GUARD_KEYS.length).toBeGreaterThanOrEqual(20);
    for (const k of GUARD_KEYS) expect(settingDef(k)?.risk ?? `unregistered ${k}`).toBe("guard");
  });

  it("never applies a secret live and marks secrets sensitive", () => {
    for (const d of defs.filter((x) => x.class === "secret")) {
      expect(d.apply).toBe("restart");
      expect(d.sensitive).toBe(true);
    }
  });

  it("applies only keys whose readers look at the environment on every use live, and hides a feed's token", () => {
    const live = defs.filter((d) => d.apply === "live").map((d) => d.key).sort();
    expect(live).toEqual([
      "MEMRAIN_CONTEXTUAL_LLM", "MEMRAIN_COSINE_RESCORE", "MEMRAIN_DIGEST", "MEMRAIN_DIGEST_ADVICE", "MEMRAIN_DIGEST_TIME", "MEMRAIN_DIGEST_TIMEZONE",
      "MEMRAIN_GRAPH_SIGNALS", "MEMRAIN_LOOPS_EXTRACT", "MEMRAIN_LOOPS_EXTRACT_CHATS", "MEMRAIN_LOOPS_EXTRACT_DAYS", "MEMRAIN_LOOPS_EXTRACT_FILES", "MEMRAIN_LOOPS_EXTRACT_FIREFLIES", "MEMRAIN_LOOPS_EXTRACT_MAIL", "MEMRAIN_LOOPS_EXTRACT_MEETINGS", "MEMRAIN_LOOPS_EXTRACT_NOTES", "MEMRAIN_LOOPS_EXTRACT_TELEGRAM", "MEMRAIN_LOOPS_EXTRACT_VOICE",
      "MEMRAIN_LOOPS_FRESH_DAYS", "MEMRAIN_OWNER_NAMES", "MEMRAIN_PUBLISHED_FEEDS", "MEMRAIN_QUERY_EXPANSION", "MEMRAIN_QUIET_HOURS", "MEMRAIN_RELATIONAL_ARM", "MEMRAIN_REQUEST_LOG_CALLERS", "MEMRAIN_RERANK", "MEMRAIN_RERANK_PROVIDER", "MEMRAIN_RERANK_WINDOW", "MEMRAIN_SEARCH_MODE",
      "MEMRAIN_SMTP_FROM", "MEMRAIN_SMTP_HOST", "MEMRAIN_SMTP_PORT", "MEMRAIN_SMTP_SECURITY", "MEMRAIN_SMTP_USER",
      "MEMRAIN_STAY_SIGNED_IN_DAYS", "MEMRAIN_TIMEZONE",
    ]);
    expect(settingDef("MEMRAIN_RERANK_PROVIDER")?.risk).toBe("step_up");
    // So is keeping where apps connect from, which also takes back what was kept.
    expect(settingDef("MEMRAIN_REQUEST_LOG_CALLERS")?.risk).toBe("step_up");
    // How long a stolen session lives is a step-up too.
    expect(settingDef("MEMRAIN_STAY_SIGNED_IN_DAYS")).toMatchObject({ risk: "step_up", domain: "security" });
    // Where email goes is a step-up; opening a private relay is environment only.
    expect(settingDef("MEMRAIN_SMTP_HOST")?.risk).toBe("step_up");
    expect(settingDef("MEMRAIN_SMTP_ALLOW_PRIVATE")?.class).toBe("infra");
    const mask = settingDef("MEMRAIN_PUBLISHED_FEEDS")!.mask!;
    expect(mask("https://a.example/feed/abc123def456ghi789?token=s3cret https://user:pw@b.example/rss"))
      .toBe("https://a.example/feed/…?token=… …");
  });

  it("resolves the legacy spelling to the same definition", () => {
    expect(settingDef("MEMEX_RERANK")?.key).toBe("MEMRAIN_RERANK");
    expect(settingDef("MEMRAIN_NOT_A_KNOB")).toBeNull();
  });

  it("gives every definition a label, a domain and the documented help", () => {
    for (const d of defs) {
      expect(d.label.length).toBeGreaterThan(0);
      expect(d.doc.length).toBeGreaterThan(0);
    }
    expect(settingDef("MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS")?.default).toBe("60000");
  });

  it("marks as costing money only what the docs price", () => {
    expect(settingDef("MEMRAIN_RERANK")?.paid).toBe(true);
    expect(settingDef("MEMRAIN_CODE_EMBED_MAX_USD")?.paid).toBe(true);
    expect(settingDef("MEMRAIN_DREAM_SYNTHESIS_MAX_CONCEPTS")?.paid).toBe(false);
    expect(settingDef("MEMRAIN_ALIAS_FANOUT")?.paid).toBe(false);
  });

  it("knows the per-daemon and per-path cap families", () => {
    expect(settingDef("MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_DAY")).toMatchObject({ scope: "per_daemon", class: "behaviour" });
    expect(settingDef("MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_RUN")?.scope).toBe("per_daemon");
    expect(settingDef("MEMRAIN_SPEND_PATH_FACTS_MAX_USD_PER_DAY")?.scope).toBe("per_spend_path");
    expect(settingDef("MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_DAY")?.validate?.("-1")).not.toBeNull();
    expect(settingDef("MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_DAY")?.validate?.("0.5")).toBeNull();
  });

  it("covers every MEMRAIN_ name the server source reads", () => {
    // Same scan and exclusions as tests/test_configuration_doc.py.
    const NOT_ENV = new Set(["MEMRAIN_OPERATING_CONTRACT", "MEMRAIN_RESPONSE_VERSION", "MEMRAIN_MAX_TOKENS", "MEMRAIN_X"]);
    const SKIP = new Set(["runtime-config-schema.ts", "settings-registry.ts", "settings-docs.generated.ts"]);
    const found = new Set<string>();
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !SKIP.has(name)) {
          for (const m of readFileSync(p, "utf8").matchAll(/\bMEMRAIN_[A-Z0-9_]*[A-Z0-9]\b/g)) found.add(m[0]);
        }
      }
    };
    walk(join(ROOT, "src"));
    const missing = [...found].filter((k) => !NOT_ENV.has(k) && settingDef(k) === null).sort();
    expect(missing).toEqual([]);
  });
});

describe("generated settings docs", () => {
  it("is fresh against docs/CONFIGURATION.md (run scripts/gen-settings-docs.ts)", () => {
    const committed = readFileSync(join(ROOT, "src", "core", "settings-docs.generated.ts"), "utf8");
    expect(committed).toBe(renderSettingsDocs(readFileSync(DOC, "utf8")));
  });

  it("parses a table row into default and plain help text", () => {
    const md = "## 2. Retrieval\n\n| Variable | Default | What it does | Cost |\n|---|---|---|---|\n" +
      "| `MEMRAIN_A_B` | off (`=1` on) | Turns **this** on; see [the guide](./X.md). | free |\n";
    const out = renderSettingsDocs(md);
    expect(out).toContain(`"MEMRAIN_A_B": {"default":"off (=1 on)","doc":"Turns this on; see the guide.","cost":"free","section":"2. Retrieval"}`);
  });
});
