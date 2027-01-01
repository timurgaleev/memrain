import { useState, type ReactNode } from "react";
import { InfoTip } from "../InfoTip.tsx";
import { useListFilter } from "../ListFilter.tsx";
import { conversationLabel, plural, repoLabel } from "../../lib/accounts.ts";
import { fmtAgo, fmtInt } from "../../lib/format.ts";
import type { AccountCalls, PickedAccount } from "./calls.ts";
import { askAbout, LeaveOut, removedText, type Asked, type Pages } from "./LeaveOut.tsx";
import { PickerForm, PickerFrame, type PickerProps } from "./PickerFrame.tsx";
import type { PickerKind } from "./pickers.ts";

/** One thing an account can read; ticked means it is read. */
interface Row {
  id: string;
  name: string;
  note?: ReactNode;
  /** A web address as the note: it wraps below the name. */
  address?: boolean;
  on: boolean;
  /** Always read (a primary calendar). */
  always?: boolean;
  /** Cannot be ticked yet (a channel without the bot). */
  cannot?: boolean;
  /** False for one that is saved but not in the provider's list. */
  listed?: boolean;
}
interface Loaded {
  rows: Row[];
  /** What the list leaves out, if anything. */
  hints: ReactNode[];
  max: number;
  /** Shared drives: every one is read, new ones included. */
  every?: boolean;
}
interface Choice { rows: Row[]; on: ReadonlySet<string>; every: boolean }

/** What differs between one list and the next. */
interface ListSpec {
  /** The kind containers/preview knows them by. */
  container: string;
  one: string;
  many: string;
  legend: string;
  help: ReactNode;
  /** The legend of saved ones the list does not show. */
  unlisted: string;
  loading: string;
  save: string;
  empty: string;
  /** What is saved are the ones left out, and `max` counts those. */
  leavesOut?: boolean;
  load: (calls: AccountCalls, account: PickedAccount) => Promise<Loaded>;
  body: (c: Choice) => Record<string, unknown>;
  /** The sentence of a save: how many are read, and how many are not. */
  saved: (label: string, read: number, left: number, every: boolean) => string;
}

const listed = (r: Row) => r.listed !== false;
const ids = (rows: Row[]) => rows.map((r) => r.id);
/** Saved ones the list does not show stay as they are, except these, whose tick changed. */
const changedUnlisted = ({ rows, on }: Choice) => {
  const untick = ids(rows.filter((r) => !listed(r) && r.on !== on.has(r.id)));
  return untick.length > 0 ? { untick } : {};
};
const ROLE_LABELS: Record<string, string> = { owner: "you own it", writer: "you can edit it", reader: "read only" };
const CHAT_TYPES: Record<string, string> = { oneOnOne: "one person", group: "group", meeting: "meeting" };
const isOwnSlack = (a: PickedAccount) => a.services.includes("slack_user");

const CONVERSATIONS: ListSpec = {
  container: "slack", one: "conversation", many: "conversations", leavesOut: true,
  legend: "Conversations to read", help: "Every conversation you are in is read, new ones included. Untick one to leave it out.",
  unlisted: "Left out, not in the current list", loading: "Loading your Slack conversations", save: "Save conversations", empty: "Slack lists no conversation you are in.",
  load: async (calls, a) => {
    const r = await calls.get<{ conversations: Array<Parameters<typeof conversationLabel>[0] & { id: string; excluded: boolean }>; complete: boolean }>(a.id, "channels");
    return {
      rows: r.conversations.map((c) => ({ id: c.id, name: conversationLabel(c), on: !c.excluded })), max: Number.POSITIVE_INFINITY,
      hints: r.complete ? [] : [`You are in more conversations than Memrain reads; the first ${fmtInt(r.conversations.length)} are listed.`],
    };
  },
  body: ({ rows, on }) => ({ exclude: ids(rows.filter((r) => !on.has(r.id))) }),
  saved: (label, _read, left) => (left === 0 ? `Saved: every conversation of ${label} is read.` : `Saved: ${plural(left, "conversation is", "conversations are")} skipped for ${label}.`),
};

const LISTS: Record<Exclude<PickerKind, "mail-folders" | "drive-folders" | "ms-folders">, ListSpec> = {
  calendars: {
    container: "calendar", one: "calendar", many: "calendars",
    legend: "Calendars to sync", help: "The primary calendar always syncs. The others sync only while they are ticked.",
    unlisted: "Selected, not in the current list", loading: "Loading the calendars this account can read", save: "Save calendars", empty: "There is no calendar this account can read.",
    load: async (calls, a) => {
      const r = await calls.get<{ calendars: Array<{ id: string; summary: string; primary: boolean; access_role: string | null; selected: boolean; listed?: boolean }> }>(a.id, "calendars");
      return {
        rows: r.calendars.map((c) => ({
          id: c.id, name: c.summary, note: c.primary ? "primary, always synced" : ROLE_LABELS[c.access_role ?? ""] ?? c.access_role ?? undefined, on: c.primary || c.selected, always: c.primary, listed: c.listed,
        })),
        hints: [], max: Number.POSITIVE_INFINITY,
      };
    },
    body: (c) => ({ calendars: ids(c.rows.filter((r) => listed(r) && !r.always && c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, read) => `Saved: ${plural(read, "calendar syncs", "calendars sync")} for ${label}.`,
  },
  channels: {
    container: "slack", one: "channel", many: "channels",
    legend: "Channels to sync", help: "Only the ticked channels are read, and only ones the bot was invited to.",
    unlisted: "Selected, not in the current list", loading: "Loading the channels this account can see", save: "Save channels", empty: "Slack lists no channel this bot can see.",
    load: async (calls, a) => {
      const r = await calls.get<{ channels: Array<{ id: string; name: string; is_private: boolean; is_member: boolean; selected: boolean; listed?: boolean }>; private_channels: boolean }>(a.id, "channels");
      return {
        rows: r.channels.map((c) => ({
          id: c.id, name: c.listed === false ? c.name : `#${c.name}`, on: c.selected, listed: c.listed, cannot: c.listed !== false && !c.is_member,
          note: c.listed === false ? undefined : c.is_member ? (c.is_private ? "private" : "public") : <>invite the bot first: type <code>/invite @your-app</code> in the channel</>,
        })),
        max: Number.POSITIVE_INFINITY,
        hints: r.private_channels ? [] : ["Private channels are not listed. To read them, reconnect with Private channels too ticked and invite the bot to each."],
      };
    },
    body: (c) => ({ channels: ids(c.rows.filter((r) => listed(r) && c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, read) => `Saved: ${plural(read, "channel syncs", "channels sync")} for ${label}.`,
  },
  "teams-chats": {
    container: "teams_chat", one: "chat", many: "chats", leavesOut: true,
    legend: "Teams chats to read", help: "Every chat is read, new ones included. Untick one to leave it out. The latest chats come first.",
    unlisted: "Left out, not in the current list", loading: "Loading your Teams chats", save: "Save chats", empty: "Microsoft lists no Teams chat of this account.",
    load: async (calls, a) => {
      const r = await calls.get<{ chats: Array<{ id: string; name: string | null; type: string | null; last_at: string | null; listed: boolean; excluded: boolean }>; complete: boolean; max: number }>(a.id, "teams-chats");
      return {
        rows: r.chats.map((c) => ({
          id: c.id, name: c.name ?? "Chat without a name", on: !c.excluded, listed: c.listed,
          note: [c.type !== null && Object.hasOwn(CHAT_TYPES, c.type) ? CHAT_TYPES[c.type] : null, c.last_at === null ? null : `last message ${fmtAgo(c.last_at, Date.now())}`].filter(Boolean).join(", "),
        })),
        max: r.max,
        hints: ["New chats are read too, unless you leave them out here.", ...(r.complete ? [] : [`The list is incomplete: Microsoft has more chats than the ${fmtInt(r.chats.filter((c) => c.listed).length)} shown. They are read.`])],
      };
    },
    body: (c) => ({ exclude: ids(c.rows.filter((r) => listed(r) && !c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, _read, left) => (left === 0 ? `Saved: every Teams chat of ${label} is read.` : `Saved: ${plural(left, "Teams chat is", "Teams chats are")} left out for ${label}.`),
  },
  "sharepoint-sites": {
    container: "sharepoint_site", one: "site", many: "sites",
    legend: "SharePoint sites to read", help: "Only the sites you tick are read, at most 50.",
    unlisted: "Selected, not in the current list", loading: "Loading the SharePoint sites this account can read", save: "Save sites", empty: "Microsoft lists no SharePoint site this account can read.",
    load: async (calls, a) => {
      const r = await calls.get<{ sites: Array<{ id: string; name: string; web_url: string | null; selected: boolean; listed?: boolean }>; complete?: boolean }>(a.id, "sharepoint-sites");
      const rows = r.sites.map((s) => ({ id: s.id, name: s.name, note: s.web_url ?? undefined, address: true, on: s.selected, listed: s.listed }));
      return {
        rows, max: 50,
        hints: r.complete === false ? [`The list is incomplete: Microsoft finds more sites than the ${fmtInt(rows.filter(listed).length)} shown. Sites already selected stay selected.`] : [],
      };
    },
    body: (c) => ({ sites: ids(c.rows.filter((r) => listed(r) && c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, read) => (read === 0 ? `Saved: no SharePoint site is read for ${label}.` : `Saved: ${plural(read, "SharePoint site is", "SharePoint sites are")} read for ${label}.`),
  },
  repos: {
    container: "github_repo", one: "repository", many: "repositories",
    legend: "Repositories to read", help: "The issues and pull requests of the ticked repositories are read, with their comments and reviews, not their code.",
    unlisted: "Selected, not in the current list", loading: "Loading the GitHub repositories", save: "Save repositories",
    empty: "GitHub lists no repository for this token. On GitHub, give the token access to the repositories you want, then open this list again.",
    load: async (calls, a) => {
      const r = await calls.get<{ repos: Array<Parameters<typeof repoLabel>[0] & { selected: boolean; listed?: boolean }>; complete: boolean; partial?: boolean; max: number }>(a.id, "repos");
      const shown = `the first ${fmtInt(r.repos.filter((x) => x.listed !== false).length)} are shown`;
      return {
        rows: r.repos.map((x) => ({ id: x.full_name, name: x.listed === false ? x.full_name : repoLabel(x), on: x.selected, listed: x.listed })), max: r.max,
        hints: r.partial === true ? [`GitHub was slow to list everything; ${shown}. Open the list again in a minute for the rest.`]
          : r.complete ? [] : [`The token reads more repositories than are listed; ${shown}.`],
      };
    },
    body: (c) => ({ repos: ids(c.rows.filter((r) => listed(r) && c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, read) => (read === 0 ? `Saved: ${label} reads no repository.` : `Saved: ${label} reads ${plural(read, "repository", "repositories")}.`),
  },
  "shared-drives": {
    container: "shared_drive", one: "shared drive", many: "shared drives",
    legend: "Ticked shared drives", help: "With none ticked, no shared drive is read. At most 200.",
    unlisted: "Selected, not in the current list", loading: "Loading the shared drives this account can read", save: "Save shared drives", empty: "Google lists no shared drive this account is a member of.",
    load: async (calls, a) => {
      const r = await calls.get<{ all: boolean; drives: Array<{ id: string; name: string; selected: boolean; listed?: boolean }>; complete?: boolean }>(a.id, "shared-drives");
      const rows = r.drives.map((d) => ({ id: d.id, name: d.name, on: d.selected, listed: d.listed }));
      return {
        rows, max: 200, every: r.all,
        hints: r.complete === false ? [`The list is incomplete: Google lists more shared drives than the ${fmtInt(rows.filter(listed).length)} shown. Drives already selected stay selected.`] : [],
      };
    },
    body: (c) => (c.every ? { drives: null } : { drives: ids(c.rows.filter((r) => listed(r) && c.on.has(r.id))), ...changedUnlisted(c) }),
    saved: (label, read, _left, every) => (every ? `Saved: every shared drive is read for ${label}.`
      : read === 0 ? `Saved: no shared drive is read for ${label}. Its own drive and files shared with it still are.`
        : `Saved: ${plural(read, "shared drive is", "shared drives are")} read for ${label}.`),
  },
};

/** Past this many rows the list scrolls inside, and what is already chosen comes first. */
const LONG = 12;

/** Which calendars, channels, chats, sites, repositories or shared drives of an account are read. */
export function ListPicker({ kind, ...p }: PickerProps & { kind: keyof typeof LISTS }) {
  const spec = kind === "channels" && isOwnSlack(p.account) ? CONVERSATIONS : LISTS[kind];
  return (
    <PickerFrame id={p.id} calls={p.calls} load={() => spec.load(p.calls, p.account)} reloadOn={`${p.account.id}/${kind}`} loading={spec.loading} onClose={p.onClose}>
      {(loaded) => <ListForm {...p} kind={kind} spec={spec} loaded={loaded} />}
    </PickerFrame>
  );
}

function ListForm({ kind, spec, loaded, account, calls, id, onClose, onSaved }: PickerProps & { kind: string; spec: ListSpec; loaded: Loaded }) {
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set(ids(loaded.rows.filter((r) => r.on))));
  const [every, setEvery] = useState(loaded.every === true);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [rows] = useState(() => (loaded.rows.length <= LONG ? loaded.rows
    : [...loaded.rows].sort((a, b) => Number(b.on !== (spec.leavesOut === true)) - Number(a.on !== (spec.leavesOut === true)))));
  const inList = rows.filter(listed);
  const others = rows.filter((r) => !listed(r));
  const { shown, search, more } = useListFilter(inList, `Find a ${spec.one}`, (r) => `${r.name} ${typeof r.note === "string" ? r.note : ""}`);
  const leaving = every ? [] : rows.filter((r) => r.on && !on.has(r.id));
  const over = !every && (spec.leavesOut ? rows.length - on.size : on.size) > loaded.max;

  const toggle = (row: string, tick: boolean) => {
    const next = new Set(on);
    if (tick) next.add(row);
    else next.delete(row);
    setOn(next);
  };

  const store = async (pages: Pages | null) => {
    try {
      const r = await calls.send<{ removed?: number; remaining?: number }>(account.id, kind, { ...spec.body({ rows, on, every }), ...pages });
      const read = on.size;
      const adds = every ? loaded.every !== true : rows.some((r) => !r.on && on.has(r.id));
      const start = spec.leavesOut || (read === 0 && !every) ? "" : !account.enabled ? " Turn its sync on to start." : adds ? " The next sync picks up what is new." : "";
      onSaved(`${spec.saved(account.label, read, rows.length - read, every)}${pages?.pages === "keep" ? " The pages already stored stay." : removedText(r)}${start}`);
    } catch (e) {
      const now = calls.bodyOf(e).pages;
      if (calls.codeOf(e) !== "stale_preview" || typeof now !== "number") throw e;
      if (now === 0) await store(null);
      else {
        // The server counts everything it stops reading. More than what was unticked here means something the list did not show.
        const mine = await askAbout(calls, account.id, spec.container, ids(leaving));
        setAsked(typeof mine === "object" && mine.pages < now ? "unseen" : { pages: now, stale: true });
      }
    }
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setAsked(null);
      setError(calls.codeOf(e) === "not_ready" ? "Which stored pages come from this site is known only after a sync. Sync this account once first, or keep the pages." : calls.errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // What stops being read is asked about only when pages of it are stored.
  const save = () => run(async () => {
    const about = leaving.length === 0 ? null : await askAbout(calls, account.id, spec.container, ids(leaving));
    if (about === "unknown" || (about !== null && about.pages > 0)) setAsked(about);
    else await store(null);
  });

  const option = (r: Row) => (
    <label key={r.id} className="checkbox-label calendar-option">
      <input type="checkbox" checked={on.has(r.id)} disabled={r.always || (r.cannot && !on.has(r.id))} onChange={(e) => toggle(r.id, e.target.checked)} />
      <span className="calendar-name">{r.name}</span>
      {r.note && <span className={`muted small${r.address ? " site-url" : ""}`}>{r.note}</span>}
    </label>
  );
  const frozen = busy || asked !== null;
  return (
    <PickerForm onSave={() => { if (!over && !frozen) void save(); }}>
      {loaded.every !== undefined && (
        <fieldset className="calendar-list" disabled={frozen} aria-label="Shared drives to read">
          <legend>
            Shared drives to read{" "}
            <InfoTip label="shared drives">The account's own drive and files shared with it are always read. This choice is only about shared drives.</InfoTip>
          </legend>
          <label className="checkbox-label calendar-option">
            <input type="radio" name={`${id}-mode`} checked={every} onChange={() => setEvery(true)} />
            <span className="calendar-name">Every shared drive, including ones added later</span>
          </label>
          <label className="checkbox-label calendar-option">
            <input type="radio" name={`${id}-mode`} checked={!every} onChange={() => setEvery(false)} />
            <span className="calendar-name">Only the ticked shared drives</span>
          </label>
        </fieldset>
      )}
      {loaded.hints.map((h, i) => <p key={i} className="hint" role="status">{h}</p>)}
      {!every && (
        <>
          {search}
          <fieldset className={`calendar-list${shown.length > LONG ? " channel-list" : ""}`} disabled={frozen} aria-label={spec.legend}>
            <legend>{spec.legend} <InfoTip label={spec.many}>{spec.help}</InfoTip></legend>
            {inList.length === 0 && <p className="empty-note">{spec.empty}</p>}
            {shown.map(option)}
          </fieldset>
          {more && <div>{more}</div>}
          {others.length > 0 && (
            <fieldset className="calendar-list" disabled={frozen} aria-label={spec.unlisted}>
              <legend>{spec.unlisted}</legend>
              {others.map(option)}
            </fieldset>
          )}
          {over && <p className="error-text" role="alert">{spec.leavesOut ? "Leave out" : "Tick"} at most {fmtInt(loaded.max)} {spec.many}.</p>}
        </>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      {asked !== null ? (
        <LeaveOut
          key={typeof asked === "string" ? asked : asked.pages}
          what={leaving.length === 1 ? `“${leaving[0]!.name}”` : `${fmtInt(leaving.length)} ${spec.many}`}
          many={leaving.length !== 1}
          asked={asked}
          busy={busy}
          onKeep={() => void run(() => store({ pages: "keep" }))}
          onRemove={(count) => void run(() => store({ pages: "remove", count }))}
          onBack={() => setAsked(null)}
        />
      ) : (
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || over}>{busy ? "Saving…" : spec.save}</button>
        </div>
      )}
    </PickerForm>
  );
}
