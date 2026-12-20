-- 249_digest_member_timezone.sql — the morning digest on each person's own clock.
--
-- members.digest_timezone: the IANA time zone a member's morning digest
-- follows (America/New_York), set by the member in the member app; NULL
-- follows the brain's digest zone (MEMRAIN_DIGEST_TIMEZONE, else
-- MEMRAIN_TIMEZONE, else Europe/Berlin), which is also the owner's. The digest
-- goes out at the digest time (MEMRAIN_DIGEST_TIME) on that clock, and
-- digest_deliveries.day is that person's local day, so a digest is still sent
-- once per chat and local day. The code checks the name is a real zone; the
-- column only bounds its shape.
--
-- Changes: one nullable column. No existing row changes.

ALTER TABLE members ADD COLUMN IF NOT EXISTS digest_timezone TEXT
  CHECK (digest_timezone IS NULL OR digest_timezone ~ '^[A-Za-z0-9_+/-]{1,64}$');
