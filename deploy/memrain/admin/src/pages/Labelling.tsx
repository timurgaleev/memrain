import { useId, useRef, useState } from "react";
import { api } from "../api.ts";
import { usePagedList } from "../hooks.ts";
import { LoadMore } from "../components/LoadMore.tsx";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { workName } from "../lib/work-names.ts";
import { latestOnly, parseTagInput } from "../lib/labels.ts";
import type { EvalCandidate, EvalCandidateList, EvalPreview } from "../admin-types.ts";

type Split = "auto" | "dev" | "sealed";

export function LabellingPage() {
  const list = usePagedList<EvalCandidate, Pick<EvalCandidateList, "labels" | "capture" | "total">>(async (cursor, limit, signal) => {
    const { candidates, next_cursor, ...rest } = await api.evalCandidates({ limit, cursor }, signal);
    return { items: candidates, next: next_cursor, meta: rest };
  }, []);
  const [open, setOpen] = useState<EvalCandidate | null>(null);
  const [preview, setPreview] = useState<EvalPreview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [tagText, setTagText] = useState("");
  const [lang, setLang] = useState("en");
  const [split, setSplit] = useState<Split>("auto");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // A preview that returns after another query was opened (or the panel was
  // closed) belongs to that other query; showing it would let its documents be
  // saved as this query's labels.
  const previews = useRef(latestOnly());
  // True while the query opened last is still the open one; a save or dismiss
  // that finishes later must not close a query opened in the meantime.
  const stillOpen = useRef<() => boolean>(() => false);
  const now = Date.now();
  const id = useId();

  const close = () => {
    previews.current.start();
    setOpen(null);
  };

  const review = async (c: EvalCandidate) => {
    setError("");
    setOpen(c);
    setPreview(null);
    setPicked(new Set());
    const current = previews.current.start();
    stillOpen.current = current;
    try {
      const p = await api.evalPreview({ candidate_id: c.id });
      if (current()) setPreview(p);
    } catch (e) {
      if (current()) setError(e instanceof Error ? e.message : "The search results did not load.");
    }
  };

  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };

  const save = async () => {
    if (!open) return;
    const { tags, error: tagError } = parseTagInput(tagText);
    if (tagError) return setError(tagError);
    if (picked.size === 0) return setError("Tick at least one page that answers the search.");
    setBusy(true);
    setError("");
    const same = stillOpen.current;
    try {
      await api.evalLabel({
        candidate_id: open.id,
        expected_doc_ids: [...picked],
        tags,
        lang,
        ...(split === "auto" ? {} : { split }),
      });
      if (same()) close();
      list.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Your answer could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async (c: EvalCandidate) => {
    setError("");
    const same = open?.id === c.id ? stillOpen.current : () => false;
    try {
      await api.evalDismiss(c.id);
      if (same()) close();
      list.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The search could not be removed from the list.");
    }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Labelling{" "}
            <InfoTip label="Labelling">
              Open a search, mark every page that answers it, and save. The nightly quality check then measures whether those
              pages still come first. Leave the group on automatic: three in ten are kept aside for the final check. Saving
              searches for this list is set in <span className="mono">memrain.yml</span> on the server
              (<span className="mono">evalCapture.enabled</span>).
            </InfoTip>
          </h1>
          <PageIntro>For whoever looks after the quality of search: say which pages answer a real search, and Memrain checks every night that they still come first.</PageIntro>
        </div>
      </div>

      {error && <div className="tile-error tile-error-inline" role="alert"><span>{error}</span></div>}

      <Section state={list}>
        {({ items, meta: state }) => state && (
          <>
            <div className="empty-note">
              {state.labels.dev + state.labels.sealed} of {state.labels.target} searches answered, {state.labels.sealed} of them kept for the final check.{" "}
              {state.capture.enabled
                ? state.capture.scrub ? "New searches are saved here without personal data." : "New searches are saved here as they were typed, personal data included."
                : "New searches are not saved: whoever runs the server can turn that on."}
            </div>
            {open && (
              <section className="panel" aria-label="Search to answer">
                <h2 className="panel-title">{open.query}</h2>
                {preview === null ? (
                  <div className="empty-note">Searching…</div>
                ) : preview.results.length === 0 ? (
                  <div className="empty-note">This search finds nothing.</div>
                ) : (
                  <div className="table-wrap">
                    <table className="stack-table">
                      <thead><tr><th>Answers it</th><th>Page</th><th>Excerpt</th></tr></thead>
                      <tbody>
                        {preview.results.map((d) => (
                          <tr key={d.document_id}>
                            <td data-label="Answers it">
                              <input
                                type="checkbox"
                                aria-label={`${d.title ?? d.source_path} answers it`}
                                checked={picked.has(d.document_id)}
                                onChange={() => toggle(d.document_id)}
                              />
                            </td>
                            <td data-label="Page">{d.title ?? d.source_path}<div className="muted mono small">{d.source_path}</div></td>
                            <td data-label="Excerpt" className="muted">{d.snippet}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="connect-form">
                  <div className="field"><label htmlFor={`${id}-tags`}>Tags (optional)</label><input id={`${id}-tags`} value={tagText} onChange={(e) => setTagText(e.target.value)} placeholder="intent:topic kind:alias" /></div>
                  <div className="field"><label htmlFor={`${id}-lang`}>Language, two letters</label><input id={`${id}-lang`} value={lang} onChange={(e) => setLang(e.target.value.trim().toLowerCase())} maxLength={2} /></div>
                  <div className="field">
                    <label htmlFor={`${id}-group`}>Group</label>
                    <select id={`${id}-group`} value={split} onChange={(e) => setSplit(e.target.value as Split)}>
                      <option value="auto">Automatic</option>
                      <option value="dev">Everyday check</option>
                      <option value="sealed">Final check</option>
                    </select>
                  </div>
                  <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save answer"}</button>
                  <button className="btn btn-secondary" onClick={close}>Close</button>
                </div>
              </section>
            )}
            {items.length === 0 ? (
              <div className="empty-note">No searches are waiting.</div>
            ) : (
              <div className="table-wrap">
                <table className="stack-table">
                  <thead><tr><th>Search</th><th>Made with</th><th>When</th><th /></tr></thead>
                  <tbody>
                    {items.map((c) => (
                      <tr key={c.id} className={open?.id === c.id ? "active" : undefined}>
                        <th scope="row">{c.query}{!c.scrubbed && <div className="muted small">may hold personal data</div>}</th>
                        <td data-label="Made with">{workName(c.tool_name)}</td>
                        <td data-label="When">{fmtAgo(c.captured_at, now)}</td>
                        <td className="row-actions">
                          <button className="btn btn-secondary btn-sm" aria-label={`Answer ${c.query}`} onClick={() => review(c)}>Answer</button>
                          <button className="btn btn-secondary btn-sm" aria-label={`Remove ${c.query}`} onClick={() => dismiss(c)}>Remove</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <LoadMore list={list} left={state.total - items.length} />
          </>
        )}
      </Section>
    </>
  );
}
