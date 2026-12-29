-- 271_person_choices.sql — who may use a personal feature, and what of a person's own a model may read.
--
-- feature_audience: who may use one of the four personal features (`digest`,
-- `priorities`, `promises`, `replies`), as the admin set it
-- (core/person-choices.ts). No row: everyone. Mode `groups`: the members of
-- the groups in feature_audience_groups, so with no group left it is no
-- member, never everyone. The brain's owner may always use what is switched
-- on.
--
-- person_reading: what the person (`operator` or `member:<id>`, as in
-- digest_deliveries) lets a model read of their own.
--   promise_kinds  the kinds read for promises: mail, meeting, voice, chat,
--                  note, file.
--   replies        whether a model judges what waits for their answer.
-- NULL, like no row, is no choice made: everything for the owner, nothing for
-- a member. Deleted when the member is disabled or removed.
--
-- Changes: three new tables. No existing row changes. A model stops reading
-- members who have not said yes.

CREATE TABLE IF NOT EXISTS feature_audience (
  feature    TEXT PRIMARY KEY CHECK (feature IN ('digest', 'priorities', 'promises', 'replies')),
  mode       TEXT NOT NULL CHECK (mode IN ('everyone', 'groups')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feature_audience_groups (
  feature  TEXT NOT NULL REFERENCES feature_audience(feature) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (feature, group_id)
);

CREATE TABLE IF NOT EXISTS person_reading (
  recipient     TEXT PRIMARY KEY CHECK (recipient = 'operator' OR recipient ~ '^member:.+$'),
  promise_kinds TEXT[] CHECK (promise_kinds <@ ARRAY['mail', 'meeting', 'voice', 'chat', 'note', 'file']::text[]),
  replies       BOOLEAN,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
