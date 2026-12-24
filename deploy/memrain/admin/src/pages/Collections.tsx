import { useCallback, useId, useMemo, useState, type FormEvent } from "react";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useListFilter } from "../components/ListFilter.tsx";
import { idFromName } from "../lib/access.ts";
import { Dialog } from "../components/Dialog.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { ChangeDialog, credentialNames, LOCK, SourceCollection } from "../components/CollectionChange.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import {
  AUTOMATIC,
  PICKED_CHATS,
  changes,
  collectionsApi,
  collectionsErrorText,
  plural,
  type CollectionChange,
  type CollectionsOverview,
  type CollectionView,
  type CredentialReadsView,
  visibilityText,
} from "../api-collections.ts";

type Pending = { title: string; explain?: string; change: CollectionChange; done: string };
type Ask = (p: Pending) => void;

/**
 * Sharing → Collections: which sources sit in which collection and which chats
 * see it. Every change goes through the same
 * preview, passkey and revision step. Visible words: "Automatic" is an open collection, "Only chats I
 * pick" a restricted one, "Private to <member>" a member's personal one.
 */
export function CollectionsPage() {
  const overview = useAsync<CollectionsOverview>(() => collectionsApi.overview(), []);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [creating, setCreating] = useState(false);
  const done = useCallback((message: string) => {
    setToast({ id: Date.now(), message });
    overview.reload();
  }, [overview.reload]);

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Collections{" "}
            <InfoTip label="Collections">
              A collection is a group of your sources, like a shared folder: for example Work holds your work mail and SharePoint.
              A chat (ChatGPT, Claude, an API key) sees only the collections you allow; a key that isn't limited to sources isn't bound
              by collections and is noted below the table. To let a chat see a collection, open
              “Which chats see which collections” below, pick whose chats to show, and tick the box.
            </InfoTip>
          </h1>
          <PageIntro>Group your sources into collections, then choose which chats see each one.</PageIntro>
        </div>
      </div>

      <Section state={overview}>
        {(v) => {
          if (!v.known) return <div className="warning-bar" role="status">Collections can't be shown right now, so nothing here can be changed: {v.reason ?? "Memrain could not read them."}</div>;
          if (v.model !== "collections") return <div className="warning-bar" role="status">Collections can't be shown right now, so nothing here can be changed: Memrain could not read how this brain shares sources.</div>;
          return (
            <>
              <CollectionsTable view={v} ask={setPending} onChanged={done} onCreate={() => setCreating(true)} />
              <Matrices view={v} ask={setPending} />
            </>
          );
        }}
      </Section>

      {pending && overview.data && (
        <ChangeDialog title={pending.title} explain={pending.explain} change={pending.change} names={credentialNames(overview.data)}
          onClose={() => setPending(null)} onDone={() => done(pending.done)} />
      )}
      {creating && <NewCollection onClose={() => setCreating(false)} onDone={done} />}
      <Toast toast={toast} onClose={() => setToast(null)} />
    </>
  );
}

/** What a collection is called on screen: a member's private one is "Private to <member>", whatever its stored name. */
const collName = (c: Pick<CollectionView, "display_name" | "personal_member_id">) => (c.personal_member_id ? `Private to ${c.personal_member_id}` : c.display_name);

function CollectionName({ c }: { c: CollectionView }) {
  if (!c.personal_member_id) return <>{c.display_name}</>;
  return (
    <span title={`${c.personal_member_id} and their own chats can see this, plus your own keys if “Owner reads members' personal data” is on.`}>
      {LOCK}{collName(c)}
    </span>
  );
}

/** How many chats set to every Automatic collection start seeing `c` when it becomes one: those whose member may use it and don't have it ticked. */
function openingReaders(view: CollectionsOverview, c: CollectionView): CredentialReadsView[] {
  return view.credentials.filter((x) => !x.unscoped && x.mode === "all_open" && x.ceiling.includes(c.id) && !x.grants.includes(c.id));
}

/** Sources in no collection the banner lists by name; the rest are counted. */
const UNPLACED_SHOWN = 10;

function CollectionsTable({ view, ask, onChanged, onCreate }: { view: CollectionsOverview; ask: Ask; onChanged: (m: string) => void; onCreate: () => void }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const groupName = (id: string) => view.groups.find((g) => g.id === id)?.display_name || id;
  const list = useListFilter(view.collections, "Find a collection or a source", (c) => `${collName(c)} ${c.id} ${c.sources.map((x) => x.id).join(" ")} ${c.groups.map(groupName).join(" ")}`);
  const loose = view.sources.filter((s) => s.collection_id === null);
  const unplaced = loose.length;
  const grouped = view.collections.some((c) => c.groups.length > 0);
  const visibility = (c: CollectionView) => {
    const opening = c.visibility === "restricted";
    const who = openingReaders(view, c);
    const sources = plural(c.sources.length, "source");
    ask({
      title: opening ? `Make ${c.display_name} Automatic?` : `Show ${c.display_name} only to chats you pick?`,
      explain: opening
        ? `${who.length === 0 ? "No chat starts" : plural(who.length, "chat starts", "chats start")} seeing its ${sources} now. A chat sees an Automatic collection when it is set to see every Automatic collection; later chats set that way see it too. A chat set to ticked collections only won't see it until you tick it.`
        : `Chats that saw it automatically stop seeing its ${sources}. Chats you ticked for ${c.display_name} keep it.`,
      change: changes.visibility(c.id, opening ? "open" : "restricted"),
      done: opening ? `${c.display_name} is Automatic now.` : `${c.display_name} is now shown only to chats you pick.`,
    });
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2 className="panel-title">Collections</h2>
        <button type="button" className="btn btn-primary btn-sm" onClick={onCreate}>New collection</button>
      </div>
      {unplaced > 0 && (
        <div className="warning-bar" role="status">
          {plural(unplaced, "source isn't", "sources aren't")} in any collection, so no chat sees {unplaced === 1 ? "it" : "them"} through one
          (keys that aren't limited to sources may still see {unplaced === 1 ? "it" : "them"}). Choose where {unplaced === 1 ? "it goes" : "they go"}:
          <ul className="unplaced-list">
            {loose.slice(0, UNPLACED_SHOWN).map((s) => (
              <li key={s.id}><span className="mono">{s.id}</span> <SourceCollection sourceId={s.id} view={view} onChanged={onChanged} /></li>
            ))}
          </ul>
          {unplaced > UNPLACED_SHOWN && <span className="small">And {unplaced - UNPLACED_SHOWN} more: find them on <a href="#connections">Sources</a>.</span>}
        </div>
      )}
      {view.collections.length === 0 ? <div className="empty-note">No collections yet. Click New collection to make one, then add sources to it.</div> : (
        <>
        {list.search}
        <div className="table-wrap">
          <table className="collections-table stack-table">
            <thead>
              <tr>
                <th scope="col">Collection</th>
                <th scope="col">
                  Who sees it{" "}
                  <InfoTip label="Who sees it">
                    <strong>{AUTOMATIC}</strong>: every chat set to “Every Automatic collection” sees it without ticking, including chats you add later
                    (your own new chats start that way).{" "}
                    <strong>{PICKED_CHATS}</strong>: only chats you tick for it see it. <strong>Private to a member</strong>: only that member and their own
                    chats see it{view.owner_reads_members ? ", and your own keys too, because “Owner reads members' personal data” is on" : ""}.
                  </InfoTip>
                </th>
                <th scope="col">Sources <InfoTip label="Sources">Click the sources to list them and move one.</InfoTip></th>
                {grouped && <th scope="col">Groups allowed</th>}<th scope="col">Chats that see it</th>
              </tr>
            </thead>
            <tbody>
              {list.shown.map((c) => {
                const open = expanded === c.id;
                const viaOpen = c.readers.length > 0 && c.readers.every((r) => r.via === "open");
                const next = c.visibility === "open" ? PICKED_CHATS : AUTOMATIC;
                const shown = c.sources.slice(0, 3).map((x) => x.id).join(", ");
                return [
                  <tr key={c.id}>
                    <th scope="row"><CollectionName c={c} /></th>
                    <td data-label="Who sees it">
                      {c.personal_member_id === null
                        ? (
                          <button type="button" className="collection-btn" aria-haspopup="dialog"
                            aria-label={`Who sees ${c.display_name}: ${visibilityText(c.visibility)}. Change to “${next}”`} onClick={() => visibility(c)}>
                            {visibilityText(c.visibility)} <span aria-hidden="true">▾</span>
                          </button>
                        )
                        : <span className="muted small">{c.personal_member_id} and their chats{view.owner_reads_members ? ", and your own keys" : ""}</span>}
                    </td>
                    <td data-label="Sources">
                      <button type="button" className="btn-link wrap-anywhere text-start" aria-expanded={open} aria-controls={`sources-${c.id}`}
                        aria-label={`${plural(c.sources.length, "source")} in ${collName(c)}${c.sources.length > 0 ? `: ${c.sources.map((x) => x.id).join(", ")}` : ""}`}
                        onClick={() => setExpanded(open ? null : c.id)}>
                        {c.sources.length === 0 ? "none" : shown}{c.sources.length > 3 ? ` +${c.sources.length - 3}` : ""} <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                      </button>
                    </td>
                    {grouped && (
                      <td data-label="Groups allowed">
                        {c.groups.length === 0 ? <span className="muted">none</span> : c.groups.map((g) => (
                          // A group grant left from an older brain: shown so it can be taken away, never added.
                          <span key={g} className="chip">
                            {groupName(g)}
                            <button type="button" className="chip-remove" aria-label={`Stop group ${groupName(g)} using ${c.display_name}`}
                              onClick={() => ask({ title: `Stop group ${groupName(g)} using ${c.display_name}?`, change: changes.grant(c.id, "group", g, false), done: `Group ${groupName(g)} can no longer use ${c.display_name}.` })}>×</button>
                          </span>
                        ))}
                      </td>
                    )}
                    <td className="num" data-label="Chats that see it">{c.readers.length}{viaOpen ? <span className="muted small"> (automatically)</span> : null}</td>
                  </tr>,
                  open && (
                    <tr key={`${c.id}-sources`} id={`sources-${c.id}`} className="group-edit-row">
                      <td colSpan={grouped ? 5 : 4}>
                        {c.sources.length === 0 ? <p className="muted small">{c.display_name} has no sources yet. Add one on Sources, or move one here from another collection.</p> : (
                          <ul className="link-list collection-sources">
                            {c.sources.map((s) => (
                              <li key={s.id}>
                                <span className="mono">{s.id}</span> <span className="muted small">{s.kind}</span>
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

function chatCell(c: CollectionView, cred: CredentialReadsView, view: CollectionsOverview): Cell {
  const who = cred.member === null ? "isn't linked to a member (it uses the owner's access)" : `belongs to ${view.members.find((m) => m.id === cred.member)?.display_name || cred.member}`;
  if (!cred.ceiling.includes(c.id)) {
    const tip = c.personal_member_id
      ? `Only ${c.personal_member_id} and their chats see it`
      : `${cred.name} may not use ${c.display_name}`;
    return { mark: "Not allowed", state: "outside", label: `Not allowed: ${cred.name} can't see ${collName(c)}: ${tip}`, tip, pending: null };
  }
  if (cred.grants.includes(c.id) && cred.mode === null) {
    // Not set up: the tick is kept but shows nothing until the chat's settings are saved.
    return { mark: "✓ paused", state: "open", label: `Stop ${cred.name} seeing ${c.display_name} (paused: this chat isn't set up yet, so it sees nothing)`, tip: "Paused until you choose what this chat sees", pending: { title: `Stop ${cred.name} seeing ${c.display_name}?`, change: changes.grant(c.id, cred.kind, cred.id, false), done: `${cred.name} no longer sees ${c.display_name}.` } };
  }
  if (cred.grants.includes(c.id)) {
    return { mark: "✓", state: "granted", label: `Stop ${cred.name} seeing ${c.display_name}`, pending: { title: `Stop ${cred.name} seeing ${c.display_name}?`, change: changes.grant(c.id, cred.kind, cred.id, false), done: `${cred.name} no longer sees ${c.display_name}.` } };
  }
  if (cred.mode === "all_open" && c.visibility === "open") {
    return { mark: "✓ auto", state: "open", label: `${cred.name} sees ${c.display_name} automatically (an Automatic collection)`, tip: `${c.display_name} is Automatic and ${cred.name} sees every Automatic collection. To stop it, change ${c.display_name} to “${PICKED_CHATS}”, or change what ${cred.name} sees with Permissions on Connect an app.`, pending: null };
  }
  const name = view.collections.find((x) => x.id === c.id)?.display_name ?? c.id;
  return { mark: "—", state: "none", label: `Let ${cred.name} see ${name}`, pending: { title: `Let ${cred.name} see ${name}?`, explain: `${cred.name} ${who}.`, change: changes.grant(c.id, cred.kind, cred.id, true), done: `${cred.name} can see ${name} now.` } };
}

function CellButton({ cell, ask, wide }: { cell: Cell; ask: Ask; wide?: boolean }) {
  return (
    <button type="button" className={`matrix-cell matrix-${cell.state}${wide ? " matrix-cell-wide" : ""}`} aria-label={cell.label} title={cell.tip ?? cell.label}
      disabled={cell.pending === null} onClick={() => cell.pending && ask(cell.pending)}>
      <span aria-hidden="true">{cell.mark}</span>
    </button>
  );
}

const NO_MEMBER = "__unbound";

function Matrices({ view, ask }: { view: CollectionsOverview; ask: Ask }) {
  const selectId = useId();
  const scoped = view.credentials.filter((c) => !c.unscoped);
  const holders = useMemo(() => {
    const ids = [...new Set(scoped.map((c) => c.member ?? NO_MEMBER))];
    return ids.sort((a, b) => (a === view.owner ? -1 : b === view.owner ? 1 : a.localeCompare(b)));
  }, [view]);
  const [picked, setMember] = useState(() => holders[0] ?? "");
  // A holder whose last chat went away (or none picked yet) falls back to the first holder after a reload.
  const member = holders.includes(picked) ? picked : holders[0] ?? "";
  const creds = scoped.filter((c) => (c.member ?? NO_MEMBER) === member);
  const unscoped = view.credentials.length - scoped.length;
  const label = (m: string) => {
    if (m === NO_MEMBER) return "Not linked to a member (uses the owner's access)";
    const name = view.members.find((x) => x.id === m)?.display_name ?? m;
    return m === view.owner && name.toLowerCase() !== "owner" ? `${name} (owner)` : name;
  };

  return (
    <section className="panel">
      <h2 className="panel-title label-row">
        Which chats see which collections
        <InfoTip label="Which chats see which collections">Tick a box to let a chat see a collection. You'll see who gains access before anything changes.</InfoTip>
      </h2>
      {/* Only an older brain holds chats of more than one person: then pick whose to show. */}
      {holders.length > 1 && (
        <div className="field matrix-member">
          <label htmlFor={selectId}>Whose chats</label>
          <select id={selectId} value={member} onChange={(e) => setMember(e.target.value)}>
            {holders.map((m) => <option key={m} value={m}>{label(m)}</option>)}
          </select>
        </div>
      )}
      {creds.length === 0 ? <div className="empty-note">No chat uses collections yet.</div> : (
        <Matrix view={view} columns={creds.map((c) => ({ key: `${c.kind}:${c.id}`, title: c.name, sub: c.mode === "all_open" ? "sees all Automatic" : c.mode === "selected" ? "sees only ticked" : "not set up: sees nothing" }))}
          cell={(c, key) => chatCell(c, creds.find((x) => `${x.kind}:${x.id}` === key)!, view)} ask={ask} caption={`What ${label(member)}'s chats see`} />
      )}
      {unscoped > 0 && <p className="muted small">{plural(unscoped, "key isn't", "keys aren't")} limited to any source, so collections don't apply to {unscoped === 1 ? "it" : "them"} and {unscoped === 1 ? "it isn't" : "they aren't"} listed here.</p>}
      <div className="legend-row">
        <ul className="muted small matrix-legend" aria-label="What the boxes mean">
          <li><strong>✓</strong> sees it</li>
          <li><strong>—</strong> doesn't see it</li>
          <li><strong>Not allowed</strong> can't be ticked</li>
        </ul>
        <InfoTip label="the boxes">
          <strong>✓</strong> Sees it (ticked). Click to take it away.{" "}
          <strong>✓ auto</strong> Sees it automatically: the collection is Automatic and this chat sees every Automatic collection.{" "}
          <strong>✓ paused</strong> Ticked, but this chat sees nothing until you choose what it sees: Connect an app, then Permissions.{" "}
          <strong>—</strong> Doesn't see it. Click to let it see.{" "}
          <strong>Not allowed</strong> This chat may not use this collection, or it is someone's private collection.
        </InfoTip>
      </div>
    </section>
  );
}

function Matrix({ view, columns, cell, ask, caption }: {
  view: CollectionsOverview;
  columns: Array<{ key: string; title: string; sub: string }>;
  cell: (c: CollectionView, column: string) => Cell;
  ask: Ask;
  caption: string;
}) {
  const rows = useListFilter(view.collections, "Find a collection", (c) => `${collName(c)} ${c.id}`);
  const cols = useListFilter(columns, "Find a chat", (c) => c.title);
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
                <th scope="row"><CollectionName c={c} /></th>
                {cols.shown.map((col) => <td key={col.key} className="matrix-td"><CellButton cell={cell(c, col.key)} ask={ask} /></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="matrix-accordion">
        {rows.shown.map((c) => (
          <details key={c.id} className="matrix-collection">
            <summary><CollectionName c={c} /></summary>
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

function NewCollection({ onClose, onDone }: { onClose: () => void; onDone: (m: string) => void }) {
  const idField = useId();
  const nameField = useId();
  const [name, setName] = useState("");
  // Null until the owner types one: it then follows the name.
  const [typedId, setTypedId] = useState<string | null>(null);
  const id = (typedId ?? idFromName(name)).trim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const visibility = f.get("visibility") === "open" ? "open" : "restricted";
    setBusy(true);
    setError("");
    try {
      await withReauth(() => collectionsApi.create(id, name.trim(), visibility));
      onDone(`${name.trim()} created. It is empty: add sources to it, then choose which chats see it.`);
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
        <div className="field field-wide mt-2">
          <span className="label-row">
            <label htmlFor={idField}>Short id</label>
            <InfoTip label="Short id">Made from the name. It stays the same when you rename the collection. Lowercase letters, digits and dashes.</InfoTip>
          </span>
          <input id={idField} required pattern="[a-z0-9][a-z0-9\-]{0,62}" autoComplete="off" spellCheck={false} value={id} onChange={(e) => setTypedId(e.target.value)} />
        </div>
        <fieldset className="reads-mode">
          <legend className="small">Who sees it</legend>
          <label className="checkbox-label"><input type="radio" name="visibility" value="restricted" defaultChecked /> {PICKED_CHATS}: a chat sees it only after you tick it for that chat</label>
          <label className="checkbox-label"><input type="radio" name="visibility" value="open" /> {AUTOMATIC}: every chat set to “Every Automatic collection” sees it without ticking, including chats you add later</label>
        </fieldset>
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="page-actions mt-3">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Create</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}
