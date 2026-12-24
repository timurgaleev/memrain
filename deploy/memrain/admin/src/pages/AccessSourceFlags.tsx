import { useEffect, useState } from "react";
import { accessApi } from "../api-access.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { accessErrorText, readerChangeText, type ReaderChange, type SharingSource, type SharingView, type SourceFlag } from "../lib/access.ts";
import type { AccessRun } from "./Access.tsx";
import { collectionsApi, isMoved, type CollectionsOverview } from "../api-collections.ts";
import { SourceCollection } from "../components/CollectionChange.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { useListFilter } from "../components/ListFilter.tsx";

type Run = AccessRun;

const FLAGS: Record<SourceFlag, { title: string; explain: string; widens: (on: boolean) => boolean }> = {
  owner_only: {
    title: "Only you",
    explain: "Only you (your own keys and this panel) see it. Every other key and app loses it at once.",
    widens: (on) => !on,
  },
  federated: {
    title: "Open to keys with no list",
    explain: "Apps and keys that weren't set to particular sources see it, along with your main source.",
    widens: (on) => on,
  },
};
const PRIVATE_EXPLAIN = "You know no chat or app sees it, on purpose, so Memrain won't warn you about it. It doesn't hide the source from anyone.";
const PRIVATE_TITLE = "Don't warn";
const COLLECTION_EXPLAIN = "Where the source sits. A chat sees it only if it may see that collection; a key that isn't limited to sources may see it anyway.";

type Pending = { source: SharingSource; flag: SourceFlag; on: boolean };

/**
 * Each source's read flags, where they live: owner-only and federated
 * (previewed, then saved), and the private mark. A change that widens who
 * reads a source asks for the passkey.
 */
export function SourceFlagsPanel({ sharing, busy, run }: { sharing: SharingView; busy: boolean; run: Run }) {
  const priv = useAsync(() => accessApi.privateSources(), []);
  const overview = useAsync<CollectionsOverview>(() => collectionsApi.overview(), []);
  const [pending, setPending] = useState<Pending | null>(null);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  // Once the brain reads through collections, each source also shows the collection it sits in.
  const coll = overview.data?.model === "collections" && overview.data.known ? overview.data : null;
  const placed = (m: string) => { setToast({ id: Date.now(), message: m }); overview.reload(); };
  const list = useListFilter(sharing.sources, "Find a source", (s) => `${s.id} ${s.kind}`);
  const isPrivate = new Set((priv.data?.private ?? []).map((s) => s.id));

  const togglePrivate = (s: SharingSource, on: boolean) => void run(
    `private:${s.id}`,
    () => accessApi.setPrivate(s.id, on),
    () => (on ? `${s.id}: no warning while no chat sees it.` : `${s.id}: you are warned again while no chat sees it.`),
  ).then(() => priv.reload());

  return (
    <section className="panel">
      <h2 className="panel-title">Who sees each source</h2>
      <Section state={priv}>
        {() => (
          <div className="table-wrap">
            {list.search}
            <table className="stack-table">
              <thead>
                <tr>
                  <th>Source</th>
                  {coll && <th>Collection <InfoTip label="Collection">{COLLECTION_EXPLAIN}</InfoTip></th>}
                  <th>{FLAGS.owner_only.title} <InfoTip label={FLAGS.owner_only.title}>{FLAGS.owner_only.explain}</InfoTip></th>
                  <th>{FLAGS.federated.title} <InfoTip label={FLAGS.federated.title}>{FLAGS.federated.explain}</InfoTip></th>
                  <th>{PRIVATE_TITLE} <InfoTip label={PRIVATE_TITLE}>{PRIVATE_EXPLAIN}</InfoTip></th>
                </tr>
              </thead>
              <tbody>
                {list.shown.map((s) => (
                  <tr key={s.id}>
                    <th scope="row"><span className="mono">{s.id}</span> <span className="muted small">{s.kind}</span></th>
                    {coll && <td data-label="Collection"><SourceCollection sourceId={s.id} view={coll} onChanged={placed} /></td>}
                    {(["owner_only", "federated"] as const).map((flag) => (
                      <td key={flag} data-label={FLAGS[flag].title}>
                        {flag === "federated" && s.id === "default" ? (
                          <span className="muted small">always</span>
                        ) : (
                          // One switch per flag: its word says the state, a click opens the preview of who gains or loses it.
                          <button type="button" className={`switch-btn${s[flag] ? " on" : ""}`} disabled={busy} aria-haspopup="dialog"
                            aria-label={`${FLAGS[flag].title} for ${s.id}: ${s[flag] ? "on" : "off"}. Turn ${s[flag] ? "off" : "on"}`}
                            onClick={() => setPending({ source: s, flag, on: !s[flag] })}>
                            {s[flag] ? "On" : "Off"}
                          </button>
                        )}
                      </td>
                    ))}
                    <td data-label={PRIVATE_TITLE}>
                      <button type="button" className={`switch-btn${isPrivate.has(s.id) ? " on" : ""}`} disabled={busy} aria-pressed={isPrivate.has(s.id)}
                        aria-label={`${PRIVATE_TITLE} for ${s.id}`} onClick={() => togglePrivate(s, !isPrivate.has(s.id))}>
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
      {pending && <FlagDialog pending={pending} busy={busy} run={run} onClose={() => setPending(null)} />}
      <Toast toast={toast} onClose={() => setToast(null)} />
    </section>
  );
}

function FlagDialog({ pending: { source, flag, on }, busy, run, onClose }: { pending: Pending; busy: boolean; run: Run; onClose: () => void }) {
  const [change, setChange] = useState<ReaderChange | null>(null);
  const [error, setError] = useState("");
  const meta = FLAGS[flag];
  // More access whose gainers could not be worked out is not saved blind; turning access down always can be.
  const blind = change !== null && !change.unchanged && !change.known && meta.widens(on);

  const load = () => {
    let live = true;
    setChange(null);
    setError("");
    accessApi.readers(source.id, flag, on).then((c) => { if (live) setChange(c); }, (e: unknown) => { if (live) setError(accessErrorText(e)); });
    return () => { live = false; };
  };
  useEffect(load, [source.id, flag, on]);

  const save = async () => {
    if (change === null) return;
    let moved = false;
    const r = await run(`flag:${source.id}:${flag}`,
      () => accessApi.setFlag(source.id, flag, on, change.fingerprint).catch((e: unknown) => { moved = isMoved(e); throw e; }),
      () => `${meta.title} is ${on ? "on" : "off"} for ${source.id}.`);
    if (r !== null) onClose();
    else if (moved) {
      // Show the new list, so the next save is for what it says.
      load();
      setError("The list changed. Check it again.");
    }
  };

  return (
    <Dialog title={`Turn ${on ? "on" : "off"} “${meta.title}” for ${source.id}?`} onClose={onClose}>
      <p className="dialog-text">{meta.explain}</p>
      {error && <p className="error-text" role="alert">{error}</p>}
      {!error && !change && <p className="muted small" aria-live="polite">Checking who sees it…</p>}
      {change && (
        <ul className="facts-preview" aria-live="polite">
          {readerChangeText(change).map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      <p className="muted small">
        Commands on the server and this panel see every source either way.{meta.widens(on) ? " Saving asks for your passkey." : ""}
      </p>
      {blind && <p className="error-text" role="status">This gives more access and who would gain it is unknown, so it can't be saved here.</p>}
      <div className="page-actions mt-3">
        <button className="btn btn-primary btn-sm" disabled={busy || change === null || change.unchanged || blind} onClick={() => void save()}>
          Turn {on ? "on" : "off"}
        </button>
        <button className="btn btn-secondary btn-sm" onClick={onClose}>Cancel</button>
      </div>
    </Dialog>
  );
}
