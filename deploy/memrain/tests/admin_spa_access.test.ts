/**
 * The admin SPA's pure helpers for the Access page (admin/src/lib/access.ts),
 * the member-share label on Approvals and the Access route. No DOM.
 */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import { memberShareOf } from "../admin/src/lib/automation.ts";
import { ApiError } from "../admin/src/lib/passkey-fetch.ts";
import { accessErrorText } from "../admin/src/lib/access.ts";

describe("access route", () => {
  it("knows the Access page, and no team page", () => {
    expect(parseHash("#access")).toEqual({ name: "access", param: null });
    expect(buildHash({ name: "access", param: null })).toBe("#access");
    for (const gone of ["members", "groups"]) expect(parseHash(`#${gone}`).name).toBe("overview");
  });
});

describe("refusals and approvals", () => {
  it("shows the server's message, and plain words for the step-up", () => {
    expect(accessErrorText(new ApiError("owner_slack", 409, { error: "owner_slack", message: "the owner reads it through Slack" }))).toBe("the owner reads it through Slack");
    expect(accessErrorText(new ApiError("plan_changed", 409, {}))).toBe("This did not work (plan changed). Try again, or ask the person who runs the server.");
    expect(accessErrorText(new ApiError("reauth_required", 403, {}))).toContain("passkey");
  });

  it("labels a member's share request on Approvals, and nothing else", () => {
    expect(memberShareOf({ families: ["member_share"], payload: { written_by_principal: "member:alice" } })).toBe("alice");
    expect(memberShareOf({ families: ["instructions"], payload: { written_by_principal: "member:alice" } })).toBeNull();
    expect(memberShareOf({ families: ["member_share"], payload: {} })).toBeNull();
  });
});
