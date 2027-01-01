// What each feature is called and what its page says. Kept apart from the
// registry (features.ts), which holds the switches. Texts speak to the one
// person who reads the page: "you". No DOM.

export interface FeatureText {
  name: string;
  /** The one or two sentences on the card. */
  purpose: string;
  /** What it does, one paragraph each. */
  what: readonly string[];
  /** One concrete case, with made-up names. */
  example?: string;
  /** What it reads, and what it never reads. */
  reads: string;
  /** Who sees the result. */
  sees: string;
  /** What decides the cost, beside the live amount. */
  cost: string;
  /** What stops and what stays when it is switched off. */
  off: string;
}

export type FeatureId =
  | "digest" | "priorities" | "promises" | "replies"
  | "chat" | "chat-share" | "search-mode"
  | "connectors" | "facts" | "account-facts" | "people-pages" | "overnight" | "conversation-timeline" | "page-kinds" | "contradictions" | "agent"
  | "limit" | "alerts" | "oauth-approval" | "redaction"
  | "daemons" | "local-time" | "cycle" | "embed-gaps";

export const FEATURE_TEXT: Readonly<Record<FeatureId, FeatureText>> = {
  digest: {
    name: "Morning digest",
    purpose: "One message each morning with the day's meetings, open promises and messages waiting for a reply.",
    what: [
      "You get one message a morning, at the time set here. It lists the day's calendar and at most seven things that are waiting for you. On a day with nothing to say it is one short line.",
      "It goes where you choose in My settings: Telegram, Slack, Teams, Google Chat or email. In Telegram you can answer with buttons (Done, No need, Later) or in plain words, such as \"2 in two weeks\". Everywhere else each item links to a page with the same buttons.",
    ],
    example: "Good morning. 2 meetings, 2 things are waiting for you. 1. Anna Berg: send the revised offer, due today. 2. Mark Lind asked on Monday whether the date works.",
    reads: "The calendar, promises and unanswered messages in your Memrain.",
    sees: "Only you, unless you send it to a Slack, Teams or Google Chat channel. Then everyone in that channel sees the whole digest.",
    cost: "The message itself is free. Adding Today's priorities to it costs money.",
    off: "No digest goes out, and Today's priorities stop with it. Promises and reminders stay on your list.",
  },
  priorities: {
    name: "Today's priorities",
    purpose: "Puts up to three things that matter most today on top of your morning digest, each with a first step and the reason.",
    what: [
      "An hour before the digest an AI model looks at what you promised, what you still have to decide, who is waiting for you and what is in your calendar for the next three weeks. It looks back about a year, so an old promise comes up again when its day arrives.",
      "It picks at most three things and checks later mail, notes and meetings to see whether they are already done. If nothing shows that a thing is done, it asks you. Before a meeting it reminds you what you promised the people there, and what they promised you.",
      "The same thing returns on the next days until you answer. After five days without an answer it is left out for a month.",
    ],
    example: "1. Send Anna Berg the revised offer. You promised it on 3 March and you meet her at 14:00. First step: open the draft from last week and add the new price.",
    reads: "Your promises, decisions, unanswered messages, calendar and later notes. Never pages that are closed to AI.",
    sees: "Whoever sees your digest.",
    cost: "Two AI calls a morning. When the daily limit is reached, the digest still goes out, without priorities.",
    off: "The digest goes out without priorities. Nothing on your list is changed.",
  },
  promises: {
    name: "Promises and follow-ups",
    purpose: "Finds what you promised, what others promised you and what you still have to decide, and keeps it on your list.",
    what: [
      "An AI model reads each conversation once, and again when it changes. It keeps a promise only together with the exact sentence it comes from, and only when the right person said it. \"By Friday\" becomes a date, counted from the day of the conversation.",
      "Recent promises, and those with a date still ahead, go on your list and into your morning digest. Older ones are kept aside, where Today's priorities can bring one back. A promise closes by itself when a later message shows it was kept.",
      "You choose under Settings which kinds of content are read.",
    ],
    example: "In a call on Tuesday you say: \"I'll send you the contract by Friday.\" On Friday morning that promise is in the digest, with the sentence and a link to the call.",
    reads: "Your mail, meetings, chats, Telegram notes, other notes and documents, of the kinds switched on under Settings. Muted people and pages closed to AI are never read.",
    sees: "Only you, on your list and in your digest.",
    cost: "Old conversations are read once, so the first weeks cost most: about $4 for 100 recorded meetings, $0.20 for 100 notes and $0.10 for 100 documents. The daily limit spreads a long history over several days.",
    off: "Nothing new is read and no new promise is found. Today's priorities then works only with what is already on the list. Nothing is deleted.",
  },
  replies: {
    name: "Reply check",
    purpose: "Checks which messages really need an answer, and takes the rest off your list: notices, newsletters, sales mail and what you answered elsewhere.",
    what: [
      "Memrain keeps a list of messages, invitations and promises that seem to be waiting for you. An AI model compares each one with what you already wrote or did elsewhere, and removes from the list what needs nothing from you. The mail itself is never deleted or changed.",
      "Each removed item keeps a short reason and can be brought back. A newer message from the same sender puts it up for a fresh look.",
    ],
    example: "A delivery notice and a cold sales mail leave the list. A client's question from Monday stays, because nothing shows that it was answered.",
    reads: "The messages on your list, and what your Memrain says about the sender. Never pages closed to AI.",
    sees: "Only you. What was removed, and why, is under What Memrain set aside on Notifications.",
    cost: "One small AI call for each message on the list. Most mail never gets there.",
    off: "Every message that looks unanswered stays on the list until you clear it. What was already removed stays removed.",
  },

  chat: {
    name: "Ask",
    purpose: "Ask a question in your own words and get an answer with numbered sources.",
    what: [
      "Ask searches everything in your Memrain, writes one answer and shows which pages each sentence comes from. When the pages hold no answer, it says so.",
      "It only reads. A question cannot change, send or delete anything.",
    ],
    example: "\"What did we agree with Anna Berg about the price?\" The answer names the figure and the meeting it was said in.",
    reads: "Everything in your Memrain.",
    sees: "Only you. An answer goes to somebody else only when you share it.",
    cost: "One AI answer for each question. The amount beside it is the most one answer may cost.",
    off: "The Ask page answers no more questions. Earlier answers stay for 90 days, unless the server keeps them for another time.",
  },
  "chat-share": {
    name: "Share an answer by link",
    purpose: "Sends one answer from Ask to somebody else, as a link with a password.",
    what: [
      "The link opens one answer and the titles of its sources, never a page itself. It works for seven days and can be ended earlier. Five wrong passwords lock it for 15 minutes.",
    ],
    example: "A client asks what was agreed. Instead of copying the answer into a mail, you send a link and give the password by phone.",
    reads: "Only the answer you share.",
    sees: "Anyone who has both the link and the password.",
    cost: "Free. The answer was already paid for when you asked.",
    off: "No new link can be made, and existing links stop opening.",
  },
  "search-mode": {
    name: "Search quality",
    purpose: "Chooses how much work a search does to find the right page and put it first.",
    what: [
      "Basic finds pages by their words and their meaning. Balanced also puts the best match first: a model reads the top results against the question and sorts them again. It follows links between people, companies and projects too. Thorough sorts more results, returns everything it found, however long, and adds a short hidden description to each part of a page that is saved, so a search can find that part by its meaning.",
      "Balanced suits most. Choose Basic when a search must cost next to nothing, and Thorough when long documents hide the answer. The descriptions are made for pages saved from then on; older pages stay as they are.",
    ],
    example: "A search for \"notice period office\" shows the clause in the lease before the ten mails that only mention the office.",
    reads: "The question and the results. For the descriptions, Thorough also reads the full text of every page that is saved.",
    sees: "You, or the AI app that searches. The descriptions are not shown on the page.",
    cost: "Basic costs less than a cent for a thousand searches. Balanced and Thorough make one small AI call for each search. Thorough makes one more for every part of a page that is saved, so a large import costs most.",
    off: "There is no off: Basic is the smallest setting. Descriptions already made stay in use.",
  },

  connectors: {
    name: "Connected accounts",
    purpose: "Brings mail, calendars, chats, meetings and files into Memrain from the accounts you connect.",
    what: [
      "With this on, you can connect accounts such as Google, Microsoft 365 or Slack, and Memrain keeps a searchable copy up to date. For each account you choose what is read and how far back.",
      "Memrain only reads from these accounts. It does not send, change or delete anything in them.",
    ],
    reads: "What you chose for each account you connected.",
    sees: "You, and the AI apps you allow to read it.",
    cost: "Reading is free. Preparing the text for search costs a little, most of it during the first import.",
    off: "No account is read any more, and no new one can be connected. What was already brought in stays.",
  },
  facts: {
    name: "Facts from conversations",
    purpose: "Turns saved conversations into single facts that can be searched and checked.",
    what: [
      "When a conversation is saved, an AI model writes down the facts in it, each with a link back to where it was said. A newer fact replaces the older one, and both stay visible.",
      "A page can be kept out: add the line facts_extraction: false to the block at the top of its text.",
    ],
    example: "From a call: \"Anna Berg leads purchasing since May.\" Later the question \"Who leads purchasing?\" has a direct answer.",
    reads: "Saved conversation pages. Mail, chats and documents from connected accounts need their own switch, on each account.",
    sees: "You, and any AI app that may read the page the fact comes from.",
    cost: "One AI call for each saved conversation. The amount beside it is the most one page may cost.",
    off: "No new facts are written down. Existing facts stay.",
  },
  "account-facts": {
    name: "Facts from connected accounts",
    purpose: "Writes down names, dates and decisions from one account's mail, chats or documents.",
    what: [
      "It is switched on for one account at a time, each with its own daily limit, by whoever connected it, in that account's settings.",
      "Text from outside can be wrong or written to mislead. New facts are therefore held for review first, and count only after they are approved.",
    ],
    example: "A supplier's mail names a new contact and a delivery date. Both wait for your review, with the sentence they come from.",
    reads: "New messages or documents of the accounts it is switched on for.",
    sees: "Before approval, only you. Afterwards, also the AI apps that may read that account's pages.",
    cost: "Each account has its own daily limit, inside the daily spending limit.",
    off: "It is switched off on the account itself. Facts already approved stay.",
  },
  "people-pages": {
    name: "Pages about people",
    purpose: "Writes a short private page about somebody you exchange messages with, once you approve that person.",
    what: [
      "Memrain lists people who appear in two or more of your own mails or chats and have no page yet. Nothing is written until you pick a name from that list.",
      "The page is then written from those messages only, with a link to each one. All pages go into one source that only you can read, named below.",
    ],
    example: "After your yes for Anna Berg: her role, the shared project and the last three topics, each with its source.",
    reads: "Your own mail and chats that name the person.",
    sees: "Only you.",
    cost: "About $0.02 for each person, for at most five people a night.",
    off: "No new page is written. Existing pages stay.",
  },
  overnight: {
    name: "Overnight insights",
    purpose: "At night, AI reads what was saved and writes down what is worth keeping: takeaways, recurring themes, summaries.",
    what: [
      "The main switch starts with one part, Takeaways from recent conversations. Look at its pages for a week, then add other parts in the settings. Switching the main switch off stops every part, and each part keeps its choice for the next time.",
      "Nothing is paid for twice: a page is written again only when something new was saved about it. Every page names its sources and is marked as written by AI. A page you wrote yourself keeps its words; an addition stands in a section of its own.",
    ],
    example: "Recurring themes notices that three conversations in a month mention the same delivery problem, and writes one page that links to all three.",
    reads: "What is saved in your Memrain. Never pages that are closed to AI.",
    sees: "You, and the AI apps that may read the source the page is saved in.",
    cost: "Takeaways alone usually cost a few cents a night. Every other part adds its own cost. Each part stops at its own limit, and all of them stay inside the daily limit.",
    off: "No part runs and no new page is written. Existing pages stay, and so does the choice made for each part.",
  },
  "page-kinds": {
    name: "Kinds of pages",
    purpose: "Sorts pages into people, meetings, notes and the kinds you need, such as contracts or customers.",
    what: [
      "Every page has a kind. You filter the page list by it, and apps use it to find the right page. Some kinds come with Memrain; you add the others and decide what each is called.",
      "A kind can have folders: a new page saved there gets the kind by itself. Notes that are there already can change with it. Before anything changes, you see how many pages it is and which.",
    ],
    example: "We found 120 notes in contracts. Make them a kind of their own? The page list then offers Contracts beside Meetings and People.",
    reads: "Only the address and the kind of a page.",
    sees: "You, and the AI apps that may read the pages. Only you change the list.",
    cost: "Free. Adding or changing a kind starts no paid reading, and no page is written or prepared for search again.",
    off: "There is nothing to turn off. When a kind is removed, its pages stay with their word.",
  },
  "conversation-timeline": {
    name: "Timeline from conversations",
    purpose: "Adds what happened, when and with whom to the timeline as soon as you save a conversation.",
    what: [
      "An AI model reads the saved conversation once and writes its events down with the date and the people. It does not wait for the night.",
      "A calendar invitation costs nothing: it becomes one event when the meeting is over.",
    ],
    example: "After a call is saved, the timeline has an entry on 3 March: Anna Berg and Mark Lind agreed on the new delivery date.",
    reads: "Conversations you save, and recordings that arrive. Never pages that are closed to AI.",
    sees: "You, and the AI apps that may read the source the conversation is saved in.",
    cost: "One AI call for each conversation saved. All of them stay inside the daily limit.",
    off: "No new event is added from conversations. The events already on the timeline stay.",
  },
  contradictions: {
    name: "Contradictions to check",
    purpose: "Finds statements that cannot both be true, such as one person with two employers, and asks you which one is right.",
    what: [
      "When Memrain has more than one employer or location for the same person or company, an AI model checks whether they can all be true. What cannot waits for you to review.",
      "Nothing is corrected automatically. You correct the page or dismiss the entry.",
    ],
    example: "Anna Berg \"works at\" a supplier and \"works at\" a competitor. One of the two is probably old.",
    reads: "Employers and locations recorded in your sources, and the text they come from.",
    sees: "Only you, among the things to review.",
    cost: "About half a cent for each page checked, for at most 20 pages a run.",
    off: "Contradictions stay unnoticed. What already waits for review stays there.",
  },
  agent: {
    name: "Research agent",
    purpose: "Searches and reads several times to answer a long question in one report.",
    what: [
      "Ask answers from one search. The research agent searches, reads, searches again and then writes. It has reading tools only and cannot change anything.",
      "It is started on the server, with the command memrain agent run. There is no button for it here yet.",
    ],
    reads: "The pages in your Memrain.",
    sees: "Whoever started it on the server.",
    cost: "The amount beside it is the most one report may cost.",
    off: "No research can be started.",
  },

  limit: {
    name: "Daily spending limit",
    purpose: "The most Memrain may spend on AI in one day, for every paid feature together.",
    what: [
      "Every paid AI call counts against it. When it is reached, paid work waits until the next day. Saving, reading and basic search go on.",
      "Without a limit, no paid feature can be switched on here, and Ask and paid background tasks do not run. A day starts at midnight UTC (world time), not local time.",
    ],
    example: "With $1.00 a day the month costs at most about $30. Watch Spend in the first week, and raise the limit when work is often held back.",
    reads: "Nothing but the prices of the calls.",
    sees: "Only you. What was spent is on the Spend page.",
    cost: "Free. It keeps the other costs in check.",
    off: "Clearing it stops Ask and the paid background tasks. Setting it to 0 stops every paid call.",
  },
  alerts: {
    name: "Health alerts",
    purpose: "Tells you when an account is no longer read, a task keeps failing or disk space runs low.",
    what: [
      "Each alert shows under Problems and goes to the channels chosen there. It closes by itself when the problem is over.",
    ],
    example: "A mailbox has not been read since yesterday because its sign-in expired. The alert names the account and links to where it is fixed.",
    reads: "Only the state of accounts, tasks and disk. Never content.",
    sees: "You, and whoever reads the channels you chose for alerts.",
    cost: "Free.",
    off: "The problem is still shown on its own page, but you are not told.",
  },
  "oauth-approval": {
    name: "Approve new app connections",
    purpose: "An AI app that wants to connect to Memrain waits until you say yes.",
    what: [
      "When a new app, such as an AI assistant, asks to connect, the request appears here with its name. The app gets access only after you approve it. Apps that are already connected keep working.",
      "This is a safety guard. It can be switched on here, and switched off only on the server.",
    ],
    reads: "Only the app's name and the access it asks for.",
    sees: "Only you.",
    cost: "Free.",
    off: "New apps are let in without asking you. Leave it on.",
  },
  redaction: {
    name: "Hide passwords and keys",
    purpose: "Removes passwords and keys from a text before a connected app receives it.",
    what: [
      "Passwords end up in notes and mails. Before a page goes to a connected app, Memrain looks for passwords, keys and tokens and replaces each one with a label. The saved page itself does not change.",
      "This is a safety guard. It can be switched on here, and switched off only on the server.",
    ],
    example: "\"The key is sk-…\" reaches the app as \"The key is [REDACTED]\".",
    reads: "The text an app is about to receive.",
    sees: "Connected apps get the blanked text. You still see the original.",
    cost: "Free.",
    off: "Apps receive passwords and keys as they were written. Leave it on.",
  },

  daemons: {
    name: "Background tasks",
    purpose: "Runs everything that happens on a schedule: reading accounts, sending the digest, finding promises.",
    what: [
      "One switch for the clock behind all scheduled work. Single tasks are paused, resumed and given their own limits under Tasks.",
    ],
    reads: "Nothing by itself. Each task reads what its own feature describes.",
    sees: "Only you, under Tasks.",
    cost: "Free by itself. Paid tasks have their own limits, inside the daily limit.",
    off: "Accounts are no longer kept up to date, no digest goes out, no promise is found and the Reply check stops. Search and Ask still work on what is there.",
  },
  "local-time": {
    name: "Time and quiet hours",
    purpose: "Sets the clock Memrain works by, and the hours when it leaves your accounts alone.",
    what: [
      "The time zone decides what \"today\" means in answers and when the morning digest goes out, unless the digest has a time zone of its own. Until one is chosen, the digest uses Berlin time.",
      "In quiet hours accounts are not read, and the nightly work runs instead. With quiet hours off nothing waits, and the nightly work runs between 06:00 and 08:00.",
      "Changing either of them can make one night's work run twice or not at all.",
    ],
    reads: "Nothing.",
    sees: "Only you.",
    cost: "Free.",
    off: "Quiet hours can be switched off. The time zone cannot.",
  },
  cycle: {
    name: "Regular upkeep",
    purpose: "Keeps search, links and history in order, several times a day.",
    what: [
      "It links pages that name each other, removes for good what was deleted long ago and keeps search up to date. Memrain needs it to stay correct, so there is no switch here.",
      "The steps in which AI writes are separate, under Overnight insights.",
    ],
    reads: "Every page, on the server only.",
    sees: "Nobody. The last run is shown under Status.",
    cost: "Free.",
    off: "It can be stopped only on the server. Search then slowly goes out of date.",
  },
  "embed-gaps": {
    name: "Search catch-up",
    purpose: "Makes text findable that was missed during an outage or after the daily limit was reached.",
    what: [
      "When the AI service was down or the daily limit was reached, a page is saved but can be found only by its exact words. This step finds such pages during the regular upkeep and completes them.",
    ],
    reads: "Only the text that was missed.",
    sees: "Nobody. The pages are simply found again.",
    cost: "Usually nothing. Only text that was missed is paid for.",
    off: "Text missed during an outage stays hard to find until it is saved again.",
  },
};
