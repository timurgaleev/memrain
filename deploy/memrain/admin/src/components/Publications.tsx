import { useId, useState, type FormEvent, type ReactNode } from "react";
import type { AddedWork, FeedEdit, FeedResult, FeedTest, WorksReport } from "../lib/works.ts";
import { useAsync } from "../hooks.ts";
import { fmtTime, fmtUsd } from "../lib/format.ts";
import { InfoTip } from "./InfoTip.tsx";
import { PublicationList, type CatalogCalls } from "./PublicationList.tsx";
import { Section } from "./Tile.tsx";

const KIND: Record<string, string> = { youtube: "YouTube", feed: "Feed", invalid: "Not a feed" };

const ADDED: Record<AddedWork["status"], string> = { added: "is in the catalog now.", updated: "is in the catalog now.", exists: "was in the catalog already." };

export interface PublicationCalls extends CatalogCalls {
  load: (signal: AbortSignal) => Promise<WorksReport>;
  test: (url: string) => Promise<FeedTest>;
  /** A refused change resolves with its reason; everything else throws. */
  edit: (change: { add: string } | { remove: number }, expectedRevision: number | null) => Promise<FeedEdit>;
  /** Reads every feed now. */
  sync: () => Promise<{ results: FeedResult[] }>;
  /** Puts one post, episode or video into the catalog by its link. */
  addOne: (url: string) => Promise<AddedWork>;
}

// Your publications: the owner's own feeds, each a page per post or video in the catalog. A feed's full address never comes back from the
// server; the list shows it with its token hidden.
export function Publications({ calls, aside, note }: {
  calls: PublicationCalls;
  /** Beside the title, once the list is known. */
  aside?: (d: WorksReport | null) => ReactNode;
  /** Above the form that adds a feed. */
  note?: ReactNode;
}) {
  const report = useAsync(calls.load, []);
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState<{ url: string; result: FeedTest } | null>(null);
  const [one, setOne] = useState("");
  /** Counts what changed the catalog, so its list is read again. */
  const [stamp, setStamp] = useState(0);
  const [busy, setBusy] = useState<"test" | "add" | "one" | "sync" | number | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [synced, setSynced] = useState<FeedResult[] | null>(null);
  const urlId = useId();
  const oneId = useId();
  const changed = () => { setStamp((n) => n + 1); report.reload(); };

  const s = report.data?.setting ?? null;
  const locked = s === null || s.locked || report.data?.database !== "ok";
  const passed = tested !== null && tested.url === url.trim() && tested.result.ok;

  const test = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("test");
    setMessage(null);
    try {
      setTested({ url: url.trim(), result: await calls.test(url.trim()) });
    } catch (err) {
      setMessage({ ok: false, text: calls.errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const edit = async (change: { add: string } | { remove: number }, label: string) => {
    setBusy("add" in change ? "add" : change.remove);
    setMessage(null);
    try {
      const out = await calls.edit(change, s?.dbRevision ?? null);
      if (out.ok) {
        setMessage({ ok: true, text: `${label} ${out.applied === "live" ? "It applies now." : "It applies after Memrain restarts."}` });
        if ("add" in change) { setUrl(""); setTested(null); }
      } else {
        setMessage({ ok: false, text: out.conflict ? "Someone changed the list since the page loaded. It is shown as it is now." : out.message });
      }
      report.reload();
    } catch (err) {
      setMessage({ ok: false, text: calls.errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    setBusy("sync");
    setMessage(null);
    try {
      const out = await calls.sync();
      setSynced(out.results);
      changed();
    } catch (err) {
      setMessage({ ok: false, text: calls.errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const addOne = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("one");
    setMessage(null);
    try {
      const done = await calls.addOne(one.trim());
      setMessage({ ok: true, text: `“${done.title}” ${ADDED[done.status]}` });
      setOne("");
      changed();
    } catch (err) {
      setMessage({ ok: false, text: calls.errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel mb-4" aria-labelledby="publications-title">
      <div className="panel-head">
        <h2 className="panel-title" id="publications-title">
          Your publications{" "}
          <InfoTip label="Your publications">
            Your own blog, newsletter, podcast or YouTube channel: each post, episode or video becomes a page with its text,
            date and link, so agents know what you have published. No AI model reads them; adding a page to search costs a
            fraction of a cent. The feeds are read again every 6 hours. A page you edit is left as you wrote it.
          </InfoTip>
        </h2>
        {aside?.(report.data)}
      </div>
      <Section state={report}>
        {(d) => (
          <>
            {d.database !== "ok" && (
              <div className="warning-bar" role="status">Stored settings cannot be read or are turned off on this server, so the list cannot be changed here.</div>
            )}
            <p className="muted small">
              {d.catalog === null ? "The catalog could not be counted." : `${d.catalog} ${d.catalog === 1 ? "work" : "works"} in the catalog.`}{" "}
              {d.last_run ? `Last automatic read ${fmtTime(d.last_run.at)}${d.last_run.outcome ? `: ${d.last_run.outcome}` : ""}.` : "Not read automatically yet."}
              {!d.scheduler && (
                <>
                  {" "}
                  <InfoTip label="Automatic reads">
                    Background work is turned off on this server, so feeds are read only when you press Read now.
                  </InfoTip>
                </>
              )}
            </p>
            {d.feeds.length === 0 ? (
              <p className="empty-note">No feeds yet. Paste the address of your blog, podcast or YouTube channel below, test it, then add it.</p>
            ) : (
              <ul className="feed-list">
                {d.feeds.map((f) => (
                  <li key={`${f.index}:${f.label}`} className="feed-row">
                    <span className="badge badge-read">{KIND[f.kind]}</span>
                    <span className="mono feed-label">{f.label}</span>
                    {!locked && (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null}
                        aria-label={`Remove ${f.label}`} onClick={() => void edit({ remove: f.index }, "Feed removed.")}>
                        {busy === f.index ? "Removing…" : "Remove"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {!locked && note}
            {!locked && d.feeds.length < d.max && (
              <form className="card-form" onSubmit={(e) => void test(e)}>
                <div className="field field-wide">
                  <span className="label-row">
                    <label htmlFor={urlId}>Address of your blog, podcast or channel</label>
                    <InfoTip label="Which address">
                      The address you would give a friend: your blog's home page, youtube.com/@yourname, a YouTube playlist or your
                      show on Apple Podcasts. Memrain finds the feed behind it; a feed's own address works too. An address
                      with a private token is kept, but only ever shown with the token hidden.
                    </InfoTip>
                  </span>
                  <input id={urlId} type="text" inputMode="url" value={url} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={2048}
                    onChange={(e) => { setUrl(e.target.value); setTested(null); }} />
                </div>
                <div className="row">
                  <button className="btn btn-secondary" type="submit" disabled={busy !== null || url.trim() === ""}>
                    {busy === "test" ? "Testing…" : "Test"}
                  </button>
                  <button className="btn btn-primary" type="button" disabled={busy !== null || !passed}
                    onClick={() => void edit({ add: url.trim() }, "Feed added.")}>
                    {busy === "add" ? "Adding…" : "Add feed"}
                  </button>
                </div>
                {tested && tested.url === url.trim() && (
                  <p className={tested.result.ok ? "setting-ok" : "setting-error"} role="status">
                    {tested.result.ok
                      ? <>Found “{tested.result.title ?? "a feed without a title"}” with {tested.result.works} {tested.result.works === 1 ? "item" : "items"}: <span className="mono feed-found">{tested.result.label}</span>{tested.result.estimate_usd !== undefined && <>. Estimate for making {tested.result.works === 1 ? "it" : "them"} searchable: {tested.result.estimate_usd < 0.01 ? "less than $0.01" : fmtUsd(tested.result.estimate_usd)}.</>}</>
                      : tested.result.error}
                  </p>
                )}
              </form>
            )}
            <div className="row mt-2">
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null || d.feeds.length === 0} onClick={() => void sync()}>
                {busy === "sync" ? "Reading…" : "Read now"}
              </button>
            </div>
            {synced && (
              <ul className="feed-results" aria-label="What Read now did">
                {synced.map((r) => (
                  <li key={r.feed} className={r.ok ? "" : "setting-error"}>
                    <span className="mono">{r.feed}</span>:{" "}
                    {r.ok ? `${r.works} items, ${r.written} new or changed, ${r.unchanged} unchanged${r.kept ? `, ${r.kept} kept as you edited them` : ""}.` : `failed: ${r.error}`}
                    {r.problems && <ul className="blocker-list">{r.problems.map((p, i) => <li key={i}>{p.title}: {p.reason}</li>)}</ul>}
                  </li>
                ))}
              </ul>
            )}
            <form className="card-form" onSubmit={(e) => void addOne(e)}>
              <div className="field field-wide">
                <span className="label-row">
                  <label htmlFor={oneId}>Or add one post or video</label>
                  <InfoTip label="One post or video">
                    The link of something you published that no feed lists any more, or that is on somebody else's site. Its text is read once, now.
                  </InfoTip>
                </span>
                <input id={oneId} type="text" inputMode="url" value={one} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={2048} onChange={(e) => setOne(e.target.value)} />
              </div>
              <div className="row">
                <button className="btn btn-secondary" type="submit" disabled={busy !== null || one.trim() === ""}>{busy === "one" ? "Adding…" : "Add this one"}</button>
              </div>
            </form>
            {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
            {d.catalog !== null && d.catalog > 0 && <PublicationList calls={calls} excerpts={d.excerpts ?? 0} stamp={stamp} onChanged={changed} />}
          </>
        )}
      </Section>
    </section>
  );
}
