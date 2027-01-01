import { useAsync } from "../hooks.ts";
import { callerPlace, callsText, type CallerAddresses } from "../lib/callers.ts";
import { fmtAgo, fmtDate, fmtInt } from "../lib/format.ts";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { Section } from "./Tile.tsx";

/** Where the calls of one app or key came from, the latest first. */
export function CallerAddressesDialog({ title, load, onClose }: { title: string; load: () => Promise<CallerAddresses>; onClose: () => void }) {
  const list = useAsync(load, []);
  return (
    <Dialog title={`Where ${title} is used`} onClose={onClose}>
      <Section state={list}>
        {(d) => !d.on ? <p className="muted">Memrain does not keep where calls come from. You can turn it on at the end of <a href="#log">Calls by apps</a>.</p> : (
          <>
            <p className="muted">
              Each internet address it called Memrain from.{" "}
              <InfoTip label="these addresses">
                An address you do not know can mean that somebody else uses this app or key. Claude and ChatGPT call from their own servers, so
                you see those and not your computer. An app can call itself anything. Where Memrain could not be certain of an address,
                it kept none. Addresses are deleted together with the list of calls.
              </InfoTip>
            </p>
            {d.addresses.length === 0
              ? <p className="empty-note">No calls since Memrain began to keep addresses.</p>
              : (
                <ul className="line-list">
                  {d.addresses.map((a) => (
                    <li key={`${a.kind}:${a.address}`}>
                      <span>
                        {callerPlace(a.address, a.kind)}
                        <span className="muted small line-sub">{callsText(a.calls, a.failed)}. First {fmtDate(a.first_at)}, last {fmtAgo(a.last_at, Date.now())}</span>
                        {a.apps.length > 0 && <span className="muted small line-sub">Calls itself {a.apps.join(", ")}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            {d.more && <p className="muted small">Only the latest {fmtInt(d.addresses.length)} addresses are shown.</p>}
          </>
        )}
      </Section>
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
      </div>
    </Dialog>
  );
}
