import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { fmtInt } from "../lib/format.ts";
import { AUTOMATIC, PICKED_CHATS } from "../api-collections.ts";
import { gainingReaderLabel, type CollectionChoiceView, type ConnectPlacementBody, type PlacementPreview } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";
import { InfoTip } from "../components/InfoTip.tsx";

/** The select's value for "Keep out of collections for now"; no collection id can take it (ids are lowercase). */
const KEEP_PRIVATE = "__private";

/** Who gains `source`, as a count and a list that scrolls when it is long (a collection can reach 100+ chats). */
export function GainList({ source, preview }: { source: string; preview: PlacementPreview }) {
  const gain = preview.gain;
  if (gain.length === 0) {
    return <p className="hint placement-gain">No chat sees this collection yet, so no one gains <strong>{source}</strong>. To change that, tick the collection for a chat on the Collections page.</p>;
  }
  return (
    <div className="placement-gain">
      <p className="hint">
        <strong>{fmtInt(gain.length)} {gain.length === 1 ? "chat or member starts" : "chats or members start"}</strong> seeing <strong>{source}</strong>:
      </p>
      <ul className="channel-list placement-gain-list" aria-label={`Who gains ${source}`}>
        {gain.map((r) => <li key={`${r.kind}:${r.id}`}>{gainingReaderLabel(r)}</li>)}
      </ul>
    </div>
  );
}

/**
 * Where a source that sits in no collection goes, asked before a connect: a
 * required choice (nothing is preselected) of a collection or "Keep out of collections for now".
 * A collection is previewed at once, so the owner sees exactly who gains the
 * source before the provider's page opens. `onChange` gets the body the
 * connect sends, or null while no usable choice is made.
 */
export function PlacementField({ sourceId, collections, disabled, onChange }: {
  sourceId: string;
  collections: CollectionChoiceView[];
  disabled: boolean;
  onChange: (placement: ConnectPlacementBody | null) => void;
}) {
  const id = useId();
  const [value, setValue] = useState("");
  const [preview, setPreview] = useState<PlacementPreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setPreview(null);
    setError("");
    if (value === "" || value === KEEP_PRIVATE) {
      onChange(value === KEEP_PRIVATE ? { collection_id: null } : null);
      return;
    }
    onChange(null);
    setChecking(true);
    automationApi.previewPlacement(sourceId, value)
      .then((r) => {
        if (!live) return;
        setPreview(r.diff);
        onChange({ collection_id: value, expected_revision: r.diff.revision });
      })
      .catch((e: unknown) => { if (live) setError(actionError(e)); })
      .finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
    // onChange is the parent's setter; the choice and the source are what change the preview.
  }, [value, sourceId]);

  return (
    <div className="field connect-collection">
      <span className="label-row">
        <label htmlFor={id}>Collection</label>
        <InfoTip label="Collection">Choose a collection: you'll see who gains it before you connect.</InfoTip>
      </span>
      <select id={id} value={value} required disabled={disabled} aria-describedby={`${id}-hint`} onChange={(e) => setValue(e.target.value)}>
        <option value="" disabled>Choose where it goes…</option>
        {collections.map((c) => (
          <option key={c.id} value={c.id}>{c.display_name} ({c.visibility === "open" ? AUTOMATIC : PICKED_CHATS})</option>
        ))}
        <option value={KEEP_PRIVATE}>Keep out of collections for now</option>
      </select>
      <p className="hint" id={`${id}-hint`}>
        {value === KEEP_PRIVATE
          ? <>No chat sees <strong>{sourceId}</strong> through a collection until you put it in one (keys that aren't limited to sources may still see it). It stays on the list of sources in no collection.</>
          : <><strong>{sourceId}</strong> isn't in a collection yet, so no chat sees it through a collection (keys that aren't limited to sources may still see it).</>}
      </p>
      {checking && <p className="hint" role="status">Checking who would see it…</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {preview && <GainList source={sourceId} preview={preview} />}
    </div>
  );
}
