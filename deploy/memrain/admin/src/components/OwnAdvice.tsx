import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { DigestAdvice } from "../admin-types.ts";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { featureHref } from "../lib/features.ts";
import { AdviceChoice } from "./AdviceChoice.tsx";

/** My settings, Today's priorities: your own choice, or where to switch them on. */
export function OwnAdvice() {
  const [data, setData] = useState<DigestAdvice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api.digestAdvice().then(setData).catch(() => setError("Could not load your choice."));
  }, []);
  const save = async (change: { on?: boolean; language?: string | null }) => {
    setBusy(true);
    setError("");
    try {
      setData(await api.setDigestAdvice(change));
    } catch {
      setError("The change was not saved.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {data && !data.available && <p className="muted">Memrain does not write them now. See what is missing on <a href={featureHref("priorities")}>{FEATURE_TEXT.priorities.name}</a>.</p>}
      {data && data.available && <AdviceChoice advice={data} busy={busy} label="Start my digest with them" save={(c) => void save(c)} />}
      {error && <p className="setting-error" role="alert">{error}</p>}
    </>
  );
}
