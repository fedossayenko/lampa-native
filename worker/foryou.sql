-- lampa-native's For you (the hourly cron, refreshForYou): TMDB recommendations of every graded film, kept a week,
-- and each account's ranked cards. Applied with:
--   npx wrangler@4 d1 execute <database> --remote --file foryou.sql
CREATE TABLE IF NOT EXISTS recs (
  key TEXT PRIMARY KEY,  -- "movie_603": a graded film
  list TEXT NOT NULL,    -- TMDB's, best first: [[type, id, votes, rating 0-100, animated 0/1, first genre id, release
                         -- or first air date ("" none)], ...]; rows from before 2026-12-28 lack the last two
  t INTEGER NOT NULL,
  name TEXT,             -- the graded film's English name (For you's "because you loved …")
  kids INTEGER           -- 1: a kids' title (animation, family or kids, every US rating G..PG / TV-Y..TV-PG): it seeds
                         -- the kids' For you, not the grown-ups'; 0 not; null: from before 2026-12-28 (asked again)
);
CREATE TABLE IF NOT EXISTS foryou (
  who TEXT PRIMARY KEY,  -- CUB account:profile, as the grades; "kids": the household's kids' taste (Kids mode's)
  cards TEXT NOT NULL,   -- the top 60 as Home cards
  t INTEGER NOT NULL,
  why TEXT               -- JSON {"movie_603": "loved Inception"}: the graded film that gave each card most
);
-- why and name: added 2026-11-28, kids 2026-12-28; setup.sh's ALTERs add them to tables made before (this file alone doesn't)

-- Whether a film is out on digital (TMDB's release_dates types 4 digital, 5 physical, 6 TV): asked only of films out in
-- cinemas in the last DIGITAL_DAYS (older ones are out, unreleased ones aren't), again every 3 days until it is.
CREATE TABLE IF NOT EXISTS digital (
  id INTEGER PRIMARY KEY, -- TMDB's film id
  out INTEGER NOT NULL,   -- 1 out on digital, 0 not yet
  t INTEGER NOT NULL      -- asked at (ms)
);

-- The hourly curator's rows per account (refreshCurated): the LLM's rows (nightly), "Because you loved" and "Watch again"
-- (hourly), and the candidate pool they and Search's Tonight themes choose from.
CREATE TABLE IF NOT EXISTS curated (
  who TEXT PRIMARY KEY,   -- CUB account:profile
  rows TEXT,              -- JSON [[title (its reason), [Home card]]]: the LLM's picks, checked
  extra TEXT,             -- JSON [[title, [Home card]]]: Because you loved X (3), Watch again
  pool TEXT,              -- JSON [[key ("m603"), Home card, votes]]: the candidates
  t INTEGER NOT NULL,     -- extra and pool made at (ms)
  picked INTEGER,         -- rows made at (ms)
  by TEXT                 -- who picked them: claude or workers-ai
);
