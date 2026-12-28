-- 266_drop_search_telemetry_shadow.down.sql — makes the table of migration 166
-- again, empty. The counts it held are not kept.
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('memrain:migrations'));
DO $down$
BEGIN
  IF (SELECT max(id) FROM migrations) IS DISTINCT FROM 266 THEN
    RAISE EXCEPTION '266 down: migration 266 is not the latest applied migration';
  END IF;
END
$down$;

CREATE TABLE IF NOT EXISTS search_telemetry_shadow (
  date           TEXT             NOT NULL,
  flag           TEXT             NOT NULL CHECK (flag ~ '^[A-Z0-9_]{1,64}$'),
  count          INTEGER          NOT NULL DEFAULT 0 CHECK (count >= 0),
  rank1_changed  INTEGER          NOT NULL DEFAULT 0 CHECK (rank1_changed >= 0),
  sum_jaccard5   DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (sum_jaccard5 >= 0),
  first_seen     TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  last_seen      TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (date, flag),
  CHECK (rank1_changed <= count),
  CHECK (sum_jaccard5 <= count)
);

DELETE FROM migrations WHERE id = 266;
