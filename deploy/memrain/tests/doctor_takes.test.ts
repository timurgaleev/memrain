/** Doctor over opinions: strong ones nobody came back to, and a track record older than the results it should count. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { checkAbandonedThreads, checkCalibrationFreshness } from "../src/core/doctor-takes.ts";

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`doctor over opinions (${spec.name})`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  beforeAll(async () => { db = await spec.open(); });
  afterAll(async () => { await db.close(); });
  const e = () => db.storage.engine();
  beforeEach(async () => {
    await e().exec("DELETE FROM synth_takes; DELETE FROM synth_calibration_profile; DELETE FROM pages");
    await putPage(db.storage, { slug: "notes/views", markdown_body: "Views." });
  });
  let row = 0;
  const take = (o: { weight?: number; since?: string | null; until?: string; status?: string; kind?: string; active?: boolean; result?: string; resolvedDaysAgo?: number } = {}) => e().query(
    `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, model_id, status, active, row_num, holder, weight, since_date, until_date, resolved_quality, resolved_outcome, resolved_at)
     VALUES ('k' || $1::int, 'notes/views', 'h', 'v', 'Claim', $2, 'm', $3, $4, $1::int, 'world', $5, $6, $7, $8::text, CASE $8::text WHEN 'correct' THEN true WHEN 'incorrect' THEN false END,
             CASE WHEN $8::text IS NOT NULL THEN now() - make_interval(days => $9::int) END)`,
    [++row, o.kind ?? "take", o.status ?? "accepted", o.active ?? true, o.weight ?? 0.8, o.since === undefined ? "2020-03" : o.since, o.until ?? null, o.result ?? null, o.resolvedDaysAgo ?? 0]);
  const profile = (daysAgo: number) => e().query(
    `INSERT INTO synth_calibration_profile (source_id, model_id, generated_at) VALUES ('default', 'm', now() - make_interval(days => $1::int))`, [daysAgo]);

  it("counts strong opinions older than a year that nobody came back to, and never warns", async () => {
    expect(await checkAbandonedThreads(e())).toMatchObject({ status: "ok", detail: "no strong opinion has waited over a year" });
    await take();
    await take({ since: "2020-03-05" });
    await take({ weight: 0.6 });
    await take({ since: null });
    await take({ since: "sometime" });
    await take({ status: "queued" });
    await take({ kind: "fact" });
    await take({ active: false });
    await take({ result: "correct" });
    await take({ until: "2999-01-01" });
    const r = await checkAbandonedThreads(e());
    expect(r.status).toBe("ok");
    expect(r.detail).toStartWith("2 strong opinion(s)");
  });

  it("warns of an old track record only when results came in after it", async () => {
    expect(await checkCalibrationFreshness(e())).toMatchObject({ status: "ok", detail: "no track record yet (it needs 5 results)" });
    await profile(30);
    await take({ result: "correct", resolvedDaysAgo: 40 });
    await take({ result: "unresolvable", resolvedDaysAgo: 2 });
    expect((await checkCalibrationFreshness(e())).status).toBe("ok");
    await take({ result: "incorrect", resolvedDaysAgo: 2 });
    const r = await checkCalibrationFreshness(e());
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("1 source(s)");
    await profile(3);
    expect((await checkCalibrationFreshness(e())).status).toBe("ok");
  });
});
