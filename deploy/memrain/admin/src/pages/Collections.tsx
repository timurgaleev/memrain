import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { accessApi } from "../api-access.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useListFilter } from "../components/ListFilter.tsx";
import { idFromName, withFreeId, type SharingView } from "../lib/access.ts";
import { accessNames, appName, collectionName, grantSaid, listed, nameOf, readersLine, sourceReaders, sourceSentence, type Names, type Said } from "../lib/collections.ts";
import { Dialog } from "../components/Dialog.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { ChangeDialog, freeOf, LOCK, saidBy, SourceAccessDialog, SourceCollection, visibilityChange } from "../components/CollectionChange.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import {
  AUTOMATIC,
  PICKED_CHATS,
  changes,
  collectionsApi,
  collectionsErrorText,
  plural,
  type AccessDiff,
  type CollectionChange,
  type CollectionsOverview,
  type CollectionView,
  type CredentialReadsView,
  visibilityText,
} from "../api-collections.ts";

type Pending = { title: string; explain?: string; change: CollectionChange; done: string | ((did: AccessDiff) => Said) };
type Ask = (p: Pending) => void;

/**
 * Who can read what. First one sentence for a source, with the one
 * way to change it; for a wide screen the whole picture as tables of ticks.
 * Every change goes through the same preview, passkey and revision step.
 */
export function CollectionsPage({ start }: { /** The source a link asks about. */ start: string | null }) {
  const overview = useAsync<CollectionsOverview>(() => collectionsApi.overview(), []);
  // Which sources are marked “Only you”: the overview leaves it out.
  const sharing = useAsync<SharingView>(() => accessApi.sharing(), []);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [creating, setCreating] = useState(false);
  const [changing, setChanging] = useState<string | null>(null);
  const [table, setTable] = useState(false);
  const names = useMemo(() => accessNames(overview.data), [overview.data]);
  const done = useCallback((message: string, link?: Said["link"]) => {
    setToast({ id: Date.now(), message, ...(link ? { actionLabel: link.label, onAction: () => { location.hash = link.href; } } : {}) });
    overview.reload();
    sharing.reload();
  }, [overview.reload, sharing.reload]);

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">Who can read what</h1>
          <PageIntro>Choose a source, and one sentence says who can read it.</PageIntro>
        </div>
      </div>

      <Section state={overview}>
        {(v) => {
          if (!v.known) return <div className="warning-bar" role="status">Who can read what can't be shown right now, so nothing here can be changed: {v.reason ?? "Memrain could not read it."}</div>;
          if (v.model !== "collections") return <div className="warning-bar" role="status">Who can read what can't be shown right now, so nothing here can be changed: Memrain could not read how its sources are shared.</div>;
          return table ? (
            <>
              <p className="mb-3"><button type="button" className="btn-link" onClick={() => setTable(false)}>Back to one sentence at a time</button></p>
              <CollectionsTable view={v} names={names} ask={setPending} onChanged={done} onCreate={() => setCreating(true)} />
              <Matrices view={v} names={names} ask={setPending} />
            </>
          ) : (
            <Readers start={start} view={v} names={names} sharing={sharing.data} unread={sharing.status === "error" ? sharing.reload : null}
              onChange={setChanging} onTable={() => setTable(true)} onCreate={() => setCreating(true)} />
          );
        }}
      </Section>

      {changing !== null && overview.data?.known && (
        <SourceAccessDialog sourceId={changing} view={overview.data} onClose={() => setChanging(null)} onChanged={done} />
      )}
      {pending && (
        <ChangeDialog title={pending.title} {...(pending.explain ? { explain: pending.explain } : {})} change={pending.change} names={names}
          onClose={() => setPending(null)} onDone={(_, did) => { const s = saidBy(pending.done, did); done(s.text, s.link); }} />
      )}
      {creating && <NewCollection taken={(overview.data?.collections ?? []).map((c) => c.id)} onClose={() => setCreating(false)} onDone={done} />}
      <Toast toast={toast} onClose={() => setToast(null)} />
    </>
  );
}

/** One source at a time, then all of them as a list to pick from. */
function Readers({ start, view, names, sharing, unread, onChange, onTable, onCreate }: {
  start: string | null;
  view: CollectionsOverview;
  names: Names;
  /** Null until it answered. */
  sharing: SharingView | null;
  /** Set when it did not answer: reads it again. */
  unread: (() => void) | null;
  onChange: (sourceId: string) => void;
  onTable: () => void;
  onCreate: () => void;
}) {
  const field = useId();
  const [picked, setPicked] = useState("");
  const answer = useRef<HTMLParagraphElement>(null);
  const [opened, setOpened] = useState(0);
  // Picked from the list below: the answer is above, so go to it.
  useEffect(() => { if (opened > 0) { answer.current?.focus(); answer.current?.scrollIntoView({ block: "center" }); } }, [opened]);
  const open = (id: string) => { setPicked(id); setOpened((n) => n + 1); };
  const gone = start !== null && !view.sources.some((s) => s.id === start);
  useEffect(() => {
    if (start === null) return;
    // Gone: nothing is chosen until the person chooses, not even what the page showed before.
    if (gone) setPicked("");
    else open(start);
  }, [start, gone]);

  const ownerOnly = useMemo(() => new Set((sharing?.sources ?? []).filter((s) => s.owner_only).map((s) => s.id)), [sharing]);
  const own = useMemo(() => new Set(view.collections.filter((c) => c.personal_member_id !== null).map((c) => c.id)), [view]);
  const byName = (a: { id: string }, b: { id: string }) => nameOf(names, "source", a.id).localeCompare(nameOf(names, "source", b.id));
  const shared = view.sources.filter((s) => s.collection_id === null || !own.has(s.collection_id)).sort(byName);
  const spaces = view.sources.filter((s) => s.collection_id !== null && own.has(s.collection_id)).sort(byName);
  const loose = shared.filter((s) => s.collection_id === null);
  // Kept unread on purpose: the ones whose warning is hidden on Rules. Nothing is counted before both lists answered.
  const quiet = useAsync(() => accessApi.privateSources(), []);
  const meant = new Set((quiet.data?.private ?? []).map((s) => s.id));
  const asking = (quiet.data === null && quiet.status !== "error") || (sharing === null && unread === null);
  const waiting = new Set(asking ? [] : loose.filter((s) => !ownerOnly.has(s.id) && !meant.has(s.id)).map((s) => s.id));
  const source = view.sources.some((s) => s.id === picked) ? picked : gone ? "" : (shared[0] ?? spaces[0])?.id ?? "";

  return (
    <>
      {unread && (
        <div className="tile-error" role="alert">
          <span>Memrain could not check which sources only you read. Fewer apps than shown here may be able to read a source.</span>
          <button type="button" className="btn-link" onClick={unread}>Retry</button>
        </div>
      )}
      {quiet.status === "error" && (
        <div className="tile-error" role="alert">
          <span>Memrain could not check which sources are read by no app on purpose, so more may be shown as waiting than there are.</span>
          <button type="button" className="btn-link" onClick={quiet.reload}>Retry</button>
        </div>
      )}
      {gone && <p className="notice" role="status">The source this link was about is not here any more.{view.sources.length > 0 && " Choose another one below."}</p>}
      <section className="panel" aria-label="One at a time">
        {view.sources.length === 0 ? (
          <div className="empty-note">There is nothing to read yet. <a href="#connections">Connect an account</a> first, then come back to choose who can read it.</div>
        ) : (
          <>
            <div className="connect-form">
              <div className="field">
                <label htmlFor={field}>Source</label>
                <select id={field} value={source} onChange={(e) => setPicked(e.target.value)}>
                  {source === "" && <option value="">Choose…</option>}
                  {shared.map((s) => <option key={s.id} value={s.id}>{nameOf(names, "source", s.id)}</option>)}
                  {spaces.length > 0 && <optgroup label="Private spaces">{spaces.map((s) => <option key={s.id} value={s.id}>{nameOf(names, "source", s.id)}</option>)}</optgroup>}
                </select>
              </div>
            </div>
            {source !== "" && <SourceAnswer view={view} names={names} source={source} unread={waiting.has(source) ? "waits" : meant.has(source) ? "meant" : null} ownerOnly={ownerOnly} answer={answer} onChange={onChange} />}
          </>
        )}
      </section>

      <AllSources view={view} names={names} loose={loose} waiting={waiting} placed={shared.filter((s) => s.collection_id !== null)} spaces={spaces.length} ownerOnly={ownerOnly}
        onOpen={open} onChange={onChange} onTable={onTable} onCreate={onCreate} />
    </>
  );
}

function SourceAnswer({ view, names, source, unread, ownerOnly, answer, onChange }: {
  view: CollectionsOverview; names: Names; source: string; /** In no collection: nobody decided yet, or on purpose. */ unread: "waits" | "meant" | null; ownerOnly: ReadonlySet<string>; answer: React.RefObject<HTMLParagraphElement | null>; onChange: (id: string) => void;
}) {
  const r = sourceReaders(view, source, ownerOnly, names);
  const name = nameOf(names, "source", source);
  return (
    <>
      <p className="readers-sentence mt-3" ref={answer} tabIndex={-1} aria-live="polite">{sourceSentence(name, r)}</p>
      {r.state === "shared" && r.apps.length > 0 && <p className="muted small mt-1">You can always read it. Apps: {listed(r.apps)}.</p>}
      {r.state === "none" && unread === "waits" && <p className="muted small mt-1">Choose who can read it. If nobody should, hide its warning on <a href="#access">Rules</a>.</p>}
      {r.state === "none" && unread === "meant" && <p className="muted small mt-1">It stays so on purpose: its warning is hidden on <a href="#access">Rules</a>.</p>}
      {r.state === "owner" && <p className="muted small mt-1">It is marked “Only you” on <a href="#access">Rules</a>.</p>}
      {r.state === "private"
        ? <p className="muted small mt-1">A private space cannot be shared from here.</p>
        : <button type="button" className="btn btn-primary btn-sm mt-3" aria-haspopup="dialog" onClick={() => onChange(source)}>Change who can read</button>}
    </>
  );
}

function AllSources({ view, names, loose, waiting, placed, spaces, ownerOnly, onOpen, onChange, onTable, onCreate }: {
  view: CollectionsOverview; names: Names;
  loose: CollectionsOverview["sources"]; placed: CollectionsOverview["sources"]; spaces: number; ownerOnly: ReadonlySet<string>;
  /** The ones in no collection that nobody decided about yet. */
  waiting: ReadonlySet<string>;
  onOpen: (id: string) => void; onChange: (id: string) => void; onTable: () => void; onCreate: () => void;
}) {
  const line = (id: string) => readersLine(sourceReaders(view, id, ownerOnly, names));
  // What nobody was given yet comes first: it is the part that waits for a choice.
  const list = useListFilter([...loose.filter((s) => waiting.has(s.id)), ...loose.filter((s) => !waiting.has(s.id)), ...placed], "Find a source or an app", (s) => {
    const r = sourceReaders(view, s.id, ownerOnly, names);
    return `${nameOf(names, "source", s.id)} ${s.id} ${readersLine(r)} ${r.apps.join(" ")}`;
  });
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">All sources</h2>
        <span className="label-row">
          <button type="button" className="btn btn-secondary btn-sm desktop-only" onClick={onTable}>Show as a table</button>
          <button type="button" className="btn btn-secondary btn-sm" aria-haspopup="dialog" onClick={onCreate}>New collection</button>
          <InfoTip label="Collections">Sources with the same readers sit together in a collection, like a shared folder. Make one when no collection has the readers you want.</InfoTip>
        </span>
      </div>
      {waiting.size > 0 && (
        <div className="warning-bar" role="status">
          {plural(waiting.size, "source waits", "sources wait")} for you to choose who can read {waiting.size === 1 ? "it" : "them"}.
          {" "}If one is meant to stay that way, hide its warning on <a href="#access">Rules</a>.
        </div>
      )}
      {list.search}
      <ul className="line-list">
        {list.shown.map((s) => {
          const name = nameOf(names, "source", s.id);
          return (
            <li key={s.id}>
              <span title={s.id}>
                {name}
                <span className={`small line-sub ${waiting.has(s.id) ? "warn-text" : "muted"}`}>{line(s.id)}</span>
              </span>
              {s.collection_id === null
                ? <button type="button" className="btn btn-secondary btn-sm" aria-haspopup="dialog" aria-label={`Choose who can read ${name}`} onClick={() => onChange(s.id)}>Choose who can read</button>
                : <button type="button" className="btn btn-secondary btn-sm" aria-label={`Show who can read ${name}`} onClick={() => onOpen(s.id)}>Open</button>}
            </li>
          );
        })}
        {spaces > 0 && <li><span>{plural(spaces, "source sits", "sources sit")} in a private space<span className="muted small line-sub">No app reads it unless it belongs to the same person</span></span></li>}
      </ul>
      {list.more}
    </section>
  );
}

function CollectionName({ c, names }: { c: CollectionView; names: Names }) {
  if (c.personal_member_id === null) return <>{c.display_name}</>;
  return (
    <span title="A private space: only the person it belongs to and their own apps read it.">
      {LOCK}{collectionName(c, names)}
    </span>
  );
}

function CollectionsTable({ view, names, ask, onChanged, onCreate }: { view: CollectionsOverview; names: Names; ask: Ask; onChanged: (m: string) => void; onCreate: () => void }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const groupName = (id: string) => view.groups.find((g) => g.id === id)?.display_name || id;
  // A group's access left from an older server: shown so it can be taken away, never added.
  const grouped = view.collections.some((c) => c.groups.length > 0);
  const sourceName = (s: { id: string }) => nameOf(names, "source", s.id);
  const list = useListFilter(view.collections, "Find a collection or a source", (c) => `${collectionName(c, names)} ${c.id} ${c.sources.map((x) => `${sourceName(x)} ${x.id}`).join(" ")} ${c.groups.map(groupName).join(" ")}`);
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Collections</h2>
        <button type="button" className="btn btn-primary btn-sm" onClick={onCreate}>New collection</button>
      </div>
      <p className="hint">A collection holds sources that have the same readers, like a shared folder.</p>
      {view.collections.length === 0 ? <div className="empty-note">No collections yet. Click New collection to make one, then add sources to it.</div> : (
        <>
        {list.search}
        <div className="table-wrap">
          <table className="collections-table stack-table">
            <thead>
              <tr>
                <th scope="col">Collection</th>
                <th scope="col">
                  Which apps read it{" "}
                  <InfoTip label="Which apps read it">
                    <strong>{AUTOMATIC}</strong>: every app set to “Every Automatic collection” reads it without a tick, apps you add later too
                    (new apps start that way).{" "}
                    <strong>{PICKED_CHATS}</strong>: only apps you tick for it read it. An app without limits of its own is held back by none of this.
                  </InfoTip>
                </th>
                <th scope="col">Sources</th>
                {grouped && <th scope="col">Groups allowed</th>}<th scope="col" className="num">Apps that read it</th>
              </tr>
            </thead>
            <tbody>
              {list.shown.map((c) => {
                const open = expanded === c.id;
                const free = freeOf(view, c).length;
                const viaOpen = c.readers.length > 0 && c.readers.every((r) => r.via === "open");
                const next = c.visibility === "open" ? PICKED_CHATS : AUTOMATIC;
                const shown = c.sources.slice(0, 3).map(sourceName).join(", ");
                return [
                  <tr key={c.id}>
                    <th scope="row"><CollectionName c={c} names={names} /></th>
                    <td data-label="Which apps read it">
                      {c.personal_member_id === null
                        ? (
                          <button type="button" className="collection-btn" aria-haspopup="dialog"
                            aria-label={`Which apps read ${c.display_name}: ${visibilityText(c.visibility)}. Change to “${next}”`} onClick={() => ask(visibilityChange(view, c))}>
                            {visibilityText(c.visibility)} <span aria-hidden="true">▾</span>
                          </button>
                        )
                        : <span className="muted small">Only apps of the same person</span>}
                    </td>
                    <td data-label="Sources">
                      <button type="button" className="btn-link wrap-anywhere text-start" aria-expanded={open} aria-controls={`sources-${c.id}`}
                        aria-label={`${plural(c.sources.length, "source")} in ${collectionName(c, names)}${c.sources.length > 0 ? `: ${c.sources.map(sourceName).join(", ")}` : ""}`}
                        onClick={() => setExpanded(open ? null : c.id)}>
                        {c.sources.length === 0 ? "none" : shown}{c.sources.length > 3 ? ` +${c.sources.length - 3}` : ""} <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                      </button>
                    </td>
                    {grouped && (
                      <td data-label="Groups allowed">
                        {c.groups.length === 0 ? <span className="muted">none</span> : c.groups.map((g) => (
                          <span key={g} className="chip">
                            {groupName(g)}
                            <button type="button" className="chip-remove" aria-label={`Stop group ${groupName(g)} using ${c.display_name}`}
                              onClick={() => ask({ title: `Stop group ${groupName(g)} using ${c.display_name}?`, change: changes.grant(c.id, "group", g, false), done: `Group ${groupName(g)} can no longer use ${c.display_name}.` })}>×</button>
                          </span>
                        ))}
                      </td>
                    )}
                    <td className="num" data-label="Apps that read it">{c.readers.length}{viaOpen ? <span className="muted small"> (automatically)</span> : null}{free > 0 ? <span className="muted small"> and {free} without limits</span> : null}</td>
                  </tr>,
                  open && (
                    <tr key={`${c.id}-sources`} id={`sources-${c.id}`} className="group-edit-row">
                      <td colSpan={grouped ? 5 : 4}>
                        {c.sources.length === 0 ? <p className="muted small">{collectionName(c, names)} has no sources yet. Open a source and choose “Same readers as the collection”.</p> : (
                          <ul className="link-list collection-sources">
                            {c.sources.map((s) => (
                              <li key={s.id}>
                                <span title={s.id}>{sourceName(s)}</span>
                                <SourceCollection sourceId={s.id} view={view} onChanged={onChanged} />
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ),
                ];
              })}
            </tbody>
          </table>
        </div>
        {list.more}
        </>
      )}
    </section>
  );
}

/** One matrix cell: what it shows, its accessible name, and the change it opens (null: disabled). */
interface Cell {
  mark: string;
  label: string;
  state: "granted" | "open" | "none" | "outside";
  tip?: string;
  pending: Pending | null;
}

function appCell(c: CollectionView, cred: CredentialReadsView, view: CollectionsOverview, names: Names): Cell {
  const app = appName(cred, view, names);
  const name = collectionName(c, names);
  if (!cred.ceiling.includes(c.id)) {
    const tip = c.personal_member_id !== null ? "It is a private space" : `${app} may not use ${name}`;
    return { mark: "Not allowed", state: "outside", label: `Not allowed: ${app} can't read ${name}: ${tip}`, tip, pending: null };
  }
  const stop = { title: `Stop ${app} reading ${name}?`, change: changes.grant(c.id, cred.kind, cred.id, false), done: `${app} no longer reads ${name}.` };
  if (cred.grants.includes(c.id) && cred.mode === null) {
    // Not set up: the tick is kept but shows nothing until the app's settings are saved.
    return { mark: "✓ paused", state: "open", label: `Stop ${app} reading ${name} (paused: this app isn't set up yet, so it reads nothing)`, tip: "Paused until you choose what this app reads", pending: stop };
  }
  if (cred.mode === "all_open" && c.visibility === "open") {
    return { mark: "✓ auto", state: "open", label: `${app} reads ${name} by itself (an ${AUTOMATIC} collection)`, tip: `${name} is ${AUTOMATIC} and ${app} reads every ${AUTOMATIC} collection. To stop it, change ${name} to “${PICKED_CHATS}”, or change what ${app} reads on Apps.`, pending: null };
  }
  if (cred.grants.includes(c.id)) return { mark: "✓", state: "granted", label: `Stop ${app} reading ${name}`, pending: stop };
  return { mark: "—", state: "none", label: `Let ${app} read ${name}`, pending: { title: `Let ${app} read ${name}?`, change: changes.grant(c.id, cred.kind, cred.id, true), done: (did) => grantSaid(c, cred, app, did) } };
}

function CellButton({ cell, ask, wide }: { cell: Cell; ask: Ask; wide?: boolean }) {
  return (
    <button type="button" className={`matrix-cell matrix-${cell.state}${wide ? " matrix-cell-wide" : ""}`} aria-label={cell.label} title={cell.tip ?? cell.label}
      disabled={cell.pending === null} onClick={() => cell.pending && ask(cell.pending)}>
      <span aria-hidden="true">{cell.mark}</span>
    </button>
  );
}

// Your own apps and the ones bound to nobody, which read as you.
const YOURS = "__yours";

function Matrices({ view, names, ask }: { view: CollectionsOverview; names: Names; ask: Ask }) {
  const selectId = useId();
  const scoped = view.credentials.filter((c) => !c.unscoped);
  const holder = (c: CredentialReadsView) => (c.member === null || c.member === view.owner ? YOURS : c.member);
  const holders = useMemo(() => {
    const ids = [...new Set(scoped.map(holder))];
    return ids.sort((a, b) => (a === YOURS ? -1 : b === YOURS ? 1 : a.localeCompare(b)));
  }, [view]);
  const [picked, setMember] = useState(() => holders[0] ?? "");
  // A holder whose last app went away (or none picked yet) falls back to the first holder after a reload.
  const member = holders.includes(picked) ? picked : holders[0] ?? "";
  const creds = scoped.filter((c) => holder(c) === member);
  const unscoped = view.credentials.length - scoped.length;
  return (
    <section className="panel">
      <h2 className="panel-title label-row">
        Which apps read which collections
        <InfoTip label="Which apps read which collections">Tick a box to let an app read a collection. You see who gains access before anything changes.</InfoTip>
      </h2>
      {/* Only an older server holds apps of more than one person: then pick whose to show. */}
      {holders.length > 1 && (
        <div className="field matrix-member">
          <label htmlFor={selectId}>Whose apps</label>
          <select id={selectId} value={member} onChange={(e) => setMember(e.target.value)}>
            {holders.map((m) => <option key={m} value={m}>{m === YOURS ? "Yours" : nameOf(names, "member", m)}</option>)}
          </select>
        </div>
      )}
      {creds.length === 0 ? <div className="empty-note">No app uses collections yet.</div> : (
        <Matrix view={view} names={names} columns={creds.map((c) => ({ key: `${c.kind}:${c.id}`, title: c.name, sub: c.mode === "all_open" ? `reads all ${AUTOMATIC}` : c.mode === "selected" ? "reads only ticked" : "not set up: reads nothing" }))}
          cell={(c, key) => appCell(c, creds.find((x) => `${x.kind}:${x.id}` === key)!, view, names)} ask={ask} caption="What each app reads" />
      )}
      {unscoped > 0 && <p className="muted small">{plural(unscoped, "app has", "apps have")} no limits of {unscoped === 1 ? "its" : "their"} own, so collections don't hold {unscoped === 1 ? "it" : "them"} back and {unscoped === 1 ? "it isn't" : "they aren't"} listed here. Set limits on <a href="#agents">Apps</a>.</p>}
      <div className="legend-row">
        <ul className="muted small matrix-legend" aria-label="What the boxes mean">
          <li><strong>✓</strong> reads it</li>
          <li><strong>—</strong> doesn't read it</li>
          <li><strong>Not allowed</strong> can't be ticked</li>
        </ul>
        <InfoTip label="the boxes">
          <strong>✓</strong> Reads it (ticked). Click to take it away.{" "}
          <strong>✓ auto</strong> Reads it by itself: the collection is {AUTOMATIC} and this app reads every {AUTOMATIC} collection.{" "}
          <strong>✓ paused</strong> Ticked, but this app reads nothing until you choose what it reads on Apps.{" "}
          <strong>—</strong> Doesn't read it. Click to let it.{" "}
          <strong>Not allowed</strong> This app may not read this collection, or it is a private space.
        </InfoTip>
      </div>
    </section>
  );
}

function Matrix({ view, names, columns, cell, ask, caption }: {
  view: CollectionsOverview;
  names: Names;
  columns: Array<{ key: string; title: string; sub: string }>;
  cell: (c: CollectionView, column: string) => Cell;
  ask: Ask;
  caption: string;
}) {
  const rows = useListFilter(view.collections, "Find a collection", (c) => `${collectionName(c, names)} ${c.id}`);
  const cols = useListFilter(columns, "Find an app", (c) => c.title);
  return (
    <>
      <div className="list-searches">{rows.search}{cols.search}</div>
      <div className="table-wrap matrix-table">
        <table>
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">Collection</th>
              {cols.shown.map((col) => <th key={col.key} scope="col" className="matrix-head">{col.title}{col.sub && <span className="muted small matrix-sub"> {col.sub}</span>}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.shown.map((c) => (
              <tr key={c.id}>
                <th scope="row"><CollectionName c={c} names={names} /></th>
                {cols.shown.map((col) => <td key={col.key} className="matrix-td"><CellButton cell={cell(c, col.key)} ask={ask} /></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="matrix-accordion">
        {rows.shown.map((c) => (
          <details key={c.id} className="matrix-collection">
            <summary><CollectionName c={c} names={names} /></summary>
            <ul className="matrix-toggles">
              {cols.shown.map((col) => {
                const x = cell(c, col.key);
                return (
                  <li key={col.key}>
                    <span className="matrix-toggle-name">{col.title}{col.sub && <span className="muted small"> {col.sub}</span>}</span>
                    <CellButton cell={x} ask={ask} wide />
                  </li>
                );
              })}
            </ul>
          </details>
        ))}
      </div>
      {rows.more}
      {cols.more}
    </>
  );
}

function NewCollection({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (m: string) => void }) {
  const nameField = useId();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const visibility = f.get("visibility") === "open" ? "open" : "restricted";
    setBusy(true);
    setError("");
    try {
      // Ids starting "personal-" are kept for private spaces.
      const named = idFromName(name).startsWith("personal-") ? `shared ${name}` : name;
      await withFreeId(named, "collection", taken, (id) => withReauth(() => collectionsApi.create(id, name.trim(), visibility)));
      onDone(`${name.trim()} created. It is empty: open a source, then choose “Same readers as the collection”.`);
      onClose();
    } catch (err) {
      setError(collectionsErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="New collection" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)}>
        <div className="field field-wide">
          <label htmlFor={nameField}>Name</label>
          <input id={nameField} required maxLength={80} placeholder="Work" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <fieldset className="reads-mode">
          <legend className="small">Which apps read it</legend>
          <label className="checkbox-label"><input type="radio" name="visibility" value="restricted" defaultChecked /> {PICKED_CHATS}: an app reads it only after you tick it for that app</label>
          <label className="checkbox-label"><input type="radio" name="visibility" value="open" /> {AUTOMATIC}: every app set to “Every Automatic collection” reads it without a tick, apps you add later too</label>
        </fieldset>
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>Create</button>
        </div>
      </form>
    </Dialog>
  );
}
