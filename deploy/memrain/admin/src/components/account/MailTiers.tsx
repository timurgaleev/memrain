import { useId, useState } from "react";
import { InfoTip } from "../InfoTip.tsx";
import type { AccountCalls, PickedAccount } from "./calls.ts";

type Tiers = "record" | "none";

/** The account's bulk mail row, a dt and dd: what happens to newsletters and notices no one you know wrote. `locked` says why it cannot be changed here. */
export function MailTiersRow({ account: a, value, calls, locked, onSaved }: {
  account: PickedAccount;
  value: Tiers;
  calls: AccountCalls;
  locked?: string | null;
  onSaved: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();

  const save = async (next: Tiers) => {
    setBusy(true);
    setError("");
    try {
      const r = await calls.send<{ mail_tiers: Tiers }>(a.id, "mail-tiers", { mail_tiers: next });
      onSaved(r.mail_tiers === "none"
        ? `Bulk mail no one you know wrote is no longer saved for ${a.label}, from the next sync. Mail already saved stays.`
        : `Bulk mail is saved again for ${a.label}, from the next sync. AI features do not read it.`);
    } catch (e) {
      setError(calls.errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <dt>
        <label htmlFor={`${id}-tiers`}>Bulk mail</label>{" "}
        <InfoTip label="Bulk mail" textId={`${id}-tiers-help`}>
          Newsletters, receipts and other automatic mail you never answered. By default it is saved and you can search
          it, but no AI feature reads it. With "Do not save it", such mail is skipped when no one in it has a person
          page and you did not star or flag it. Applies from the next sync; mail already saved stays. Mail skipped while
          this is on comes back only when its thread changes.
        </InfoTip>
      </dt>
      <dd>
        <select id={`${id}-tiers`} value={value} disabled={busy || !!locked} aria-describedby={`${id}-tiers-help`} onChange={(e) => void save(e.target.value as Tiers)}>
          <option value="record">Save it, AI skips it</option>
          <option value="none">Do not save it</option>
        </select>
        {locked && <span className="muted small"> {locked}</span>}
        {error && <p className="error-text" role="alert">{error}</p>}
      </dd>
    </>
  );
}
