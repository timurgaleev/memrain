-- 266_drop_search_telemetry_shadow.sql — drop the shadow ranking rollup.
--
-- Migration 166 made the table for searches ranked a second time with a flag
-- flipped. No code writes or reads it any more.
--
-- Changes: one table goes, with the counts it may still hold.

DROP TABLE IF EXISTS search_telemetry_shadow;
