import { useState } from "react";
import { errorSentence } from "../lib/error-text.ts";
import { fmtAgo } from "../lib/format.ts";
import type { PurgedItem, PurgedPage } from "../lib/purged.ts";
import { usePagedList } from "../hooks.ts";
import { InfoTip } from "./InfoTip.tsx";
import { LoadMore } from "./LoadMore.tsx";

// The pages a person deleted for good, with Allow again. Shown only while there is one.

export function PurgedItems({ load, allow }: {
  load: (offset: number) => Promise<PurgedPage>;
  allow: (item: PurgedItem) => Promise<unknown>;
}) {
  const list = usePagedList(async (cursor) => {
    const offset = Number(cursor ?? "0");
    const page = await load(offset);
    return { items: page.items, next: page.has_more ? String(offset + page.items.length) : null };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const again = async (item: PurgedItem) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await allow(item);
      setMessage(`"${item.slug}" may come in again.`);
      list.reload();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };

  const items = list.data?.items ?? [];
  const unread = Boolean(list.error) && list.data === null;
  if (!message && !error && !unread && items.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="purged-title">
      <div className="panel-head">
        <h2 className="panel-title" id="purged-title">
          Deleted for good{" "}
          <InfoTip label="Deleted for good">
            These pages were purged. Memrain does not save them again, also not when the email, chat or file changes at its
            source. Allow again lets one back in: Memrain reads it from its source with the next sync, as it is there now. An
            uploaded chat comes back when you upload it again.
          </InfoTip>
        </h2>
      </div>
      {message && <p className="hint" role="status">{message}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {unread && (
        <p className="error-text" role="alert">
          This list could not be read. {errorSentence(list.error)}{" "}
          <button className="btn btn-secondary btn-sm" onClick={list.reload}>Try again</button>
        </p>
      )}
      {items.length > 0 && (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>Page</th><th>Deleted</th><th><span className="sr-only">Actions</span></th></tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={`${i.source_id} ${i.slug}`}>
                  <th scope="row">{i.slug}</th>
                  <td data-label="Deleted">{fmtAgo(i.purged_at, Date.now())}</td>
                  <td className="row-actions">
                    <button className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Allow ${i.slug} again`} onClick={() => void again(i)}>Allow again</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <LoadMore list={list} />
    </section>
  );
}
