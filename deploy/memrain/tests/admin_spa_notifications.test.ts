/**
 * The admin SPA's notification helpers (admin/src/lib/notifications.ts and the
 * route): the badge text, the kind labels and the `#notifications/<id>` link
 * the webhook and the API hand out. Pure modules, no DOM.
 */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import { actionLink, badgeText, kindLabel, linkedNotificationId, refLabel } from "../admin/src/lib/notifications.ts";
import { NOTIFICATION_KINDS, notificationLink } from "../src/core/notifications/store.ts";

describe("notifications route", () => {
  it("parses the link the server hands out", () => {
    const hash = notificationLink(42).slice(notificationLink(42).indexOf("#"));
    expect(parseHash(hash)).toEqual({ name: "notifications", param: "42" });
    expect(parseHash("#notifications")).toEqual({ name: "notifications", param: null });
    expect(buildHash({ name: "notifications", param: null })).toBe("#notifications");
  });

  it("reads only a positive integer id from the route", () => {
    expect(linkedNotificationId("42")).toBe(42);
    for (const p of [null, "", "0", "-1", "4.2", "1e3", "42abc", "9".repeat(20)]) expect(linkedNotificationId(p)).toBeNull();
  });
});

describe("badgeText", () => {
  it("counts unread open notifications, capped for the sidebar", () => {
    expect(badgeText({ open: 0, unread: 0 })).toBe("");
    expect(badgeText({ open: 3, unread: 0 })).toBe("");
    expect(badgeText({ open: 3, unread: 2 })).toBe("2");
    expect(badgeText({ open: 120, unread: 120 })).toBe("99+");
  });

  it("shows nothing for a missing or malformed summary", () => {
    expect(badgeText(null)).toBe("");
    expect(badgeText({ open: 1, unread: Number.NaN })).toBe("");
  });
});

describe("kindLabel", () => {
  it("names every kind the server can send", () => {
    for (const k of NOTIFICATION_KINDS) expect(kindLabel(k)).not.toBe(k);
  });

  it("falls back to the raw kind for one it does not know", () => {
    expect(kindLabel("something_new")).toBe("something_new");
  });
});

describe("actionLink", () => {
  const link = (kind: string) => actionLink(kind, "")?.href ?? null;

  it("sends each problem to the page that holds its fix", () => {
    for (const k of ["needs_reconnect", "deletions_held", "items_held", "access_ending", "connector_stalled"]) expect(link(k)).toBe("#connections");
    // The page that says who reads that very source, and changes it.
    expect(actionLink("source_unread", "work-drive")).toEqual({ href: "#collections/work-drive", page: "Who can read what" });
    expect(link("source_unread")).toBe("#collections");
    expect(link("spend_path_paused")).toBe("#autonomy");
    expect(link("daemon_auto_paused")).toBe("#autonomy");
    expect(link("jobs_failing")).toBe("#jobs");
    expect(link("telegram_webhook_lost")).toBe("#services");
    expect(link("webhook_failing")).toBe("#services");
    expect(link("write_gate_hold")).toBe("#approvals");
    expect(link("email_bouncing")).toBe("#me");
    expect(link("oauth_client_rejected")).toBe("#connections/providers");
    expect(link("client_secret_ending")).toBe("#connections/providers");
  });

  it("knows a page, by its name in the menu, for every kind the server can send but a full disk or a folder", () => {
    // Both are fixed on the server itself.
    expect([link("disk_low"), link("folder_stopped")]).toEqual([null, null]);
    for (const k of NOTIFICATION_KINDS.filter((x) => x !== "disk_low" && x !== "folder_stopped")) {
      const l = actionLink(k, "")!;
      expect(l.page).toMatch(/^[A-Z]/);
      expect(buildHash(parseHash(l.href))).toBe(l.href);
    }
  });

  it("has no page for a kind it does not know", () => {
    expect(link("something_new")).toBeNull();
  });
});

describe("refLabel", () => {
  it("shows the server's name for it, else plain words, never an internal id", () => {
    const account = "55555555-5555-4555-8555-55555555555a";
    expect(refLabel("needs_reconnect", account, "Zoe's Gmail")).toBe("Zoe's Gmail");
    expect(refLabel("needs_reconnect", account, null)).toBe("An account that was removed");
    expect(refLabel("client_secret_ending", "microsoft", null)).toBe("Microsoft");
    expect(refLabel("write_gate_hold", "team-notes", null)).toBe("Team notes");
    expect(refLabel("spend_path_paused", "facts-extract", null)).not.toBe("facts-extract");
    expect(refLabel("daemon_auto_paused", "connector-sync:*", null)).not.toMatch(/connector-sync|[:*]/);
    for (const [kind, ref] of [["jobs_failing", "jobs"], ["telegram_webhook_lost", "123456"], ["email_bouncing", "7"], ["webhook_failing", "voicenotes:default"]] as const) {
      expect(refLabel(kind, ref, null)).toBe("");
    }
    expect(refLabel("disk_low", "/data", null)).toBe("/data");
    expect([refLabel("folder_stopped", "offline:team-drive", null), refLabel("folder_stopped", "held:team-drive", null)]).toEqual(["Folder team-drive", "Folder team-drive"]);
  });
});
