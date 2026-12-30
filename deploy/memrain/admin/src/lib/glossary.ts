// Plain-language help for every figure in the panel, and the glossary it links
// to. Each help entry names one glossary term.

interface Help { label: string; text: string; term: string }

export const METRIC_HELP = {
  "tile.health": {
    label: "Health",
    text: "Whether new text is searchable yet. 100% means everything saved can be found by its meaning; code and pages marked to skip are left out. Below 99%, new text is still being prepared, or that failed. Ready to search: passages prepared, out of those that should be. Last saved: time since anything changed. Waiting to process: runs that have not started. Failed runs: in the last 24 hours.",
    term: "embedding",
  },
  "tile.traffic": {
    label: "Traffic",
    text: "Calls from connected apps in the last 24 hours; what you do in this panel is not counted. The line under the figure is the 7-day trend. Failed calls: the share of them that did not work. Busiest apps: those with the most calls since midnight on the server's clock.",
    term: "tool-call",
  },
  "tile.spend": {
    label: "Spend",
    text: "Estimated model cost in the last 24 hours and 7 days, from the server's cost record; refused calls cost nothing. The line under the figure is the 7-day trend. Top model: the model that cost the most over 7 days. Closest to its limit: the app nearest its daily limit today (UTC); at 100% what it asks for and costs money is refused until midnight UTC.",
    term: "spend",
  },
  "tile.jobs": {
    label: "Tasks",
    text: "What Memrain is doing in the background now, and what waits its turn. Failed: failed runs still on record; old ones are deleted, so this is not a total since the start. Last failure: open it to read on Tasks why it failed.",
    term: "job",
  },
  "corpus.pages": { label: "Pages", text: "Notes and documents that are saved and not deleted.", term: "page" },
  "corpus.documents": { label: "Documents", text: "Everything a search can look through: pages and other saved documents.", term: "document" },
  "corpus.chunks": { label: "Passages", text: "The short pieces documents are split into, so a search can point at the right one.", term: "chunk" },
  "corpus.facts": { label: "Facts", text: "Short statements found in pages or saved directly, that nobody told Memrain to forget.", term: "fact" },
  "corpus.entities": { label: "People and things", text: "People, companies, projects and topics that Memrain knows at least one fact about.", term: "entity" },
  "corpus.links": { label: "Links", text: "All links between pages, including links to pages that do not exist yet.", term: "link" },
  "chart.activity": {
    label: "Activity",
    text: "Calls from apps, and failed ones, per UTC day. The headline compares with the same length of time just before, cut at the same time of day.",
    term: "tool-call",
  },
  "chart.spend": {
    label: "Estimated model cost",
    text: "Daily estimated cost per model (UTC days). The dashed line is the current daily spending limit; once a day reaches it, nothing more that costs money runs until midnight UTC. Calls with no known price are named beside the total, never counted as free.",
    term: "daily-cap",
  },
  "chart.content": {
    label: "New content",
    text: "Pages created, page edits and facts added per UTC day. Deleting or restoring a page is not an edit.",
    term: "page",
  },
  "chart.searches": {
    label: "Searches",
    text: "Searches per UTC day by apps, on the server itself and by Memrain's own tasks. Searches in this panel are not counted. Recent searches may take a minute to appear.",
    term: "search",
  },
  "chart.top_tools": { label: "What apps do most", text: "What connected apps asked for most often in the selected range, with failures.", term: "tool-call" },
  "chart.agents": { label: "Which apps use Memrain", text: "Calls per app or key in the selected range.", term: "agent" },
  "section.spend_by_feature": {
    label: "Spend by AI model and by feature",
    text: "Estimated cost over the last 7 days from the server's cost record, split by model and by the feature that made the call.",
    term: "spend",
  },
  "section.caps": {
    label: "Daily limits",
    text: "Each app's daily spending limit and how much of it is used today (UTC), calls still running included.",
    term: "daily-cap",
  },
  "section.build": {
    label: "Version",
    text: "Which version of Memrain is running, since when, and whether it is well.",
    term: "brain",
  },
  "graph.linked": {
    label: "Linked pages",
    text: "Pages with at least one link to or from another page. Links to pages that do not exist are not counted here.",
    term: "link",
  },
  "graph.degree": { label: "Links", text: "Links between this page and other pages, counting both directions.", term: "hub" },
} as const satisfies Record<string, Help>;

export type MetricId = keyof typeof METRIC_HELP;

export interface GlossaryTerm { id: string; term: string; text: string; see?: string[] }

// The ids are in links (#glossary/fact), so they stay when a word on the page changes.
export const GLOSSARY: readonly GlossaryTerm[] = [
  { id: "brain", term: "Memrain", text: "Your own memory: pages, facts and the links between them. You read it here, and connected apps read and add to it.", see: ["page", "fact", "agent"] },
  { id: "agent", term: "App", text: "An AI app or a script that uses Memrain, such as Claude or ChatGPT. Each one connects with its own sign-in or key, so its calls can be told apart and it can be stopped alone.", see: ["credential", "tool-call"] },
  { id: "credential", term: "Key or sign-in", text: "What an app shows to be let in. Most apps sign in through the browser; a script or a command-line tool uses a key. Both are managed on Apps.", see: ["agent"] },
  { id: "mcp", term: "Memrain's address", text: "The web address an app needs to connect. It is the same for every app; copy it on Apps.", see: ["agent"] },
  { id: "tool-call", term: "Call", text: "One request from an app, such as a search or saving a page. Connecting itself and what you do in this panel are not counted. Calls by apps lists them.", see: ["agent"] },
  { id: "account", term: "Connected account", text: "A mailbox, calendar, chat or file store that Memrain reads for you. You connect them on Connected accounts.", see: ["page"] },
  { id: "reading", term: "Who can read what", text: "The parts that saved content is sorted into, and which apps may read each of them. An app reads only what it was given.", see: ["agent", "account"] },
  { id: "page", term: "Page", text: "One note or document in Memrain, with an address such as people/alice. Every change keeps the earlier version.", see: ["document", "link"] },
  { id: "document", term: "Document", text: "Anything a search can look through: pages and other saved files.", see: ["chunk"] },
  { id: "chunk", term: "Passage", text: "A short piece of a document. A search puts the best passages first, then shows the page each one came from.", see: ["embedding"] },
  { id: "embedding", term: "Searchable by meaning", text: "New text is prepared once by an AI model, so a search finds it by what it means and not only by its words. That costs a very small amount.", see: ["chunk", "search"] },
  { id: "search", term: "Search", text: "Looks for the passages that fit best, by meaning and by words. You, your apps and Memrain's own tasks all search.", see: ["embedding"] },
  { id: "fact", term: "Fact", text: "A short statement, such as 'Alice leads the launch project', with its date. Most facts are found in a page and point back to it; an app can also save one directly. A newer fact can replace an older one, and a fact can be forgotten.", see: ["entity"] },
  { id: "entity", term: "Person or thing", text: "Something Memrain knows facts about: a person, a company, a project or a topic.", see: ["fact"] },
  { id: "link", term: "Link", text: "A connection from one page to another, made by writing [[page name]] in the text or by an app. A link can point at a page that does not exist yet.", see: ["hub"] },
  { id: "hub", term: "Hub", text: "A page with many links to and from other pages. The Graph starts at the most connected ones.", see: ["link"] },
  { id: "task", term: "Task", text: "Something Memrain does on its own at set times, such as reading connected accounts or sending the morning digest. Tasks shows when each one runs and lets you pause it.", see: ["job"] },
  { id: "job", term: "Run", text: "One piece of background work, such as one reading of one account. A failed run says on Tasks why it failed; most are tried again on their own.", see: ["task"] },
  { id: "spend", term: "Spend", text: "Estimated money paid to the AI provider. The server records it for each call from the prices it knows.", see: ["daily-cap"] },
  { id: "daily-cap", term: "Daily limit", text: "The most that may be spent in one day (UTC), for all of Memrain or for one app. What costs money and would pass it is refused until the next day.", see: ["spend"] },
  { id: "time-window", term: "Time window", text: "In charts a day starts at midnight UTC. The boxes on Status show the last 24 hours, except where they say otherwise." },
];
