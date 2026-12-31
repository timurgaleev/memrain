import { useEffect, useState, type ReactNode } from "react";
import { accessApi } from "../api-access.ts";
import { useAsync, type AsyncState } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { readerChangeText, accessErrorText, type ReaderChange, type SharingSource, type SharingView, type SourceFlag } from "../lib/access.ts";
import type { AccessRun } from "./Access.tsx";
import { isMoved, type CollectionsOverview } from "../api-collections.ts";
import { SourceCollection } from "../components/CollectionChange.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useListFilter } from "../components/ListFilter.tsx";

type Run = AccessRun;

const FLAGS: Record<SourceFlag, { title: string; explain: string; widens: (on: boolean) => boolean }> = {
  owner_only: {
    title: "Only you",
    explain: "Only you (this panel and your own keys) read it. Every other app loses it at once.",
    widens: (on) => !on,
  },
  federated: {
    title: "Apps without their own limits can read this",
    explain: "An app that was never set to particular sources reads it, along with the main notes.",
    widens: (on) => on,
  },
};
const ALWAYS_EXPLAIN = "It holds an address book. Only you ever read one, so this stays on.";
const PRIVATE_EXPLAIN = "No app reads this source and that is on purpose, so Memrain does not warn about it. This does not hide the source from anyone.";
const PRIVATE_TITLE = "Hide this warning";
const COLLECTION_EXPLAIN = "The set of sources it is shared with. Apps that may read the collection read the source. Click it to change who can read.";

type Pending = { source: SharingSource; flag: SourceFlag; on: boolean };

/** The (i) stays on the line of the last word: a line break before it would leave it alone below the heading. */
function Head({ title, children }: { title: string; children: ReactNode }) {
  const last = title.lastIndexOf(" ") + 1;
  return <th>{title.slice(0, last)}<span className="nowrap">{title.slice(last)} <InfoTip label={title}>{children}</InfoTip></span></th>;
}

/**
 * Each source's read flags, where they live: owner-only and federated
 * (previewed, then saved), and the private mark. A change that widens who
 * reads a source asks for the passkey.
 */
export function SourceFlagsPanel({ sharing, overview, nameOf, busy, run }: {
  sharing: SharingView; overview: AsyncState<CollectionsOverview>; nameOf: (sourceId: string) => string; busy: boolean; run: Run;
}) {
  const priv = useAsync(() => accessApi.privateSources(), []);
  const [pending, setPending] = useState<Pending | null>(null);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  // Once Memrain reads through collections, each source also shows the collection it sits in.
  const coll = overview.data?.model === "collections" && overview.data.known ? overview.data : null;
  const placed = (m: string) => { setToast({ id: Date.now(), message: m }); overview.reload(); };
  const list = useListFilter(sharing.sources, "Find a source", (s) => `${nameOf(s.id)} ${s.id} ${s.kind}`);
  const isPrivate = new Set((priv.data?.private ?? []).map((s) => s.id));

  const togglePrivate = (s: SharingSource, on: boolean) => void run(
    `private:${s.id}`,
    () => accessApi.setPrivate(s.id, on),
    () => (on ? `${nameOf(s.id)}: no warning while no app reads it.` : `${nameOf(s.id)}: Memrain warns again while no app reads it.`),
  ).then(() => priv.reload());

  return (
    <section className="panel">
      <h2 className="panel-title">Limits on one source</h2>
      <p className="dialog-text">These apply on top of <a href="#collections">Who can read what</a>. “Only you” wins over everything else.</p>
      <Section state={priv}>
        {() => (
          <div className="table-wrap">
            {list.search}
            <table className="stack-table">
              <thead>
                <tr>
                  <th>Source</th>
                  {coll && <Head title="Collection">{COLLECTION_EXPLAIN}</Head>}
                  <Head title={FLAGS.owner_only.title}>{FLAGS.owner_only.explain}</Head>
                  <Head title={FLAGS.federated.title}>{FLAGS.federated.explain}</Head>
                  <Head title={PRIVATE_TITLE}>{PRIVATE_EXPLAIN}</Head>
                </tr>
              </thead>
              <tbody>
                {list.shown.map((s) => (
                  <tr key={s.id}>
                    <th scope="row" title={s.id}>{nameOf(s.id)}</th>
                    {coll && <td data-label="Collection"><SourceCollection sourceId={s.id} view={coll} onChanged={placed} /></td>}
                    {(["owner_only", "federated"] as const).map((flag) => (
                      <td key={flag} data-label={FLAGS[flag].title}>
                        {flag === "federated" && s.id === "default" ? (
                          <span className="muted small">always</span>
                        ) : flag === "owner_only" && s.always_owner_only ? (
                          <>
                            <button type="button" className="switch-btn on" disabled aria-label={`${FLAGS.owner_only.title} for ${nameOf(s.id)}: always on`}>On</button>
                            {" "}<InfoTip label={`${FLAGS.owner_only.title} for ${nameOf(s.id)}`}>{ALWAYS_EXPLAIN}</InfoTip>
                          </>
                        ) : (
                          // One switch per flag: its word says the state, a click opens the preview of who gains or loses it.
                          <button type="button" className={`switch-btn${s[flag] ? " on" : ""}`} disabled={busy} aria-haspopup="dialog"
                            aria-label={`${FLAGS[flag].title} for ${nameOf(s.id)}: ${s[flag] ? "on" : "off"}. Turn ${s[flag] ? "off" : "on"}`}
                            onClick={() => setPending({ source: s, flag, on: !s[flag] })}>
                            {s[flag] ? "On" : "Off"}
                          </button>
                        )}
                      </td>
                    ))}
                    <td data-label={PRIVATE_TITLE}>
                      <button type="button" className={`switch-btn${isPrivate.has(s.id) ? " on" : ""}`} disabled={busy} aria-pressed={isPrivate.has(s.id)}
                        aria-label={`${PRIVATE_TITLE} for ${nameOf(s.id)}`} onClick={() => togglePrivate(s, !isPrivate.has(s.id))}>
                        {isPrivate.has(s.id) ? "On" : "Off"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.more}
          </div>
        )}
      </Section>
      {pending && <FlagDialog pending={pending} name={nameOf(pending.source.id)} busy={busy} run={run} onClose={() => setPending(null)} />}
      <Toast toast={toast} onClose={() => setToast(null)} />
    </section>
  );
}

function FlagDialog({ pending: { source, flag, on }, name, busy, run, onClose }: { pending: Pending; name: string; busy: boolean; run: Run; onClose: () => void }) {
  // A preview belongs to the inputs it was taken for: for any other it is no preview at all, so Save never sends one.
  const key = `${source.id}\n${flag}\n${on}`;
  const [preview, setPreview] = useState<{ key: string; change: ReaderChange } | null>(null);
  const change = preview?.key === key ? preview.change : null;
  const [error, setError] = useState("");
  const meta = FLAGS[flag];
  // More access whose gainers could not be worked out is not saved blind; turning access down always can be.
  const blind = change !== null && !change.unchanged && !change.known && meta.widens(on);

  const load = () => {
    let live = true;
    setPreview(null);
    setError("");
    accessApi.readers(source.id, flag, on).then((c) => { if (live) setPreview({ key, change: c }); }, (e: unknown) => { if (live) setError(accessErrorText(e)); });
    return () => { live = false; };
  };
  useEffect(load, [key]);

  const save = async () => {
    if (change === null) return;
    let moved = false;
    const r = await run(`flag:${source.id}:${flag}`,
      () => accessApi.setFlag(source.id, flag, on, change.fingerprint).catch((e: unknown) => { moved = isMoved(e); throw e; }),
      () => `${meta.title}: ${on ? "on" : "off"} for ${name}.`);
    if (r !== null) onClose();
    else if (moved) {
      // Show the new list, so the next save is for what it says.
      load();
      setError("The list changed. Check it again.");
    }
  };

  return (
    <Dialog title={`Turn ${on ? "on" : "off"} “${meta.title}” for ${name}?`} onClose={onClose}>
      <p className="dialog-text">{meta.explain}</p>
      {error && <p className="error-text" role="alert">{error}</p>}
      {!error && !change && <p className="muted small" aria-live="polite">Checking who reads it…</p>}
      {change && (
        <ul className="facts-preview" aria-live="polite">
          {readerChangeText(change).map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <p className="muted small">
        Commands on the server and this panel read every source either way.{meta.widens(on) ? " Saving asks for your passkey." : ""}
      </p>
      {blind && <p className="error-text" role="status">This gives more access and who would gain it is unknown, so it can't be saved here.</p>}
      <div className="dialog-actions">
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || change === null || change.unchanged || blind} onClick={() => void save()}>
          Turn {on ? "on" : "off"}
        </button>
      </div>
    </Dialog>
  );
}
