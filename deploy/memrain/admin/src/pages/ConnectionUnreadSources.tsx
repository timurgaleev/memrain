import { useCallback, useEffect, useState } from "react";
import { ApiError, expectOk, passkeyFetch } from "../lib/passkey-fetch.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { fmtInt } from "../lib/format.ts";
import { actionError } from "./connection-actions.ts";
import { automationApi } from "../api-automation.ts";
import type { CollectionChoiceView, PlacementPreview } from "../lib/automation.ts";
import { GainList } from "./ConnectionPlacement.tsx";
import { AUTOMATIC, PICKED_CHATS } from "../api-collections.ts";
import { InfoTip } from "../components/InfoTip.tsx";

interface Candidate {
  kind: "token" | "oauth";
  id: string;
  name: string;
  read_sources: string[];
}

interface UnreadSource {
  id: string;
  kind: string;
  pages: number;
  held: boolean;
  member: string | null;
  candidates: Candidate[];
}

interface GrantDiff {
  kind: "token" | "oauth";
  id: string;
  name: string;
  revision: number;
  before: string[];
  after: string[];
}

const keyOf = (c: { kind: string; id: string }) => `${c.kind}:${c.id}`;
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

interface UnreadReport {
  sources: UnreadSource[];
  private: Array<{ id: string; kind: string }>;
}

/** Once the brain reads through collections: sources in no collection (or in one no chat holds), and where they may go. */
interface PlacementReport {
  model: "collections";
  sources: Array<{ id: string; kind: string; pages: number; collection_id: string | null }>;
  collections: Array<CollectionChoiceView & { personal_member_id: string | null }>;
  private: Array<{ id: string; kind: string }>;
}

/**
 * One banner per source that holds documents no chat can read. The owner picks
 * which of their credentials to open it to (nothing is ticked), previews the
 * change, then applies it; or keeps the source private. Sources kept private
 * are listed below, each with an Undo.
 */
export function UnreadSourcesBanner() {
  const [report, setReport] = useState<UnreadReport | PlacementReport>({ sources: [], private: [] });
  const [error, setError] = useState("");
  const load = useCallback(() => {
    passkeyFetch<UnreadReport | PlacementReport>("/admin/api/sources/unread")
      .then((r) => setReport(expectOk(r)))
      .catch(() => setReport({ sources: [], private: [] }));
  }, []);
  useEffect(load, [load]);
  const undo = async (id: string) => {
    setError("");
    try {
      expectOk(await passkeyFetch(`/admin/api/sources/${encodeURIComponent(id)}/private-ok`, { method: "DELETE" }));
      load();
    } catch (e) {
      setError(actionError(e));
    }
  };
  return (
    <>
      {"model" in report
        ? <UnplacedSourcesBanner report={report} onDone={load} />
        : report.sources.map((s) => <UnreadSourceCard key={s.id} source={s} onDone={load} />)}
      {report.private.length > 0 && (
        <details className="panel">
          <summary>Sources set aside on purpose ({fmtInt(report.private.length)}): you aren't warned that no chat sees them</summary>
          <ul>
            {report.private.map((p) => (
              <li key={p.id}>
                {p.id} ({p.kind}){" "}
                <button type="button" className="btn-link" aria-label={`Undo set aside for ${p.id}`} onClick={() => void undo(p.id)}>Undo</button>
              </li>
            ))}
          </ul>
          {error && <p className="error-text" role="alert">{error}</p>}
        </details>
      )}
    </>
  );
}

function UnreadSourceCard({ source, onDone }: { source: UnreadSource; onDone: () => void }) {
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<GrantDiff[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/admin/api/sources/${encodeURIComponent(source.id)}`;
  const credentials = source.candidates.filter((c) => chosen.has(keyOf(c))).map((c) => ({ kind: c.kind, id: c.id }));

  const toggle = (k: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(k);
    else next.delete(k);
    setChosen(next);
    setPreview(null);
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(actionError(e));
    } finally {
      setBusy(false);
    }
  };
  const doPreview = () => run(async () => {
    const r = expectOk(await passkeyFetch<{ credentials: GrantDiff[] }>(`${base}/grant`, post({ credentials, dry_run: true })));
    setPreview(r.credentials);
  });
  // The apply carries the revisions the preview showed: a credential changed since then refuses the whole apply.
  const apply = () => run(async () => {
    const planned = (preview ?? []).map((d) => ({ kind: d.kind, id: d.id, expected_revision: d.revision }));
    try {
      await withReauth(async () => expectOk(await passkeyFetch(`${base}/grant`, post({ credentials: planned }))));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setPreview(null);
        throw new Error("A key or app changed since the preview, so nothing was changed. Preview again.");
      }
      throw e;
    }
    onDone();
  });
  const keepPrivate = () => run(async () => {
    expectOk(await passkeyFetch(`${base}/private-ok`, post({})));
    onDone();
  });

  return (
    <div className="warning-bar" role="status">
      <p>
        No chat can see <strong>{source.id}</strong> ({fmtInt(source.pages)} documents).
        {source.held ? ` It belongs to ${source.member === null ? "a member" : `member ${source.member}`}, who sees it with their own keys.` : " Choose which of your apps and keys should see it:"}
      </p>
      {!source.held && (source.candidates.length === 0
        ? <p className="empty-note">You have no working API key or app to share it with.</p>
        : (
          <fieldset className="calendar-list">
            <legend>Your apps and keys</legend>
            {source.candidates.map((c) => {
              const k = keyOf(c);
              return (
                <label key={k} className="checkbox-label calendar-option">
                  <input type="checkbox" checked={chosen.has(k)} disabled={busy} onChange={(e) => toggle(k, e.target.checked)} />
                  <span className="calendar-name">
                    {c.name} ({c.kind === "token" ? "API key" : "app"}; sees {c.read_sources.join(", ") || "nothing"})
                  </span>
                </label>
              );
            })}
          </fieldset>
        ))}
      {preview && (
        <ul>
          {preview.map((d) => <li key={keyOf(d)}>{d.name} sees {d.before.join(", ") || "nothing"} now, and {d.after.join(", ")} after</li>)}
        </ul>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="dialog-actions">
        {!source.held && <button type="button" className="btn btn-secondary btn-sm" disabled={busy || credentials.length === 0} onClick={doPreview}>Preview</button>}
        {!source.held && <button type="button" className="btn btn-primary btn-sm" disabled={busy || preview === null || credentials.length === 0} onClick={apply}>Apply</button>}
        <button type="button" className="btn-link" disabled={busy} onClick={keepPrivate} aria-label={`Set aside (stop this warning): ${source.id}`}>Set aside (stop this warning)</button>
      </div>
    </div>
  );
}

/**
 * Collections mode: one banner for every source in no collection, each row
 * with where it may go, Place (previewed first: who gains it), and Keep
 * private, which is a recorded decision that stops the banner and the alert.
 * A source in a collection no chat holds is flagged with that collection.
 */
function UnplacedSourcesBanner({ report, onDone }: { report: PlacementReport; onDone: () => void }) {
  const unplaced = report.sources.filter((s) => s.collection_id === null);
  const stranded = report.sources.filter((s) => s.collection_id !== null);
  const names = new Map(report.collections.map((c) => [c.id, c.display_name]));
  const choices = report.collections.filter((c) => c.personal_member_id === null);
  if (report.sources.length === 0) return null;
  return (
    <div className="warning-bar placement-banner" role="status">
      {unplaced.length > 0 && (
        <>
          <p>
            <strong>{fmtInt(unplaced.length)} {unplaced.length === 1 ? "source is" : "sources are"} in no collection</strong>, so no chat can see{" "}
            {unplaced.length === 1 ? "it" : "them"} through a collection (keys that aren't limited to sources may still see it).{" "}
            <InfoTip label="sources in no collection">
              Put each in a collection (you'll see who gains it first), or keep it out of collections to stop this warning.
            </InfoTip>
          </p>
          <ul className="placement-rows">
            {unplaced.map((s) => <UnplacedRow key={s.id} source={s} collections={choices} onDone={onDone} />)}
          </ul>
        </>
      )}
      {stranded.length > 0 && (
        <ul className="placement-rows">
          {stranded.map((s) => {
            const name = names.get(s.collection_id!) ?? s.collection_id!;
            return (
              <li key={s.id} className="placement-row">
                <span className="placement-source"><strong>{s.id}</strong> <span className="muted small">({s.kind}, {fmtInt(s.pages)} documents)</span></span>
                <span>In {name}, but no chat sees {name} yet. To share it, tick {name} for a chat on the Collections page.</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function UnplacedRow({ source, collections, onDone }: {
  source: PlacementReport["sources"][number];
  collections: CollectionChoiceView[];
  onDone: () => void;
}) {
  const [target, setTarget] = useState("");
  const [preview, setPreview] = useState<PlacementPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selectId = `place-${source.id}`;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(actionError(e));
    } finally {
      setBusy(false);
    }
  };
  const choose = (value: string) => {
    setTarget(value);
    setPreview(null);
    if (value !== "") void run(async () => setPreview((await automationApi.previewPlacement(source.id, value)).diff));
  };
  // Applied at the revision the preview showed; anything moved since then refuses, and the preview is asked again.
  const place = () => run(async () => {
    if (preview === null) return;
    try {
      await withReauth(() => automationApi.placeSource(source.id, target, preview.revision));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setPreview((await automationApi.previewPlacement(source.id, target)).diff);
        throw new Error("Someone changed access since the preview, so nothing was moved. Check the updated list and try again.");
      }
      throw e;
    }
    onDone();
  });
  const keepPrivate = () => run(async () => {
    expectOk(await passkeyFetch(`/admin/api/sources/${encodeURIComponent(source.id)}/private-ok`, post({})));
    onDone();
  });
  return (
    <li className="placement-row">
      <span className="placement-source"><strong>{source.id}</strong> <span className="muted small">({source.kind}, {fmtInt(source.pages)} documents)</span></span>
      <span className="placement-controls">
        <label className="sr-only" htmlFor={selectId}>Collection for {source.id}</label>
        <select id={selectId} value={target} disabled={busy || collections.length === 0} onChange={(e) => choose(e.target.value)}>
          <option value="">{collections.length === 0 ? "No collection to put it in yet" : "Choose a collection…"}</option>
          {collections.map((c) => <option key={c.id} value={c.id}>{c.display_name} ({c.visibility === "open" ? AUTOMATIC : PICKED_CHATS})</option>)}
        </select>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || preview === null} onClick={place} aria-label={`Put it there: ${source.id}`}>Put it there</button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={keepPrivate} aria-label={`Keep out of collections: ${source.id}`}>Keep out</button>
      </span>
      {preview && <GainList source={source.id} preview={preview} />}
      {error && <p className="error-text" role="alert">{error}</p>}
    </li>
  );
}
