import { useEffect, useId, useMemo, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { useListFilter } from "./ListFilter.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import {
  AUTOMATIC,
  PICKED_CHATS,
  changes,
  collectionsApi,
  collectionsErrorText,
  isMoved,
  plural,
  type AccessDiff,
  type CollectionChange,
  type CollectionsOverview,
  type CredentialReadsView,
  type FreeReader,
  type ReaderChangeRef,
  type ScopeMode,
} from "../api-collections.ts";
import { accessApi } from "../api-access.ts";
import { accessNames, appName, appNames, appRow, collectionName, grantSaid, listed, nameOf, readerName, readersLine, sourceReaders, sourceSentence, type Names, type Said } from "../lib/collections.ts";

function ChangeLines({ refs, gain, names, label }: { refs: ReaderChangeRef[]; gain: boolean; names: Names; label: string }) {
  if (refs.length === 0) return null;
  return (
    <ul className="channel-list placement-gain-list collection-change-list" aria-label={label}>
      {refs.map((r) => (
        <li key={`${r.kind}:${r.id}:${r.member ?? ""}`}>
          {readerName(r, names)} <strong>{gain ? "starts" : "stops"} reading {plural(r.sources.length, "source")}</strong>
          <span className="muted small">: {r.sources.map((id) => nameOf(names, "source", id)).join(", ")}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The one confirm step every collections change goes through: the preview of
 * exactly who gains and loses which sources, a passkey step-up when anyone
 * gains, then the apply at the revision the preview showed. A revision that
 * moved meanwhile is previewed again, never applied blind.
 */
export function ChangeDialog({ title, explain, change, names, onClose, onDone, onMoved }: {
  title: string;
  explain?: string;
  change: CollectionChange;
  names: Names;
  onClose: () => void;
  /** After a successful apply, with the line the page's toast shows and what the server says it did. */
  onDone: (message: string, did: AccessDiff) => void;
  /** A revision that moved before the apply: the caller reloads instead of a fresh preview here. */
  onMoved?: () => void;
}) {
  // A preview belongs to the change it was taken for: once the change differs it is no preview at all, so Apply
  // never sends an old revision with a change whose gains and losses were not shown.
  const key = `${change.path}\n${JSON.stringify(change.body)}`;
  const [preview, setPreview] = useState<{ key: string; diff: AccessDiff } | null>(null);
  const diff = preview?.key === key ? preview.diff : null;
  const setDiff = (d: AccessDiff | null) => setPreview(d === null ? null : { key, diff: d });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setPreview(null);
    setError("");
    collectionsApi.preview(change).then((d) => { if (live) setDiff(d); }, (e: unknown) => { if (live) setError(collectionsErrorText(e)); });
    return () => { live = false; };
  }, [key]);

  const apply = async () => {
    if (diff === null) return;
    setBusy(true);
    setError("");
    try {
      const did = await withReauth(() => collectionsApi.apply(change, diff.revision));
      const gained = did.gain.reduce((n, r) => n + r.sources.length, 0);
      const lost = did.lose.reduce((n, r) => n + r.sources.length, 0);
      onDone(gained + lost === 0 ? `${title.replace(/\?$/, "")}: done. No app gained or lost anything.` : `${title.replace(/\?$/, "")}: done.`, did);
      onClose();
    } catch (e) {
      if (isMoved(e) && onMoved) {
        onMoved();
        onClose();
      } else if (isMoved(e)) {
        setDiff(await collectionsApi.preview(change).catch(() => null));
        setError("Access changed while this was open, so nothing was changed. Check the updated list and apply again.");
      } else {
        setError(collectionsErrorText(e));
      }
    } finally {
      setBusy(false);
    }
  };

  const widens = (diff?.gain.length ?? 0) > 0 || diff?.widens === true;
  return (
    <Dialog title={title} onClose={onClose} wide>
      {explain && <p className="dialog-text">{explain}</p>}
      {!diff && !error && <p className="muted small" role="status">Checking which apps gain or lose access…</p>}
      {diff && (
        <div aria-live="polite">
          {diff.gain.length === 0 && diff.lose.length === 0 && <p className="dialog-text">No app gains or loses access right now.</p>}
          <ChangeLines refs={diff.gain} gain names={names} label="Who starts reading" />
          <ChangeLines refs={diff.lose} gain={false} names={names} label="Who stops reading" />
        </div>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      {widens && (
        <p className="muted small">
          {(diff?.gain.length ?? 0) > 0 ? "This gives more access" : "This allows more, even though no app starts reading right now"}, so applying asks for your passkey.
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn-primary" disabled={busy || diff === null || !diff.known} onClick={() => void apply()}>
          {busy ? "Applying…" : "Apply change"}
        </button>
      </div>
    </Dialog>
  );
}

/** The padlock a private collection shows next to its name. */
export const LOCK = (
  <svg className="lock-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
    <path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor" />
  </svg>
);

/** The sources marked “Only you”, which the collections overview leaves out. */
function useOwnerOnly(version: number) {
  const [ownerOnly, setOwnerOnly] = useState<ReadonlySet<string> | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    accessApi.sharing().then((v) => { if (live) setOwnerOnly(new Set(v.sources.filter((x) => x.owner_only).map((x) => x.id))); }, () => { if (live) setOwnerOnly("failed"); });
    return () => { live = false; };
  }, [version]);
  return ownerOnly;
}

type Pending = { title: string; explain?: string; change: CollectionChange; done: string | ((did: AccessDiff) => Said); moves?: true };

export const saidBy = (done: Pending["done"], did: AccessDiff): Said => (typeof done === "string" ? { text: done } : done(did));

/** One line of the list of readers: a tick, a name, and what the tick means for them. */
interface ReaderRow { key: string; name: string; note: string; on: boolean; locked: boolean; pending: Pending | null }

function ReaderList({ title, empty, search, rows, onPick }: { title: string; empty: React.ReactNode; search: string; rows: ReaderRow[]; onPick: (p: Pending) => void }) {
  // Who reads it now comes first, so a long list opens on the answer.
  const list = useListFilter([...rows].sort((a, b) => Number(b.on) - Number(a.on)), search, (r) => `${r.name} ${r.note}`);
  return (
    <section aria-label={title}>
      <h3 className="section-title">{title}</h3>
      {rows.length === 0 ? <p className="muted small">{empty}</p> : (
        <>
          {list.search}
          <ul className="link-list who-list">
            {list.shown.map((r) => (
              <li key={r.key}>
                <label className="checkbox-label">
                  {/* The tick follows what the server says, so it moves once the change is confirmed. */}
                  <input type="checkbox" checked={r.on} disabled={r.locked || r.pending === null} onChange={() => r.pending && onPick(r.pending)} />
                  <span>{r.name}{r.note && <span className="muted small"> {r.note}</span>}</span>
                </label>
              </li>
            ))}
          </ul>
          {list.more}
        </>
      )}
    </section>
  );
}

/**
 * Who can read one source, and every way to change it: ticks for apps, and
 * the collection it shares its readers with. Each change shows which apps
 * gain and lose before anything is saved.
 */
export function SourceAccessDialog({ sourceId, label, view, onClose, onChanged }: {
  sourceId: string;
  /** What people call it (an account address); the source's own name when there is none. */
  label?: string;
  view: CollectionsOverview;
  onClose: () => void;
  /** After a change, with the line that says what it did: the caller reads the view again and hands it down. */
  onChanged: (message: string, link?: Said["link"]) => void;
}) {
  const selectId = useId();
  const [pending, setPending] = useState<Pending | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const names = useMemo(() => accessNames(view), [view]);
  const ownerOnly = useOwnerOnly(view.revision);
  const name = label ?? nameOf(names, "source", sourceId);
  const current = view.sources.find((s) => s.id === sourceId)?.collection_id ?? null;
  const here = current === null ? null : view.collections.find((c) => c.id === current) ?? null;
  const personal = here !== null && here.personal_member_id !== null;
  const shut = ownerOnly instanceof Set ? ownerOnly : new Set<string>();
  const readers = sourceReaders(view, sourceId, shut, names);
  const choices = view.collections.filter((c) => c.personal_member_id === null && c.id !== current);
  const others = (here?.sources ?? []).filter((s) => s.id !== sourceId).map((s) => nameOf(names, "source", s.id));

  const move = (to: string | null) => {
    const target = to === null ? null : view.collections.find((c) => c.id === to);
    setPending({
      title: to === null ? `Stop sharing ${name}?` : `Put ${name} in ${target?.display_name ?? to}?`,
      explain: to === null ? "It leaves its collection. No app reads it through one; an app without limits of its own still can." : "From then on it has the same readers as everything else in that collection.",
      change: changes.place(sourceId, to),
      done: to === null ? `${name} is in no collection now.` : `${name} is in ${target?.display_name ?? to} now.`,
      moves: true,
    });
  };
  const appRows = here === null || personal ? [] : view.credentials.filter((c) => !c.unscoped).map((c): ReaderRow => {
    const { on, note, locked } = appRow(here, c, names);
    const app = appName(c, view, names);
    return {
      key: `${c.kind}:${c.id}:${c.member ?? ""}`, name: c.name, note, on, locked,
      pending: {
        title: on ? `Stop ${app} reading ${here.display_name}?` : `Let ${app} read ${here.display_name}?`,
        change: changes.grant(here.id, c.kind, c.id, !on), done: on ? `${app} no longer reads ${here.display_name}.` : (did) => grantSaid(here, c, app, did),
      },
    };
  });
  return (
    <>
      <Dialog title={`Who can read ${name}`} onClose={onClose} wide>
        <p className="dialog-text" aria-live="polite"><strong>{sourceSentence(name, readers)}</strong></p>
        {said && <p className="notice" role="status">{said.text}{said.link && <> <a href={said.link.href}>{said.link.label}</a></>}</p>}
        {ownerOnly === "failed" && <p className="notice" role="status">Memrain could not check whether this is marked “Only you”. If it is, no other app reads it, whatever is ticked here.</p>}
        {readers.state === "owner" && <div className="warning-bar" role="status">“Only you” is on for it, {readers.apps.length === 0 ? "so the ticks below count for nothing" : "so of the apps ticked below only the ones named above can read it"} until you turn that off on <a href="#access">Rules</a>.</div>}
        {personal && <p className="dialog-text">This is a private space. It cannot be shared from here.</p>}
        {here !== null && !personal && (
          <>
            <p className="dialog-text">
              {others.length === 0
                ? <>It sits in the collection <strong>{here.display_name}</strong>. Everything you put there gets the same readers.</>
                : <>It sits in the collection <strong>{here.display_name}</strong>, so a change here also counts for {listed(others)}.</>}
              {" "}Before anything is saved you see which apps gain and which lose access.
            </p>
            <ReaderList title="Apps" search="Find an app" rows={appRows} onPick={setPending} empty={<>No apps yet. <a href="#agents">Connect one</a> first.</>} />
            {readers.unlimited.length > 0 && <p className="muted small">Not in this list, since they have no limits of their own: {readers.unlimited.join(", ")}. Give each one limits under <a href="#agents">Apps</a>.</p>}
          </>
        )}
        {!personal && (
          <details className="advanced" open={here === null}>
            <summary>{here === null ? "Share it" : "Give it other readers"}</summary>
            {choices.length === 0 && here === null ? <p className="muted small">There is no collection to put it in yet. Make one with “New collection” on <a href="#collections" onClick={onClose}>Who can read what</a>.</p> : (
              <form onSubmit={(e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get("target"); if (typeof v === "string" && v !== "") move(v === "__none" ? null : v); }}>
                <div className="field field-wide">
                  <label htmlFor={selectId}>Same readers as the collection</label>
                  <select id={selectId} name="target" defaultValue="" required>
                    <option value="" disabled>Choose a collection…</option>
                    {choices.map((c) => <option key={c.id} value={c.id}>{c.display_name}: {collectionReaders(view, c, names)}</option>)}
                    {current !== null && <option value="__none">No collection: no app reads it through one</option>}
                  </select>
                </div>
                <button type="submit" className="btn btn-secondary btn-sm mt-2">Show which apps gain or lose</button>
              </form>
            )}
            {here !== null && (
              <p className="mt-3">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPending(visibilityChange(view, here))}>
                  {here.visibility === "open" ? "Stop new apps reading it by themselves" : "Let new apps read it by themselves"}
                </button>
              </p>
            )}
          </details>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
        </div>
      </Dialog>
      {pending && (
        <ChangeDialog title={pending.title} {...(pending.explain ? { explain: pending.explain } : {})} change={pending.change} names={names}
          onClose={() => setPending(null)}
          onDone={(_, did) => { const s = saidBy(pending.done, did); setSaid(s); onChanged(s.text, s.link); if (pending.moves) onClose(); }} />
      )}
    </>
  );
}

/** The apps without limits that read anything in a collection, each once. */
export function freeOf(view: CollectionsOverview, c: CollectionsOverview["collections"][number]): FreeReader[] {
  const inside = new Set(c.sources.map((s) => s.id));
  return [...new Map(view.sources.filter((s) => inside.has(s.id)).flatMap((s) => s.also.map((x) => [`${x.kind}:${x.id}:${x.member}`, x] as const))).values()];
}

/** Who reads what sits in a collection, as the short line of a list; an empty collection is asked the same way. */
export function collectionReaders(view: CollectionsOverview, c: CollectionsOverview["collections"][number], names: Names): string {
  const probe = "\0collection";
  const also = freeOf(view, c);
  return readersLine(sourceReaders({ ...view, sources: [{ id: probe, kind: "", collection_id: c.id, also }] }, probe, new Set(), names));
}

/** Turning a collection's “Automatic” on or off, with how many apps that reaches now. */
export function visibilityChange(view: CollectionsOverview, c: CollectionsOverview["collections"][number]): Pending {
  const opening = c.visibility === "restricted";
  const free = appNames(freeOf(view, c), accessNames(view));
  const start = view.credentials.filter((x) => !x.unscoped && x.mode === "all_open" && x.ceiling.includes(c.id) && !x.grants.includes(c.id)).length;
  return {
    title: opening ? `Make ${c.display_name} ${AUTOMATIC}?` : `Stop apps reading ${c.display_name} by themselves?`,
    explain: opening
      ? `${start === 0 ? "No app starts" : plural(start, "app starts", "apps start")} reading it now. Later, every app that may read all ${AUTOMATIC} collections reads this one too.`
      : `Apps that read it by themselves stop. Apps you ticked for ${c.display_name} keep it.${free.length === 0 ? "" : ` ${listed(free)} ${free.length === 1 ? "has" : "have"} no limits and still ${free.length === 1 ? "reads" : "read"} it.`}`,
    change: changes.visibility(c.id, opening ? "open" : "restricted"),
    done: opening ? `${c.display_name} is ${AUTOMATIC} now.` : `Apps no longer read ${c.display_name} by themselves.`,
  };
}

/** Who can read a source as one button: it names its collection and opens the readers and every way to change them. */
export function SourceCollection({ sourceId, label, view, onChanged }: {
  sourceId: string;
  label?: string;
  view: CollectionsOverview;
  onChanged: (message: string, link?: Said["link"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const names = useMemo(() => accessNames(view), [view]);
  const current = view.sources.find((s) => s.id === sourceId)?.collection_id ?? null;
  const c = current === null ? null : view.collections.find((x) => x.id === current);
  const name = current === null ? readersLine(sourceReaders(view, sourceId, new Set(), names)) : c ? collectionName(c, names) : current;
  return (
    <>
      <button type="button" className={`collection-btn${current === null ? " collection-btn-warn" : ""}`} aria-haspopup="dialog"
        aria-label={`Who can read ${label ?? nameOf(names, "source", sourceId)}: ${name}. Change`} onClick={() => setOpen(true)}>
        {c?.personal_member_id ? LOCK : null}{name} <span aria-hidden="true">▾</span>
      </button>
      {open && <SourceAccessDialog sourceId={sourceId} {...(label === undefined ? {} : { label })} view={view} onClose={() => setOpen(false)} onChanged={onChanged} />}
    </>
  );
}

const READS_SKELETON = <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>;

/**
 * A credential's "What it can see" section (its Reads): every open
 * ("Automatic") collection now and later, or only the ticked ones, plus the
 * restricted ones ticked for it; then the sources that gives, each with the
 * collection it comes through. Only collections it may use are
 * offered. Saved through the shared preview.
 */
export function CredentialReads({ kind, id, member, onModel }: {
  kind: CredentialReadsView["kind"];
  id: string;
  /** The holder this row reads as; a token name can sit on rows of different holders, each with its own reach. */
  member?: string | null;
  /** Which model the brain reads through, once known: the caller freezes its own source list in collections mode. */
  onModel?: (model: CollectionsOverview["model"]) => void;
}) {
  const [view, setView] = useState<CollectionsOverview | null>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  // After a 409: the fresh overview waits behind "Changed by X at T. Reload." so unsaved choices are not dropped silently.
  const [next, setNext] = useState<CollectionsOverview | null>(null);
  const load = () => collectionsApi.overview().then((v) => { setView(v); setError(""); }, (e: unknown) => setError(collectionsErrorText(e)));
  useEffect(() => { void load(); }, [kind, id]);
  useEffect(() => { if (view) onModel?.(view.model === "collections" ? "collections" : "legacy"); }, [view?.model]);

  if (view === null) return <section className="facts-panel" aria-label="What it can see">{error ? <p className="error-text" role="alert">{error}</p> : READS_SKELETON}</section>;
  if (view.model === "collections" && !view.known) {
    return (
      <section className="facts-panel" aria-label="What it can see">
        <h3 className="panel-title">What it can see</h3>
        <p className="error-text" role="alert">Memrain could not read which collections it sees. Reload the page to try again.</p>
      </section>
    );
  }
  if (view.model !== "collections") {
    return (
      <section className="facts-panel" aria-label="What it can see">
        <h3 className="panel-title">
          What it can see{" "}
          <InfoTip label="switching to collections">Once this server shares by collections, collections decide instead.</InfoTip>
        </h3>
        <p className="muted small">It sees the sources in its own list (below).</p>
      </section>
    );
  }
  const cred = view.credentials.find((c) => c.kind === kind && c.id === id && (member === undefined || c.member === member));
  const otherHolders = view.credentials.filter((c) => c.kind === kind && c.id === id && c !== cred).map((c) => c.member === null || c.member === view.owner ? "you" : nameOf(accessNames(view), "member", c.member));
  if (!cred) {
    return (
      <section className="facts-panel" aria-label="What it can see">
        <h3 className="panel-title">What it can see</h3>
        <p className="warning-bar" role="status">
          This app can read nothing by itself.{" "}
          <InfoTip label="why it sees nothing">
            Either it is signed in to with an account of its own, or the person it belongs to is turned off.
          </InfoTip>
        </p>
      </section>
    );
  }
  const last = next?.last_change ?? null;
  return (
    <section className="facts-panel" aria-label="What it can see">
      <h3 className="panel-title">What it can see</h3>
      {toast && <p className="notice" role="status">{toast}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {next && (
        <p className="warning-bar" role="alert">
          {last ? `${last.actor} changed access at ${last.at}. Reload to see the latest.` : "Access changed since you opened this. Reload to see the latest."}{" "}
          <button type="button" className="btn-link" onClick={() => { setView(next); setNext(null); }}>Reload</button>
        </p>
      )}
      {otherHolders.length > 0 && (
        <p className="notice">
          Keys with this name also belong to {otherHolders.join(", ")}. The choices below apply to all of them.{" "}
          <InfoTip label="keys with the same name">Each still sees only what the person it belongs to is allowed.</InfoTip>
        </p>
      )}
      <ReadsEditor key={view.revision} view={view} cred={cred}
        onSaved={(m) => { setToast(m); void load(); }}
        onMoved={() => { setToast(""); collectionsApi.overview().then(setNext, (e: unknown) => setError(collectionsErrorText(e))); }} />
    </section>
  );
}

function ReadsEditor({ view, cred, onSaved, onMoved }: {
  view: CollectionsOverview;
  cred: CredentialReadsView;
  onSaved: (m: string) => void;
  onMoved: () => void;
}) {
  const name = useId();
  const [mode, setMode] = useState<ScopeMode>(cred.mode ?? "selected");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(cred.grants));
  const [confirm, setConfirm] = useState(false);
  if (cred.unscoped) {
    return (
      <p className="notice" role="status">
        Not limited by collections. This key isn't limited to any source, so collections don't apply to it.
      </p>
    );
  }
  const reach = view.collections.filter((c) => cred.ceiling.includes(c.id));
  const open = reach.filter((c) => c.visibility === "open");
  const restricted = reach.filter((c) => c.visibility === "restricted");
  const byId = new Map(view.collections.map((c) => [c.id, c]));
  const names = accessNames(view);
  const toggle = (c: string, on: boolean) => setPicked((p) => { const n = new Set(p); if (on) n.add(c); else n.delete(c); return n; });
  const app = appName(cred, view, names);
  // Not set up yet: the ticks shown count for nothing until they are saved once.
  const dirty = cred.mode === null || mode !== cred.mode || [...picked].sort().join() !== [...cred.grants].sort().join();
  const effective = cred.reads.flatMap((r) => (byId.get(r.collection)?.sources ?? []).map((s) => ({ source: s.id, collection: r.collection, via: r.via })));
  const check = (c: (typeof reach)[number], implied: boolean) => (
    <li key={c.id}>
      <label className="checkbox-label">
        <input type="checkbox" checked={implied || picked.has(c.id)} disabled={implied}
          onChange={(e) => toggle(c.id, e.target.checked)} aria-label={`See ${collectionName(c, names)}`} />
        {collectionName(c, names)} <span className="muted small">{plural(c.sources.length, "source")}{implied ? " · included automatically" : ""}</span>
      </label>
    </li>
  );

  return (
    <>
      {effective.length === 0 && <p className="warning-bar reads-nothing" role="status">It sees no collection, so it sees nothing right now.</p>}
      <fieldset className="reads-mode">
        <legend className="sr-only">What {app} sees</legend>
        <span className="label-row">
          <label className="checkbox-label"><input type="radio" name={name} checked={mode === "all_open"} onChange={() => setMode("all_open")} />
            Every Automatic collection, now and in future</label>
          <InfoTip label="Every Automatic collection">
            It sees every Automatic collection, including ones you make later. Tick “{PICKED_CHATS}” collections below to add them too.
          </InfoTip>
        </span>
        <span className="label-row">
          <label className="checkbox-label"><input type="radio" name={name} checked={mode === "selected"} onChange={() => setMode("selected")} />
            Only the collections I tick</label>
          <InfoTip label="Only the collections I tick">
            It sees only the collections ticked below. A new collection stays hidden from it until you tick it here.
          </InfoTip>
        </span>
      </fieldset>
      {open.length > 0 && (
        <>
          <h4 className="section-title reads-also">Automatic collections</h4>
          <ul className="link-list reads-list">{open.map((c) => check(c, mode === "all_open"))}</ul>
        </>
      )}
      {restricted.length > 0 && (
        <>
          <h4 className="section-title reads-also">“{PICKED_CHATS}” collections: tick to let it see one</h4>
          <ul className="link-list reads-list">{restricted.map((c) => check(c, false))}</ul>
        </>
      )}
      {reach.length === 0 && <p className="muted small">This app may not use any collection yet.</p>}
      <details>
        <summary>Sources it sees ({effective.length})</summary>
        <ul className="link-list">
          {effective.map((e) => (
            <li key={e.source}><span title={e.source}>{nameOf(names, "source", e.source)}</span> <span className="muted small">
              from {byId.has(e.collection) ? collectionName(byId.get(e.collection)!, names) : e.collection} ({e.via === "open" ? "automatically" : "ticked"})
            </span></li>
          ))}
        </ul>
      </details>
      <div className="page-actions">
        <button type="button" className="btn btn-primary btn-sm" disabled={!dirty} onClick={() => setConfirm(true)}>Save what it sees</button>
      </div>
      {confirm && (
        <ChangeDialog
          title={`Change what ${app} can see?`}
          // Grants outside its reach are not offered here and stay as they are (they read again if the reach returns).
          change={changes.reads(cred.kind, cred.id, mode, [...new Set([...[...picked].filter((c) => cred.ceiling.includes(c)), ...cred.grants.filter((c) => !cred.ceiling.includes(c))])].sort())}
          names={names}
          onClose={() => setConfirm(false)}
          onMoved={onMoved}
          onDone={() => onSaved(mode === "all_open" ? `${app} now sees every Automatic collection.` : `${app} now sees only the ticked collections.`)}
        />
      )}
    </>
  );
}
