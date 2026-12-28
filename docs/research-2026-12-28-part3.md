# What to build next: research log, 2026-12-28 (part 3)

Three read-only research passes (usage forensics, feature gaps against Plex/Infuse/Netflix/Jellyfin, reliability) over the
play log (160 plays, 37 titles, one month), D1, the stick (exit-info, usagestats, prefs) and the code. The new
play-log columns (audio, lang, sub, speed, error) are still empty: the builds that fill them have only just gone on the stick.

## Findings (verified unless marked)

1. **Fire OS kills the app every day at a fixed time.** `dumpsys activity exit-info local.lampanative`: 14 of 16 exits are
   `reason=8 PERMISSION CHANGE`, daily at one time of day, which moved after a reboot (24 h from boot: hypothesis).
   Twice while on screen (importance 100), several while DDD played.
   `grant-mic.sh` gives RECORD_AUDIO back a second later, but Android has already killed the process.
2. **The old Mac (home server) is down, and the app still waits for it.** Voice waits 3 s, Story so far / Did you know /
   The ending wait 5 s, DDD always opens as PlayerAskActivity (the mic key goes to an Ask that can't answer).
   27 intro jobs wait since 12-10.
3. **Nothing ends a forgotten player.** Four plays end mid-episode with no answer from DDD; the longest ran about
   10 h before `user` ended it. DDD keeps the screen on (player_fragment.xml keepScreenOn, PlayerActivity FLAG_KEEP_SCREEN_ON), so the screensaver never comes; no
   sleep timer. DDD already has `stop_after_ms` (Kids only).
4. **A new season is where series churn.** Inside a season pack 25 of 68 episodes start by themselves. Each new season:
   one series' S2E1 took 7 plays over 6 releases, another's 4 plays over 2 releases (and a wrong episode first).
5. **Kids mode was tried once and dropped.** Its two auto-picks: a TELECINE .avi with no readable tracks, and a 2160p DV P7
   remux with English TrueHD first. Children's films now play in grown-up mode, where
   many of them are started in bursts and dropped within minutes ("sampling").
6. **Back after 15–80 s, then the same release again**: 23 plays (14 %). Cause unknown; the new columns will say.
7. **No idea which Home row leads to a play.** Searches match 7 of 37 titles, Netflix Top 10 3, New in 4K 3, For you 0
   (curated rows too new to judge).
8. **Silent failures.** `/play` refusals, addon 429s and TorBox errors never make a play-log row; scheduled jobs leave
   no "ran OK" anywhere but console.log (D1 timestamps show they run). TorBox plan expiry isn't read.
9. **Update path is adb only**: `update_repo` is empty in the stick's APK.
10. Healthy: no crashes/ANRs/LMK kills (exit-info 12-04…12-28); Home 54 MB PSS, 623 MB free; D1 2.3 MB; hourly cron 28
    of 32 subrequests (comment only, not counted at runtime).
11. Never used: follows, news, notes, ratings (0 rows). Speed is used (1.25×, 1.5× saved per film).

## Ranked

1. **Stop the daily kill** (~1–1.5 days, medium risk). Root: RECORD_AUDIO moves to a tiny helper APK (own uid) that records
   and hands the audio back; a revoke then kills only the helper. Not the dropped system-app idea (no Magisk, no
   bootloop). Done when exit-info shows no PERMISSION CHANGE for local.lampanative for 7 days.
2. **Sleep timer + "Stop after this episode" + idle close** (~1–1.5 days, 2 repos, low risk). Film page ⋯ / player:
   Off · End of episode · 30/60/90 min (reuses `stop_after_ms`); DDD closes after N min paused (`end_by "idle"`) so the
   screensaver and the projector's standby can work. Done when no play's wall time exceeds duration + 1 h.
3. **Home server down: ask once, hide what needs it** (~0.5 day, low). One 1 s probe at start; when down hide Claude rows
   and "Previously", open DDD's normal player, skip the voice wait. Root fix stays: bring the Mac back / Linux plan.
4. **Log where a play came from + app-open time** (~0.5 day, low). `from` column (home:<row>, search, continue, film:more,
   kids) and time-to-first-play. Two weeks → plays per row; judges the new suggestion rows.
5. **Health table** (~0.5 day, low): each job's last OK / last error, plus /play, addon and TorBox failures; shown in
   /plays. Plus a TorBox-expiry line on Home ≤ 7 days (~0.25 day).
6. **Next season, same team** (~1 day, medium): after a season's last episode, Continue offers the next season's cached
   releases from the same release group/studio first. Ranks by who made it, not by audio language (user to confirm it
   isn't the dropped item).
7. **Kids mode picks** (~0.5–1 day): skip TELECINE/CAM/TS/AVI and untracked files, prefer 1080p WEB-DL over 4K DV remuxes;
   and ask the family why they left it. If they prefer grown-up mode, stop Kids work.
8. Cheap insurance: exit-info to the worker at start (~0.25), a test counting the hourly run's subrequests (~0.25),
   UPDATE_REPO + a release so the stick can update without this Mac (~0.25), part-word search check (a title's first letters find it, ~0.5).

## Not recommended
Trailer autoplay (decoder on Home, memory budget), downloads/pre-cache (9 GB free vs 65 GB remuxes; stalls unproven),
per-adult profiles (they watch together), a watch-together queue (My list exists), custom screensaver (the gap is DDD
holding the screen on). Review the new play-log columns about 01-04 before anything for finding 6.
