-- lampa-native's plays, one row each: what the stick played (the title, the release, its file) and how far it got:
-- Play's ask (GET /play) makes the row, DDD's reports after it (POST /timeline every 30 s, on pause, and its answer at
-- the end) move it on. A playlist's next episode gets a row of its own, the release of the one before it. For "why
-- does a play stop early" (GET /plays) and Your <year> (GET /mine/year). Kept for good: ~250 B a play. Applied with:
--   npx wrangler@4 d1 execute <database> --remote --file plays.sql
CREATE TABLE IF NOT EXISTS play_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  t INTEGER NOT NULL,      -- Play asked for it (ms); a playlist's next episode: its first report
  tl TEXT NOT NULL,        -- Lampa's timeline key (the film; an episode: season, episode and the series)
  card TEXT,               -- "movie_603", "tv_1399": the app's, else from the first report
  title TEXT,              -- its name as the app showed it (English)
  season INTEGER,          -- an episode's (null: a film)
  episode INTEGER,
  hash TEXT NOT NULL,      -- the torrent's info hash
  release TEXT,            -- the torrent's name on TorBox
  file TEXT,               -- the file Play picked (a playlist's next episode: null)
  start INTEGER NOT NULL DEFAULT 0, -- where it started (s): the resume point
  time INTEGER,            -- the newest report: position, duration (s), percent
  duration INTEGER,
  percent INTEGER,
  updated INTEGER,         -- that report's time (ms)
  end_by TEXT,             -- DDD's answer when it closed: "completion", "user", "limit", "error" (it couldn't play it:
                           -- error says why); "next": DDD went on to the playlist's next episode (that row follows);
                           -- null: none came (a report was last, or Play's ask was the only thing heard)
  -- added 2026-12-28 (setup.sh's ALTERs add them to a table made before): what DDD played, from its answer
  audio TEXT,              -- the audio track it played (DDD's audio_track: "Dub|ru|audio/ac3|6")
  lang TEXT,               -- the audio languages the app asked for (audio_lang: "ru,uk")
  sub TEXT,                -- the subtitles (subtitle_track; "off")
  speed REAL,              -- a speed picked (null: DDD's default)
  error TEXT,              -- end_by "error": DDD's PlaybackException code name ("ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED")
  -- added 2026-12-28 too: where the app played it from, and when after its start
  via TEXT,                -- "home:<row title>", "search", "voice", "history", "film:more", "film:collection", "film:next", "page:<row>",
                           -- "discover", "coming", "news" (null: not known, an older app, a playlist's next episode)
  opened INTEGER           -- s from the app's start to this play: its first play since then only (null: a later one)
);
CREATE INDEX IF NOT EXISTS play_log_tl ON play_log (tl, t);
CREATE INDEX IF NOT EXISTS play_log_t ON play_log (t);
