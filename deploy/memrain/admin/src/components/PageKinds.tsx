import { useId, useState } from "react";
import { kindsApi } from "../api-cards.ts";
import { useAsync } from "../hooks.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtInt } from "../lib/format.ts";
import { foldersOf, fromWord, NATURES, offerText, planText, type KindChange, type KindPlan, type KindsReport, type Nature, type PageKind } from "../lib/page-kinds.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { useListFilter } from "./ListFilter.tsx";
import { Section } from "./Tile.tsx";

/** What a dialog starts from: a kind that is there, or a new one with what is known of it. */
type Open = { mode: "edit"; kind: PageKind } | { mode: "remove"; kind: PageKind } | { mode: "add"; start: Partial<PageKind> };

/** The list of kinds with its page counts, what could be a kind, and every change: shown first, then done with the passkey. */
export function PageKinds({ say }: { say: (message: string) => void }) {
  const titleId = useId();
  const report = useAsync((signal) => kindsApi.list(signal), []);
  const [open, setOpen] = useState<Open | null>(null);
  return (
    <section className="panel feature-panel" aria-labelledby={titleId}>
      <div className="panel-head">
        <h2 className="panel-title" id={titleId}>Your kinds of pages</h2>
        <InfoTip label="Kinds of pages">
          The number is how many pages have the kind. Those that come with Memrain can only get another name. Diary and journal pages are
          private and stay as they are.
        </InfoTip>
      </div>
      <Section state={report}>{(r) => <Kinds r={r} open={setOpen} />}</Section>
      {open && <KindDialog open={open} onClose={() => setOpen(null)} onDone={(what) => { setOpen(null); say(what); report.reload(); }} />}
    </section>
  );
}

function Kinds({ r, open }: { r: KindsReport; open: (o: Open) => void }) {
  const list = useListFilter([...r.kinds].sort((a, b) => Number(a.built_in) - Number(b.built_in) || b.pages - a.pages), "Find a kind", (k) => `${k.many} ${k.one} ${k.name} ${k.aliases.join(" ")}`);
  const found = r.could_be_kinds.filter((o) => o.from === "folder");
  const ready = r.could_be_kinds.filter((o) => o.from === "ready");
  const odd = useListFilter(r.not_a_kind, "Find a word", (t) => t.type ?? "");
  const locked = (k: PageKind) => k.name === "diary" || k.name === "journal";
  return (
    <>
      {found.length > 0 && (
        <ul className="feature-items" aria-label="Folders that could be a kind">
          {found.map((o) => (
            <li key={o.kind.name} className="feature-item">
              <span className="feature-item-name">{offerText(o)}</span>
              <button type="button" className="btn btn-secondary btn-sm" aria-label={`Look at ${o.kind.many}`} onClick={() => open({ mode: "add", start: o.kind })}>Look</button>
            </li>
          ))}
        </ul>
      )}
      <div className="feature-links mb-3">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => open({ mode: "add", start: {} })}>Add a kind</button>
        {ready.map((o) => <button key={o.kind.name} type="button" className="btn btn-secondary btn-sm" onClick={() => open({ mode: "add", start: o.kind })}>Add {o.kind.many.toLowerCase()}</button>)}
      </div>
      {list.search}
      <ul className="feature-items" aria-label="Kinds of pages">
        {list.shown.map((k) => (
          <li key={k.name} className="feature-item">
            <span className="feature-item-name">{k.many} <span className="muted small">{fmtInt(k.pages)}</span></span>
            {!locked(k) && (
              <span className="feature-control">
                <button type="button" className="btn btn-secondary btn-sm" aria-label={`${k.built_in ? "Rename" : "Change"} ${k.many}`} onClick={() => open({ mode: "edit", kind: k })}>{k.built_in ? "Rename" : "Change"}</button>
                {!k.built_in && <button type="button" className="btn btn-secondary btn-sm" aria-label={`Remove ${k.many}`} onClick={() => open({ mode: "remove", kind: k })}>Remove</button>}
              </span>
            )}
          </li>
        ))}
      </ul>
      {list.more}
      {r.not_a_kind.length > 0 && (
        <>
          <h3 className="feature-name mt-4 mb-2">
            Words that are no kind{" "}
            <InfoTip label="Words that are no kind">An app or a person saved these pages with a word that is not on the list, often a misspelled one. They are found all the same.</InfoTip>
          </h3>
          {odd.search}
          <ul className="feature-items" aria-label="Words that are no kind">
            {odd.shown.map(({ type, pages }) => (
              <li key={type ?? ""} className="feature-item">
                <span className="feature-item-name">{type ?? "No word at all"} <span className="muted small">{fmtInt(pages)}</span></span>
                {type !== null && <button type="button" className="btn btn-secondary btn-sm" aria-label={`Make ${type} a kind`} onClick={() => open({ mode: "add", start: { name: type, one: fromWord(type) } })}>Make it a kind</button>}
              </li>
            ))}
          </ul>
          {odd.more}
        </>
      )}
    </>
  );
}

function KindDialog({ open, onClose, onDone }: { open: Open; onClose: () => void; onDone: (what: string) => void }) {
  const id = useId();
  const was: Partial<PageKind> = open.mode === "add" ? open.start : open.kind;
  const [one, setOne] = useState(was.one ?? "");
  const [many, setMany] = useState(was.many ?? "");
  const [nature, setNature] = useState<Nature>(was.nature ?? "page");
  const [folders, setFolders] = useState((was.folders ?? []).join(", "));
  const [move, setMove] = useState(open.mode === "add");
  const [moveWords, setMoveWords] = useState(false);
  const words = was.aliases ?? [];
  const [shown, setShown] = useState<{ changes: KindChange[]; plan: KindPlan } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const removing = open.mode === "remove";
  const nameOnly = open.mode === "edit" && open.kind.built_in;

  const change = (): KindChange => {
    if (removing) return { op: "remove", name: was.name };
    const named = { one, ...(many.trim() === "" ? {} : { many }), ...(was.name === undefined ? {} : { name: was.name }) };
    if (nameOnly) return { op: "change", ...named };
    return { op: open.mode === "add" ? "add" : "change", ...named, nature, folders: foldersOf(folders), move_pages: move && foldersOf(folders).length > 0, ...(moveWords ? { move_words: true } : {}) };
  };
  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await what(); } catch (e) { setShown(null); setError(errorSentence(e)); } finally { setBusy(false); }
  };
  const look = () => run(async () => {
    const changes = [change()];
    setShown({ changes, plan: await kindsApi.preview(changes) });
  });
  const apply = ({ changes, plan }: NonNullable<typeof shown>) => run(async () => {
    await withReauth(() => kindsApi.change(changes, plan.plan_hash));
    const kind = plan.changes[0]!.kind;
    onDone(removing ? `“${kind.many}” is removed.` : `“${kind.many}” is saved.`);
  });

  const title = removing ? `Remove “${open.kind.many}”?` : open.mode === "add" ? "Add a kind of page" : `${nameOnly ? "Rename" : "Change"} “${open.kind.many}”`;
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void (shown ? apply(shown) : look()); }}>
        {shown ? (
          <div className="dialog-text" role="status">
            {planText(shown.plan).map((s) => <p key={s}>{s}</p>)}
          </div>
        ) : removing ? <div className="dialog-text"><p>Its pages are not deleted. First see how many there are.</p></div> : (
          <>
            <div className="field field-wide mb-3">
              <label htmlFor={`${id}-one`}>One is called</label>
              <input id={`${id}-one`} required maxLength={60} placeholder="Contract" autoComplete="off" value={one} onChange={(e) => setOne(e.target.value)} />
            </div>
            <div className="field field-wide mb-3">
              <label htmlFor={`${id}-many`}>Several are called</label>
              <input id={`${id}-many`} maxLength={60} placeholder="Contracts" autoComplete="off" value={many} onChange={(e) => setMany(e.target.value)} />
            </div>
            {!nameOnly && (
              <>
                <div className="field field-wide mb-3">
                  <span className="label-row">
                    <label htmlFor={`${id}-nature`}>These pages are</label>
                    <InfoTip label="what these pages are">People, companies and things with a name are linked when another page mentions them. People and companies can also be the answer to “who knows about this”.</InfoTip>
                  </span>
                  <select id={`${id}-nature`} value={nature} onChange={(e) => setNature(e.target.value as Nature)}>
                    {NATURES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                  </select>
                </div>
                <div className="field field-wide mb-3">
                  <span className="label-row">
                    <label htmlFor={`${id}-folders`}>Folders</label>
                    <InfoTip label="folders">The first part of a page's address, such as contracts. New pages there get this kind by themselves. Put a comma between several.</InfoTip>
                  </span>
                  <input id={`${id}-folders`} placeholder="contracts" autoComplete="off" spellCheck={false} value={folders} onChange={(e) => setFolders(e.target.value)} />
                </div>
                <label className="checkbox-label"><input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} /> Also the notes that are in these folders now</label>
                {words.length > 0 && <label className="checkbox-label"><input type="checkbox" checked={moveWords} onChange={(e) => setMoveWords(e.target.checked)} /> Also the pages saved as {words.join(", ")}</label>}
              </>
            )}
          </>
        )}
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="dialog-actions">
          {shown && !removing ? <button type="button" className="btn btn-secondary" onClick={() => setShown(null)}>Back</button>
            : <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>}
          <button type="submit" className={`btn ${shown && removing ? "btn-danger" : "btn-primary"}`} disabled={busy}>{!shown ? "See what changes" : removing ? "Remove" : "Save"}</button>
        </div>
      </form>
    </Dialog>
  );
}
