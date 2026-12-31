import { useEffect, useRef, useState, type ReactNode } from "react";
import { useConfirm } from "./Confirm.tsx";
import { plainName, slugTitle } from "./ReviewCards.tsx";
import { describeError } from "../hooks.ts";
import type { ForgetAnswer } from "../lib/page-types.ts";
import { buildHash } from "../lib/route.ts";

export interface ForgettableFact { id: string; fact: string; about: string; page: string | null }

const copiesText = (n: number) => (n === 0 ? "" : n === 1 ? " and 1 matching copy" : ` and ${n} matching copies`);

function answerText(r: ForgetAnswer): string {
  if (r.status === "forgotten") return `Memrain forgot this fact${copiesText(r.copies ?? 0)}.`;
  return "This fact was already gone.";
}

/**
 * Forget one fact: the question, the call and its answer. `gone` holds what left the list here, also while the list is
 * read again. Render `ui` above the list: it takes the focus, since the button that was pressed may be gone with its fact.
 */
export function useForgetFact({ forget, onForgotten }: {
  forget: (id: string) => Promise<ForgetAnswer>;
  onForgotten: (id: string) => void;
}): { ui: ReactNode; gone: ReadonlySet<string>; button: (f: ForgettableFact) => ReactNode } {
  const [confirmUi, ask] = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const said = useRef<HTMLDivElement>(null);
  useEffect(() => { if (result) said.current?.focus(); }, [result]);

  const run = async (f: ForgettableFact) => {
    if (!(await ask({
      title: `Forget this fact about ${slugTitle(f.about)}?`,
      body: (
        <>
          <p>“{f.fact}”</p>
          <p>Matching copies in the same place go too, and Memrain does not learn it again there. You cannot undo this.</p>
          <p>{f.page ? <>The page it came from stays: <a href={buildHash({ name: "page", param: f.page })}>{plainName(f.page)}</a>.</> : "No page is changed."}</p>
        </>
      ),
      action: "Forget",
      danger: true,
    }))) return;
    setBusy(f.id);
    setResult(null);
    try {
      const r = await forget(f.id);
      setResult({ ok: true, text: answerText(r) });
      setGone((s) => new Set(s).add(f.id));
      onForgotten(f.id);
    } catch (e) {
      // "Not found" here only means the fact is not in this person's list, so it is not told as gone.
      const why = e instanceof Error && "code" in e && e.code === "not_found" ? "It is not among the facts you can forget here. Reload the page to see what is there now." : describeError(e);
      setResult({ ok: false, text: `Memrain did not confirm that it forgot this fact. ${why}` });
    } finally {
      setBusy(null);
    }
  };

  return {
    gone,
    ui: (
      <>
        {confirmUi}
        {result && (
          <div ref={said} tabIndex={-1} className={`${result.ok ? "notice" : "warning-bar"} queue-result`} role={result.ok ? "status" : "alert"}>
            <div>{result.text}</div>
            <button className="btn-link flash-dismiss" onClick={() => setResult(null)}>Dismiss</button>
          </div>
        )}
      </>
    ),
    button: (f) => <button className="btn btn-secondary btn-sm" disabled={busy !== null} aria-label={`Forget: ${f.fact}`} onClick={() => void run(f)}>{busy === f.id ? "Forgetting…" : "Forget"}</button>,
  };
}
