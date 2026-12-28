// The private senders list on the Connections page reads its setting as the server does.
import { expect, it } from "bun:test";
import { isSender, savedSenders } from "../admin/src/lib/private-senders.ts";
import { parsePrivateSenders } from "../src/core/connectors/mail-tiers.ts";

// Value: protects=an entry the page accepts is one the server marks mail by; fails_when=the two split or judge an entry differently.
it("reads private senders as the server does", () => {
  const stored = "Doctor@example.test, @bank.example.test;a@example.test # old\nb@example.test";
  const { list } = parsePrivateSenders(stored);
  const shown = savedSenders(stored);
  expect(shown).toEqual(["Doctor@example.test", "@bank.example.test", "a@example.test", "b@example.test"]);
  expect(shown.length).toBe(list.addresses.size + list.domains.size);
  for (const entry of [...shown, "bank", "@bank", "a@b@example.test", "a b@example.test", "@", "a@localhost"]) {
    expect([entry, isSender(entry)]).toEqual([entry, !entry.includes(" ") && parsePrivateSenders(entry).invalid.length === 0]);
  }
});
