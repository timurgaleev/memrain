import { useState } from "react";
import { tool } from "../api.ts";
import { usePagedList } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { LoadMore } from "../components/LoadMore.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { fmtHeld, fmtTime } from "../lib/format.ts";
import { MEETING_RECORDERS, recorderName } from "../lib/page-types.ts";
import { buildHash } from "../lib/route.ts";
import { parsePageList } from "../lib/tool-result.ts";

/** Every meeting the person can read, the newest first, whatever recorded it. */
export function MeetingsPage() {
  const [from, setFrom] = useState("");
  const list = usePagedList(async (cursor, limit, signal) => {
    const d = await tool("page_list", { kind: "meeting", limit, ...(from === "" ? {} : { recorded_by: from }), ...(cursor ? { cursor } : {}) }, signal ?? undefined);
    const next = (d as { next_cursor?: unknown } | null)?.next_cursor;
    return { items: parsePageList(d), next: typeof next === "string" ? next : null };
  }, [from]);

  return (
    <>
      <h1 className="page-title">Meetings</h1>
      <PageIntro>
        Every meeting Memrain holds, the newest first.{" "}
        <InfoTip label="Where meetings come from">
          VoiceNotes records calls in Zoom, Teams, Google Meet and Slack, and meetings in person. A connected Teams or Fireflies
          account adds its own transcripts.
        </InfoTip>
      </PageIntro>
      <div className="filter-bar filter-wrap">
        <label className="field">
          <span>Recorded by</span>
          <select value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="">Any</option>
            {MEETING_RECORDERS.map((r) => <option key={r} value={r}>{recorderName(r)}</option>)}
          </select>
        </label>
      </div>
      <section className="panel">
        <Section state={list} isEmpty={(d) => d.items.length === 0} emptyText={from === "" ? "No meetings yet. Connect VoiceNotes or an account with meetings, and they show up here." : from === "hand" ? "No meetings added as a page." : `No meetings from ${recorderName(from)}.`}>
          {({ items }) => (
            <>
              <ol className="timeline">
                {items.map((m, i) => {
                  const day = m.held_at === null ? "—" : fmtHeld(m.held_at);
                  const before = items[i - 1]?.held_at;
                  return (
                    <li key={m.slug}>
                      <time className="mono muted" dateTime={m.held_at ?? undefined} title={m.held_at === null || m.held_at.length === 10 ? undefined : fmtTime(m.held_at)}>
                        {before && fmtHeld(before) === day ? "" : day}
                      </time>
                      <div>
                        <a href={buildHash({ name: "page", param: m.slug })}>{m.title || m.slug}</a>
                        <span className="badge badge-off tl-kind">{recorderName(m.recorded_by)}</span>
                      </div>
                    </li>
                  );
                })}
              </ol>
              <LoadMore list={list} />
            </>
          )}
        </Section>
      </section>
    </>
  );
}
