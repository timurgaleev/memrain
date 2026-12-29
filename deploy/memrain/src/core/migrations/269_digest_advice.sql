-- 269_digest_advice.sql — what the morning digest tells a person to do first.
--
-- digest_advice: one row per person (`operator` or `member:<id>`, as in
-- digest_deliveries) and local day, written before their digest goes out
-- (core/digest/advice.ts) and read by every copy of it.
--   items  [{do, why, minutes, ids}]: the loops an item rests on, the one the
--          digest's buttons act on first.
--   prep   [{event, text, ids}]: what to have ready for a meeting of that day,
--          by its thread reference.
-- Both hold a model's words about the person's own mail and conversations:
-- shown only while that person may read every loop named in ids, deleted after
-- 60 days and when the member is removed.
--
-- digest_advice_prefs: the person's own switch and the language it is written
-- in (NULL: the one they speak). No row: on for the owner, off for a member.
--
-- Changes: two new tables. No existing row changes.

CREATE TABLE IF NOT EXISTS digest_advice (
  recipient  TEXT NOT NULL CHECK (recipient = 'operator' OR recipient ~ '^member:.+$'),
  day        DATE NOT NULL,
  items      JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items) = 'array'),
  prep       JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(prep) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (recipient, day)
);

CREATE TABLE IF NOT EXISTS digest_advice_prefs (
  recipient  TEXT PRIMARY KEY CHECK (recipient = 'operator' OR recipient ~ '^member:.+$'),
  wanted     BOOLEAN NOT NULL,
  language   TEXT CHECK (language IS NULL OR language ~ '^[a-z]{2}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
