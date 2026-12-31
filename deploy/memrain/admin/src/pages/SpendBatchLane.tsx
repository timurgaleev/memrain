import { useMemo, useState } from "react";
import { cardsApi, type BatchLaneReport } from "../api-cards.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { PendingRestart, SettingSource } from "../components/SettingSource.tsx";
import { SettingRow, type SettingRowActions } from "../components/SettingRow.tsx";
import { saveSetting } from "../components/TurnOnSetting.tsx";
import { plural } from "../lib/accounts.ts";
import { fmtUsd } from "../lib/format.ts";
import { buildHash } from "../lib/route.ts";
import { stateText } from "../lib/settings.ts";

const STATUS: Record<BatchLaneReport["role"], string> = { set: "Set", unset: "Not set", invalid: "Set, but not valid" };
const ROLE = "MEMRAIN_BEDROCK_BATCH_ROLE_ARN";
const BUCKET = "MEMRAIN_BEDROCK_BATCH_BUCKET";

// Half-price fact extraction (Spend): the Bedrock batch lane, off by default.
// Says plainly what it costs, the smallest batch, and every reason it cannot
// send one now, with the role and bucket it needs entered in place.
export function BatchLaneCard() {
  const report = useAsync<BatchLaneReport>((signal) => cardsApi.batchLane(signal), []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [saves, setSaves] = useState(0);
  const { reload } = report;
  const actions = useMemo<SettingRowActions>(() => ({
    onSaved: (text) => { setMessage({ ok: true, text }); setSaves((n) => n + 1); reload(); },
    onReload: reload,
    onHistory: (key) => { window.location.hash = buildHash({ name: "settings", param: key }); },
  }), [reload]);

  return (
    <section className="panel" aria-labelledby="batch-title">
      <div className="panel-head">
        <h2 className="panel-title" id="batch-title">
          Half-price fact extraction{" "}
          <InfoTip label="Half-price fact extraction">
            Facts from older pages can be extracted through Amazon Bedrock's batch service at half the normal price. The answers
            come back within 24 hours and are applied on the next run; until then those pages wait. Page text sits in your own
            storage bucket, encrypted, between the two runs and is deleted when the answers are read. Off by default.
          </InfoTip>
        </h2>
        <SettingSource s={report.data?.settings.MEMRAIN_BEDROCK_BATCH} />
      </div>
      <Section state={report}>
        {(d) => {
          const lane = d.settings.MEMRAIN_BEDROCK_BATCH;
          const on = lane ? (lane.dbValue === "1" || lane.dbValue === "0" ? lane.dbValue === "1" : stateText(lane).tone === "on") : false;
          const toggle = async () => {
            if (!lane) return;
            setBusy(true);
            setMessage(null);
            const out = await saveSetting(lane, on ? "0" : "1");
            setBusy(false);
            if (out.ok) { setSaves((n) => n + 1); reload(); } else setMessage({ ok: false, text: out.text });
          };
          const resend = async (id: string) => {
            setBusy(true);
            setMessage(null);
            try {
              const { collected } = await cardsApi.resendBatch(id);
              setMessage({ ok: true, text: collected
                ? "The answers were there after all. They are used on the next run, and nothing is sent again."
                : "These requests can be tried again on a future run, subject to your limits." });
            } catch (e) {
              setMessage({ ok: false, text: e instanceof Error ? e.message : "That did not work. Try again." });
            }
            setBusy(false);
            reload();
          };
          const rows = [ROLE, BUCKET, "MEMRAIN_BEDROCK_BATCH_PREFIX", "MEMRAIN_FACTS_BACKFILL_BUDGET_USD"].map((k) => d.settings[k]).filter((s) => s != null);
          return (
            <>
              <p>
                Costs half of the normal price. A batch holds at least {d.min_records} requests; a long page needs several.
                {d.min_batch_usd !== null && <> For example, {d.min_records} full-length requests in English set aside about ${d.min_batch_usd.toFixed(2)} of your limits while they run. Other alphabets can set aside more.</>}
                {d.open_jobs > 0 && ` ${d.open_jobs} ${d.open_jobs === 1 ? "batch is" : "batches are"} out now.`}
              </p>
              {d.waiting.requests > 0 && (
                <p>
                  {plural(d.waiting.requests, "request", "requests")} came back from a batch without an answer. What {d.waiting.requests === 1 ? "it" : "they"} cost
                  is not known, so {fmtUsd(d.waiting.usd)} stays set aside until midnight UTC. After that {d.waiting.requests === 1 ? "it" : "they"} can be sent again.
                </p>
              )}
              {d.missing.map((m) => (
                <div className="notice" key={m.id}>
                  <p>
                    Amazon finished a batch of {plural(m.requests, "request", "requests")}, but its answers did not arrive within a day. What it
                    cost is not known. Memrain looks for them once more before it sends the requests again. Sending them again is estimated
                    at up to {fmtUsd(m.max_usd)}, at the price they were first sent at, and stays within your limits.
                  </p>
                  <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={busy} onClick={() => void resend(m.id)}>
                    Send them again
                  </button>
                </div>
              ))}
              {d.blockers.length > 0 && (
                <div className="notice" role="status">
                  <strong>{d.requested ? "It is on, but cannot send a batch:" : "Why it is off or could not send a batch:"}</strong>
                  <ul className="blocker-list">{d.blockers.map((b) => <li key={b.code + b.text}>{b.text}</li>)}</ul>
                </div>
              )}
              {lane && !lane.locked && (
                <div className="row mt-2">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || d.database !== "ok"} onClick={() => void toggle()}>
                    {busy ? "Saving…" : on ? "Turn off" : "Turn on"}
                  </button>
                  <span className="muted small">Asks for your passkey.</span>
                </div>
              )}
              <PendingRestart version={saves} />
              <details className="disclosure mt-2">
                <summary>Permission, bucket and spending limit</summary>
                <dl className="kv kv-wide">
                  <dt>Permission to run batches</dt><dd>{STATUS[d.role]}</dd>
                  <dt>Storage bucket</dt><dd>{STATUS[d.bucket]}</dd>
                </dl>
                <ul className="setting-list">
                  {rows.map((s) => <SettingRow key={s.key} s={d.database !== "ok" ? { ...s, locked: true } : s} actions={actions} />)}
                </ul>
              </details>
              {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
            </>
          );
        }}
      </Section>
    </section>
  );
}
