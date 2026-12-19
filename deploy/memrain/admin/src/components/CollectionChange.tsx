import { useEffect, useId, useState } from "react";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import {
  AUTOMATIC,
  PICKED_CHATS,
  changes,
  collectionsApi,
  collectionsErrorText,
  isMoved,
  plural,
  readerLabel,
  type AccessDiff,
  type CollectionChange,
  type CollectionsOverview,
  type CredentialReadsView,
  type ReaderChangeRef,
  type ScopeMode,
  type WhoCanReadView,
} from "../api-collections.ts";

/** `kind:id` → a credential's name, for preview lines. */
export function credentialNames(view: CollectionsOverview | null): Map<string, string> {
  return new Map((view?.credentials ?? []).map((c) => [`${c.kind}:${c.id}`, c.name]));
}

function ChangeLines({ refs, gain, names, label }: { refs: ReaderChangeRef[]; gain: boolean; names: ReadonlyMap<string, string>; label: string }) {
  if (refs.length === 0) return null;
  return (
    <ul className="channel-list placement-gain-list collection-change-list" aria-label={label}>
      {refs.map((r) => (
        <li key={`${r.kind}:${r.id}:${r.member ?? ""}`}>
          {readerLabel(r, names)} <strong>{gain ? "starts" : "stops"} seeing {plural(r.sources.length, "source")}</strong>
          <span className="muted small">: {r.sources.join(", ")}</span>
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
  names: ReadonlyMap<string, string>;
  onClose: () => void;
  /** After a successful apply, with the line the page's toast shows. */
  onDone: (message: string) => void;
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
      await withReauth(() => collectionsApi.apply(change, diff.revision));
      const gained = diff.gain.reduce((n, r) => n + r.sources.length, 0);
      const lost = diff.lose.reduce((n, r) => n + r.sources.length, 0);
      onDone(gained + lost === 0 ? `${title.replace(/\?$/, "")}: done. No one gained or lost anything.` : `${title.replace(/\?$/, "")}: done.`);
      onClose();
    } catch (e) {
      if (isMoved(e) && onMoved) {
        onMoved();
        onClose();
      } else if (isMoved(e)) {
        setDiff(await collectionsApi.preview(change).catch(() => null));
        setError("Someone changed access while this was open, so nothing was changed. Check the updated list and apply again.");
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
      {!diff && !error && <p className="muted small" role="status">Checking who gains or loses access…</p>}
      {diff && (
        <div aria-live="polite">
          {diff.gain.length === 0 && diff.lose.length === 0 && <p className="dialog-text">No one gains or loses access right now.</p>}
          <ChangeLines refs={diff.gain} gain names={names} label="Who starts seeing" />
          <ChangeLines refs={diff.lose} gain={false} names={names} label="Who stops seeing" />
        </div>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      {widens && (
        <p className="muted small">
          {(diff?.gain.length ?? 0) > 0 ? "This gives someone more access" : "This gives more access to someone who is turned off now (it counts if they are turned back on)"}, so applying asks for your passkey.
        </p>
      )}
      <div className="page-actions mt-3">
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || diff === null || !diff.known} onClick={() => void apply()}>
          {busy ? "Applying…" : "Apply change"}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}

/** The padlock a member's private collection shows next to its name. */
export const LOCK = (
  <svg className="lock-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
    <path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor" />
  </svg>
);

/** A member's name from the overview, else the id. */
const memberName = (view: CollectionsOverview, id: string) => view.members.find((m) => m.id === id)?.display_name || id;

/** Who reads one source: members (as owner, through a group or their private collection) and chats (automatically or ticked). */
function WhoHasAccess({ sourceId, view }: { sourceId: string; view: CollectionsOverview }) {
  const [who, setWho] = useState<WhoCanReadView | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    collectionsApi.whoCanRead(sourceId).then((w) => { if (live) setWho(w); }, (e: unknown) => { if (live) setError(collectionsErrorText(e)); });
    return () => { live = false; };
  }, [sourceId]);

  const unscoped = who?.unscoped ?? [];
  const nobody = who?.known === true && (who.members ?? []).length === 0 && (who.credentials ?? []).length === 0;
  return (
    <section aria-label="Who has access" aria-live="polite">
      <h3 className="section-title">
        Who has access
        {who?.known && !nobody && (
          <>
            {" "}
            <InfoTip label="hidden parts">Folder rules and owner-only settings can still hide parts of it from these people.</InfoTip>
          </>
        )}
      </h3>
      {!who && !error && <p className="muted small" role="status">Checking who has access…</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {who && !who.known && (
        <p className="notice" role="status">Memrain couldn't check right now. That doesn't mean nobody has access. {who.reason ?? ""}</p>
      )}
      {nobody && (
        <div className="warning-bar" role="status">
          {unscoped.length > 0 ? "No member or chat has access through a collection." : "No one has access."} Put it in a collection to share it.
        </div>
      )}
      {who?.known && !nobody && (
        <ul className="link-list who-list">
          {(who.members ?? []).map((m) => (
            <li key={`m:${m.id}`}><span>{memberName(view, m.id)}</span> <span className="muted small">
              {m.via === "owner" ? "owner" : m.via === "personal" ? "their private collection" : `through ${m.groups.map((g) => view.groups.find((x) => x.id === g)?.display_name || g).join(", ")}`}
            </span></li>
          ))}
          {(who.credentials ?? []).map((c) => (
            <li key={`c:${c.kind}:${c.id}:${c.member ?? ""}`}><span className="mono">{c.name}</span> <span className="muted small">
              {c.via === "open" ? "chat, automatically" : "chat, ticked for it"}{c.member ? ` · ${memberName(view, c.member)}'s` : ""}
            </span></li>
          ))}
        </ul>
      )}
      {who?.known && unscoped.length > 0 && (
        <p className="notice" role="status">
          {plural(unscoped.length, "key isn't", "keys aren't")} limited to collections, so {unscoped.length === 1 ? "it" : "they"} may see it
          too, unless it is another member's private collection: <span className="mono">{unscoped.join(", ")}</span>
        </p>
      )}
    </section>
  );
}

/**
 * One source's collection and who has access, in one dialog: the list of
 * readers now, then a move to another collection (or out of every one) that
 * goes through the shared preview before anything changes.
 */
export function SourceAccessDialog({ sourceId, label, view, onClose, onDone }: {
  sourceId: string;
  /** What people call it (an account address); the source id when there is none. */
  label: string;
  view: CollectionsOverview;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const selectId = useId();
  const [target, setTarget] = useState<string | null | undefined>(undefined);
  const current = view.sources.find((s) => s.id === sourceId)?.collection_id ?? null;
  const here = current === null ? null : view.collections.find((c) => c.id === current) ?? null;
  const personal = here?.personal_member_id != null;
  const choices = view.collections.filter((c) => c.personal_member_id === null && c.id !== current);
  if (target !== undefined) {
    const name = target === null ? "no collection" : view.collections.find((c) => c.id === target)?.display_name ?? target;
    return (
      <ChangeDialog title={target === null ? `Take ${label} out of every collection?` : `Put ${label} in ${name}?`} change={changes.place(sourceId, target)}
        names={credentialNames(view)} onClose={onClose}
        onDone={() => onDone(target === null ? `${label} is in no collection now, so no chat sees it through a collection (keys not limited to sources may still see it).` : `${label} is in ${name} now.`)} />
    );
  }
  return (
    <Dialog title={`${label}: collection and access`} onClose={onClose}>
      <p className="dialog-text">
        {here === null
          ? <>In <strong>no collection</strong>: no chat sees it through a collection.</>
          : personal
            ? <>In <strong>{collectionLabel(here)}</strong>: only {memberName(view, here.personal_member_id!)} and their chats see it.</>
            : <>In <strong>{here.display_name}</strong> ({here.visibility === "open" ? AUTOMATIC : PICKED_CHATS}).</>}
        {sourceId !== label && <span className="muted small"> Saved in source <span className="mono">{sourceId}</span>.</span>}
      </p>
      <WhoHasAccess sourceId={sourceId} view={view} />
      {!personal && (
        <form onSubmit={(e) => { e.preventDefault(); const v = new FormData(e.currentTarget).get("target"); if (typeof v === "string" && v !== "") setTarget(v === "__none" ? null : v); }}>
          <div className="field field-wide mt-3">
            <label htmlFor={selectId}>Move it to</label>
            <select id={selectId} name="target" defaultValue="" required>
              <option value="" disabled>Choose a collection…</option>
              {choices.map((c) => <option key={c.id} value={c.id}>{c.display_name} — {c.visibility === "open" ? AUTOMATIC : PICKED_CHATS}</option>)}
              {current !== null && <option value="__none">Keep it out of every collection (keys not limited to sources may still see it)</option>}
            </select>
          </div>
          <div className="page-actions mt-3">
            <button type="submit" className="btn btn-primary btn-sm">Show who gains or loses</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button>
          </div>
        </form>
      )}
      {personal && (
        <div className="page-actions mt-3">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button>
        </div>
      )}
    </Dialog>
  );
}

const collectionLabel = (c: { display_name: string; personal_member_id: string | null }) =>
  c.personal_member_id ? `Private to ${c.personal_member_id}` : c.display_name;

/** A source's collection as one button: it names the collection and opens who has access and the move. */
export function SourceCollection({ sourceId, label, view, onChanged }: {
  sourceId: string;
  label?: string;
  view: CollectionsOverview;
  onChanged: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = view.sources.find((s) => s.id === sourceId)?.collection_id ?? null;
  const c = current === null ? null : view.collections.find((x) => x.id === current);
  const name = current === null ? "Not in a collection" : c ? collectionLabel(c) : current;
  const shown = label ?? sourceId;
  return (
    <>
      <button type="button" className={`collection-btn${current === null ? " collection-btn-warn" : ""}`} aria-haspopup="dialog"
        aria-label={`Collection and access for ${shown}: ${name}`} onClick={() => setOpen(true)}>
        {c?.personal_member_id ? LOCK : null}{name} <span aria-hidden="true">▾</span>
      </button>
      {open && <SourceAccessDialog sourceId={sourceId} label={shown} view={view} onClose={() => setOpen(false)}
        onDone={(m) => { setOpen(false); onChanged(m); }} />}
    </>
  );
}

const READS_SKELETON = <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>;

/**
 * A credential's "What this chat can see" section (its Reads): every open
 * ("Automatic") collection now and later, or only the ticked ones, plus the
 * restricted ones ticked for it; then the sources that gives, each with the
 * collection it comes through. Only collections its member may use are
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

  if (view === null) return <section className="facts-panel" aria-label="What this chat can see">{error ? <p className="error-text" role="alert">{error}</p> : READS_SKELETON}</section>;
  if (view.model !== "collections") {
    return (
      <section className="facts-panel" aria-label="What this chat can see">
        <h3 className="panel-title">
          What this chat can see{" "}
          <InfoTip label="switching to collections">Once you switch to collections on the Collections page, collections decide instead.</InfoTip>
        </h3>
        <p className="muted small">This chat sees the sources in its own list (below).</p>
      </section>
    );
  }
  const cred = view.credentials.find((c) => c.kind === kind && c.id === id && (member === undefined || c.member === member));
  const otherHolders = view.credentials.filter((c) => c.kind === kind && c.id === id && c !== cred).map((c) => c.member ?? "no member (owner's access)");
  if (!cred) {
    return (
      <section className="facts-panel" aria-label="What this chat can see">
        <h3 className="panel-title">What this chat can see</h3>
        <p className="warning-bar" role="status">
          Sees nothing through collections on its own.{" "}
          <InfoTip label="why it sees nothing">
            Either people sign in to it with their own account (each person then sees what they are allowed), or the member it belongs
            to is turned off.
          </InfoTip>
        </p>
      </section>
    );
  }
  const last = next?.last_change ?? null;
  return (
    <section className="facts-panel" aria-label="What this chat can see">
      <h3 className="panel-title">What this chat can see</h3>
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
          <InfoTip label="keys with the same name">Each still sees only what its member is allowed.</InfoTip>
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
        Not limited by collections. This key isn't limited to any source, so collections don't apply to it.{" "}
        <InfoTip label="keys not limited to sources">Other members' private sources stay closed to it.</InfoTip>
      </p>
    );
  }
  const reach = view.collections.filter((c) => cred.ceiling.includes(c.id));
  const open = reach.filter((c) => c.visibility === "open");
  const restricted = reach.filter((c) => c.visibility === "restricted");
  const byId = new Map(view.collections.map((c) => [c.id, c]));
  const toggle = (c: string, on: boolean) => setPicked((p) => { const n = new Set(p); if (on) n.add(c); else n.delete(c); return n; });
  const dirty = mode !== (cred.mode ?? "selected") || [...picked].sort().join() !== [...cred.grants].sort().join();
  const effective = cred.reads.flatMap((r) => (byId.get(r.collection)?.sources ?? []).map((s) => ({ source: s.id, collection: r.collection, via: r.via })));
  const check = (c: (typeof reach)[number], implied: boolean) => (
    <li key={c.id}>
      <label className="checkbox-label">
        <input type="checkbox" checked={implied || picked.has(c.id)} disabled={implied}
          onChange={(e) => toggle(c.id, e.target.checked)} aria-label={`See ${c.display_name}`} />
        {c.display_name} <span className="muted small">{plural(c.sources.length, "source")}{implied ? " · included automatically" : ""}</span>
      </label>
    </li>
  );

  return (
    <>
      {effective.length === 0 && <p className="warning-bar reads-nothing" role="status">Sees no collection, so this chat sees nothing right now.</p>}
      <fieldset className="reads-mode">
        <legend className="sr-only">What {cred.name} sees</legend>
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
          <h4 className="section-title reads-also">“{PICKED_CHATS}” collections: tick to let this chat see one</h4>
          <ul className="link-list reads-list">{restricted.map((c) => check(c, false))}</ul>
        </>
      )}
      {reach.length === 0 && <p className="muted small">This chat may not use any collection yet.</p>}
      <details>
        <summary>Sources it sees ({effective.length})</summary>
        <ul className="link-list">
          {effective.map((e) => (
            <li key={e.source}><span className="mono">{e.source}</span> <span className="muted small">
              from {byId.get(e.collection)?.display_name ?? e.collection} ({e.via === "open" ? "automatically" : "ticked"})
            </span></li>
          ))}
        </ul>
      </details>
      <div className="page-actions">
        <button type="button" className="btn btn-primary btn-sm" disabled={!dirty} onClick={() => setConfirm(true)}>Save what it sees</button>
      </div>
      {confirm && (
        <ChangeDialog
          title={`Change what ${cred.name} can see?`}
          // Grants outside the member's reach are not offered here and stay as they are (they read again if the reach returns).
          change={changes.reads(cred.kind, cred.id, mode, [...new Set([...[...picked].filter((c) => cred.ceiling.includes(c)), ...cred.grants.filter((c) => !cred.ceiling.includes(c))])].sort())}
          names={credentialNames(view)}
          onClose={() => setConfirm(false)}
          onMoved={onMoved}
          onDone={() => onSaved(mode === "all_open" ? `${cred.name} now sees every Automatic collection.` : `${cred.name} now sees only the ticked collections.`)}
        />
      )}
    </>
  );
}
