import { useId, useState } from "react";
import { useAsync, useNow } from "../hooks.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtAgo } from "../lib/format.ts";
import type { QuestionAction, SavedQuestion, SavedQuestionList } from "../lib/review.ts";
import { buildHash } from "../lib/route.ts";
import { InfoTip } from "./InfoTip.tsx";
import { Section } from "./Tile.tsx";

const SAID: Record<QuestionAction, string> = {
  add: "Saved. It is answered in one of the next nights.",
  remove: "Removed. The page with its answer stays.",
  refresh: "It is answered again in one of the next nights.",
  keep: "This answer stays as it is now.",
  release: "The answer is brought up to date again when something new is saved.",
};

function stateOf(q: SavedQuestion, now: number): string {
  if (q.removed) return "You deleted its answer, so it is not asked again. To ask it again, save it in other words.";
  if (q.quiet && !q.pinned) return "Not asked since the update. Choose “Answer again” to have it answered overnight.";
  if (!q.answered) return "Not answered yet.";
  return `${q.pinned ? "Kept as it is, written" : "Answered"} ${fmtAgo(q.answered_at, now)}.`;
}

/** Questions that Memrain answers overnight, each on a page of its own. */
export function SavedQuestions({ load, send }: {
  load: () => Promise<SavedQuestionList>;
  send: (action: QuestionAction, question: string) => Promise<unknown>;
}) {
  const id = useId();
  const now = useNow(60_000);
  const list = useAsync(load, []);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const act = async (action: QuestionAction, question: string) => {
    setBusy(true);
    setSaid(null);
    try {
      await send(action, question);
      if (action === "add") setText("");
      setSaid({ ok: true, text: SAID[action] });
    } catch (e) {
      setSaid({ ok: false, text: errorSentence(e) });
    } finally {
      setBusy(false);
      void list.reload();
    }
  };
  const perNight = list.data?.per_night ?? 5;
  return (
    <section className="panel feature-panel" aria-labelledby={`${id}-title`}>
      <div className="panel-head">
        <h2 className="panel-title" id={`${id}-title`}>
          Saved questions{" "}
          <InfoTip label="Saved questions">
            Questions you want to keep an answer to, such as “What is still open with the landlord?”. Memrain answers them overnight from what is saved here
            and keeps each answer on a page of its own. It writes an answer again only when something new was saved about it.
            {" "}At most {perNight === 1 ? "one question" : `${perNight} questions`} a night {perNight === 1 ? "is" : "are"} answered; the one that waited longest comes first.
          </InfoTip>
        </h2>
      </div>
      {said && <p className={said.ok ? "hint" : "error-text"} role={said.ok ? "status" : "alert"}>{said.text}</p>}
      <Section state={list}>
        {(d) => (
          <>
            {!d.on && <p className="muted small">Answers to saved questions are switched off, so nothing is answered now.</p>}
            {d.waiting && <p className="muted small">The list is full. Waiting for a free place: {d.waiting.join(", ")}</p>}
            {(d.on || d.can_add) && (
              <form className="question-form" onSubmit={(e) => { e.preventDefault(); void act("add", text); }}>
                <label htmlFor={`${id}-new`}>New question</label>
                <input id={`${id}-new`} type="text" maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
                <button type="submit" className="btn btn-primary btn-sm" disabled={busy || text.trim() === ""}>Save question</button>
              </form>
            )}
            {d.questions.length === 0 ? <div className="empty-note">No saved questions yet.</div> : (
              <ul className="feature-items">
                {d.questions.map((q) => (
                  <li key={q.slug}>
                    <div className="question-text">{q.answered ? <a href={buildHash({ name: "page", param: q.slug })}>{q.question}</a> : q.question}</div>
                    <p className="setting-note">{stateOf(q, now)}</p>
                    <div className="question-actions">
                      {(q.answered || q.quiet) && !q.pinned && <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !d.on} aria-label={`Answer again: ${q.question}`} onClick={() => void act("refresh", q.question)}>Answer again</button>}
                      {q.answered && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`${q.pinned ? "Keep up to date" : "Keep as it is"}: ${q.question}`} onClick={() => void act(q.pinned ? "release" : "keep", q.question)}>{q.pinned ? "Keep up to date" : "Keep as it is"}</button>}
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Remove: ${q.question}`} onClick={() => void act("remove", q.question)}>Remove</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Section>
    </section>
  );
}
