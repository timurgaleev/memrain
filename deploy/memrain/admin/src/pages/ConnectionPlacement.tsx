import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { fmtInt } from "../lib/format.ts";
import { AUTOMATIC, PICKED_CHATS } from "../api-collections.ts";
import { gainingReaderLabel, type CollectionChoiceView, type ConnectPlacementBody, type PlacementPreview } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";
import { InfoTip } from "../components/InfoTip.tsx";

/** The select's value for "Don't share it for now"; no collection id can take it (ids are lowercase). */
const KEEP_PRIVATE = "__private";

/** Who gains `source`, as a count and a list that scrolls when it is long (a collection can reach 100+ apps). */
export function GainList({ source, preview }: { source: string; preview: PlacementPreview }) {
  const gain = preview.gain;
  if (gain.length === 0) {
    return <p className="hint placement-gain">Nobody reads this collection yet, so nobody starts reading <strong>{source}</strong>. To change that, open the collection under <a href="#collections">Who can read what</a> and tick who may read it.</p>;
  }
  return (
    <div className="placement-gain">
      <p className="hint">
        <strong>{fmtInt(gain.length)} {gain.length === 1 ? "app or person starts" : "apps or people start"}</strong> reading <strong>{source}</strong>:
      </p>
      <ul className="channel-list placement-gain-list" aria-label={`Who starts reading ${source}`}>
        {gain.map((r) => <li key={`${r.kind}:${r.id}`}>{gainingReaderLabel(r)}</li>)}
      </ul>
    </div>
  );
}

/**
 * Who may read a source nobody reads yet, asked before a connect: a required
 * choice (nothing is preselected) of a collection or "Don't share it for now".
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
        <label htmlFor={id}>Who can read it</label>
        <InfoTip label="who can read it">A collection is a set of sources with the same readers. You see who starts reading before you connect.</InfoTip>
      </span>
      <select id={id} value={value} required disabled={disabled} aria-describedby={`${id}-hint`} onChange={(e) => setValue(e.target.value)}>
        <option value="" disabled>Choose a collection…</option>
        {collections.map((c) => (
          <option key={c.id} value={c.id}>{c.display_name} ({c.visibility === "open" ? AUTOMATIC : PICKED_CHATS})</option>
        ))}
        <option value={KEEP_PRIVATE}>Don't share it for now</option>
      </select>
      <p className="hint" id={`${id}-hint`}>
        {value === KEEP_PRIVATE
          ? <>Nobody starts reading <strong>{sourceId}</strong>, except apps without limits of their own. It stays on the list of sources not shared with anyone.</>
          : <><strong>{sourceId}</strong> is not shared with anyone yet. Only apps without limits of their own can read it.</>}
      </p>
      {checking && <p className="hint" role="status">Checking who would read it…</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {preview && <GainList source={sourceId} preview={preview} />}
    </div>
  );
}
