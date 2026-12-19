/**
 * Postgres TLS: `require` stays the default; MEMRAIN_PG_SSLMODE=verify-full
 * checks the certificate against MEMRAIN_PG_SSL_ROOT_CERT; both are env-only,
 * so a stored row cannot change how the database is reached.
 * Value: protects=an opt-in verify-full that really verifies, and existing installs unchanged; fails_when=the
 * default moves off require, verify-full sends rejectUnauthorized false or no CA, a bad mode or unreadable bundle
 * is accepted, or a runtime_config row can set either key; why_new=new settings; seam=env
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgSslOption, pgTlsMode } from "../src/core/engine/postgres.ts";
import { isEnvOnlyKey } from "../src/core/runtime-config.ts";
import { settingDef } from "../src/core/settings-registry.ts";
import { checkPostgresTls } from "../src/core/pool-budget.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const URL_ = "postgres://u:p@db.invalid:5432/brain?sslmode=require";
const dir = mkdtempSync(join(tmpdir(), "memrain-tls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("postgres TLS mode", () => {
  it("keeps require by default and for an sslmode in the URL", () => {
    expect(pgSslOption(URL_, {})).toBe("require");
    expect(pgSslOption("postgres://u:p@h/db?sslmode=verify-full", {})).toBe("require");
    expect(pgSslOption("postgres://u:p@h/db?sslmode=disable", {})).toBe(false);
    expect(pgTlsMode(URL_, { MEMRAIN_PG_SSLMODE: "require" })).toBe("require");
  });
  it("verify-full checks the chain against the bundle, or the system store", () => {
    const ca = join(dir, "ca.pem");
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    expect(pgSslOption(URL_, { MEMRAIN_PG_SSLMODE: "verify-full", MEMRAIN_PG_SSL_ROOT_CERT: ca }))
      .toEqual({ rejectUnauthorized: true, ca: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n" });
    expect(pgSslOption(URL_, { MEMRAIN_PG_SSLMODE: "VERIFY-FULL" })).toEqual({ rejectUnauthorized: true });
  });
  it("stops on a mode it does not know or a bundle it cannot use", () => {
    expect(() => pgTlsMode("postgres://u:p@h/db?sslmode=disable", { MEMRAIN_PG_SSLMODE: "verify-full" }))
      .toThrow("sslmode=disable");
    expect(() => pgTlsMode(URL_, { MEMRAIN_PG_SSLMODE: "verify-ca" })).toThrow("must be unset, 'require' or 'verify-full'");
    expect(() => pgSslOption(URL_, { MEMRAIN_PG_SSLMODE: "verify-full", MEMRAIN_PG_SSL_ROOT_CERT: join(dir, "missing.pem") })).toThrow("could not be read");
    const junk = join(dir, "junk.pem");
    writeFileSync(junk, "not a cert");
    expect(() => pgSslOption(URL_, { MEMRAIN_PG_SSLMODE: "verify-full", MEMRAIN_PG_SSL_ROOT_CERT: junk })).toThrow("holds no PEM certificate");
  });
  it("is set in the environment only", () => {
    for (const k of ["MEMRAIN_PG_SSLMODE", "MEMRAIN_PG_SSL_ROOT_CERT"]) {
      expect(isEnvOnlyKey(k)).toBe(true);
      expect(settingDef(k)?.class).toBe("infra");
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`doctor postgres-tls (${name})`, () => {
  it("reports the mode the engine was opened with", async () => {
    const db = await open();
    try {
      const c = await checkPostgresTls(db.storage.raw());
      expect(c.name).toBe("postgres-tls");
      expect(c.status).toBe("ok");
      expect(c.detail).toMatch(name === "PGLite" ? /not applicable/ : /^mode (disable|require|verify-full)/);
    } finally {
      await db.close();
    }
  });
});
