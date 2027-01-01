-- 288_page_kinds.sql: the kinds of pages an organisation added, and its own names for the built-in ones.
--
-- The built-in kinds and their folders stay in the code (core/kinds.ts), so this table starts empty and nothing
-- changes until the owner adds a kind. A row named like a built-in kind holds only its two names.
--
--   name     what pages.type holds
--   nature   'person', 'company', 'thing' (something with a name, like a project) or 'page'
--   expert   its pages answer "who knows about X"
--   folders  a new page saved in one of them without a type gets this kind
--   aliases  other words pages.type may hold for the same kind; a filter for the kind finds them too
--
-- diary and journal keep pages private, so no row may take those names.

CREATE TABLE IF NOT EXISTS page_kinds (
  name       TEXT PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_-]{0,63}$' AND name NOT IN ('diary', 'journal')),
  label_one  TEXT NOT NULL CHECK (char_length(label_one) BETWEEN 1 AND 60),
  label_many TEXT NOT NULL CHECK (char_length(label_many) BETWEEN 1 AND 60),
  nature     TEXT NOT NULL DEFAULT 'page' CHECK (nature IN ('person', 'company', 'thing', 'page')),
  expert     BOOLEAN NOT NULL DEFAULT FALSE,
  folders    TEXT[] NOT NULL DEFAULT '{}',
  aliases    TEXT[] NOT NULL DEFAULT '{}' CHECK (NOT aliases && ARRAY['diary', 'journal']),
  updated_by TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
