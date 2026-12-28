-- lampa-native's Story so far: a series' recap up to an episode (GET /recap), written once by a free Workers AI model
-- from Wikipedia's episode summaries (TMDB's overviews where it has none). Applied with:
--   npx wrangler@4 d1 execute <database> --remote --file recaps.sql
CREATE TABLE IF NOT EXISTS recaps (
  id INTEGER NOT NULL,      -- TMDB's tv id
  season INTEGER NOT NULL,  -- up to this season's
  episode INTEGER NOT NULL, -- episode, the last one watched
  lang TEXT NOT NULL,       -- written in ("Russian", "English": the app's Settings.language)
  text TEXT NOT NULL,
  t INTEGER NOT NULL,       -- written at (ms); read for 30 days (RECAP_KEEP_MS), then written again
  PRIMARY KEY (id, season, episode, lang)
);
