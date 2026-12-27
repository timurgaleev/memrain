import { useEffect, useId, useRef, type ReactNode } from "react";
import { InfoTip } from "../InfoTip.tsx";
import { plural } from "../../lib/accounts.ts";
import type { AccountCalls } from "./calls.ts";

/** What a save says of the stored pages; null when nothing stored is left out. */
export type Pages = { pages: "keep" } | { pages: "remove"; count: number };

/**
 * What the question knows of the pages: how many go, that it cannot be told
 * before the next sync, or that a removal would take pages of something the
 * list does not show.
 */
export type Asked = { pages: number; stale: boolean } | "unknown" | "unseen";

/** The pages that come only from `ids`; "unknown" while the server cannot tell them apart yet. */
export async function askAbout(calls: AccountCalls, account: string, kind: string, ids: readonly string[]): Promise<Exclude<Asked, "unseen">> {
  try {
    const { pages } = await calls.send<{ pages: number }>(account, "containers/preview", { kind, ids });
    return { pages, stale: false };
  } catch (e) {
    if (calls.codeOf(e) === "not_ready") return "unknown";
    throw e;
  }
}

/** What a save that removed pages did: the rest of a long removal goes at the next sync. */
export function removedText(r: { removed?: number; remaining?: number }): string {
  if (r.removed === undefined) return "";
  const done = ` Removed ${plural(r.removed, "page", "pages")}.`;
  return r.remaining ? `${done} The next sync removes the other ${plural(r.remaining, "page", "pages")}.` : done;
}

/** One question with its answers in place of a form's buttons. It takes the focus, and gives it to the form's Save when it goes. */
export function Question({ children, actions }: { children: ReactNode; actions: ReactNode }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const form = box.current?.closest("form");
    box.current?.focus();
    return () => {
      if (document.activeElement === document.body) form?.querySelector<HTMLElement>("button[type=submit]")?.focus();
    };
  }, []);
  return (
    <div className="leave-ask" role="group" aria-labelledby={id} tabIndex={-1} ref={box}>
      <div id={id} className="leave-text">{children}</div>
      <div className="dialog-actions">{actions}</div>
    </div>
  );
}

/** Whether the stored pages of what is left out stay (the first button) or go. */
export function LeaveOut({ what, many, asked, busy, onKeep, onRemove, onBack }: {
  what: string;
  many: boolean;
  asked: Asked;
  busy: boolean;
  onKeep: () => void;
  onRemove: (count: number) => void;
  onBack: () => void;
}) {
  return (
    <Question actions={
      <>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={onKeep}>Keep the pages</button>
        {typeof asked === "object" && (
          <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => onRemove(asked.pages)}>Remove {plural(asked.pages, "page", "pages")}</button>
        )}
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onBack}>Back</button>
      </>
    }>
      {asked === "unseen" ? (
        <p role="alert">
          {what} will not be read any more. The pages cannot be removed now: this account also read something the list does not show, and its
          pages would go too. Keep the pages, or go back and open the list again later.
        </p>
      ) : asked === "unknown" ? (
        <p>
          {what} will not be read any more. Which stored pages came from {many ? "them" : "it"} is known only after a sync: to remove them,
          sync this account once first, then come back.
        </p>
      ) : (
        <>
          {asked.stale && <p role="alert">The number changed while you were looking. Check it and choose again.</p>}
          <p>
            {what} will not be read any more. {plural(asked.pages, "page", "pages")} from {many ? "them" : "it"} {asked.pages === 1 ? "is" : "are"} in Memrain now.{" "}
            <InfoTip label="keeping or removing pages">
              Kept pages stay in search and are no longer updated. They stay as long as your other pages do. Removed pages can be brought back
              for 30 days, also by choosing {many ? "them" : "it"} here again. Facts read from them go with them.
            </InfoTip>
          </p>
        </>
      )}
    </Question>
  );
}
