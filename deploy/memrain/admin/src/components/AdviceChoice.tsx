import type { DigestAdvice } from "../admin-types.ts";
import { adviceLanguages } from "../lib/advice-languages.ts";

// "What to do first" in the morning digest: on or off, and its language.

export function AdviceChoice({ advice, busy, label, save }: {
  advice: DigestAdvice; busy: boolean; label: string; save: (change: { on?: boolean; language?: string | null }) => void;
}) {
  return (
    <div className="account-actions" role="group" aria-label="What to do first">
      <label className="checkbox-label">
        <input type="checkbox" checked={advice.on} disabled={busy} onChange={(e) => save({ on: e.target.checked })} />
        {label}
      </label>
      {advice.on && (
        <select className="measure-sm" aria-label="Language of what to do first" value={advice.language ?? ""} disabled={busy}
          onChange={(e) => save({ language: e.target.value === "" ? null : e.target.value })}>
          <option value="">In the language you speak most</option>
          {adviceLanguages(advice.language).map((l) => <option key={l.code} value={l.code}>In {l.name}</option>)}
        </select>
      )}
    </div>
  );
}
