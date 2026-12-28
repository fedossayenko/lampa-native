-- lampa-native's health: one row a name, never more. A scheduled job's (the hourly cron's foryou, top10, kids, follows,
-- curate, adds; uhd at 04 UTC; the nightly titles en-US and ru-RU, plan) last good run, or its last failure with its
-- text and a count; play (GET /play refused), addon (the streams addon refusing the worker: 429 at times) and torbox
-- (TorBox's API refusing or failing) only fail. plan: TorBox's plan, its end in note (/mine tells the app when it is
-- near). Read with GET /plays. Applied with:
--   npx wrangler@4 d1 execute <database> --remote --file health.sql
CREATE TABLE IF NOT EXISTS health (
  name TEXT PRIMARY KEY,
  ok INTEGER,                        -- the last good run (ms)
  failed INTEGER,                    -- the last failure (ms)
  error TEXT,                        -- its text (300 characters at most)
  errors INTEGER NOT NULL DEFAULT 0, -- failures since the row was made
  note TEXT                          -- plan: TorBox's premium_expires_at (null: a free plan)
);
