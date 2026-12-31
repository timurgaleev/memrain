import { useId, useRef, useState } from "react";
import { useDebounced, usePagedList } from "../hooks.ts";
import { fmtDate } from "../lib/format.ts";
import { PROMISE_KINDS, PROMISE_SECTIONS, PROMISE_WHENS, promiseSection, type ActOnPromise, type PromiseAsk, type PromiseItem, type PromiseKind, type PromisePage, type PromiseSection, type PromiseWhen } from "../lib/promises.ts";
import { buildHash } from "../lib/route.ts";
import { InfoTip } from "./InfoTip.tsx";
import { LoadMore } from "./LoadMore.tsx";
import { PageIntro } from "./PageIntro.tsx";
import { PromiseActions } from "./PromiseActions.tsx";
import { SourceLink } from "./SourceLink.tsx";
import { Section } from "./Tile.tsx";

const SEARCH_FROM = 15;

interface Calls { load: (ask: PromiseAsk, signal?: AbortSignal) => Promise<PromisePage>; act: ActOnPromise }

/**
 * #promises[/<part>]: every open promise, a part at a time. The page passes its calls and where what was set aside is kept.
 */
export function PromisesPage({ param, setAsideHref, ...calls }: Calls & { param: string | null; setAsideHref: string }) {
  const here = PROMISE_SECTIONS.find((s) => s.id === promiseSection(param))!;
  return (
    <>
      <nav className="subnav" aria-label="Promises">
        {PROMISE_SECTIONS.map((s) => (
          <a key={s.id} href={`#promises/${s.id}`} className={`subnav-item${s === here ? " active" : ""}`} aria-current={s === here ? "page" : undefined}>{s.title}</a>
        ))}
      </nav>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            {here.title}{" "}
            <InfoTip label="this list">
              Done and Not needed take one off this list and out of your morning digest. Later does the same until the day
              you pick, or until a newer message arrives. You find all of them under Set aside.
            </InfoTip>
          </h1>
          <PageIntro>{here.intro}</PageIntro>
        </div>
        <a className="btn btn-secondary btn-sm" href={setAsideHref}>Set aside</a>
      </div>
      {/* Its own filters, rows and requests per part: a late answer for the one just left lands nowhere. */}
      <Promises key={here.id} section={here.id} empty={here.empty} {...calls} />
    </>
  );
}

function Promises({ section, empty, load, act }: Calls & { section: PromiseSection; empty: string }) {
  const field = useId();
  const [kind, setKind] = useState<PromiseKind | "">("");
  const [when, setWhen] = useState<PromiseWhen | "">("");
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const list = usePagedList<PromiseItem>(async (cursor, _limit, signal) => {
    const page = await load({ section, kind, when, q, cursor }, signal ?? undefined);
    return { items: page.items, next: page.next_cursor };
  }, [kind, when, q]);
  // Once there was something to narrow the fields stay, also while a filter reloads the list.
  const some = useRef(false), long = useRef(false);
  const count = list.data?.items.length ?? 0;
  if (count > 0) some.current = true;
  if (list.hasMore || count > SEARCH_FROM) long.current = true;
  const narrowed = kind !== "" || when !== "" || q !== "";
  return (
    <section className="panel" aria-label="Promises">
      {some.current && (
        <div className="filter-bar filter-wrap">
          {long.current && (
            <div className="field promise-search">
              <label htmlFor={field}>Find by name or words</label>
              <input id={field} type="search" value={search} autoComplete="off" spellCheck={false} maxLength={200} onChange={(e) => setSearch(e.target.value)} />
            </div>
          )}
          <div className="field">
            <label htmlFor={`${field}k`}>Source</label>
            <select id={`${field}k`} value={kind} onChange={(e) => setKind(e.target.value as PromiseKind | "")}>
              <option value="">All</option>
              {PROMISE_KINDS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${field}w`}>Date</label>
            <select id={`${field}w`} value={when} onChange={(e) => setWhen(e.target.value as PromiseWhen | "")}>
              <option value="">Any date</option>
              {PROMISE_WHENS.map(([group, all]) => <optgroup key={group} label={group}>{all.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</optgroup>)}
            </select>
          </div>
        </div>
      )}
      <Section state={list} isEmpty={(d) => d.items.length === 0 && !list.hasMore} emptyText={narrowed
        ? <>Nothing matches. <button type="button" className="btn-link" onClick={() => { setKind(""); setWhen(""); setSearch(""); }}>Show all</button></>
        : empty}>
        {(d) => (
          <>
            <ul className="line-list">{d.items.map((p) => <Row key={p.id} p={p} act={act} />)}</ul>
            <LoadMore list={list} />
          </>
        )}
      </Section>
    </section>
  );
}

function Row({ p, act }: { p: PromiseItem; act: ActOnPromise }) {
  const day = (d: string) => fmtDate(d, new Date(), "UTC");
  return (
    <li>
      <div className="wrap-anywhere">
        <div>{p.name !== null && <><strong>{p.name}</strong>: </>}{p.page === null ? p.what : <a href={buildHash({ name: "page", param: p.page })}>{p.what}</a>}</div>
        <div className="muted small">
          {PROMISE_KINDS.find(([id]) => id === p.kind)?.[1] ?? "Other"}, since {day(p.since)}
          {p.due !== null && <> · {p.late ? <span className="warn-text">late, was due {day(p.due)}</span> : `due ${day(p.due)}`}</>}
          {p.source_url !== null && <> · <SourceLink url={p.source_url} title={p.what} /></>}
        </div>
      </div>
      <PromiseActions id={p.id} title={p.what} act={act} />
    </li>
  );
}
