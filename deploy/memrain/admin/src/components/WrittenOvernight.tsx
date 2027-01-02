import { useAsync, useNow } from "../hooks.ts";
import { fmtInt } from "../lib/format.ts";
import type { AnswerNight, NightItem, NightList } from "../lib/review.ts";
import { buildHash } from "../lib/route.ts";
import { DecisionQueue } from "./DecisionQueue.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { ItemHead, slugTitle } from "./ReviewCards.tsx";

const KIND: Record<NightItem["kind"], string> = {
  fact_added: "fact", conflict_settled: "newer one wins", take_proposed: "opinion", page_filled: "addition to a page", night_page: "page", promise_found: "promise",
};
const PART: Record<string, string> = { takeaway: "takeaway", theme: "theme", topic: "topic summary", answer: "answer", report: "report" };

/** What Undo did, for the line above the list. */
const UNDONE: Record<NightItem["kind"], string> = {
  fact_added: "The fact is forgotten.",
  conflict_settled: "Both statements count again. Memrain will not ask about them.",
  take_proposed: "The opinion is rejected.",
  page_filled: "The page is as it was before.",
  night_page: "The page is deleted. Memrain will not write it again.",
  promise_found: "The promise is dropped.",
};

const isPage = (i: NightItem) => i.kind === "night_page" || i.kind === "page_filled";
const title = (i: NightItem) => i.kind === "night_page" ? i.summary : i.subject ? slugTitle(i.subject) : i.summary;

/** What Memrain wrote on its own in the last week: kept or taken back one by one. */
export function WrittenOvernight({ load, answer }: { load: () => Promise<NightList>; answer: AnswerNight }) {
  const now = useNow(30_000);
  const list = useAsync<NightList>(load, [], { intervalMs: 60_000 });
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const send = (action: "keep" | "undo") => async (i: NightItem) => {
    const r = (await answer(i.id, action, i.target.version)).results[0];
    if (r?.outcome === "kept") return { ok: true, message: "Kept. It leaves this list." };
    if (r?.outcome === "undone") return { ok: true, message: UNDONE[i.kind] };
    if (r?.outcome === "refused") return { ok: false, message: isPage(i) ? "The page changed since this list was opened, or its answer is pinned, so it was left as it is. Look at the list again, or open the page to correct or delete it." : `Nothing was changed: ${r.detail ?? "it was refused"}.` };
    return { ok: false, message: "This one is no longer here. The list is up to date now." };
  };
  return (
    <DecisionQueue
      title={<>
        Written overnight{total > items.length && ` (${fmtInt(items.length)} of ${fmtInt(total)})`}{" "}
        <InfoTip label="Written overnight">
          What Memrain wrote on its own in the last 7 days: pages, facts and promises, and disagreements it settled because the newer statement is clearly later. Nothing here waits for you: what you leave stays saved.
          Keep takes it off this list. Undo takes it back. “Opened” counts how often an AI app read the page.
        </InfoTip>
      </>}
      noun="items"
      state={list}
      items={items}
      empty="Nothing new was written in the last 7 days."
      name={title}
      searchText={(i) => `${i.summary} ${i.subject ?? ""}`}
      waiting={() => true}
      safe={{ label: "Keep", aria: (i) => `Keep: ${title(i)}`, send: send("keep") }}
      other={{ label: "Undo", aria: (i) => `Undo: ${title(i)}`, send: send("undo") }}
      decided={() => null}
    >
      {(i) => (
        <>
          <ItemHead name={title(i)} sourceId={i.source_id} at={i.happened_at} now={now}>
            <span className="chip">{PART[i.target.part ?? ""] ?? KIND[i.kind]}</span>
          </ItemHead>
          {i.kind === "fact_added" && <p className="hold-why">{i.summary}</p>}
          {i.kind === "conflict_settled" && (
            <p className="hold-why">
              {i.target.newer}<br />
              <span className="muted small">Until {i.target.from}: {i.target.older}</span>
            </p>
          )}
          {isPage(i) && (
            <div className="muted small">
              <a href={buildHash({ name: "page", param: i.subject! })}>Open the page</a> · {i.opens === 0 ? "Not opened by an app yet" : `Opened ${i.opens === 1 ? "once" : `${fmtInt(i.opens)} times`} by an app`}
            </div>
          )}
        </>
      )}
    </DecisionQueue>
  );
}
