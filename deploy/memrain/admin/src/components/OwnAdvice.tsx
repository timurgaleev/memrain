import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { DigestAdvice } from "../admin-types.ts";
import { AdviceChoice } from "./AdviceChoice.tsx";

/** Features → What to do first: your own choice. */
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
      {data && <AdviceChoice advice={data} busy={busy} label="In my digest" save={(c) => void save(c)} />}
      {error && <p className="setting-error" role="alert">{error}</p>}
    </>
  );
}
