import { useState, type ReactNode } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useDebounced, useNow, usePagedList } from "../hooks.ts";
import { DecisionQueue } from "../components/DecisionQueue.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { buildHash } from "../lib/route.ts";
import { FEATURE_TEXT, type FeatureId } from "../lib/feature-text.ts";
import { featureHref } from "../lib/features.ts";
import { personDecisionMessage, type LinksReview, type PeopleReview, type PersonCandidate } from "../lib/automation.ts";

/** The last part of a page's path as words: "mail/2026/weekly-update" is "Weekly update". */
export function plainName(slug: string): string {
  const s = (slug.split("/").pop() ?? slug).replaceAll(/[-_]+/g, " ").trim() || slug;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function ItemHead({ name, path, sourceId, at, now, children }: { name: string; path: string; sourceId?: string; at: string; now: number; children?: ReactNode }) {
  return (
    <div>
      <div className="hold-head">
        <strong className="hold-target">{name}</strong>
        {children}
        <span className="muted small">{fmtAgo(at, now)}</span>
      </div>
      <div className="muted small wrap-anywhere">{sourceId && <>In <span className="mono">{sourceId}</span></>}{sourceId && path && " · "}{path && <span className="mono">{path}</span>}</div>
    </div>
  );
}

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
          <p className="hold-why">
            “{l.link_type.replaceAll("_", " ")}” points to both <a href={buildHash({ name: "page", param: l.a_slug })}>{plainName(l.a_slug)}</a> and{" "}
            <a href={buildHash({ name: "page", param: l.b_slug })}>{plainName(l.b_slug)}</a>.{" "}
            <a href={buildHash({ name: "page", param: l.subject_slug })}>Read the page</a>
          </p>
        </>
      )}
    </DecisionQueue>
  );
}
