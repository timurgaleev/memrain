/**
 * Where a logged call came from (http/request-caller.ts): which address counts, and that a caller can never choose it.
 * A wrong answer here shows the owner of a leaked key a made-up address, so every doubt must end in "unknown".
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { addressKind, asCaller, callerAddress, currentCaller, lastCaller, plainAddress, remembered, type Place } from "../src/http/request-caller.ts";

const saved = { ...process.env };
afterEach(() => {
  for (const k of ["MEMRAIN_HTTP_TRUST_PROXY", "MEMRAIN_REQUEST_LOG_CALLERS"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const REAL = "203.0.113.7";
const FAKE = "198.51.100.66";
const TUNNEL = "172.18.0.5";
const CADDY = "172.18.0.6";
const SIBLING = "172.18.0.9";
/** The stock containers: one network, the tunnel and Caddy known by name. */
const docker: Place = { containerNetwork: (a) => a.startsWith("172.18.0."), proxyAt: async (a) => (a === TUNNEL ? "cloudflared" : a === CADDY ? "caddy" : null) };
const bare: Place = { containerNetwork: () => false, proxyAt: async () => null };
const from = (connection: string | undefined, headers: Record<string, string>, place: Place) =>
  callerAddress({ connection, headers: new Headers(headers) }, place);

describe("the address of a call", () => {
  it("behind the tunnel is the one Cloudflare saw, whatever the caller adds", async () => {
    expect(await from(TUNNEL, { "cf-connecting-ip": REAL, "x-forwarded-for": `${FAKE}, ${REAL}`, "x-real-ip": FAKE, forwarded: `for=${FAKE}` }, docker)).toBe(REAL);
    expect(await from(`::ffff:${TUNNEL}`, { "cf-connecting-ip": "2001:DB8::1" }, docker)).toBe("2001:db8::1");
    // Cloudflare can be told to leave the header out.
    expect(await from(TUNNEL, { "x-forwarded-for": FAKE }, docker)).toBeNull();
    expect(await from(TUNNEL, { "cf-connecting-ip": "not an address" }, docker)).toBeNull();
  });

  it("behind Caddy is the one Caddy saw, also when its file passes the caller's own headers on", async () => {
    expect(await from(CADDY, { "cf-connecting-ip": REAL, "x-forwarded-for": REAL }, docker)).toBe(REAL);
    expect(await from(CADDY, { "cf-connecting-ip": FAKE, "x-forwarded-for": `${FAKE}, ${REAL}` }, docker)).toBe(REAL);
    expect(await from(CADDY, { "cf-connecting-ip": FAKE }, docker)).toBeNull();
  });

  it("is unknown when somebody else sends the proxy's header", async () => {
    const forged = { "cf-connecting-ip": FAKE, "x-forwarded-for": FAKE, "x-real-ip": FAKE };
    expect(await from(SIBLING, forged, docker)).toBeNull();
    for (const connection of ["127.0.0.1", "192.168.1.20", REAL]) expect(await from(connection, forged, bare)).toBeNull();
    for (const name of ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "forwarded"]) expect(await from(REAL, { [name]: FAKE }, bare)).toBeNull();
  });

  it("is the connection's when nobody stands between", async () => {
    expect(await from(REAL, {}, bare)).toBe(REAL);
    expect(await from("::1", {}, bare)).toBe("::1");
    expect(await from(undefined, {}, bare)).toBeNull();
    // Inside a container the network's own addresses also stand for everything that came through the host.
    expect(await from("172.18.0.1", {}, docker)).toBeNull();
  });

  it("with a proxy the operator named is the nearest hop's word, read from the connection backwards", async () => {
    process.env["MEMRAIN_HTTP_TRUST_PROXY"] = "1";
    expect(await from("127.0.0.1", { "x-forwarded-for": `${FAKE}, 10.0.0.1, ${REAL}` }, bare)).toBe(REAL);
    expect(await from("172.18.0.9", { "x-forwarded-for": `${FAKE},${REAL}:5123` }, docker)).toBe(REAL);
    expect(await from("127.0.0.1", { "x-real-ip": REAL }, bare)).toBe(REAL);
    // A proxy that writes only X-Real-IP passes the caller's X-Forwarded-For on.
    expect(await from("127.0.0.1", { "x-real-ip": REAL, "x-forwarded-for": FAKE }, bare)).toBeNull();
    // Not through the proxy at all: a caller that reaches the port itself, from outside or from the same house.
    for (const direct of [REAL, "192.168.1.50", "100.90.1.2", "fd7a:115c:a1e0::5"]) {
      for (const header of ["x-forwarded-for", "x-real-ip"]) expect(await from(direct, { [header]: FAKE }, bare)).toBeNull();
      expect(await from(direct, { "x-forwarded-for": FAKE }, docker)).toBeNull();
    }
    expect(await from("127.0.0.1", { "cf-connecting-ip": FAKE }, bare)).toBeNull();
    expect(await from("127.0.0.1", {}, bare)).toBeNull();
  });
});

describe("one spelling and one kind for each address", () => {
  it("spells", () => {
    for (const [raw, plain] of [
      ["1.2.3.4", "1.2.3.4"], ["1.2.3.4:80", "1.2.3.4"], [" ::ffff:1.2.3.4 ", "1.2.3.4"], ["::ffff:102:304", "1.2.3.4"],
      ["[2001:DB8:0:0::1]:443", "2001:db8::1"], ["fe80::1%eth0", "fe80::1"], ["", null], [undefined, null], ["unknown", null], ["1.2.3", null], ["1.2.3.4, 5.6.7.8", null],
    ] as const) expect([raw, plainAddress(raw)]).toEqual([raw, plain]);
  });

  it("sorts", () => {
    for (const [address, kind] of [
      ["127.0.0.5", "this_computer"], ["::1", "this_computer"], ["100.64.0.1", "tailscale"], ["100.128.0.1", "public"], ["fd7a:115c:a1e0::1", "tailscale"],
      ["10.1.1.1", "private"], ["172.31.0.1", "private"], ["172.32.0.1", "public"], ["192.168.0.1", "private"], ["169.254.1.1", "private"], ["fe80::1", "private"], ["fd00::1", "private"],
      ["8.8.8.8", "public"], ["2001:db8::1", "public"],
    ] as const) expect([address, addressKind(address)]).toEqual([address, kind]);
  });
});

describe("the switch", () => {
  const req = new Request("http://x/mcp", { headers: { "user-agent": `Claude\u0007/1.0 ${"x".repeat(300)}` } });

  it("is off unless it is turned on, and then nothing is held even for the length of a call", () => {
    delete process.env["MEMRAIN_REQUEST_LOG_CALLERS"];
    expect(asCaller(req, REAL, "alice", () => currentCaller())).toBeUndefined();
  });

  it("holds the connection, the person and a short clean app name for the length of a call", async () => {
    process.env["MEMRAIN_REQUEST_LOG_CALLERS"] = "1";
    const seen = await asCaller(req, REAL, "alice", async () => { await Bun.sleep(1); return currentCaller(); });
    expect(seen).toMatchObject({ connection: REAL, memberId: "alice" });
    expect(seen!.app).toStartWith("Claude /1.0 xxx");
    expect(seen!.app).toHaveLength(200);
    expect(currentCaller()).toBeUndefined();
    expect(await lastCaller(seen!)).toMatchObject({ address: REAL, kind: "public", memberId: "alice" });
  });

  it("turned off while a call runs, writes nothing for it", async () => {
    process.env["MEMRAIN_REQUEST_LOG_CALLERS"] = "1";
    const seen = asCaller(req, REAL, null, () => currentCaller())!;
    process.env["MEMRAIN_REQUEST_LOG_CALLERS"] = "0";
    expect(await lastCaller(seen)).toBeNull();
  });
});

describe("when the surroundings cannot be read", () => {
  // Value: protects=a call is in the log whatever the network answers; fails_when=a failed lookup loses the row.
  it("the call is kept, with an unknown address", async () => {
    process.env["MEMRAIN_REQUEST_LOG_CALLERS"] = "1";
    const call = { connection: TUNNEL, headers: new Headers(), app: "Editor/2.0", memberId: "alice" };
    const unknown = { address: null, kind: "unknown", app: "Editor/2.0", memberId: "alice" };
    const broken = () => { throw new Error("no interfaces"); };
    expect(await lastCaller(call, { ...docker, containerNetwork: broken })).toEqual(unknown as never);
    expect(await lastCaller(call, { ...docker, proxyAt: async () => broken() })).toEqual(unknown as never);
  });

  it("they are asked once in a while, not for every call", () => {
    let asked = 0;
    const clock = spyOn(Date, "now");
    try {
      const of = remembered(() => { asked++; if (asked === 1) throw new Error("not yet"); return asked; });
      clock.mockReturnValue(1_000_000);
      expect(of).toThrow("not yet");
      expect([of(), of()]).toEqual([2, 2]);
      clock.mockReturnValue(1_010_001);
      expect([of(), of()]).toEqual([3, 3]);
    } finally {
      clock.mockRestore();
    }
  });
});
