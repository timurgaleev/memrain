import { useId, useState, type FormEvent } from "react";
import { cardsApi, type FeedResult, type FeedTest, type WorksReport } from "../api-cards.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { SettingSource } from "../components/SettingSource.tsx";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";
import { fmtTime } from "../lib/format.ts";

const KIND: Record<string, string> = { youtube: "YouTube channel", feed: "Feed", invalid: "Not a feed" };

function failureText(e: unknown): string {
  if (e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))) return passkeyErrorCopy(failureCode(e));
  return "That did not work. Try again in a moment.";
}

const when = (iso: string) => fmtTime(iso);

// Your publications (Sources): the owner's own feeds, each a page per post or
// video in the catalog. A feed's full address never comes back from the
// server; the list shows it with its token hidden.
export function PublicationsCard() {
  const report = useAsync<WorksReport>((signal) => cardsApi.works(signal), []);
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState<{ url: string; result: FeedTest } | null>(null);
  const [busy, setBusy] = useState<"test" | "add" | "sync" | number | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [synced, setSynced] = useState<FeedResult[] | null>(null);
  const urlId = useId();

  const s = report.data?.setting ?? null;
  const locked = s === null || s.locked || report.data?.database !== "ok";
  const passed = tested !== null && tested.url === url.trim() && tested.result.ok;

  const test = async (e: FormEvent) => {
    e.preventDefault();
    setBusy("test");
    setMessage(null);
    try {
      setTested({ url: url.trim(), result: await cardsApi.testFeed(url.trim()) });
    } catch (err) {
      setMessage({ ok: false, text: failureText(err) });
    } finally {
      setBusy(null);
    }
  };

  const edit = async (change: { add: string } | { remove: number }, label: string) => {
    setBusy("add" in change ? "add" : change.remove);
    setMessage(null);
    try {
      const out = await withReauth(() => cardsApi.editFeeds(change, s?.dbRevision ?? null));
      if (out.ok) {
        setMessage({ ok: true, text: `${label} ${out.applied === "live" ? "It applies now." : "It applies after Memrain restarts."}` });
        if ("add" in change) { setUrl(""); setTested(null); }
      } else {
        setMessage({ ok: false, text: out.conflict ? "Someone changed the list since the page loaded. It is shown as it is now." : out.message });
      }
      report.reload();
    } catch (err) {
      setMessage({ ok: false, text: failureText(err) });
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    setBusy("sync");
    setMessage(null);
    try {
      const out = await cardsApi.syncWorks();
      setSynced(out.results);
      report.reload();
    } catch (err) {
      setMessage({ ok: false, text: failureText(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="publications-title">
      <div className="panel-head">
        <h2 className="panel-title" id="publications-title">
          Your publications{" "}
          <InfoTip label="Your publications">
            Your own blog, newsletter or YouTube channel, read from its feed: each post or video becomes a page with its title,
            date, link and summary, so agents know what you have published. No AI model reads them; adding the pages to search
            costs a fraction of a cent. The feeds are read again every 6 hours. A page you edit is left as you wrote it.
          </InfoTip>
        </h2>
        <SettingSource s={s} value={s ? `${report.data?.feeds.length ?? 0} of ${report.data?.max ?? 20} feeds` : undefined} />
      </div>
      <Section state={report}>
        {(d) => (
          <>
            {d.database !== "ok" && (
              <div className="warning-bar" role="status">Stored settings cannot be read or are turned off on this server, so the list cannot be changed here.</div>
            )}
            <p className="muted small">
              {d.catalog === null ? "The catalog could not be counted." : `${d.catalog} ${d.catalog === 1 ? "work" : "works"} in the catalog.`}{" "}
              {d.last_run ? `Last automatic read ${when(d.last_run.at)}${d.last_run.outcome ? `: ${d.last_run.outcome}` : ""}.` : "Not read automatically yet."}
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
              <p className="empty-note">No feeds yet. Paste your blog's feed or your YouTube channel's address below, test it, then add it.</p>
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
            {!locked && d.feeds.length < d.max && (
              <form className="card-form" onSubmit={(e) => void test(e)}>
                <div className="field field-wide">
                  <span className="label-row">
                    <label htmlFor={urlId}>Feed or YouTube channel address</label>
                    <InfoTip label="Which address">
                      An RSS or Atom feed (often ending in /feed or /rss.xml), or a YouTube channel page such as
                      youtube.com/channel/UC…. An address with a private token is kept, but only ever shown with the token hidden.
                    </InfoTip>
                  </span>
                  <input id={urlId} type="url" value={url} autoComplete="off" spellCheck={false} maxLength={2048}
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
                      ? `Found “${tested.result.title ?? "a feed without a title"}” with ${tested.result.works} ${tested.result.works === 1 ? "item" : "items"}.`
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
                  </li>
                ))}
              </ul>
            )}
            {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
          </>
        )}
      </Section>
    </section>
  );
}
