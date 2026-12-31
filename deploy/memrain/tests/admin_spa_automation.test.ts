/**
 * The admin SPA's pure helpers for the Connections, Autonomy and Approvals
 * pages (admin/src/lib/automation.ts): what an account's state means and
 * which actions it allows, the typed-name confirmation, which sources a
 * service can feed, the outcome a finished connect reports, and how a daemon
 * and a write-gate decision read. No DOM.
 */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import { capsChange, otherPlaceText, ownerText, parseCaps, voicenotesEventLine, voicenotesOutcome, webhookSourceChoices, type VoicenotesOutcome } from "../admin/src/lib/automation.ts";
import {
  accountView,
  adminConsentErrorCopy,
  adminConsentLine,
  adminConsentOf,
  addServiceLabel,
  addableServices,
  clientRejectedNote,
  confirmMatches,
  connectButtonLabel,
  connectMergeNote,
  driveChoiceNote,
  connectOutcome,
  connectorErrorCopy,
  daemonView,
  decisionMessage,
  deleteOutcome,
  disconnectConsentNote,
  exclusiveServices,
  grantNote,
  lastRunText,
  providerLabel,
  initialServices,
  safeAuthorizeUrl,
  serviceGroups,
  serviceHint,
  serviceLabel,
  sourcesFor,
  tenantChangeEffect,
  tenantChoice,
  tenantFromForm,
  toggleService,
  privateChosen,
  soloChosen,
  type ConnectorAccountView,
  type DaemonView,
} from "../admin/src/lib/automation.ts";
import { GITHUB_TOKEN_URL, keyPanelView } from "../admin/src/lib/automation.ts";

const base: ConnectorAccountView = {
  id: "a1", source_id: "inbox", provider: "google", services: ["calendar"], account_label: "owner@example.test", member_id: null, owner_name: null,
  status: "active", status_reason: null, enabled: false, spend_cap_usd_daily: 1, item_cap_daily: 5000,
  last_success_at: null, held_items: 0, held_deletes: 0, notices: [],
  credential: { scopes: ["calendar.readonly"], expires_at: null, granted_at: "2026-11-09T10:00:00.000Z" },
  last_run: null, needs_reconnect: false, grant_expiry: null,
};

describe("lastRunText", () => {
  it("says how the last run ended and what it read, or that none ran yet", () => {
    expect(lastRunText(null)).toBe("none yet");
    expect(lastRunText({ status: "success", stop_reason: null, at: "x", http_status: null, error: null, items: 12, pages_written: 3, items_failed: 0 }))
      .toBe("Done · 12 items read, 3 saved");
    expect(lastRunText({ status: "partial", stop_reason: "fetch_failed", at: "x", http_status: 429, error: "rate", items: 4, pages_written: 1, items_failed: 2 }))
      .toBe("Stopped early: the provider did not answer, HTTP 429 · 4 items read, 1 saved, 2 failed. The server said: rate");
  });

  it("shows the same run detail the CLI prints: unchanged, held and deletion counts, and the error", () => {
    expect(lastRunText({
      status: "partial", stop_reason: null, at: "x", http_status: null, error: "credentials unavailable (Error)",
      items: 12, pages_written: 3, items_failed: 1, pages_unchanged: 6, items_held: 2, deletions_applied: 1, deletions_held: 4,
    })).toBe("Stopped early · 12 items read, 3 saved, 6 unchanged, 1 failed, 2 held back, 1 deleted, 4 held back from deletion. The server said: credentials unavailable (Error)");
    // A run recorded before the newer counts were kept has none of them.
    expect(lastRunText({ status: "success", stop_reason: null, at: "x", http_status: null, error: null, items: 2, pages_written: 0, items_failed: 0, pages_unchanged: 0 }))
      .toBe("Done · 2 items read, 0 saved");
    expect(lastRunText({ status: "partial", stop_reason: "run_failed", at: "x", http_status: null, error: null, items: 0, pages_written: 0, items_failed: 0 }))
      .toBe("Stopped early: the sync itself broke · 0 items read, 0 saved");
    const stopped = (stop_reason: string) => lastRunText({ status: "partial", stop_reason, at: "x", http_status: null, error: null, items: 4, pages_written: 1, items_failed: 0 });
    expect(stopped("settings_changed")).toBe("Stopped early: its settings changed, and the next sync uses the new ones · 4 items read, 1 saved");
    expect(stopped("cancelled")).toBe("Stopped early: it was stopped, or another sync took over · 4 items read, 1 saved");
    expect(stopped("listing_stalled")).toBe("Stopped early: the file list keeps starting over at the same place, so some files are not read · 4 items read, 1 saved");
  });
});

describe("grantNote", () => {
  const upcoming = { granted_at: "2026-11-09T10:00:00.000Z", expires_at: "2026-11-16T10:00:00.000Z", days: 7, state: "upcoming" as const, due_soon: false };
  it("names the expected end of a Testing-mode grant, and asks for a reconnect once it is close", () => {
    expect(grantNote(base)).toBeNull();
    expect(grantNote({ ...base, grant_expiry: upcoming }, Date.parse("2026-11-09T12:00:00Z"))).toEqual({
      warn: false, text: "Around 16 Nov if the Google app is in Testing (7 days after consent).",
    });
    const soon = grantNote({ ...base, grant_expiry: { ...upcoming, due_soon: true } })!;
    expect(soon.warn).toBe(true);
    expect(soon.text).toContain("Reconnect before then");
  });

  it("explains a reconnect the Testing-mode limit likely caused", () => {
    const lapsed = grantNote({ ...base, status: "needs_reconnect", needs_reconnect: true, grant_expiry: { ...upcoming, state: "lapsed" } })!;
    expect(lapsed.warn).toBe(true);
    expect(lapsed.text).toContain("7 days after consent");
    expect(lapsed.text).toContain("publish the app");
  });
});

describe("grantNote for GitHub", () => {
  // Value: protects=the owner sees when a pasted token ends; fails_when=the row shows no date, or warns months early.
  it("names the day the token ends, and warns two weeks before and after it", () => {
    const gh: ConnectorAccountView = { ...base, provider: "github", services: ["github"], credential: { ...base.credential!, expires_at: "2026-12-31T09:00:00.000Z" } };
    const at = (day: string) => grantNote(gh, Date.parse(day));
    expect(at("2026-11-09T12:00:00Z")).toEqual({ warn: false, text: "The GitHub token ends on 31 Dec." });
    expect(at("2026-12-20T12:00:00Z")).toMatchObject({ warn: true });
    expect(at("2027-01-02T12:00:00Z")).toEqual({ warn: true, text: "The GitHub token ended on 31 Dec 2026. Paste a new one." });
    expect(grantNote({ ...gh, credential: base.credential })).toBeNull();
  });
});

describe("grantNote for Microsoft", () => {
  const NOW = Date.parse("2026-11-09T12:00:00Z");
  const ms: ConnectorAccountView = {
    ...base, provider: "microsoft", services: ["outlook_mail"], enabled: false,
    credential: { scopes: ["Mail.Read"], expires_at: null, granted_at: "2026-10-01T12:00:00.000Z" },
  };

  it("says nothing while the account syncs, since every sync renews the grant", () => {
    expect(grantNote({ ...ms, enabled: true, last_success_at: "2026-11-09T11:00:00Z" }, NOW)).toBeNull();
  });

  it("still warns when sync is on but nothing has run for weeks (the scheduler is off or paused)", () => {
    const stalled = grantNote({ ...ms, enabled: true, last_success_at: "2026-08-20T10:00:00Z",
      credential: { ...ms.credential!, granted_at: "2026-08-10T12:00:00.000Z" } }, NOW)!;
    expect(stalled.warn).toBe(true);
    expect(stalled.text).toContain("has not synced since 20 Aug");
    expect(stalled.text).toContain("18 Nov");
  });

  it("names the day 90 unused days end a grant whose sync is off, counting from its last use", () => {
    expect(grantNote(ms, NOW)).toEqual({
      warn: false,
      text: "Around 30 Dec: Microsoft ends access that goes unused for 90 days, and sync is off. Turn sync on to keep it renewed.",
    });
    // A clean sync after the consent is the later use.
    expect(grantNote({ ...ms, last_success_at: "2026-10-20T08:00:00Z" }, NOW)!.text).toContain("18 Jan 2027");
  });

  it("warns from 15 days before the end, and explains a reconnect that 90 unused days likely caused", () => {
    const soon = grantNote({ ...ms, credential: { ...ms.credential!, granted_at: "2026-08-20T12:00:00.000Z" } }, NOW)!;
    expect(soon.warn).toBe(true);
    expect(soon.text).toContain("18 Nov");
    expect(soon.text).toContain("Turn sync on or reconnect");
    const lapsed = grantNote({ ...ms, status: "needs_reconnect", needs_reconnect: true,
      credential: { ...ms.credential!, granted_at: "2026-07-01T12:00:00.000Z" } }, NOW)!;
    expect(lapsed.warn).toBe(true);
    expect(lapsed.text).toContain("unused for 90 days");
    // A refusal well inside the 90 days has another cause: the notice says which.
    expect(grantNote({ ...ms, status: "needs_reconnect", needs_reconnect: true }, NOW)).toBeNull();
  });

  it("has nothing to say about an account without a credential", () => {
    expect(grantNote({ ...ms, status: "revoked", credential: null }, NOW)).toBeNull();
  });
});

describe("Microsoft service labels and the tenant field", () => {
  it("names each service as the owner knows it, and keeps an unknown one as it is", () => {
    expect(serviceLabel("microsoft", "outlook_mail")).toBe("Outlook mail");
    expect(serviceLabel("microsoft", "outlook_calendar")).toBe("Outlook calendar");
    expect(serviceLabel("google", "gmail")).toBe("Gmail");
    expect(serviceLabel("google", "calendar")).toBe("Google Calendar");
    expect(serviceLabel("google", "drive")).toBe("Google Drive");
    expect(serviceLabel("google", "contacts")).toBe("Google Contacts");
    expect(serviceLabel("microsoft", "outlook_contacts")).toBe("Outlook contacts");
    expect(serviceLabel("slack", "channels")).toBe("channels");
    expect(serviceLabel("microsoft", "teams_chat")).toBe("Teams chats");
    expect(serviceLabel("microsoft", "teams_transcripts")).toBe("Teams meeting transcripts");
  });

  it("calls the connect action Add Teams for a Teams service, its own consent step", () => {
    expect(connectButtonLabel("microsoft", ["teams_chat"])).toBe("Add Teams");
    expect(connectButtonLabel("microsoft", ["teams_transcripts"])).toBe("Add Teams");
    expect(connectButtonLabel("microsoft", ["outlook_mail"])).toBe("Connect Microsoft");
    expect(connectButtonLabel("microsoft", [])).toBe("Connect Microsoft");
    expect(connectButtonLabel("google", ["gmail"])).toBe("Connect Google");
  });

  it("offers services as a single choice when no one source can hold two of them", () => {
    expect(exclusiveServices({ services: ["mail", "calendar"], service_kinds: { mail: ["mailbox"], calendar: ["calendar"] } })).toBe(true);
    expect(exclusiveServices({ services: ["a", "b"], service_kinds: { a: ["chat"], b: ["chat"] } })).toBe(false);
  });

  it("reads a saved tenant as the choice it was, and a form back as the tenant to send", () => {
    expect(tenantChoice(null, "common")).toBe("common");
    expect(tenantChoice("consumers", "common")).toBe("consumers");
    expect(tenantChoice("contoso.onmicrosoft.com", "common")).toBe("tenant");
    expect(tenantFromForm("organizations", "")).toBe("organizations");
    expect(tenantFromForm("tenant", " Contoso.OnMicrosoft.com ")).toBe("contoso.onmicrosoft.com");
    expect(tenantFromForm("tenant", "0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D")).toBe("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");
    for (const bad of ["", "contoso", "a/b.example", "x.example?y=1"]) expect(tenantFromForm("tenant", bad)).toBeNull();
  });

  it("says which accounts a new tenant turns away, and points mixed accounts at common", () => {
    const orgs = tenantChangeEffect("organizations");
    expect(orgs).toContain("Personal Microsoft accounts");
    expect(orgs).toContain("cannot reconnect");
    expect(orgs).toContain("keep Work, school and personal accounts (common)");
    expect(tenantChangeEffect("consumers")).toContain("Work and school accounts");
    const one = tenantChangeEffect("contoso.onmicrosoft.com");
    expect(one).toContain("contoso.onmicrosoft.com");
    expect(one).toContain("personal accounts and accounts of any other organization");
    const common = tenantChangeEffect("common");
    expect(common).toContain("can all sign in");
    expect(common).not.toContain("keep Work");
  });

  it("says what to do when a provider refused its OAuth app, by its codes only", () => {
    const since = "2026-11-16T10:00:00.000Z";
    const until = "2026-11-16T11:00:00.000Z";
    const expired = clientRejectedNote("microsoft", { reason: "invalid_client", service_code: 7000222, since, held_until: until })!;
    expect(expired).toContain("Microsoft refused your app");
    expect(expired).toContain("AADSTS7000222");
    expect(expired).toContain("save it with the same client ID");
    expect(expired).toContain("No reconnect");
    const google = clientRejectedNote("google", { reason: "invalid_client", service_code: null, since, held_until: until })!;
    expect(google).toContain("Google refused your app when renewing access (invalid_client)");
    expect(google).not.toContain("AADSTS");
    expect(clientRejectedNote("google", null)).toBeNull();
  });

  it("tells the owner where to remove a consent the provider cannot withdraw for us", () => {
    expect(disconnectConsentNote("google", true)).toBeNull();
    const ms = disconnectConsentNote("microsoft", false)!;
    expect(ms).toContain("account.microsoft.com/privacy/app-access");
    expect(ms).toContain("myapplications.microsoft.com");
    expect(ms).toContain("IT admin");
    expect(disconnectConsentNote("other", false)).toContain("the provider's own settings");
  });

  it("does not tell an owner who asked an administrator for approval that they cancelled", () => {
    const declined = connectorErrorCopy("consent_declined");
    expect(declined).toContain("asked an administrator");
    expect(declined).toContain("wait until");
    expect(declined).toContain("choose Accept");
    expect(connectorErrorCopy("admin_consent_required")).toContain("administrator");
  });

  // Value: protects=an owner told why a mailbox a member already connected cannot be connected again; fails_when=the
  // code falls back to "The connect did not finish".
  it("explains an account someone else in the brain already connected", () => {
    expect(connectorErrorCopy("account_connected_elsewhere")).toBe(
      "This account is already connected by someone else. Each person connects their own account.",
    );
  });

  it("explains a tenant the server refused", () => {
    expect(connectorErrorCopy("invalid_tenant")).toContain("directory ID");
    expect(connectorErrorCopy("tenant_unsupported")).toContain("does not take a tenant");
  });
});

describe("routes", () => {
  it("knows the three automation pages", () => {
    for (const name of ["connections", "autonomy", "approvals"] as const) {
      expect(parseHash(`#${name}`)).toEqual({ name, param: null });
      expect(buildHash({ name, param: null })).toBe(`#${name}`);
    }
  });
});

describe("accountView", () => {
  it("offers to switch sync on for a fresh, connected account and nothing destructive beyond a disconnect", () => {
    expect(accountView(base)).toMatchObject({
      tone: "idle", label: "Connected, sync off", canToggleSync: true, canReconnect: false, canDisconnect: true, canDeleteData: false,
    });
    expect(accountView({ ...base, enabled: true })).toMatchObject({ tone: "ok", label: "Syncing" });
  });

  // Value: protects=an account never reads Syncing while connected accounts are off, and what waits for the owner still shows; fails_when=the label ignores the switch or the switch hides a reconnect; why_new=the label was tested with accounts on only; seam=none
  it("does not say Syncing while connected accounts are off, and keeps what waits for the owner", () => {
    const now = Date.parse("2026-11-09T12:00:00Z");
    const off = (over: Partial<ConnectorAccountView>) => accountView({ ...base, enabled: true, last_success_at: "2026-11-09T10:00:00Z", ...over }, now, false);
    expect(off({})).toMatchObject({ tone: "idle", label: "Not syncing now", canToggleSync: true });
    expect(off({ enabled: false }).label).toBe("Connected, sync off");
    expect(off({ status: "needs_reconnect" })).toMatchObject({ tone: "warn", label: "Needs reconnect", canReconnect: true });
    expect(off({ status: "error", status_reason: "revoke_failed" }).label).toBe("Disconnect not finished");
    expect(off({ held_items: 2 }).attention).toEqual(["2 items held"]);
  });

  it("does not call a sync that keeps failing for a day Syncing", () => {
    const failed = { status: "partial" as const, stop_reason: "run_failed", at: "2026-11-09T11:00:00Z", http_status: null, error: null, items: 0, pages_written: 0, items_failed: 0 };
    const now = Date.parse("2026-11-09T12:00:00Z");
    const on = { ...base, enabled: true, last_run: failed };
    expect(accountView({ ...on, last_success_at: "2026-11-07T11:00:00Z" }, now)).toMatchObject({ tone: "error", label: "Sync is not working" });
    expect(accountView({ ...on, last_success_at: "2026-11-09T10:00:00Z" }, now)).toMatchObject({ tone: "ok", label: "Syncing" });
    // A file list that never ends needs the owner; a run cut short by a settings change or a stop does not.
    const label = (stop_reason: string) => accountView({ ...on, last_run: { ...failed, stop_reason }, last_success_at: null }, now).label;
    expect(["listing_stalled", "settings_changed", "cancelled"].map(label)).toEqual(["Sync is not working", "Syncing", "Syncing"]);
  });

  it("asks for a reconnect when the provider refused the token, keeping the data", () => {
    const v = accountView({ ...base, enabled: true, status: "needs_reconnect", status_reason: "invalid_grant" });
    expect(v).toMatchObject({ tone: "warn", label: "Needs reconnect", canReconnect: true, canDisconnect: true, canDeleteData: false });
  });

  it("lets a disconnected account delete its data, and nothing else", () => {
    expect(accountView({ ...base, status: "revoked", credential: null })).toMatchObject({
      tone: "idle", label: "Disconnected", canToggleSync: false, canReconnect: false, canDisconnect: false, canDeleteData: true,
    });
    // The provider refused the revoke: the token is kept so the disconnect can be retried.
    expect(accountView({ ...base, status: "error", status_reason: "revoke_failed" })).toMatchObject({
      tone: "error", label: "Disconnect not finished", canDisconnect: true, canDeleteData: true, canToggleSync: false,
    });
  });

  it("names what is waiting on the owner", () => {
    expect(accountView({ ...base, held_deletes: 3, held_items: 2 }).attention).toEqual(["3 pages wait for an answer", "2 items held"]);
    expect(accountView({ ...base, held_deletes: 1, held_items: 1 }).attention).toEqual(["1 page waits for an answer", "1 item held"]);
    expect(accountView(base).attention).toEqual([]);
  });
});

describe("confirmMatches", () => {
  it("needs the account name exactly, surrounding spaces aside", () => {
    expect(confirmMatches("owner@example.test", "owner@example.test")).toBe(true);
    expect(confirmMatches("  owner@example.test ", "owner@example.test")).toBe(true);
    expect(confirmMatches("OWNER@example.test", "owner@example.test")).toBe(false);
    expect(confirmMatches("owner@example", "owner@example.test")).toBe(false);
    expect(confirmMatches("", "owner@example.test")).toBe(false);
  });
});

describe("sourcesFor", () => {
  const sources = [{ id: "default", kind: "other" }, { id: "cal", kind: "calendar" }, { id: "inbox", kind: "mailbox" }];
  const kinds = { calendar: ["calendar"], mail: ["mailbox"] };
  it("keeps only the sources every chosen service may write into", () => {
    expect(sourcesFor(kinds, ["calendar"], sources).map((s) => s.id)).toEqual(["cal"]);
    expect(sourcesFor(kinds, ["mail"], sources).map((s) => s.id)).toEqual(["inbox"]);
    expect(sourcesFor(kinds, ["mail", "calendar"], sources)).toEqual([]);
    expect(sourcesFor(kinds, [], sources)).toEqual([]);
  });
});

describe("service picker", () => {
  const google = { services: ["calendar", "gmail"], service_kinds: { calendar: ["calendar"], gmail: ["mailbox"] } };
  it("starts with the first service only when no one source holds them all", () => {
    expect(initialServices(google)).toEqual(["calendar"]);
    expect(initialServices({ services: ["a", "b"], service_kinds: { a: ["chat"], b: ["chat"] } })).toEqual(["a", "b"]);
  });
  it("switching a service on drops the chosen ones no source could hold with it", () => {
    expect(toggleService(google, ["calendar"], "gmail", true)).toEqual(["gmail"]);
    expect(toggleService(google, ["gmail"], "gmail", false)).toEqual([]);
    const shared = { services: ["a", "b"], service_kinds: { a: ["chat"], b: ["chat"] } };
    expect(toggleService(shared, ["a"], "b", true)).toEqual(["a", "b"]);
  });
  // Value: protects=the owner's own Slack is chosen alone, as the server requires; fails_when=ticking it keeps the bot's
  // channels ticked (the connect is refused as service_combination) or it starts ticked beside them.
  it("keeps a person's own Slack apart from the workspace bot's services", () => {
    const slack = {
      services: ["slack", "slack_private", "slack_user"], service_kinds: { slack: ["chat"], slack_private: ["chat"], slack_user: ["chat"] },
      opt_in_services: ["slack_private"], solo_services: ["slack_user"],
    };
    expect(initialServices(slack)).toEqual(["slack"]);
    expect(toggleService(slack, ["slack", "slack_private"], "slack_user", true)).toEqual(["slack_user"]);
    expect(toggleService(slack, ["slack_user"], "slack", true)).toEqual(["slack"]);
    expect(soloChosen(slack, ["slack_user"])).toBe(true);
    expect(soloChosen(slack, ["slack", "slack_private"])).toBe(false);
  });

  // Value: protects=the form offers the owner's private chats only a source nobody else reads, for Teams as for Slack;
  // fails_when=an open source is offered and the server refuses the connect as source_not_owner_only.
  it("offers a service that reads private chats only the sources that are only for the owner", () => {
    const teams = { private_services: ["teams_chat"] };
    const sources = [{ id: "open-chats", kind: "chat", owner_only: false }, { id: "my-chats", kind: "chat", owner_only: true }];
    expect(privateChosen(teams, ["teams_chat"])).toBe(true);
    expect(privateChosen(teams, ["teams_transcripts"])).toBe(false);
    expect(sourcesFor({ teams_chat: ["chat"] }, ["teams_chat"], sources, privateChosen(teams, ["teams_chat"])).map((s) => s.id)).toEqual(["my-chats"]);
  });
});

describe("microsoft file services", () => {
  const microsoft = {
    services: ["outlook_mail", "outlook_calendar", "teams_chat", "teams_transcripts", "onedrive", "sharepoint"],
    service_kinds: { outlook_mail: ["mailbox"], outlook_calendar: ["calendar"], teams_chat: ["chat"], teams_transcripts: ["meeting"], onedrive: ["drive"], sharepoint: ["drive"] },
  };
  const drive = { ...base, provider: "microsoft", source_id: "work-sharepoint", services: ["sharepoint"], status: "active" as const };

  // Value: protects=OneDrive and SharePoint can be ticked together into one drive source; fails_when=ticking one
  // unticks the other.
  it("ticks OneDrive and SharePoint together", () => {
    expect(exclusiveServices(microsoft)).toBe(false);
    const one = toggleService(microsoft, initialServices(microsoft), "onedrive", true);
    expect(one).toEqual(["onedrive"]);
    expect(toggleService(microsoft, one, "sharepoint", true)).toEqual(["onedrive", "sharepoint"]);
    expect(sourcesFor(microsoft.service_kinds, ["onedrive", "sharepoint"], [{ id: "work-sharepoint", kind: "drive" }, { id: "work-mail", kind: "mailbox" }]).map((s) => s.id)).toEqual(["work-sharepoint"]);
  });

  // Value: protects=a file account offers to add the file service it lacks, under plain names; fails_when=the row
  // offers nothing (the only way was a connect that replaced the services), or offers what it already reads.
  it("offers the file service an account lacks, and explains each one", () => {
    expect(addableServices(drive, true)).toEqual(["onedrive"]);
    expect(addableServices({ ...drive, services: ["onedrive"] }, true)).toEqual(["sharepoint"]);
    expect(addableServices({ ...drive, services: ["onedrive", "sharepoint"] }, true)).toEqual([]);
    expect(addableServices(drive, false)).toEqual([]);
    expect(addableServices({ ...drive, status: "needs_reconnect" }, true)).toEqual([]);
    expect(addableServices({ ...drive, services: ["outlook_mail"] }, true)).toEqual([]);
    expect(addableServices({ ...base, services: ["drive"] }, true)).toEqual([]);
    expect(addServiceLabel("microsoft", "onedrive")).toBe("Add OneDrive");
    expect(addServiceLabel("microsoft", "sharepoint")).toBe("Add SharePoint");
    expect(serviceHint("microsoft", "onedrive")).toContain("your own files");
    expect(serviceHint("microsoft", "sharepoint")).toContain("after connecting");
    expect(serviceHint("google", "gmail")).toBeNull();
  });

  // Value: protects=OneDrive and SharePoint are their own clearly labelled pair, entering it ticks only what was
  // clicked, the button and a note name exactly what will be read, and nothing connects with no file service
  // ticked; fails_when=one file service is pre-ticked over the other, or the form reads as "Microsoft files".
  it("offers OneDrive and SharePoint as their own pair and names exactly what a connect will read", () => {
    const p = { id: "microsoft", ...microsoft };
    expect(serviceGroups(p)).toEqual([
      { legend: "Read", services: ["outlook_mail", "outlook_calendar", "teams_chat", "teams_transcripts"] },
      { legend: "Files (into a drive source): tick OneDrive, SharePoint or both", services: ["onedrive", "sharepoint"] },
    ]);
    expect(serviceGroups({ id: "google", services: ["calendar", "gmail"] })).toEqual([{ legend: "Read", services: ["calendar", "gmail"] }]);
    // Entering the pair from Outlook ticks only the clicked one: neither file service is chosen for the owner.
    expect(toggleService(microsoft, ["outlook_mail"], "sharepoint", true)).toEqual(["sharepoint"]);
    expect(toggleService(microsoft, ["outlook_mail"], "onedrive", true)).toEqual(["onedrive"]);
    expect(connectButtonLabel("microsoft", ["onedrive"])).toBe("Connect OneDrive");
    expect(connectButtonLabel("microsoft", ["sharepoint"])).toBe("Connect SharePoint");
    expect(connectButtonLabel("microsoft", ["onedrive", "sharepoint"])).toBe("Connect OneDrive and SharePoint");
    expect(driveChoiceNote("microsoft", ["onedrive"])).toBe("Reads OneDrive only. Tick SharePoint libraries too to read your company's sites.");
    expect(driveChoiceNote("microsoft", ["sharepoint"])).toBe("Reads SharePoint libraries only. Tick OneDrive too to read your own files.");
    expect(driveChoiceNote("microsoft", ["onedrive", "sharepoint"])).toBeNull();
    expect(driveChoiceNote("microsoft", ["outlook_mail"])).toBeNull();
    // Unticking the last file service leaves nothing to connect and no source to pick.
    const none = toggleService(microsoft, ["sharepoint"], "sharepoint", false);
    expect(none).toEqual([]);
    expect(sourcesFor(microsoft.service_kinds, none, [{ id: "files", kind: "drive" }])).toEqual([]);
  });

  // Value: protects=the connect form says that connecting the same account into a source that already has its
  // files adds to it; fails_when=the note is missing there, or shows for another source or provider.
  it("says a connect into a source with the same provider's files adds to that account", () => {
    const accounts = [drive, { ...base, provider: "microsoft", source_id: "work-mail", services: ["outlook_mail"] }];
    const note = connectMergeNote("microsoft", ["onedrive"], "work-sharepoint", accounts);
    expect(note).toContain(drive.account_label);
    expect(note).toContain("SharePoint");
    expect(note).toContain("adds");
    expect(connectMergeNote("microsoft", ["onedrive"], "other-drive", accounts)).toBeNull();
    expect(connectMergeNote("microsoft", ["outlook_mail"], "work-mail", accounts)).toBeNull();
    expect(connectMergeNote("google", ["drive"], "work-sharepoint", accounts)).toBeNull();
  });
});

describe("organization approval", () => {
  // Value: protects=the card offers the approval only for a provider that has one, and says when it was given;
  // fails_when=Google shows the button, or a recorded approval reads as not given.
  it("reads a provider's approval from the report", () => {
    const report = { admin_consent: { microsoft: { tenant: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", at: "2026-12-01T09:30:00.000Z" } } };
    expect(adminConsentOf(report, "microsoft")).toEqual(report.admin_consent.microsoft);
    expect(adminConsentOf(report, "google")).toBeUndefined();
    expect(adminConsentOf(report, "constructor")).toBeUndefined();
    expect(adminConsentOf({ admin_consent: { microsoft: null } }, "microsoft")).toBeNull();
    expect(adminConsentOf({}, "microsoft")).toBeUndefined();
    expect(adminConsentLine(report.admin_consent.microsoft, new Date("2026-12-22T12:00:00Z"))).toBe("Approved for organization 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d on 1 Dec");
  });

  // Value: protects=the owner learns how the approval ended in words; fails_when=a finished approval shows nothing, or a
  // personal-only app is told "That is not a tenant".
  it("words a finished, declined or refused approval", () => {
    expect(connectOutcome("?connector=admin_consent")).toEqual({
      ok: true, message: "Memrain is approved for your organization. You can now connect Teams and SharePoint.",
    });
    expect(connectOutcome("?connector_error=consent_declined")?.message).toContain("Approve for my organization");
    expect(adminConsentErrorCopy("invalid_tenant")).toContain("personal accounts only");
    expect(adminConsentErrorCopy("no_client")).toBe(connectorErrorCopy("no_client"));
  });
});

describe("connectOutcome", () => {
  it("reads the outcome a finished connect left in the query", () => {
    expect(connectOutcome("?connector=connected")).toEqual({ ok: true, message: "Account connected. Sync stays off until you switch it on." });
    expect(connectOutcome("?connector_error=state_expired")).toEqual({ ok: false, message: "The connect link expired. Start again." });
    expect(connectOutcome("?connector_error=scope_mismatch")?.message).toContain("different access");
    // A refused grant another connected account shares is left in place: the owner retries and allows everything.
    expect(connectOutcome("?connector_error=scope_mismatch_not_revoked")?.message).toContain("allow every access");
    expect(connectOutcome("?connector_error=scope_mismatch_not_revoked")?.message).toContain("Nothing was saved");
    expect(connectOutcome("?connector_error=identity_not_revoked")?.message).toContain("Nothing was saved");
    expect(connectOutcome("?connector_error=service_not_granted")?.message).toContain("Add OneDrive or Add SharePoint");
    expect(connectOutcome("?connector=reconnected")).toEqual({ ok: true, message: "Account reconnected. Its pages and sync position were kept, and its sync stays on or off as it was." });
    expect(connectOutcome("")).toBeNull();
    expect(connectOutcome("?other=1")).toBeNull();
  });

  it("says when the connected account came with no address, and when another user signed in for a row", () => {
    const noted = connectOutcome("?connector=connected&connector_note=no_address")!;
    expect(noted.ok).toBe(true);
    expect(noted.message).toContain("Sync stays off");
    expect(noted.message).toContain("no email address");
    expect(connectOutcome("?connector=connected&connector_note=<b>")).toEqual({ ok: true, message: "Account connected. Sync stays off until you switch it on." });
    const mismatch = connectorErrorCopy("identity_mismatch");
    expect(mismatch).toContain("different account than the one this row belongs to");
    expect(mismatch).toContain("Nothing was changed");
  });

  it("explains why a pasted API key was not saved", () => {
    expect(connectorErrorCopy("key_rejected")).toContain("refused the key");
    expect(connectorErrorCopy("key_invalid")).toContain("does not look like an API key");
    expect(connectorErrorCopy("provider_unavailable")).toContain("could not be reached");
  });

  it("tells the owner a delete-all that stopped part-way can be finished", () => {
    expect(connectorErrorCopy("delete_incomplete")).toContain("Preview again");
  });

  it("never echoes an unknown code back as text", () => {
    const r = connectOutcome("?connector_error=%3Cscript%3E");
    expect(r).toEqual({ ok: false, message: "The connect did not finish. Start again." });
  });
});

describe("daemonView", () => {
  const d: DaemonView = {
    name: "connector_sync", enabled: true, env_disabled: false, paused: null, last_outcome: "succeeded", consecutive_failures: 0,
  };
  it("reads enabled, paused, switched off by the environment, and failing", () => {
    expect(daemonView(d, null)).toEqual({ tone: "ok", label: "On" });
    expect(daemonView({ ...d, enabled: false }, null)).toEqual({ tone: "idle", label: "Off" });
    expect(daemonView({ ...d, env_disabled: true }, null)).toEqual({ tone: "idle", label: "Off on the server" });
    expect(daemonView({ ...d, paused: { by: "operator", reason: "noisy", at: null } }, null)).toEqual({ tone: "warn", label: "Paused by you" });
    expect(daemonView({ ...d, consecutive_failures: 5 }, null)).toEqual({ tone: "error", label: "Failing (5 in a row)" });
    expect(daemonView(d, { by: "admin", reason: null, at: null })).toEqual({ tone: "warn", label: "Paused (all tasks)" });
    // Nothing runs on a schedule: a switched-on task waits, and a pause stays a pause.
    expect(daemonView(d, null, "off")).toEqual({ tone: "idle", label: "Waits: background tasks are off" });
    expect(daemonView(d, null, "waiting")).toEqual({ tone: "warn", label: "Waiting for the scheduler" });
    for (const none of ["off", "waiting"] as const) {
      expect(daemonView({ ...d, enabled: false }, null, none).label).toBe("Off");
      expect(daemonView({ ...d, paused: { by: "operator", reason: null, at: null } }, null, none).label).toBe("Paused by you");
    }
  });
});

describe("decisionMessage", () => {
  it("says what each write-gate decision did", () => {
    expect(decisionMessage("approved")).toContain("released");
    expect(decisionMessage("rejected")).toContain("stays hidden");
    expect(decisionMessage("stale")).toContain("changed");
    expect(decisionMessage("already_decided")).toContain("already");
    expect(decisionMessage("not_found")).toContain("no longer");
  });
});

describe("safeAuthorizeUrl", () => {
  it("follows only an https provider address with no credentials in it", () => {
    expect(safeAuthorizeUrl("https://accounts.example.test/o/oauth2/auth?client_id=x")).toBe("https://accounts.example.test/o/oauth2/auth?client_id=x");
    expect(safeAuthorizeUrl("http://accounts.example.test/auth")).toBeNull();
    expect(safeAuthorizeUrl("javascript:alert(1)")).toBeNull();
    expect(safeAuthorizeUrl("https://user:pw@accounts.example.test/auth")).toBeNull();
    expect(safeAuthorizeUrl("/admin/")).toBeNull();
  });
});

describe("providerLabel", () => {
  it("names the shipped providers and keeps an unknown id as it is", () => {
    expect(providerLabel("google")).toBe("Google");
    expect(providerLabel("fireflies")).toBe("Fireflies");
    expect(providerLabel("acme_mail")).toBe("acme_mail");
  });
});

describe("deleteOutcome", () => {
  it("says what was deleted, and that pages changed after the preview were kept and need another look", () => {
    expect(deleteOutcome({ deleted: 3, changed: 0 }, "owner@example.test")).toEqual({ done: true, message: "Deleted 3 pages from owner@example.test." });
    const partial = deleteOutcome({ deleted: 2, changed: 1 }, "owner@example.test");
    expect(partial.done).toBe(false);
    expect(partial.message).toBe("Deleted 2 pages from owner@example.test. 1 page changed after the preview and was kept: preview again to review it.");
  });
});

describe("webhookSourceChoices", () => {
  const sources = [
    { id: "my-calendar", kind: "calendar" }, { id: "inbox", kind: "mailbox" }, { id: "docs", kind: "drive" },
    { id: "notes", kind: "vault" }, { id: "tom", kind: "other" },
  ];
  // Value: protects=the VoiceNotes source picker offers only sources the webhook may write into and preselects the
  // server's preference; fails_when=a connector source is offered or picked by default.
  it("offers no connector source and preselects the preferred one", () => {
    expect(webhookSourceChoices(sources, "tom", "")).toEqual({ ids: ["notes", "tom"], chosen: "tom" });
    expect(webhookSourceChoices(sources, "my-calendar", "")).toEqual({ ids: ["notes", "tom"], chosen: "notes" });
    expect(webhookSourceChoices(sources, "tom", "notes").chosen).toBe("notes");
    expect(webhookSourceChoices(sources, null, "inbox").chosen).toBe("notes");
  });
});

describe("voicenotesEventLine", () => {
  const base = { job_id: "j", event: "recording.created", slug: "voicenotes/2026-11-30-a", error_code: null, created_at: "2026-11-30T10:00:00Z", finished_at: null };
  // Value: protects=the card says filed only for a written page and links it, and points a failure at its jobs;
  // fails_when=a queued or failed event reads as filed.
  it("says filed, failed or queued from the job outcome", () => {
    expect(voicenotesEventLine({ ...base, state: "filed", finished_at: "2026-11-30T10:00:05Z" })).toMatchObject({ text: "Filed as voicenotes/2026-11-30-a", tone: "ok", href: "#page/voicenotes%2F2026-11-30-a", at: "2026-11-30T10:00:05Z" });
    expect(voicenotesEventLine({ ...base, state: "failed", error_code: "source_not_writable" })).toMatchObject({ text: "Failed: source_not_writable", tone: "error", href: "#jobs/webhook_voicenotes" });
    expect(voicenotesEventLine({ ...base, state: "queued" })).toMatchObject({ tone: "pending", href: "#jobs/webhook_voicenotes" });
  });

  // Value: protects=a held or quarantined note links to where the owner can act: its To review item when one
  // exists, else the page (quarantine) or the job with the reason (held write); fails_when=every such event is
  // sent to To review, where there may be nothing to act on.
  it("links held and quarantined notes to where the owner can act", () => {
    expect(voicenotesEventLine({ ...base, state: "filed", search_quarantined: true, has_approval: true })).toMatchObject({ href: "#approvals", text: expect.stringContaining("To review") });
    expect(voicenotesEventLine({ ...base, state: "filed", search_quarantined: true, has_approval: false })).toMatchObject({ href: "#page/voicenotes%2F2026-11-30-a", text: expect.stringContaining("whoever runs the server can let it back in") });
    expect(voicenotesEventLine({ ...base, state: "held", has_approval: true })).toMatchObject({ href: "#approvals" });
    expect(voicenotesEventLine({ ...base, state: "held", has_approval: false, held_reason: "authored_edit" })).toMatchObject({ href: "#jobs/webhook_voicenotes", text: expect.stringContaining("edited the page by hand") });
    expect(voicenotesEventLine({ ...base, state: "held", has_approval: false, held_reason: null })).toMatchObject({ href: "#jobs/webhook_voicenotes", text: expect.stringContaining("Not filed") });
  });
});

describe("account caps and owner", () => {
  // Value: protects=the page sends only caps the server takes (cents, whole items, zero or more);
  // fails_when=a third decimal, a negative or a fractional item count is posted.
  it("reads a typed cap pair the way the server validates it", () => {
    expect(parseCaps("2.50", "100")).toEqual({ spend: 2.5, items: 100 });
    expect(parseCaps(" 0 ", "0")).toEqual({ spend: 0, items: 0 });
    for (const [spend, items] of [["1.234", "1"], ["-1", "1"], ["", "1"], ["1", "1.5"], ["1", "-3"], ["1", "2147483648"], ["1e3", "1"]]) {
      expect(typeof parseCaps(spend!, items!)).toBe("string");
    }
  });

  it("sends only the caps that changed", () => {
    const a = { spend_cap_usd_daily: 1, item_cap_daily: 5000 };
    expect(capsChange(a, { spend: 1, items: 5000 })).toEqual({});
    expect(capsChange(a, { spend: 2.5, items: 5000 })).toEqual({ spend_cap_usd_daily: 2.5 });
    expect(capsChange(a, { spend: 1, items: 7 })).toEqual({ item_cap_daily: 7 });
  });

  it("names the owner or the member that connected the account", () => {
    expect(ownerText({ member_id: null, owner_name: null })).toBe("you (owner)");
    expect(ownerText({ member_id: "erin", owner_name: "Erin Example" })).toBe("Erin Example");
    expect(ownerText({ member_id: "erin", owner_name: null })).toBe("erin");
  });
});

describe("GitHub on the Connections page", () => {
  const github = { id: "github", services: ["github"], service_kinds: { github: ["github"] }, auth: "api_key" as const };

  // Value: protects=T6.3 /admin: the GitHub panel offers a Connect GitHub button that opens GitHub's own token page,
  // a token field and a save; fails_when=the button is missing or points off GitHub.
  it("offers Connect GitHub and a token field", () => {
    expect(keyPanelView(github)).toEqual({
      label: "GitHub fine-grained token", connect: "Connect GitHub", tokenUrl: GITHUB_TOKEN_URL, submit: "Save GitHub token", placeholder: "github_pat_…",
    });
    expect(GITHUB_TOKEN_URL).toBe(`${["https://github.com", "settings", "personal-access-tokens"].join("/")}/new`);
    expect(keyPanelView({ ...github, id: "fireflies" })).toMatchObject({ tokenUrl: null, label: "Fireflies API key" });
    expect(providerLabel("github")).toBe("GitHub");
    expect(serviceLabel("github", "github")).toBe("Issues and pull requests");
    expect(connectorErrorCopy("key_kind")).toContain("fine-grained");
    expect(disconnectConsentNote("github", false)).toContain(["https://github.com", "settings", "personal-access-tokens"].join("/"));
  });
});

describe("voicenotesOutcome", () => {
  // Value: protects=a recording that failed or was kept back is named with what to do; fails_when=a held or failed state
  // loses its sentence, or a saved one gets a warning; why_new=the event list is tested, this summary was not; seam=none
  it("says what is missing and nothing when all is saved", () => {
    const said = (last: Partial<NonNullable<VoicenotesOutcome["last"]>> | null, earlier_failed = 0, earlier_held = 0) =>
      voicenotesOutcome({ last: last && { state: "filed", error_code: null, held_reason: null, search_quarantined: false, ...last }, earlier_failed, earlier_held });
    for (const last of [null, {}, { state: "skipped" }, { state: "queued" }] as const) expect(said(last)).toEqual([]);
    expect(said({ state: "held", held_reason: "authored_edit" })[0]).toContain("Your version was kept");
    expect(said({ state: "held", held_reason: "page_deleted" })[0]).toContain("Restore the page and its updates arrive again");
    expect(said({ state: "held", held_reason: "page_restored" })[0]).toContain("because its page was deleted at the time");
    expect(said({ state: "held", held_reason: "unproven_fences" })[0]).toContain("could not replace the page safely");
    expect(said({ state: "failed", error_code: "permission_denied" })[0]).toContain("an earlier link used");
    expect(said({ state: "failed", error_code: "timeout" })).toEqual(["The last recording was not saved: something went wrong in Memrain. Change it in VoiceNotes to send it again."]);
    expect(said({ search_quarantined: true })[0]).toContain("set aside");
    expect(said({}, 1, 2)).toEqual([
      "1 earlier recording was not saved. Change it in VoiceNotes to send it again.",
      "2 earlier recordings have a newer text in VoiceNotes that was not saved, because its page here was changed or deleted.",
    ]);
    expect(otherPlaceText("old-notes")).toContain("already saved in “old-notes” stay there");
  });
});
