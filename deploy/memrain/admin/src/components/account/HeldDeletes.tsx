import { useState } from "react";
import { useAsync } from "../../hooks.ts";
import { plural, providerLabel } from "../../lib/accounts.ts";
import { fmtDate, fmtInt } from "../../lib/format.ts";
import { Dialog } from "../Dialog.tsx";
import { InfoTip } from "../InfoTip.tsx";
import type { AccountCalls, PickedAccount } from "./calls.ts";
import { LoadFailed, Skeleton } from "./PickerFrame.tsx";

/** Answered here: items the next syncs ask the service about, items the account can no longer open, pages past the age limit. */
type Kind = "checking" | "lost" | "aged";
interface HeldSet { count: number; digest: string }
interface Held extends Record<Kind | "scope", HeldSet> {
  /** Pages that went because they were deleted at the service; `until` is when the first of them cannot be restored any more. */
  removed: (HeldSet & { until: string }) | null;
}

interface Props {
  account: PickedAccount;
  calls: AccountCalls;
  onDone: (message: string) => void;
}

/** What a held kind says, where its details are, and what removing it asks and does. */
function words(kind: Kind, n: number, a: PickedAccount) {
  const at = providerLabel(a.provider);
  const one = n === 1;
  const items = kind === "aged" ? plural(n, "page", "pages") : plural(n, "item", "items");
  const restore = "Removed pages can be restored for 30 days.";
  switch (kind) {
    case "checking":
      return {
        items, remove: "Remove now…", asks: `Remove ${items}`,
        says: `${items} ${one ? "is" : "are"} gone at ${at}. ${a.enabled ? "Memrain asks" : "Once sync is on, Memrain asks"} ${at} about ${one ? "it" : "each"} and removes only what was deleted there.`,
        about: "missing items",
        tip: `There is nothing you have to do. Each sync asks about up to 100 items. What is still at ${at} stays here too. ${restore}`,
        warns: `${at} was not asked about ${one ? "it" : "all of them"} yet. The next sync removes ${one ? "its page" : "their pages"} without asking. ${one ? "It" : "They"} can be restored for 30 days.`,
      };
    case "lost":
      return {
        items, remove: `Remove ${items}…`, asks: `Remove ${items}`,
        says: `${items} at ${at} can no longer be opened. ${one ? "Its page stays" : "Their pages stay"} until you choose.`,
        about: "items that can no longer be opened",
        tip: `${at} does not say whether ${one ? "it was" : "they were"} deleted or this account lost access. Keep ${one ? "it" : "them"} and Memrain does not ask again. ${restore}`,
        warns: `The next sync removes ${one ? "its page" : "their pages"} from Memrain. ${one ? "It" : "They"} can be restored for 30 days. At ${at} nothing changes.`,
      };
    case "aged":
      return {
        items, remove: `Delete ${items} for good…`, asks: `Delete ${items} for good`,
        says: `${items} ${one ? "is" : "are"} older than this account keeps. ${one ? "It stays" : "They stay"} until you choose.`,
        about: "pages past the age limit",
        tip: "More pages passed the age limit at once than Memrain deletes without asking. These cannot be restored once they are deleted.",
        warns: `The next sync deletes ${one ? "this page and its" : "these pages and their"} facts for good and keeps a receipt without the text. At ${at} nothing changes.`,
      };
  }
}

/** The held deletions as they are now, and the answer to one kind of them, exactly as it was shown; also the pages that went, and bringing them back. */
function useHeld({ account: a, calls, onDone }: Props, waiting?: number) {
  const held = useAsync(() => calls.get<Held>(a.id, "deletions"), [a.id, waiting], { enabled: waiting !== 0 });
  const [busy, setBusy] = useState(false);
  const [trouble, setTrouble] = useState("");
  /** Pages brought back so far, while more are on their way. */
  const [back, setBack] = useState<number | null>(null);
  // The items the dialog was opened with: a list loaded meanwhile may hold others, and those were not agreed to.
  const [sure, setSure] = useState<{ kind: Kind; set: HeldSet } | null>(null);
  const answer = async (kind: Kind, shown: HeldSet, keep: boolean) => {
    setBusy(true);
    setTrouble("");
    try {
      const body = { kind, count: shown.count, digest: shown.digest };
      if (keep) {
        const { kept } = await calls.send<{ kept: number }>(a.id, "deletions/reject", body);
        onDone(`Kept ${words(kind, kept, a).items} of ${a.label}. Memrain does not ask about ${kept === 1 ? "it" : "them"} again.`);
      } else {
        const { confirmed } = await calls.send<{ confirmed: number }>(a.id, "deletions/confirm", body);
        const does = kind === "aged" ? "deletes" : "removes";
        onDone(`${a.enabled ? "The next sync" : "Once its sync is on, it"} ${does} ${words(kind, confirmed, a).items} of ${a.label}${kind === "aged" ? " for good" : ""}.`);
      }
      held.reload();
    } catch (e) {
      const now = calls.bodyOf(e)["count"];
      if (calls.codeOf(e) !== "stale_preview" || typeof now !== "number") setTrouble(calls.errorText(e));
      else {
        setTrouble(now === 0 ? "This changed while you were looking. Nothing here waits for an answer now."
          : `This changed while you were looking: ${words(kind, now, a).items} now. Check the new number, then choose again.`);
        held.reload();
      }
    } finally {
      setBusy(false);
    }
  };
  /** One request brings back what it can in a few seconds, so many pages take several. */
  const bringBack = async (shown: HeldSet) => {
    let done = 0, left = shown;
    const soFar = () => `Brought back ${plural(done, "page", "pages")} of ${a.label}.`;
    setTrouble("");
    setBack(0);
    try {
      while (left.count > 0) {
        const r = await calls.send<{ restored: number; remaining: number; digest: string }>(a.id, "deletions/restore", { count: left.count, digest: left.digest });
        done += r.restored;
        left = { count: r.remaining, digest: r.digest };
        setBack(done);
        if (r.restored === 0) break;
      }
      if (done > 0) onDone(soFar());
      if (left.count > 0) setTrouble(`${plural(left.count, "page", "pages")} could not be brought back now. Try again in a few minutes.`);
    } catch (e) {
      const now = calls.bodyOf(e)["count"];
      const why = calls.codeOf(e) !== "stale_preview" || typeof now !== "number" ? calls.errorText(e)
        : `This changed while you were looking: ${plural(now, "page", "pages")} can be brought back now.`;
      setTrouble(done > 0 ? `${soFar()} Then it stopped. ${why}` : why);
    } finally {
      setBack(null);
      held.reload();
    }
  };
  const question = (kind: Kind) => held.data && (
    <Question kind={kind} set={held.data[kind]} account={a} busy={busy}
      onKeep={() => void answer(kind, held.data![kind], true)} onRemove={() => setSure({ kind, set: held.data![kind] })} />
  );
  const dialog = sure && (
    <Sure {...sure} account={a} onClose={() => setSure(null)} onYes={() => { setSure(null); void answer(sure.kind, sure.set, false); }} />
  );
  return { held, trouble, question, dialog, back, bringBack };
}

function Question({ kind, set, account: a, busy, onKeep, onRemove }: {
  kind: Kind;
  set: HeldSet;
  account: PickedAccount;
  busy: boolean;
  onKeep: () => void;
  onRemove: () => void;
}) {
  if (set.count === 0) return null;
  const w = words(kind, set.count, a);
  return (
    <div className={`account-attention ${kind === "checking" ? "notice" : "warning-bar"}`} role="group" aria-label={`${a.label}: ${w.about}`}>
      <span>{w.says} <InfoTip label={w.about}>{w.tip}</InfoTip></span>
      <span className="attention-actions">
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onKeep}>Keep {set.count === 1 ? "it" : "them"}</button>
        <button type="button" className={`btn btn-sm ${kind === "aged" ? "btn-danger" : "btn-secondary"}`} disabled={busy} onClick={onRemove}>{w.remove}</button>
      </span>
    </div>
  );
}

function Sure({ kind, set, account: a, onClose, onYes }: { kind: Kind; set: HeldSet; account: PickedAccount; onClose: () => void; onYes: () => void }) {
  const w = words(kind, set.count, a);
  return (
    <Dialog title={`${w.asks}?`} onClose={onClose}>
      <p className="dialog-text"><strong>{a.label}</strong></p>
      <p className="dialog-text">{w.warns}</p>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn-danger" onClick={onYes}>{w.asks}</button>
      </div>
    </Dialog>
  );
}

/** On the account's row: the stored pages that wait for a person, `waiting` of them by the list's count. */
export function HeldDeletes({ waiting, foldersHere, ...props }: Props & {
  waiting: number;
  /** Whether whoever looks may choose this account's folders; else only the person who connected it does. */
  foldersHere: boolean;
}) {
  const { held, trouble, question, dialog } = useHeld(props, waiting);
  const { calls } = props;
  if (waiting === 0) return null;
  const scope = held.data?.scope.count ?? 0;
  return (
    <>
      {trouble && <div className="account-attention warning-bar" role="alert">{trouble}</div>}
      {held.data === null && (held.status === "error"
        ? <LoadFailed error={calls.errorText(held.error)} onRetry={held.reload} />
        : <Skeleton label="Loading what waits for you" />)}
      {question("lost")}
      {question("aged")}
      {scope > 0 && (
        <div className="account-attention warning-bar">
          {plural(scope, "file is in a folder that was", "files are in folders that were")} left out. {scope === 1 ? "It stays" : "They stay"} in search until{" "}
          {foldersHere ? "you say yes under Manage, Folders to leave out." : "the person who connected this account says yes."}
        </div>
      )}
      {dialog}
    </>
  );
}

/** Under Manage: what the next syncs ask the service about, and what went because it was deleted there, with the way back. Nobody has to act on either. */
export function SettledDeletes(props: Props) {
  const { held, trouble, question, dialog, back, bringBack } = useHeld(props);
  const { account, calls } = props;
  const removed = held.data?.removed;
  const at = providerLabel(account.provider);
  // Nothing to say: no heading either.
  if (held.data === null ? held.status !== "error" : held.data.checking.count === 0 && !removed && trouble === "") return null;
  return (
    <section className="account-part">
      <h4>Gone at {at}</h4>
      {held.data === null && <LoadFailed error={calls.errorText(held.error)} onRetry={held.reload} />}
      {trouble && <p className="error-text" role="alert">{trouble}</p>}
      {question("checking")}
      {removed && (
        <>
          <p className="muted small">
            {plural(removed.count, "page was", "pages were")} removed because {removed.count === 1 ? "it was" : "they were"} deleted at {at}. {removed.count === 1 ? "It" : "They"} can be restored until {fmtDate(removed.until)}.{" "}
            <InfoTip label="removed pages">
              That is when the first of them goes for good; the others follow, each 30 days after it was removed. Pages a person chose to remove are not counted. What you bring back stays here and can be found again. At {at} nothing changes.
            </InfoTip>
          </p>
          <div className="account-actions">
            <button type="button" className="btn btn-secondary btn-sm" disabled={back !== null} onClick={() => void bringBack(removed)}>
              {back !== null ? `Bringing back… ${fmtInt(back)} of ${fmtInt(removed.count)}` : removed.count === 1 ? "Bring it back" : "Bring them back"}
            </button>
          </div>
        </>
      )}
      {dialog}
    </section>
  );
}
