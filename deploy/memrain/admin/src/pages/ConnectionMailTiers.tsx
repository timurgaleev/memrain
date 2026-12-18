import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { InfoTip } from "../components/InfoTip.tsx";
import type { ConnectorAccountView, MailTiersSetting } from "../lib/automation.ts";
import { actionError } from "./connection-actions.ts";

const CHOICES: ReadonlyArray<{ value: MailTiersSetting; text: string }> = [
  { value: "record", text: "Save it, AI does not read it" },
  { value: "none", text: "Do not save it" },
];

/** The account card's bulk mail row: what happens to newsletters and notices no one you know wrote. */
export function MailTiersRow({ account: a, onSaved }: { account: ConnectorAccountView; onSaved: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  if (a.mail_tiers === undefined) return null;

  const save = async (value: MailTiersSetting) => {
    setBusy(true);
    setError("");
    try {
      const r = await automationApi.setMailTiers(a.id, value);
      onSaved(r.mail_tiers === "none"
        ? `Bulk mail no one you know wrote is no longer saved for ${a.account_label}, from the next sync. Mail already saved stays.`
        : `Bulk mail is saved again for ${a.account_label}, from the next sync. AI features do not read it.`);
    } catch (e) {
      setError(actionError(e));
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
        <select
          id={`${id}-tiers`}
          value={a.mail_tiers}
          disabled={busy}
          aria-describedby={`${id}-tiers-help`}
          onChange={(e) => void save(e.target.value as MailTiersSetting)}
        >
          {CHOICES.map((c) => <option key={c.value} value={c.value}>{c.text}</option>)}
        </select>
        {error && <p className="error-text" role="alert">{error}</p>}
      </dd>
    </>
  );
}
