-- 292_tool_list.sql: which tools an app is shown at the start.
--
-- tool_list   'short' (the memory verbs and a few page tools), 'everyday' (the daily set) or 'standard' (every core tool).
--             It only orders what tools/list shows first: what the app may call is its scopes and its tool_surface, and
--             request_tools brings every other tool it may call into the list (mcp/packs.ts).
--
-- No row is written: empty means the standard list, what every connection that exists sees today. Only a connection made
-- from now on gets a value.

ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS tool_list TEXT NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS tool_list TEXT NULL;
