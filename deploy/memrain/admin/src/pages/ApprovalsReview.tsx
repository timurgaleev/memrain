import { useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { automationApi } from "../api-automation.ts";
import { useAsync, useDebounced, useNow, usePagedList } from "../hooks.ts";
import { DecisionQueue } from "../components/DecisionQueue.tsx";
import { useForgetFact } from "../components/ForgetFact.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { conflictName, ItemHead, LinksText, plainName, StatementsText } from "../components/ReviewCards.tsx";
import { FEATURE_TEXT, type FeatureId } from "../lib/feature-text.ts";
import { featureHref } from "../lib/features.ts";
import { personDecisionMessage, type LinksReview, type PeopleReview, type PersonCandidate, type StatementsReview } from "../lib/automation.ts";

const PEOPLE = FEATURE_TEXT["people-pages"].name;

/** What a tab shows while its feature is off. */
function Off({ feature, children }: { feature: FeatureId; children: ReactNode }) {
  return <section className="panel"><div className="empty-note">{children} <a href={featureHref(feature)}>Turn it on under Features</a>.</div></section>;
}

/** Pages about people: one yes or no a person. The server counts, searches and pages, so it is asked only while this tab is open. */
export function PeopleQueue() {
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const [meta, setMeta] = useState<Pick<PeopleReview, "enabled" | "blocked"> | null>(null);
  const list = usePagedList<PersonCandidate>(async (cursor, limit) => {
    const r = await automationApi.peopleReview({ q, limit, cursor });
    setMeta({ enabled: r.enabled, blocked: r.blocked });
    return { items: r.people, next: r.next_cursor, expired: r.expired };
  }, [q], { intervalMs: 60_000 });
  const send = (decision: "approve" | "reject") => async (c: { id: string }) => {
    const r = await automationApi.decidePerson(c.id, decision);
    return { ok: r.status === "approved" || r.status === "rejected", message: personDecisionMessage(r.status, r.blocked) };
  };
  if (meta?.enabled === false) return <Off feature="people-pages">Memrain can write a private page about people your mail and chats name. This is off.</Off>;
  return (
    <>
      {meta?.blocked === "no_source" && (
        <div className="warning-bar" role="status">
          No page can be written yet: there is no source only you read to save them in. Choose one on <a href={featureHref("people-pages")}>{PEOPLE}</a>.
        </div>
      )}
      {meta?.blocked === "daily_limit" && (
        <div className="warning-bar" role="status">
          Today's money for these pages is used up, so approved pages wait for another day. The daily limit is on <a href={featureHref("people-pages")}>{PEOPLE}</a>.
        </div>
      )}
      <DecisionQueue
        title={<>
          {PEOPLE}{" "}
          <InfoTip label={PEOPLE}>
            People named in two or more of your own mails or chats who have no page yet. Say yes, and the regular upkeep
            writes one from those messages, into the private source set on Features. Nobody else's mail is used.
          </InfoTip>
        </>}
        noun="people"
        state={list}
        items={(list.data?.items ?? []).map((c) => ({ id: c.slug, name: c.name || plainName(c.slug), mentions: c.mentions }))}
        paged={{ list, search, onSearch: setSearch, order: "Most mentioned first." }}
        empty="Nobody new. A person appears here once two of your mails or chats name them."
        name={(c) => c.name}
        searchText={(c) => c.name}
        waiting={() => true}
        safe={{ label: "Write a page", aria: (c) => `Write a page about ${c.name}`, send: send("approve") }}
        other={{
          label: "No page", aria: (c) => `No page about ${c.name}`, send: send("reject"),
          confirm: "Memrain will not ask about them again, and this page cannot take the answer back.",
        }}
        decided={() => null}
      >
        {(c) => (
          <div>
            <strong className="hold-target">{c.name}</strong>
            <div className="muted small">In {c.mentions} messages</div>
          </div>
        )}
      </DecisionQueue>
    </>
  );
}

/** Statements that disagree: one is forgotten here, or both are right. */
export function StatementsQueue() {
  const now = useNow(30_000);
  const list = useAsync<StatementsReview>(() => automationApi.statementsReview(), [], { intervalMs: 60_000 });
  const forget = useForgetFact({ forget: api.forgetFact, onForgotten: list.reload });
  const items = (list.data?.conflicts ?? []).filter((c) => !forget.gone.has(c.a.ref) && !forget.gone.has(c.b.ref));
  return (
    <>
      {forget.ui}
      <DecisionQueue
        title={<>
          Statements that disagree{(list.data?.total ?? 0) > items.length && ` (${list.data!.total})`}{" "}
          <InfoTip label="Statements that disagree">
            Two facts that give a different figure for the same thing and month, such as two revenues for May. Memrain compares
            them for free. With “Statements that disagree” on under Overnight insights, an AI model finds other pairs too.
            Forget the wrong one, or say that both are right. Memrain does not ask about that pair again.
          </InfoTip>
        </>}
        noun="statements"
        state={list}
        items={items}
        empty="No two statements disagree."
        name={conflictName}
        searchText={(c) => `${c.a.about ?? ""} ${c.a.text} ${c.b.text}`}
        waiting={() => true}
        safe={{
          label: "Both are right", aria: (c) => `Both are right for ${conflictName(c)}`,
          send: async (c) => (await automationApi.bothRight(c.id)) === "dismissed"
            ? { ok: true, message: "Marked as checked. Nothing was changed." }
            : { ok: false, message: "This one was already checked. The list is up to date now." },
        }}
        decided={() => null}
      >
        {(c) => (
          <>
            <ItemHead name={conflictName(c)} sourceId={c.source_id} at={c.created_at} now={now} />
            <StatementsText conflict={c} forget={forget.button} />
          </>
        )}
      </DecisionQueue>
    </>
  );
}

/** Contradictions to check: shown for the owner to correct elsewhere, and to mark as checked here. */
export function LinksQueue() {
  const now = useNow(30_000);
  const links = useAsync<LinksReview>(() => automationApi.linksReview(), [], { intervalMs: 60_000 });
  if (links.data?.enabled === false && links.data.links.length === 0) {
    return <Off feature="contradictions">Memrain can look for links that cannot both be true, such as two employers at once. This is off.</Off>;
  }
  return (
    <DecisionQueue
      title={<>
        {FEATURE_TEXT.contradictions.name}{" "}
        <InfoTip label={FEATURE_TEXT.contradictions.name}>
          Two links of one page that can hardly both be true today, such as two full-time jobs. This list only shows them: links are
          corrected where the page is written. Tell an AI app connected to Memrain which one is out of date, for example “Ann left Acme
          in May, correct her page”. A corrected pair leaves this list by itself. If both are right, mark it as checked.
        </InfoTip>
      </>}
      noun="links"
      state={links}
      items={links.data?.links ?? []}
      empty="Nothing disagrees."
      name={(l) => plainName(l.subject_slug)}
      searchText={(l) => `${l.subject_slug} ${l.a_slug} ${l.b_slug}`}
      waiting={() => true}
      safe={{
        label: "Both are right", aria: (l) => `Both are right for ${plainName(l.subject_slug)}`,
        send: async (l) => (await automationApi.dismissLink(l.id)) === "dismissed"
          ? { ok: true, message: "Marked as checked. No link was changed." }
          : { ok: false, message: "This one was already checked. The list is up to date now." },
      }}
      decided={() => null}
    >
      {(l) => (
        <>
          <ItemHead name={plainName(l.subject_slug)} path={l.subject_slug} at={l.created_at} now={now} />
          <LinksText conflict={l} />
        </>
      )}
    </DecisionQueue>
  );
}
