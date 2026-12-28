# Lampa Native — plan

> The build log this app grew from, kept as it was written: each step's plan, measurements and decisions. "User"
> is the owner who asked for a change. Commit hashes are from the history before the first public commit, and the
> "canvas" boards, `lampa-home` (a launcher), `proto/` and the A/B scripts were never in this repository.

A Lampa-like app for the Fire TV stick that does what Lampa + the TorBox plugin do for us, natively,
with as little RAM and CPU as possible. Lampa stays installed as the fallback (with its own sources when TorBox is down)
and shares history with this app through the same CUB account. Everything is in English: UI, film names and
descriptions (TMDB `en-US`). Sources show every audio language until Settings → Audio languages picks some (RU/UA at first; all since step 10).

## The rule for every step

Investigate the lightest way → build it → measure on the stick with `tools/measure.sh <package>` → write the
numbers in the log (docs/measurements.md) → only then the next step. A step over budget gets fixed before moving on.

## The stick

1.7 GB RAM, 4 × ARMv8 2.0 GHz with 32-bit userland, PowerVR GE9215, UI 1920×1080 at density 2.0
(1 dp = 2 px), 60 Hz, Java heap limit 192 MB. ADB over Wi-Fi on port 5555.

## Budgets

| State | Lampa today | Budget |
|---|---|---|
| Menus (home, scrolling, film page, sources), RAM | ~290 MB (app ~170 + web engine ~120) | ≤ 80 MB (was 100; aim 75) |
| In background while DDD plays | 131 MB (app 72 + web engine 59) | ≤ 40 MB |
| CPU idle on a screen | step 0 | ~0 % |
| CPU while scrolling | step 0 | ≤ half of Lampa |
| Dropped frames while scrolling | step 0 | < 5 % |
| Cold start to posters on screen | step 0 | < 2 s |

Why not 50 MB in menus (measured 2026-10-31): any app drawing a 1080p window costs ~21 MB (lampa-home, text only:
GPU 10.8, native 1.7). Our fresh Home is 51 MB: GPU 17, native 20 (24 MB allocated, only 3.4 free), code 10. Going
lower means fewer posters kept near the screen, i.e. decoding again on every scroll: CPU for memory (and too
small a margin shows: ¼ screen down made posters blink in moving down, log). For 75: Home under a film page
keeps only the posters on the screen (to measure). Background (DDD playing) matters more: aim ≤ 35 MB, measured in step 4.

## Design rules (each one from a measurement or a check)

1. **Java + platform Views, no Kotlin, no Compose, no libraries.** Same as lampa-home (24 MB on the stick),
   built with plain SDK tools (`build.sh`, no Gradle). Every library adds dex, heap and class-loading CPU.
   If rows need view recycling, write a small one instead of pulling in androidx RecyclerView.
2. **Images are the main cost, so size them exactly.** Cards are 150×225 dp = 300×450 px → TMDB `w300`
   posters (34 KB, no scaling needed). GPU drawing decodes as HARDWARE (the picture only in the GPU: Home
   70 → 55 MB, the film page 100 → 58 counted with the GPU's own memory, log); software drawing as RGB_565
   (half of ARGB_8888). TMDB returns WebP when asked
   (`Accept: image/webp`, half the bytes) but it decodes 40 % slower on the stick, so posters stay JPEG.
   Film page backdrop `w1280`: `w780` looks soft at 1080p, `original` doubles the page's RAM (log, step 2).
   The page's poster is the card's own bitmap. Disk cache: platform `HttpResponseCache`. In memory only the
   posters near the viewport; no `LruCache` (the budget was met without one).
3. **No blur, no animations, no backdrop on Home**: a white halo marks focus, rows jump by whole cards
   (one redraw per press, not a 15-frame scroll animation). (Lampa's CSS has 20 backdrop-filter blurs,
   18 blur filters, 42 keyframe animations, 324 transitions, and it draws a blurred background on a canvas.)
   Measured on the film page too: a 200 ms backdrop fade doubles GPU time per frame and only gets ~5 frames.
4. **Nothing left in RAM while DDD plays.** `onStop` drops every poster bitmap, the film page's pictures and
   its backdrop; `onStart` reloads them from the disk cache. That is how the background budget is met.
5. **The stick does as little as possible; the worker does the rest.** The existing Cloudflare worker
   (`worker/`) holds the TMDB key and returns one small JSON per screen
   with only the fields we draw: home rows merged into one response, the film page into one ~1 KB answer;
   Torrentio search + TorBox cached check merged into one `/streams` response. Check the Workers CPU limit
   (free plan: 10 ms per request; trimming JSON is far below that).
6. **AOT-compile after install** (`cmd package compile -m speed -f <pkg>`) so there is no JIT warm-up CPU.
   Measure against the default.
7. **One process, no services, no timers** (one exception since 2026-12-28: the mic helper `local.lampanative.mic`, its own uid, so Fire OS's daily RECORD_AUDIO revoke kills it, not the app). Sync with CUB only on events (leaving the player, bookmarking).
8. **A poster carries at most one badge a corner** (user ask 2026-11-01). A card is 150 dp, about a tenth of the
   screen's width; 15 sp is the smallest text read from the sofa, so a fourth badge would cover the picture. Top left:
   New · S3 E5, else a voice match's %, else your grade (Lampa's tag); top right: a started film's time left; bottom
   right: the score. A badge only says what changes the choice of what to watch; what is the same for a whole row
   ("4K" in New in 4K) or already under the poster (year) stays off it, and series get no time left (which episode?).
9. **Left and Right stay in their row** (user 2026-11-01: at a row's end focus "went on" in the next row). Android
   picks the nearest focusable further left or right anywhere, cards of other rows included, even off the screen in
   a row scrolled sideways; rows and a film's buttons (`line()`) keep it, so at their ends a press does nothing.
   Search's results aren't one: Left from the first result goes back to the keyboard.

## Development (every change)

- **TDD.** Logic lives in classes that import nothing from `android.*` (`Home`, `Layout`, …): write the failing
  test in `app/test` first, then the code. Those tests run on the Mac's JVM in milliseconds
  (`tools/TestRunner.java`; `org.json` pinned by checksum). `Main.java` (1.3k lines; the screens are `Main.Part` classes beside it, 2000 lines a file at most) is the view glue and the
  code that outgrows that: logic found in it moves out to a tested class when the code around it is changed.
- **Java 21**: records, sealed types, pattern `switch`, text blocks. Checked through d8 on the stick
  (2026-10-31). It is compile-time only, so it adds no library and no runtime cost.
- **Every commit** (`.githooks/pre-commit` → `tools/check.sh`, a few seconds), run on the staged files, not the
  working folder: shellcheck, `javac -Xlint:all -Werror`, host tests.
- **Every push** (`.githooks/pre-push`, ~30 s), run on the files of each pushed branch's newest commit: the same, plus the APK build and
  Android Lint with warnings as errors (API levels against minSdk 30, which stays in the manifest for that; TV
  manifest rules). Verified: lint rejects an API 31 call.
- **Reviews are run by hand, not in a hook.** The first in-hook review took 6.5 minutes. `tools/review.sh`
  reviews the commits not yet on origin/main for problems, CPU/memory efficiency and simplifications.
  `tools/review.sh --deep` asks of the whole app whether a from-scratch rewrite would be lighter or simpler; run
  it at the end of every step. Both are read-only (`--tools Read,Grep,Glob`, no MCP servers, no user hooks) and
  exit 1 on `VERDICT: BLOCK`. Claude also reviews in-session before its own pushes.
- **Releases**: a tag `v*` builds the APK signed with the release key from the repo's secrets
  (`.github/workflows/release.yml`) into a draft release: write its notes ("## New" bullets, `setup.sh` named when the
  worker needs it: Settings → Update reads both and keeps them for hours), then `gh release edit <tag> --draft=false`. The key, made once and kept safe (lost = every user reinstalls):
  `keytool -genkeypair -keystore release.jks -alias lampa-native -keyalg RSA -keysize 4096 -validity 36500`, then
  `base64 -i release.jks | gh secret set KEYSTORE_BASE64`, `gh secret set KS_PASS`, `gh secret set KEY_ALIAS`.
  The stick's own builds stay on the debug key (`tools/install.sh`): a release APK can't update them in place, so they have no Update row (step 12).
- Hooks: run `tools/install-hooks.sh` once per clone. It links them into `.git/hooks`; core.hooksPath is not used.
- **On the stick: performance only** (`tools/measure.sh`), by hand when the TV is free. Never from a hook, because
  it takes over the screen.
- **Emulator for looking, the stick for measuring** (user, 2026-10-31). `tools/emulator.sh` runs the app on an
  Android TV emulator made like the stick (1920×1080 at density 320, 1792 MB, 4 cores, 192 MB heap; Android 12,
  as no arm64 Android 11 TV image exists), signed in with the stick's CUB sign-in. 5.4 GB of SDK (emulator +
  image) plus the AVD; its GPU is the Mac's, so frame times and memory say nothing about the stick.

## Alternatives (`tools/review.sh --deep`, 2026-10-31)

Keep plain Java Views. A web engine alone is 59 MB in the background; Compose, Flutter and Leanback pay the same
~43 MB GPU and window-surface floor plus more code and runtime; an NDK UI keeps that floor and needs its own text
shaping; custom-drawn rows would only save Java heap, which is 3–6 MB (log rows 7, 51). Re-checked at the end of every step.

## Steps

0. **Measure Lampa against the prototype** (`proto/`: 5 rows × 20 real posters + focused backdrop, every
   poster kept in memory = worst case). Same 39 key presses on both. Gate: the prototype fits the menu budget.
   Needs the TV for ~2 minutes with Lampa on its home screen.
1. **Real home screen.** ✅ 2026-10-31: Lampa's 8 TMDB rows from the worker's `/home` (6 since 2026-11-24: Top movies and Top series dropped, user; Netflix's own Top 10 of Settings → Country above them, worker `top10.sql`). Within budget in
   menus; background meets it once Android trims (see log). Later, if peaks matter: reuse dropped poster
   bitmaps (`inBitmap`) and skip loads for posters that already scrolled away, so scrolling allocates nothing.
2. **Film page.** ✅ 2026-10-31: worker `/card/{movie|tv}/{id}` (TMDB details + credits + MDBList scores in one
   ~1 KB answer, the verdict computed there). The page takes Home's place in the same window: poster on the
   left (the card's bitmap), title, year · runtime · genres, verdict + TMDB/IMDb/RT/MC/LB, season scores,
   description, director and cast, dimmed `w1280` backdrop. The backdrop path comes with `/home`, so it loads
   alongside `/card` and is preloaded when focus rests on a card. Episodes come with step 3, your grade with
   step 6 (both need more than this page).
3. **TorBox sources.** ✅ 2026-10-31: worker `/streams/{movie|series}/<imdb>[/<s>/<e>]?lang=RU,UA[&from=6]`:
   Torrentio (3–8 ms from the worker, Cloudflare caches it), each torrent once, filtered by audio language
   (Torrentio's flags; none = English), biggest first, badges worked out there (4K/1080p/720p, DV, HDR10+/HDR,
   REMUX, HEVC/AV1, Atmos, TrueHD, DTS, DD+/DD). TorBox's cache is checked for the first 6 only (5 rows fit on
   the screen, measured) and the app asks for the rest at once, so it is there when the list is scrolled. The
   first 6 of a film are fetched while its page is read: the list shows 23 ms after Watch. Series: seasons →
   episodes → sources. The Audio row opens the language picker (RU+UA by default, saved). Seeders only on rows
   TorBox doesn't have cached. Kept Torrentio: Comet, MediaFusion and AIOStreams need a server of ours or get
   the TorBox key; TorBox's own search API (`search-api.torbox.app`) no longer resolves. TorBox key: worker
   secret `TORBOX_API_KEY`, sent as a header only. Within budget after the memory fixes (log): 78 MB at most.
   Long lists (sources, episodes) build their rows as focus nears the end, 5 at a time: an unscrolled list
   builds nothing more. A platform `ListView` that draws only the ~7 visible rows only if that measures short.
   Episodes start with 14 rows (~10 fit), so the screen is full and later rows appear out of sight (user: 8 left
   the screen half empty). **Torrentio refuses the worker at times** (429 seen 2026-10-31: Cloudflare's IPs are
   shared and rate-limited) while the stick's home IP gets it: on the worker's 502 (Torrentio refused; TorBox
   failing only marks rows unknown) the app asks Torrentio itself for the next 10 minutes and POSTs its answer
   (the stick's token only) to the same path for the same filtering and TorBox check (forced on the stick:
   488 ms after Watch instead of 438 ms).
3b. **Cast and collection on the film page** (user, 2026-10-31: interesting before or after a film). Below the
   info the page scrolls to a Cast row (the first 12 with a photo: w185, name, character) and, for a film in a
   series of films, the other films of its collection as Home cards, oldest first (worker: TMDB
   `belongs_to_collection` → `collection/{id}`, 0.14–0.19 s for `/card` either way). The collection's cards are
   built 7 then 5 at a time like long lists (Bond has 27). OK on a collection card opens that film on top
   (one more level, its own backdrop), or goes back to it when it is open below; Back returns. The page's
   pictures go through Home's poster window (near the viewport only). A level going under keeps only the
   pictures on the screen (Home under a film page, a film under its lists), so Back shows them at once; a film
   under another film keeps none, so films stacked deep cost their views, not their bitmaps. Only the level shown
   has its backdrop. Later: OK on an
   actor → their films. Measured (log): the page with its photos 78–79 MB. **Open: back on Home after a
   collection film 85 MB, over the 80 MB budget** (the GL driver keeps its peak until Android trims); software
   rendering (A/B in the log: 25–31 MB) closes it: the default since 2026-11-01 (the user: software is good).
4. **Play in DDD with resume** ✅ 2026-10-31 (tested on the stick, see the log). OK on a source → worker `/play`: TorBox
   adds the torrent (or finds it), picks the file Torrentio meant, answers its link with the resume point
   (1.37 s new, 0.92 s already in TorBox) → DDD (`ACTION_VIEW`, `position` ms, `return_result`) → its
   position/duration/end_by → worker `POST /timeline`. Resume points are **shared with Lampa through the worker**
   (D1, Lampa's own keys: `Timeline`, the formula matched 57 of Lampa's 58 saved points): the torbox-en plugin
   pulls them into Lampa's timeline and pushes Lampa's (user, 2026-10-31). Not CUB: its timeline needs CUB
   Premium ("Требуется CUB Premium для использования тайм-кодов"; Lampa uploads only with Premium). Only the
   stick may call `/play` and `/timeline` (tools/connect.sh: a token in the worker and the app's private files).
   Process death during playback: what DDD answers about, the film and its open source list are kept in
   `onSaveInstanceState`; Back from DDD reopens film → (seasons → episodes →) sources, Home only on the Back that
   closes the page. RU or UA picked → DDD's `audio_lang` "ru,uk" (our DDD fork, feat/audio-lang-extra).
   Watch marks (user, 2026-10-31): a season says "10 episodes · 8 watched · watching E9", an episode "Watched"
   (green, from 90 %, Lampa's line) or "Watching · 19 min left"; one `GET /timeline?hash=` for the series' keys
   when the film page opens (Lampa's points too), and DDD's answer updates the rows under the sources. The
   seasons and episodes lists open on the one to go on with (the episode being watched, else the one after the
   furthest watched, into the next season). **Continue** beside Watch goes there at once: the same source again
   when it was last played from here (kept on the stick per film), else that episode's list, where the same
   release (a season's torrent) plays at once when it has that episode (user, 2026-10-31: no second OK), else
   only focused. The background with HARDWARE pictures (the decoder's upload thread has
   its own EGL context) is lighter than with RGB_565, not heavier: 58–63 MB against 84–87 MB (log).
   Done on the stick: play, Back, the same film resumes, Lampa shows it. **Open: the background is 51 MB, over
   the ≤ 40 MB budget** (GPU context kept until Android trims; 33 MB after the trim in step 1). Fix to try before
   step 5: software rendering A/B (no GPU context at all: 24 MB): the code's default since 2026-11-01 (the user's own stick runs GPU since: log row 52). Done on the stick too: Russian
   audio picked, `am kill` during playback → Back lands on the sources (log).
   With GPU drawing and a film page open, the app ends its own process 5 s after DDD covers it (`Timeline.endsBehindPlayer`;
   Progress and DDD's answer need no activity, Back restores the page): to be confirmed on the stick (the background's PSS).
4b. **Settings** (user, 2026-10-31: choose the drawing and test it). Home's Settings button (up from the first
   row) or ≡ anywhere. Drawing: Software (the code's default since 2026-11-01; the user's own stick is set to GPU) or GPU; the manifest draws in software and Main switches the
   GPU on (Android can switch a window's GPU on, never off); a switch restarts the process, because the GPU's
   context stays with the process (measured: 62 → 31 MB only after a restart). Stats overlay: PSS (Java, native,
   GPU), CPU, frames/s and the slowest frame, 15 minutes of PSS and a minute of CPU as lines; Fire OS hides an
   app's own GPU memory from it, so the GPU comes through ActivityManager, refreshed at most every 5 minutes.
5. **Search** (built 2026-10-31; user: simple with a remote, predictions, one letter). Researched: Lampa,
   Netflix, YouTube use their own on-screen grid and search while typing; TMDB has no autocomplete and its
   search matches whole words (measured: "inter" doesn't find Interstellar; 1–2 letters bring junk; 250–350 ms).
   So: an alphabetical 6-a-row keyboard (EN or RU, remembered) beside the results, asked 0.3 s after the last
   key; the worker's `/search` answers Home cards: first well-known titles with a word starting so (D1 index
   `titles`: ~1000 films and series by vote count + popular now + Russian ones, English + original + Russian
   words, ё as е, refreshed daily by two crons because the free plan allows 50 calls a run), then from three
   letters TMDB's own search, each title once. Before typing, the last 8 searches (kept when a result opens).
   An empty answer isn't cached (the index's first day answered nothing: `?v=2`); a result card resting 0.5 s
   preloads its page like Home's.
6. **Your rows from Lampa's CUB home** (investigated 2026-10-31 in Lampa's source, github.com/yumata/lampa-source,
   and on the stick). Lampa's CUB home is CUB's catalog (Watching now, Last addition, Fire!, Top 100…: Russian
   names and posters, the same ground as the TMDB rows here, so left out) with four rows of yours in it: **We
   recommend to see** (core/recomend.js: TMDB recommendations of history films, one scanned every 2 min, kept on
   the device), **Continue browsing** (favorite.js: the history's series but Viewed/Thrown), **For you** and
   **Rate what you watched** (our grades plugin). So no layout setting: your rows go above the TMDB rows when
   signed in. Sign-in = Lampa's device login (device/code → the user confirms at cub.red/activate →
   device/token, then profiles/all), token + profile in the app's files/cub; the worker reads CUB with them
   (X-Cub-Token, X-Cub-Profile, CUB_ACCOUNTS only) and keeps nothing. CUB's `bookmarks/dump`: ~320 KB, 0.3 s, rows
   {type, card_id, card_type, time, data: Lampa's card as JSON text}.
   - **6a** ✅ built 2026-10-31: Settings → CUB account (code on screen); worker `GET /mine` → Continue browsing
     (series, plus films being watched: 10 s–90 % on the timeline, which Lampa leaves out), English cards from
     the search index or TMDB (then indexed); the app draws it from the last answer at once and again when a
     fresh one differs (start, back from Lampa, after DDD's answer). `POST /mine/history/<type>/<id>` puts a film
     played here at the front of Lampa's history (Lampa does it when its torrents open), as Lampa's card.
   - **6a+** ✅ 2026-10-31 (user asks): **series play on** as DDD's playlist (DDD's own `video_list`): `/play
     ?series=<original name>` adds the episodes after it in the same torrent (S01E10 / 1x10 in file names, samples
     out), each as the worker's `/stream/<torrent>/<file>?tl&prev&sig` (HMAC with PLAY_TOKEN; the same address
     every time, so DDD's own per-address resume works; TorBox's link fetched when DDD asks, kept 30 min at the
     edge). DDD answers with the address it stopped on: that episode saved, the ones before it watched; and the
     next episode's first ask marks the previous one watched in the worker (TV off, app killed: Continue still
     goes on). Tested on the stick: E09's last 25 s rolled into E10, E09 marked 100 %. `am start --esal` (strings)
     crashes DDD (ArrayStoreException: it expects Uri[]); the app sends Uri[]. **Continue** plays the same release
     for the next episode at once. **Finished series leave** Continue browsing (last aired episode ≥ 90 %, D1
     `shows`, TMDB a day); **marks** on the film page (Finish later → its own row, Not interested, Watched it) in
     D1 `marks` per account+profile: CUB's marks need Premium (error 555), so Lampa doesn't see them yet.
   - **6e** (user ask) ✅ verified 2026-11-01: audio, subtitles and speed **per film/series**. DDD kept
     audio/subtitle per address (Room video_settings), speed per session, and with `audio_track_memory` (off on the
     stick) the audio chosen within a playlist. Now the DDD fork (feat/audio-lang-extra) returns `audio_track`
     (TrackLogic.audioTrackSignature: name|language|codec|channels), `subtitle_track` (label|language|format or
     "off", only when the video has subtitles) and `speed` (only when chosen), and takes them back as extras; the
     app keeps them per card (prefs "tracks", device only) and sends them on the next play. The address's own
     tracks still win; a track picked mid-playlist carries to the next episodes. On the stick 2026-10-31: DDD
     answered the track picked and the app kept it, and took the audio back on an address with no memory; in use
     since, the stick keeps audio and subtitles for 5 titles (a Russian subtitle picked for one). Speed on the TV
     emulator 2026-11-01: 1.25x picked → saved for the film → the next play started at 1.25x.
   - **6f** (user ask) built, stick test pending: **skip intro, recap and credits**. Times from IntroDB (IMDb id)
     and TheIntroDB (TMDB id), community data, often one person's (Foundation S1 E9: intro ends at 84 s / 59 s):
     worker `/segments` merges them (the intro that ends first, the credits that start last) and keeps them in D1
     a week. TheIntroDB without a key allows 5000 asks a day per address and Cloudflare's are shared (429):
     THEINTRODB_API_KEY set 2026-10-31 (free account, 100,000 a day). The app asks alongside `/play` (a second more at
     most) and sends DDD `segments` / `video_list.segments`; the DDD fork shows "Skip Intro" / "Skip Recap" /
     "Next Episode" / "Skip Credits" while each runs, OK skips (also with DDD's start-up panel up); "Skip Intros Automatically" setting
     (off). Coverage 2026-10-31: series good (Foundation, Dark Matter, Breaking Bad), films few (Oppenheimer,
     Interstellar credits). On the stick: the button and OK work, but **community intros are often a guess**
     (Foundation: "0-84 s" in every episode; S1 E9 is a 30 s recap, then titles 31.9-113.9 s). So the home server
     finds them by **sound** (worker/home-server/intro-detect.py, launchd local.lampa-intros every 10 min, ffmpeg + numpy): the
     first 4 minutes of two episodes of the release played, the longest identical stretch = the titles (±0.5 s on
     E9 by frames); worker `/segments` queues a job per release played (D1 intro_jobs), `/play?probe` gives links
     that mark nothing watched, results in D1 `intros` beat the databases. ~1-2 min a new episode (download), the
     episode played and the 5 after it. A finale with its own opening (S1 E10) gets none (0-0 kept, so its plays
     don't queue it again). **Recap**: an intro starting at 5 s-2 min and a "Previously on…" / «Ранее в…» /
     «Раніше в…» in the release's text subtitles (the file's first 60 MB) make 0 → intro a recap: "Skip Recap",
     then "Skip Intro" (E9: 0-31.9 s; ~15 s more on the home server). Credits from IntroDB
     were right (56:30). "Ends at" counts to the credits. Rejected: MKV chapters (Media3 1.9 ignores them; this
     release has none).
   - **6g** (user ask) built 2026-10-31, stick test pending: **new episodes**. `/mine` finds the series in Continue
     browsing whose next episode (after your furthest watched) is the last aired one or a season's first, aired in
     the last 30 days and after you watched the one before; Torrentio is asked for it (RU/UA flags) at most every 3
     hours until it is out (D1 `fresh`; `shows` keeps TMDB's IMDb id, seasons and air dates). Out: first in
     Continue browsing, "New · S3 E5" on the poster. A week missed (two aired since) gets no label: TMDB's series
     answer dates only those two. Lampa's own points often carry no time (1970), so "after you watched" can't be
     told for them: the 30 days keep old ones out. No Telegram (user 2026-11-02): told in the app, Home's Coming up
     tab counts the episodes out with your audio ("Coming up 2", green).
   - **6g+** (user: a second season can come years later): every series in the history counts (66, not the newest
     30: 45 were outside them), but Not interested and Finish later; TMDB asked again on the next air date, a month
     after it ended, every 3 days while it waits for a date (`shows.status`, `next_air`).
   - **6b** built 2026-10-31, stick test pending: **★** beside ⋯ on the film page, in the grade's color
     (Loved/Good/OK/Bad/Didn't watch → `/grades`, D1 `grades` (one row a film; it was one KV value an account, so two devices posting together overwrote each other), Lampa's plugin's format, so Lampa shows it on its next sync);
     `/mine` brings the grades and **Rate what you watched** (the newest 100 history films past 70 % on the
     timeline, a series by any episode, no grade yet: 11 on 2026-10-31); a graded film leaves it.
   - **6c** built 2026-10-31: **For you**, made by the worker's hourly cron (TMDB recommendations of 240+ graded
     films are more than a request's 50 subrequests): each Loved (×2), Good (×1), Bad (×-1) film's TMDB
     recommendations kept a week (D1 `recs`, 25 an hour), ranked per account as grades-patch.js does (higher in a
     list counts more, 200+ votes, TMDB 6.5+, animation only from animated films) into 60 cards (`foryou`); `/mine`
     leaves out what was played, graded or marked. Lampa's **We recommend to see** (from the history) left out: the
     cron can't read CUB.
   - **6d** built 2026-10-31: **My list** (user: one list, not three). Lampa's Bookmarks, Later and Like are three
     lists that work the same (45, 12, 1); Like is the grades now. The row = Bookmarks + Later, newest first; the
     film page's ⋯ adds (CUB Bookmarks, `/mine/book`) or removes (both, `/mine/unbook`). CUB caps free accounts
     ("maximum limit", number unknown).
   - **6h** built 2026-10-31: **New in 4K**: CUB's list of the latest 4K releases (Lampa's "In high quality"; its 4K
     = 4K with Russian audio: 13 of its newest 15 films had one on Torrentio, none of its WEB-DL ones), read daily
     at 04 UTC by the hourly cron; each title's first day kept (D1 `uhd`), so the row is what turned 4K lately;
     100+ votes or IMDb 7+; what you played, graded or marked left out. Rejected: our own Torrentio watch of last
     year's films (CUB does it; Torrentio refuses the worker at times), TMDB digital dates (no 4K or audio),
     JustWatch (streaming), YTS (English, small).
   - **6i** built 2026-10-31: **Voice search** on the remote's voice (Alexa) button, held while speaking, in this
     app only (Alexa keeps it elsewhere). Fire OS gives the button to the app on screen when its activity has the
     meta-data `can_accept_voice_input` (read in FireTVKeyPolicyManager, fosservices.jar; undocumented); the remote
     streams to the input BTLE-In (16 kHz mono) while held, opened by the Bluetooth stack, not by Alexa. Then:
     worker `/voice/hear` (Deepgram Nova-3 on Workers AI: 0.3-0.6 s, Russian right; Whisper turbo 1.3-2.5 s and
     misspelled titles) → Claude Code (Sonnet) on the home server, the user's own plan, one `claude -p` kept started
     (1.5 s warm against 7 s cold; worker/home-server/voice-claude.py) → worker `/voice/find`: each guess on TMDB
     with its confidence (the card's corner), a recommendation's filters on TMDB discover, one sure title (85%+,
     25 ahead) opened at once; a recommendation leaves out what you graded or marked. No MacBook (off, plan limit):
     the worker's free model reads the text (Llama 4 Scout then: titles fine, recommendations poor; Llama 3.3 70B fast
     since 2026-11-28, see 8i). Test of 16 requests (en, ru,
     uk; titles, descriptions, recommendations): Claude Haiku, Sonnet, Opus 12/12 with good picks; free Workers AI
     models 10-12/12 with invented or wrong picks (Saw X for a family evening); GLM 4.7 Flash right but 23 s.
     Rejected: speech to text on the home server (whisper.cpp: small 8.5 s and wrong, turbo 35 s beside the bots),
     audio straight to an LLM (Claude takes none), the Claude API (a paid key for what the plan covers).
6j. ✅ (user ask 2026-11-01) **Posters say what you did**: a started film's time left ("53m left": `/mine`'s
   "left", 5 min in, under 90 %) and your grade (Loved / Good / OK / Bad; "not mine" says nothing) on every poster,
   Home's TMDB rows included (their badges are drawn again with each `/mine`). A graded film is watched: it leaves My
   list, Finish later and Continue browsing (hidden, CUB keeps it); a graded series stays unless "not mine" (say, one graded Good after season 1
   and watched on). For you, New in 4K and Rate what you watched already left graded films out. On
   2026-11-01 no graded film was in your lists (the 9 graded there were series being watched): the rule is for what you
   grade from now on.
6k. ✅ (user ask 2026-11-01) **An actor's page**: OK on a cast photo (the worker's /card now sends TMDB's person id;
   `?v=4`). The worker's `/person/<id>` (one TMDB call, a day at the edge): name, born (age) or the years they lived,
   where, the biography (3 lines on the page), then rows: **Best rated** (TMDB's score weighted by votes, IMDb's
   formula: a 9.5 from 12 votes doesn't top a 7.0 from 4,000), **Films** and **Series** newest first. Rows instead of
   a sort switch: both orders on one page, the remote only goes down. Left out: not out yet (they led Scarlett
   Johansson's films five deep), playing themselves or archive footage, talk/news/reality shows, a series they are in
   once (The Simpsons topped Pierce Brosnan's best), no poster. OK on a film opens it on top (or goes back to it);
   an actor already open below is gone back to. Sized so the first row fits under the header (≈515 of 540 dp).
6l. (user's design 2026-11-02, canvas "Lampa Native 2026") **Glass shapes, effects baked once, nothing moves.**
   Pictures with round corners (posters 10 dp, tiles 12, cast photos a circle): software drawing paints the corners
   the ground's color into the bitmap once when it loads, or over a film's backdrop fills the shape with the picture
   (a bitmap shader, no new memory); the GPU clips to the outline. Focus: a 3 dp halo 3 dp out from the picture,
   drawn by the focused card only, inside the 16 dp gap (cards keep their stride; containers' left padding is a halo
   less so the first card's halo isn't cut). Buttons, Home's tab bar (Home | Search | Settings), the score line and
   the query: flat round fills, white at 8–13 % with a 1 dp edge, white under focus. List rows: nothing at rest, white
   round under focus with dark text (spans follow the focus: `Tint`; source badges are round chips). The film page has
   no poster: its backdrop is dimmed and faded to the ground (left 72 %, bottom 46 %) in one pass when it loads, in
   both drawings. Continue browsing as 195×110 dp tiles: TMDB `w780` backdrops decoded at half size (390×219 px) with
   how far in as a bar (the worker's `/mine` sends `percent` since 2026-11-02). Medium weight
   (`sans-serif-medium`) for titles and buttons only: a focused name changing weight would lay the screen out again
   at every press, so it turns white instead. Search (keys in lower case as typed, "Top results" over the results,
   headings medium) and Settings (each setting's name, what it does, its value on the right, as a source's ⚡ Cached)
   follow the same parts; the sign-in code sits on a glass tile. Left out on purpose: live blur, shadows, scaling or lifting the focused
   card, transitions, a backdrop behind Home or lists.
6m. (the same canvas, its second version 2026-11-02) **Sheets, the grade bar, seasons beside episodes.** ⋯, Settings
   (≡ or Home's tab, now over any screen, Home too) and Audio languages are side sheets: an opaque 392 dp panel on the
   right over the screen, which stays as it is (no level pushed, no backdrop dropped and decoded again on Back). The
   arrows never leave a sheet, and the screen under it takes no focus meanwhile (a source list loading under Settings
   would grab it). Settings groups its rows (Display, Account, Playback) and sets the audio languages too (RU, UA, EN
   and those chosen, no counts); languages show by name (the country's likely language, Android's ICU data). ★ opens
   the grade bar under the film's buttons: pills with each grade's star in its color, what the focused one does under
   them. OK on a Rate what you watched card opens the same bar under the row, without the film's page (no /card, no
   backdrop per film graded), with "Open film"; graded, focus goes on to the next card as the film leaves the row.
   Watch on a series: its seasons on the left, the focused one's episodes on the right (Left from an episode goes to
   its season, Right from a season to its episode to go on with), one level instead of two. Episode titles and
   stills: 6o. Also: the backdrop's left fade is
   dithered (RGB_565 made a hard edge ~40 dp in).
6n. (the same canvas, its third version 2026-11-02) **≡ on a poster, Play picks the source, Coming up, genre
   filters.** ≡ on a Home poster: a side sheet for that title (a film: ▶ Play with what it plays, Sources, Film page;
   a series: ▶ Episodes at its next one; then My list, ★ Your grade, Mark, ⚙ Settings), from /card and the first
   sources page. A film's ▶ Play starts the biggest release TorBox has cached in your audio languages (never a
   disc), read from the page's preloaded sources, with "Plays [4K] [DV] … · RU UA · 50.8 GB · ⚡ Cached" under the
   buttons (many audio tracks: yours and "+N"); none: it opens the list. Settings → Play picks: Best cached / Ask each
   time. The page's line ends with "ends at 17:31" (/card sends a film's runtime). Sources: a header with "Title · N
   found, biggest first" and an Audio: RU UA pill instead of the row. Home's tabs: Home | Search | Coming up |
   Settings. Coming up (the worker's `/mine` "coming"): by day (Today, Tomorrow, a weekday, Later), a new episode out
   with RU/UA audio or only in English so far, the next to air of a series you're caught up on, My list's films not
   out yet. A series tile in Continue browsing: "S3 E5 · up next", or the minutes left of the one being watched
   (`/mine` "next"). Settings: compact rows, what the focused one does at the foot; Profile (CUB's profiles, OK
   switches whose rows Home shows) and TorBox (the plan and torrents, `/torbox`). A genre from Search: pills for
   films/series, decade, country, score, sort, watched hidden or shown, Surprise me (a sideways bar: seven are wider
   than the screen), five posters a line, more pages as focus nears the end (`/discover/{genre}`, a day at the edge).
   Kids opens on series (TMDB has no films in it). Left for later: the board's Kids profile (it needs a CUB profile
   and content rules: skipped, user 2026-11-02), the board's Search keyboard (' and - instead of digits and Clear:
   titles have digits).
6o. (user 2026-11-02) **The canvas's leftovers.** Episodes: the board's details rows, a 150×84 still, "8 · Better
   Call Saul", "47m · Watching · 19 min left" and a line of its overview (the worker's `/season/{id}/{n}`, TMDB's,
   a day at the edge; "Episode 8" rows until it answers); the stills load and drop with the picture window like a
   page's. Coming up: a season starting in four weeks of any series in your history or My list, wherever you are
   in it ("Season 3 starts · you're on S1 E4"; its weekly episodes still only once you're caught up), each row with
   its episode for the app; an out one's "Out" turns "⚡ Cached" when TorBox has it in your audio languages (the
   first sources page, as ▶ Play's). Home's tab: "Coming up 2" in green, the episodes out (no Telegram, user
   2026-11-02). Back on a sheet opened from another (Profile, Audio languages, CUB account from Settings; Mark,
   ★, Settings from ≡) opens that one again, on the row it came from. A watching episode's still has the Continue
   tiles' bar along its bottom (again when DDD's point moves it); stills keep round corners on the white focused
   row (software drawing painted them the ground's color: dark squares, fixed 2026-11-02).
6p. (user 2026-11-02) **Tabs.** Search, Coming up and Settings were screens over Home (Settings a side sheet half over
   the tab bar): now each has Home's tab bar on top, itself lit; OK on another tab switches to it (that page in
   place of this one), Back from any goes Home onto its tab. Settings is a page: its rows on the left, what the
   focused one does on the right (kept at the screen's top when the rows scroll: a translation by the scroll, 2026-11-29); a sub-sheet's change shows when it closes. ≡ still opens Settings as a side
   sheet over a film (not over its own tab). Search's keys 46 dp high (from 52) to fit the bar. An episode not out
   yet says when it airs ("Episode 4 · Airs Friday, 6 Nov": the worker's /season carries TMDB's air dates, `?v=2`),
   not TMDB's stand-in "4 · Episode 4" with nothing under it.
7. **Launcher.** ✅ 2026-11-02 (user): Lampa Native is the default. lampa-home opens it at boot (once the network is
   up) and on the Home key since 2026-11-01; Lampa, Nuvio and Fire TV settings stay in lampa-home's menu (Back out
   of Lampa Native). lampa-home stays the Home app: 107 lines that can't break, so a broken Lampa Native never
   traps the stick, and Lampa Native in the background stays killable while DDD plays 4K (a Home app's process is
   kept). Reboot test passed 2026-11-01 (with Lampa as the default then).
8. (user 2026-11-02) **Canvas v4: late 2026 and the player** (canvas "Lampa Native 2026", rows "New for late 2026"
   and "Player (DDD) and the way back"). Researched 2026-11-02; each a text sheet or row, so memory stays as is
   (Your 2026's five posters ~1.3 MB in software drawing). In order:
   - **8a. The voice you watch with** (Voices) — high value, medium-high effort. The same series switching dub
     studio between episodes is the real annoyance of Play picks. Release titles do name the studios: RuTracker's
     "MVO (LostFilm FoxCrime) + DVO (Кубик в Кубе)" and Rutor's "| LostFilm Кубик в Кубе Пучков" (Torrentio,
     Breaking Bad S2 E8: 26 releases, all named). The worker parses them into each /streams row; Sources gets Voice
     chips with counts and a voice tag per row; the voice of the release last played is kept per series and Play,
     Continue and the next episode prefer a cached release with it. A multi-voice release also needs DDD to pick
     that studio's track: a fork extra `audio_name` (the track whose label holds the studio), next to `audio_lang`.
   - **8b. How was it?** (After) ✅ 2026-11-02 (329d037) — cheap. Back from DDD with a film finished (`end_by` completion or ≥ 90 %): the
     existing grade bar opens by itself over the film page, Later closes it; "More like this" = TMDB's
     recommendations of that film (the worker already asks them for For you; one more route, a day at the edge).
     Built: the bar opens over the film page when DDD answers with a film at 90 %+ and no grade (a page built later,
     after a restore, opens it then), "How was <film>?" over it, Later after the grades. More like this is a row on
     every film page under the collection, without what was graded or watched: TMDB's recommendations appended to
     /card's own TMDB call (no new route), poster, 50+ votes and out only, at most 14 (`?v=7`).
   - **8c. Story so far** (Recap) ✅ 2026-11-02 (a0c8053) — small as an MVP. On a series last watched 2+ weeks ago, a button with a side
     sheet: the overviews of the last three episodes watched (the worker's /season has them). Then, optionally,
     Claude's summary up to the last watched episode, written once per series and episode on the home server
     (`claude -p`, as voice search) and kept in D1.
     Built: a "Story so far" button on a series page whenever episodes were watched before the one Continue goes on
     with (no 2-week rule: there is no date for it on the stick). The sheet: Claude's "Previously" (Opus via
     voice-claude.py's POST /recap on the home server, ~20 s once, then kept in ~/.lampa-intros/recaps.json, not D1),
     then "Last time": the three episodes' TMDB overviews. Away from home or with Claude down: the overviews only.
     2026-12-28: "Previously" is the worker's GET /recap now, no home server: Workers AI's gpt-oss-120b (free) from
     English Wikipedia's episode summaries (TMDB overviews where none), names checked against them, the English one
     and each translation kept in D1 (recaps.sql) for 30 days; voice-claude.py's /recap is gone. None kept that may
     be wrong: a refusal or a short or cut-off answer is none, nor one with a failed read (MediaWiki {"error"} too) or
     no summary of the last episode; Wikipedia's summary only where its title and season count agree with TMDB's.
   - **8d. Tell me when it's out** (Subs, first half) — medium. A film with no RU/UA release: the button keeps it in
     D1, the hourly cron asks Torrentio for RU/UA releases, and when one is cached it shows in Coming up as Out (the
     tab's green count).
   - **8e. Next episode card** (Player-next) — (a) ✅ 2026-11-02 built, (b) waits for 8a. Built: DDD fork branch up/next-card (on up/skip-main): at credits running to the end with a next item, a card (still from `video_list.thumbnail`, title, "Next episode in 8 s" counting only while playing; OK now, Back watches the credits and leaves the Next Episode button), setting `next_card` (off by default, AGENTS.md; on for the stick); lampa-native sends the season's stills (7ee41d8). Was: mostly there: a season pack goes to DDD as a playlist with each
     episode's credits, and DDD moves on at them. New would be the canvas's card in DDD (the still, "Next episode
     in 8 s", Play now, Credits, Stop here) and, for single-episode releases, lampa-native starting the next
     episode's best cached source with the same voice (8a) when DDD returns at the credits.
     Investigated 2026-11-02 (user: "nice"): (a) the card is DDD's credits button grown up: DDD knows the next item
     and shows a poster per item already (`video_list.thumbnail`, the Up info panel); lampa-native would send the
     episodes' stills (w300, from /season) and names; DDD: still + "S1 E10 · Name" + "Next episode in 8 s", then
     `seekToNextMediaItem`; OK now, Back watches the credits. ~150 lines in DDD (layout, 5 locales), ~10 here.
     (b) a single-episode release: on DDD's answer with the episode ended (or stopped in its credits), the next
     episode's /streams, Best cached, a "Next: S1 E10 in 5 s" bar here, then play. ~100 lines; the same voice needs 8a.
   - **8f. Paused screen and subtitles on rewind** (Player-pause, Player-rewind) ✅ 2026-11-02 built. DDD fork branches up/rewind-subs (setting `rewind_subtitles`: a seek back ≤ 30 s with subtitles off turns on full subtitles in the audio's language until the point rewound from, restoring the exact text selection after; a manual pick wins; never saved for the video) and up/pause-info (setting `pause_info`: after 5 s paused, title, "N min left · ends at HH:MM · audio", the overview from new `overview`/`video_list.overview` extras that lampa-native now sends); both off by default upstream, on for the stick. Was: DDD fork, medium each. Paused a
     few seconds: title, episode, "19 min left · ends at 23:41", overview, cast, the audio track's name (DDD's Up
     info panel has most; lampa-native adds the overview and cast to the intent). Rewind ≤ 30 s: subtitles in the
     audio's language turn on until the point rewound from; only when the release has them.
     Investigated 2026-11-02: subtitles on rewind is the small one: DDD's Left seeks back 15 s
     (`PlayerManager.seekBack`); with subtitles off and a text track in the audio's language, select it, remember the
     point rewound from, and the 200 ms `progressUpdater` turns them off past it (a subtitle chosen meanwhile wins).
     ~50 lines and a setting. The paused screen builds on DDD's dimming on pause (`animateDimming`) and its Up panel
     (title, poster): a card with "S1 E9 · Name", "19 min left · ends at 23:41" (DDD has both times), the audio
     track's label, and the overview from a new `overview` extra (per item in `video_list`). ~120 lines in DDD.
     Order: rewind subtitles, the next-episode card, the paused screen, then (b).
   - **8g. Your 2026** (Year) — medium, seasonal: hours, films, episodes, the longest run, top genre and director
     (TMDB credits, cron-cached), Loved this year; from D1's timeline, CUB's history and grades. A December job.
     ✅ Built 2026-11-28. First a **play log** (D1 `play_log`, plays.sql): Play's ask makes a row (the card, the name,
     the torrent's name on TorBox, the file, where it started), DDD's reports move it on (position, duration, percent)
     and its answer says how it ended (`end_by`); a playlist's next episode gets a row of its own. `GET /plays` reads
     it (why plays stop early: of the 93 films started in 2026 before it, 39 stopped under 40 %, with nothing to say
     which release or why). Your 2026: `GET /mine/year?y=&tz=` counts from the timeline's points (stamped since
     2026-08; Lampa's older ones in the year CUB's history last played their title), the play log (rewatches) and
     CUB's history (the days); genres and directors from TMDB once a title (`title_info`, year.sql: calls of the
     worker's own, 10 titles each, a film's credits being ~50 KB of JSON), not a cron. The tile after History, 25
     November to January; the page: "248 hours · 108 days", lines, then "Loved in 2026" posters (else the most
     watched). Real data on 2026-11-28: 39 films finished (102 started), 212 episodes of 29 series, 5 days in a row at
     most, 13 Loved.
   - **8i. Tonight** (user 2026-11-28, after Netflix's AI Discover test) built: Search's six themes (Something light,
     Scare me, Under 100 minutes, With the kids, Like what I loved, On my services) asked as voice search's
     recommendation, then Something different (the picks shown as "Not: …"). Voice and themes send the worker's
     `/voice/taste` (the newest 40 Loved, 20 Liked, 15 Meh or worse, and the country's Netflix and services rows) to
     Claude (or the worker's model); a recommendation leaves out the graded, marked and watched. Checked 2026-11-28
     with the real grades, Sonnet: "Like what I loved" The Prestige, Coco, Sherlock, Howl's Moving Castle (without:
     Shawshank, Breaking Bad); "On my services" Lupin, The Gentlemen, Black Doves from Bulgaria's Top 10.
     Why plays stop early (30 days to 11-28: 21 of 57 under 20 %, 14 in 2 min, none played again; some were test plays):
     8g's play log answers it from now on. Coming up's "Last 7 days" skipped: an episode out stays under Today until
     watched.
     Voice's free model (home Mac off) is now Llama 3.3 70B fast: Llama 4 Scout took 17-38 s with the taste (past the
     stick's 30 s) and 4-7 s on titles; 70B 3.7-4.9 s and 0.8-1.1 s, the same six titles (measured 2026-11-28). It also
     answers in OpenAI's shape at times (choices), which read as "not understood" before; Server-Timing has both parts.
   - **8j. Where to watch** ✅ 2026-11-28 (4d4dc9f): the film page's line "On Netflix · Disney+" under the info line,
     from TMDB's watch/providers (JustWatch's data) for Settings → Country, appended to /card's own TMDB call only
     with `?country=`; an ad tier, a plan or a channel counts as its service, 4 at most. JustWatch credited in About.
   - **8k. For you says why** ✅ 2026-11-28 (6bf9bf5): the hourly run keeps, per pick, the graded film that gave it
     the most weight (`foryou.why`) and that film's English name from TMDB (`recs.name`, asked in the same call as
     its recommendations, 15 old seeds a run backfilled); /mine sends `because`, and the row's title reads "For you ·
     because you loved Up" while such a card is focused. Something different: its key two cards wide, keys one line.
   - **8l. New Year and Christmas films** (board NewYear) built 2026-11-29: Search's first theme, 1 December to 14 January
     (`Search.holiday`), asked as the others. Not on the stick yet.
   - **8m. Did you know, The ending, explained, the parents' note** ✅ built 2026-11-29 (boards DidYouKnow, Ending).
     `film_notes.py` beside voice-claude.py (POST /note, signed): Wikidata P345 → enwiki → the extract; Claude (Sonnet)
     gets the lead and the kind's sections (30,000 characters at most; the ending: the plot, themes and the paragraphs
     about it anywhere; the facts and the parents' note without any paragraph or sub-section about the ending, the
     parents' note without the plot's last paragraph either), answers JSON with the sentence each claim rests on, and a claim whose sentence isn't in what it
     read is dropped. D1 `notes` (notes.sql, per title, kind and language), `GET/POST /notes/<type>/<id>/<kind>?lang=`
     (stick's token); "nothing in the article" is kept a month. The app asks the worker, then on a 404 the home server.
     In ⋯ (so signed in to CUB), only with a home server in the build: the facts for any title; the ending for a film
     watched to the end, marked Watched it or graded ("not mine" and given up on aren't). The parents' line: TMDB's genre
     Family or Kids, the US rating (else Britain's) from release_dates / content_ratings appended to /card's own call;
     the note only when the worker has it. A page without one asks the home server to write it and doesn't wait (202,
     one at a time, not again for 6 hours). Tried 2026-11-29 (Sonnet, 7–26 s, once 58 s): Home Alone, Inception, The
     Irony of Fate (Russian), Coco, Alien, an IMDb id with no article. Not on the stick yet.
   - **8n. Ask about this moment** (user 2026-11-28, board AskPaused; built, not yet run on the stick): the DDD fork's `ask_intent` (branch
     ask-and-limit) puts a row on its paused screen (Down, then OK; the mic button too, so DDD no longer gives it to
     Alexa: the app starts the fork's `.ui.PlayerAskActivity`, the one activity with Fire TV's can_accept_voice_input,
     and plain DDD when an older fork hasn't it) and starts AskActivity with the moment filled in: a panel-sized translucent window in the same task, software
     drawn, so DDD gets only onPause (its onStop would stop the film). The PendingIntent has to be mutable to be filled
     in: it names our unexported activity, its own extras win, and the address told must be the one playing. One process
     (rule 7): endBehindPlayer waits while the panel is open, and a process started for the panel alone ends 1 s after it.
     A film's TorBox ids come with /play?ask=1 (DDD plays TorBox's link itself; an episode's are in its address); ask.py
     signs its own /stream address of them, so nothing that opens the file crosses the plain http at home. The home server's ask.py: subtitle
     lines read one by one where Matroska's index says (measured on a 3 GB 40 Mbit/s 4K file: 80 lines, 0.4 MB, 82
     requests; reading 3 minutes of it is 0.9 GB), the frame by ffmpeg through a loopback relay with a byte budget
     (the exact one 35-54 MB, 1.1-1.9 s on an M-series Mac; the keyframe alone 11-13 MB, 0.2 s, when the exact isn't
     there 1.5 s before the end), both 5 s at most; Claude (Sonnet, started meanwhile) then 1.8-2.3 s. PGS and MP4 have no lines to
     read: OpenSubtitles with a key, else the frame and the film's known story. DDD's `stop_after_ms` (playing time
     left, `end_by` "limit") came with it; Kids mode sends it.
   - **8h. Translated subtitles** (Subs, second half) — high effort: English subtitles from OpenSubtitles (matched by
     the release's hash; an API key, ~20 downloads a day), translated by Claude on the home server (~1 min) and
     handed to DDD as an external track. Timing has to match the release, so a hash match only.
   - **Skipped: Clear dialogue and Night mode** (Player-sound): DDD's mixer has both already (Boost center, Night
     mode presets), but only for sound it decodes; here DD/DD+ go to the soundbar untouched ("Passthrough: Dolby
     only"), so they'd do nothing. The soundbar's own modes do this.
9. (user 2026-11-02) **Canvas row "Chosen": History, follow a person, what's new** (boards History, Follow, Bell;
   Ratings and Speed not looked at yet). Researched 2026-11-02 in the worker, D1 and Lampa's source (yumata/lampa-source
   3c658ff). In order:
   - **9a. History** — medium, nothing new to collect. A page, newest first by day ("Today 21:40"): what was played
     here and in Lampa, a series' episodes of a day on one row ("S1 E6 and E7 · Watched", "S2 E8 · 19 min left"),
     the grade, "in Lampa" when Lampa played it. Data: D1 `timeline` has 433 points, 67 dated (`updated`, since
     2026-08; Lampa's older ones are 1970); lampa-native's carry the card, season and episode, Lampa's only the hash,
     but 51 of Lampa's 58 dated ones match by TMDB data alone (27 episodes from `shows`' seasons and original names,
     24 films by title), the rest by CUB history cards' original titles. Older plays: CUB history's own `time` (CUB
     sets it, Lampa sends none). A worker `GET /mine/history` (one dump, one timeline query; episode names from
     `/season` for the first rows only, else "S2 E8"). ≡ on a row: Remove (CUB `bookmarks/remove` of the history
     bookmark: Lampa loses it too) or Mark unwatched (its points to 0 with `updated` now, which Lampa syncs). Writes
     to CUB, so tested on one entry the user picks. Where: the last tile of Continue browsing, "History".
     ✅ Built 2026-11-02 (user: "let's start with history"). CUB's history `time` is ms, when it last went to the front
     (Lampa's updated_at), checked on the real dump. Worker `GET /mine/history?tz=` (100 rows, ~16 KB, 2.2 s the
     first time while it fetched English names), `POST /mine/unwatch`, `POST /mine/unhistory/<type>/<id>`. A day CUB
     says it was played with no point saved gets a row with nothing known (DDD's answer lost?). Text
     rows like Coming up's, no posters. On the emulator: tile, page, groups, ≡ sheet, Back to the tile. Mark unwatched
     and Remove not yet run on real data (wait for the user's pick).
   - **9b. Follow a person** — medium. Lampa's own Subscribe on a person (`/api/person/subscribe`) is CUB Premium
     (Lampa shows the Premium dialog; ours is free: marks failed with 555), so ours: D1 `follows` (who, person id,
     name, photo, credit ids known, t). The person page gets "Follow" / "✓ Following" and a **Coming** row before
     Best rated (credits with a date after today, which the page leaves out now). Directors: the film page names them
     in text only and /person reads cast credits, so the director goes first in the photos row and /person reads
     crew credits (job Director) when TMDB's `known_for_department` is Directing. The hourly cron asks TMDB
     `person/<id>/combined_credits` for ~10 follows a run (each a day apart): a film that gets a date (a lead role,
     cast `order` ≤ 3, or directed) becomes news ("New film: Dune: Part Three · December") and goes to Coming up
     as My list's films do. No date, no news (actors' lists are full of undated projects).
     ✅ Built 2026-11-02. D1 `follows` (follows.sql); `POST /mine/follow|unfollow/<id>` asks TMDB at once, the hourly
     cron again a day later (10 a run); `/mine` sends `follows` and their dated films into Coming up ("Ryan Coogler's
     new film", "With Zendaya"; past four weeks: Later). Film pages: the director first in the photos row (`/card`
     `?v=8`); /person reads directing credits for directors ("Director · Born…"), a Coming row first (`?v=2`). Follow
     sits beside the name (the page keeps its height). On the emulator: Black Panther → Ryan Coogler → Follow →
     Coming up "Black Panther 3" (Later, 2028) → Unfollow.
   - **9c. What's new behind a bell** — small once 9b exists. Lampa's bell does the same: notices with a time, the
     time last looked kept, the count = newer ones (interaction/notice/lampa.js). `/mine` adds `news`: episodes out in
     your audio (6g's D1 `fresh.out` is that time already), 9b's announcements, later 8d's films. The app keeps the
     time last looked (prefs), a "New 3" pill right of the tab bar, a side sheet (seen ones dim under a line), OK
     opens the film or series. Nothing in the background (`/mine`). Overlaps Coming up's green count until 9b: build
     after it.
     ✅ Built 2026-11-02. `/mine`'s `news` ([t, card, head, line], 30 days, 20 at most): episodes out in your audio
     (`fresh.out`) and D1 `news` (news.sql), which the follows cron fills when a person you follow gets a film dated
     that wasn't before (`follows.known`); following adds none. The tab bar's right end: "New  3" (gone with no news),
     Left/Right reach it from the tabs; the sheet: new ones over a line, seen ones dimmed; prefs `bell_seen`. On the
     emulator with a test row in D1 (deleted after): pill, sheet, count gone after looking. Nothing out yet on
     2026-11-02, so the stick shows no pill.
   - **9d. Episode ratings** (board Ratings) built 2026-11-29, not on the stick yet: a series' ⋯ → Episode ratings. IMDb's
     datasets read weekly on a Mac at home (`imdb-ratings.py`) into D1 `ratings`, a row a series (1,000 votes: 12,406
     series, 2.1 MB, at most that many D1 writes a week), one read a page. The app lays them on its own seasons
     (TMDB's); a series IMDb numbers another way (over a tenth without a place), or without a row, gets TMDB's scores,
     /season by /season for the rows on the screen. One View (`RatingsView`) draws only the cells shown: 1,180 episodes
     (One Piece) cost what 10 do. Colours (2026-11-29): the board's 9.5/9.0/8.0 when a quarter of the rated episodes
     reach 8.0; else the series' own quarters (`Ratings.steps`: Foundation on TMDB, 5.2 to 7.6, was all gray), the
     legend then "This series: 6.6+ 6.4+ 6.2+ lower". Under 4 rated or all equal: the board's.

10. **Open source** (2026-11-07): README, MIT license, CI. The worker moved here (`worker/`, from lampa-torbox-en's
    `proxy/`; `setup.sh` makes its KV, D1 and tables); its streams addon is a secret (`STREAM_ADDON`), and the app
    asks it itself through `/addon` when it refuses the worker. A TV is set up without root (`tools/connect.sh`: the
    worker's address and play token through `adb shell am start`, taken together only while neither is set; the app
    logs `setup: connected to …` or `setup: kept …`, which connect.sh prints). Every request to the worker carries the
    token; `/streams` now needs it too, and the plugin's `?url=` pass-through is off unless `PASS_THROUGH=1`. The home server
    (Claude for voice search and a film's notes) is the build's `HOME_SERVER` (`app/local.env`), plain http to it only,
    and signs each request (X-Home-Time in ms, X-Home-Sig = HMAC(play token, "home\n" + time + "\n" + body), once within 60 s) instead of sending the token. Progress acts only on the address playing. Icon, banner,
    Settings → Worker and About (TMDB's logo and notice). Audio languages default to all.

11. **Extensions: a Learn button** ✅ 2026-11-10 (on main; checked on the stick: The Dark Knight shows "Learned 94%"). Worker: `/ext/<name>/<path>` over a service
    binding `EXT_<NAME>` (stick only; the secret `EXT_<NAME>_TOKEN` goes along as `X-Ext-Token`; 16 KB body, an
    extension's 401/403 becomes 502 so the stick keeps its token), and `/mine` asks `EXT_LEARN` for `learned`
    (`{"movie_603": 93}`, 1.5 s at most; no `learned` key when it is missing or down, and the app asks the extension only when the key is there). App: a film's page asks
    `/ext/learn/status?imdb=` once when it opens and shows **Learn** only when it answers; OK queues it (or looks
    again while it waits): "Learn · queued / building / ready", "Learned 93%" once /mine has a percent. Nothing polls.
    Estimate (2026-11-10): the status may carry `estimate: {band, to_next}`: how comfortably you'd watch the film, by
    the share of its words you know (Hard < 90%, Weak 90-95, Good 95-98, Comfortable 98+; words only, from its English
    subtitle or pack) and the words to the next band. A page opening asks `POST /ext/learn/estimate` instead of the
    status (one request; it answers like the status and queues the estimate once; an extension without the route gets
    the plain status); OK looks again. The label reads "Good · 175 words to Comfortable" (or "Comfortable"); beside a
    queued/building/ready status it is short ("Learn · building · Good · 175"): the button shares a row with Play,
    Sources and Trailer. No percent is shown; /mine's `learned` only tells that the extension is there.
    The button is hidden since 2026-11-29 (user): `FilmPage.LEARN_BUTTON`; the estimate's line stays.

12. **Update from Settings** (canvas board Update, 2026-11-29): the Settings tab's first row "0.2.1 is out" when GitHub's
    latest release (asked when the tab opens, at most every 4 hours, the answer kept in the settings file, cut to ~400
    bytes; a failure is silent) is newer than this build (`Update`: "v0.2.0-5-g…" is not older than v0.2.0). Beside it
    the notes' "## New" bullets, the size and, in orange, that the worker needs `./setup.sh` first when the notes say so.
    **Whose releases: the build's `UPDATE_REPO`** (a manifest meta-data, as `HOME_SERVER`), which release.yml sets to
    its own repository. A build made by hand has none: no request, no row, a line under About. No release certificate
    is pinned in the app: a pin would be wrong in every fork, and the check that counts is the one
    Android makes, **the download's certificate against this build's own**, made before the install (plain words when
    it differs: a release APK signed again). OK: download to cacheDir (each redirect https on GitHub's hosts, no token),
    size and SHA-256 against the release's digest, the archive's package, certificate and a higher versionCode, then a
    `PackageInstaller` session (earlier unanswered ones abandoned); Android's question and its failures come through
    the not exported `Updater.Status`. The file is deleted at once, and when Settings opens if the process ended in
    between. Not committed when the app is no longer on the screen. Without the install permission OK opens
    `ACTION_MANAGE_UNKNOWN_APP_SOURCES` with a Toast naming Fire TV's path (Fire OS 8.1.8.2 leaves some apps off that
    list). Checked in AOSP 11: `getPackageArchiveInfo` reads the certificate with `GET_SIGNING_CERTIFICATES`; another
    signature ends in `STATUS_FAILURE_CONFLICT`. Not run on a TV or an emulator yet (the user was watching).

13. **Kids mode** (boards KidsEm, KidsTime) built 2026-11-29, not yet on a stick. A mode of the whole app, chosen when the process
    starts (`Main.kids`): entering and leaving commit the prefs and restart the app, so neither mode's rows or pages are in the
    other's memory. In it `account()` is null (no CUB rows, marks, grades, history), the tabs are Home and Search, ≡ opens the
    Grown-up sheet, the voice button does nothing (its understanding and recommendations can't be held to the rules),
    `FilmPage.showFilm` asks the worker's /kids/check for every title and draws `Kids.page` (no cast, collection, More like
    this, trailer), `showSources` plays the best cached release in the audio order instead of listing, and `Playback.play`
    refuses a title not checked or a day with no time left. A restored state of the other mode is dropped. What it plays:
    `/play?kids` (no resume point, log row or Lampa keys), points, tracks, last source and Continue in prefs of its own.
    Time: between two reports of DDD's, how far the position moved, at most the time since boot that passed; the latest day
    seen counts, so a clock moved back gives nothing (moved forward it does start a day). PIN: PBKDF2 with a salt, constant-time
    compare, a wait from the 5th wrong one (time since boot, kept through restarts). Worker: `kids_titles` (kids.sql), one
    discover page and 6 titles an hour in calls of its own, 4 pages and 24 titles (6 at once) while the table is new or a
    row's worth was never asked (`refreshKids`: up to ~460 titles, a few hours to a useful Home and ~a day to all from empty;
    35 subrequests at most, 27 of the cron's 32 Worker invocations; again every two weeks); rated by every US certification a title has, dubs as `/streams` would list them (zamunda.life cached or
    seeded; the addon's 🇷🇺 seeded). "PG or 12" on the board is the US rating up to PG only: TMDB's other countries aren't asked.

14. **Suggestions** (research-2026-12-28 part 2, "Recommended order" 1–4; built 2026-12-28, not on the stick or deployed yet).
    Each claim checked first against the code and D1:
    - **14a. The kids' taste apart.** Checked: For you seeded from every grade (no kids' split in `refreshForYou`); 98 graded
      titles are in `kids_titles` (Pixar, Ghibli, Kung Fu Panda…), Zathura isn't (PG family, not in the lists' pages);
      grades' cards carry no genres (51 of 465), so the rule needs TMDB. Rule (`kidsTitle`): Animation, Family or Kids and
      every US rating G/PG/TV-Y..TV-PG (`kidsRated`, now shared with Kids mode's own check), asked in the seed's existing
      TMDB call (release_dates/content_ratings appended: no new subrequest), kept in `recs.kids` (old rows asked again at
      NAMELESS a run, ~1.5 days), or in `kids_titles` with ok = 1. On the real grades (/card): Zathura, Puss in Boots, Kung
      Fu Panda, Alvin, DuckTales, Stuart Little, Spy Kids, Benedict Society are kids'; Knives Out, Inception, Harry Potter,
      Back to the Future, Guardians aren't (Spider-Verse and Howl's Moving Castle are, PG animation, as Kids mode lists
      them). Kids' grades (best of the household's accounts) and kids' titles the play log shows played to 70 % seed
      foryou "kids" (the household's: Kids mode has no account; [id, type] only), which /kids/home shows first as
      "For you" (4+), held to Kids' rules (rated for kids, a dub in the languages asked), not repeated in the rows below.
    - **14b. Curated rows.** The hourly cron's own call `GET /curate/refresh` (its own 50 subrequests; 28 of the 32
      invocations with Kids' 24) per account: a pool of ≤150 (For you's 60, New in 4K's newest 40, up to 50 less-known
      recommendations of the Loved/Liked: 200–5,000 votes, TMDB 7+, out on digital), never graded, marked, played to 90 %
      or given up on, nor a kids' title; once a night (02 UTC, or while none were made) the LLM gets the taste (newest
      Loved/Liked/Disliked, grown-ups' only) and the pool's ids and answers 3 rows with a reason each; `curatedRows`
      keeps only pool ids, each once, ≤2 per franchise (the title's first two words before a colon or number: no TMDB
      collections, which would cost a call each), ≥30 % under 5k votes (the last well-known picks give way to unused gems),
      12 a row, 4+. LLM: Anthropic's Messages API (`CLAUDE_MODEL` claude-haiku-5-5, low effort) when the secret
      `ANTHROPIC_API_KEY` exists (not set yet), else or on its failure Workers AI's Llama 3.3 70B (voice's). D1 `curated`
      (foryou.sql). /mine: the curator's rows right after Continue browsing, titled by their reason; For you, New in 4K and
      the rest without their cards (each card once on Home). **Tonight**: checked: the fallback model gets the taste and
      answers titles free-form (graded ones came back); now a theme without the home server's answer is sent with its
      label (`Voice.findBody` "theme") and the CUB sign-in, and the worker (`themeFromPool`) has the model choose from the
      account's pool minus graded, marked and "Not:" titles ("With the kids": the kids' For you, then Kids mode's popular
      titles with a dub); On my services and spoken requests stay as they were; the home server's path is unchanged.
    - **14c. For you fixes.** Checked: Dune: Part Three (18 Dec, cinemas) and Practical Magic 2 were in For you; nothing
      read the play log. Out on digital (`digitalState`): a series once aired; a film over 120 days after its release
      (studios' digital windows are 17–90 days), a newer one only when TMDB's release_dates have type 4/5/6 (D1 `digital`,
      ≤6 asks a run inside For you's 25, again every 3 days); no date or later: not. Given up on (`playLessons`): stopped
      under 40 % in 2 sittings (plays 6 h apart: The Gentlemen's 6 releases one evening is one sitting), never further:
      a Bad seed (−1) and never picked (on the real log only Wildwood so far; played titles already left For you through
      CUB's history, so the gain is the negative signal). Per genre: TMDB's first genre at most a third of the picks so far
      (2 while short), the rest wait at the end (`spread`; grown-ups' only: the kids' are mostly animation).
    - **14d. Watch again, Because you loved X.** In the same curator run: Watch again = Loved grown-up films (not kids')
      with no timeline point and no play for a year (/mine also drops one CUB's history played this year), a different 12 a
      day; Because you loved X = the three newest Loved grown-up films' kept TMDB recommendations (For you's bar, out on
      digital), 12 a row, under New in 4K; Watch again last. **Watch again hidden 2026-12-28** (user): the row and its
      code removed; /mine drops an older night's row until the 02 UTC rebuild. In its place 2 Because you loved rows (the two
      newest Loved; user: "recently watched first" is that row) and For you 30 cards on Home (was 20).
    - **Memory**: up to 3 + 3 + 1 rows more on Home, 12 cards each (84 cards at most, cut by the each-card-once rule).
      Posters load only near the screen (rule 2), so a row costs its card views (~a few KB each), not bitmaps; not
      measured on the stick yet (`tools/measure.sh` when the TV is free).
    - Tests: worker/native.test.js (the split, drops, digital, genre cap, kids Home row, curator rows and checks, Anthropic
      and its fallback, Tonight's pool), app VoiceTest (the theme in /voice/find's body). Deploy needs `./setup.sh` (the
      ALTER for `recs.kids`, tables `digital` and `curated`).
    - **Review 1** (tools/review.sh, 2026-12-28): Home's rows are kept, checked (4+) and claimed in one pass, so a row
      never shrinks under 4 after the check, and the cron gives a film shared by two "Because you loved" lists to the first;
      a play with no report (percent null: a failed start, a lost report) is no stop; a curated row named as one of Home's
      own, as "Because you loved …" or twice is refused (the prompt's example title that matched those rows is gone, and
      a refused row lets the next one in); a theme's models have 8 s each (Anthropic aborted, Workers AI given up) and
      one past 14 s answers "not understood" instead of a second model call, inside the stick's 30 s; the curator's
      models 25/30 s. Efficiency: the release dates are asked only for films For you would take (200+ votes, 6.5+), each
      list is parsed once a run, the dates are compared as strings made once a run, the pool's keys are a Set; shared
      `readsRun` (Workers AI) and `kidsKeys`. Rows: kept at 3 + 3 + 1 of 12 (84 cards at most, fewer after each card
      once): a card is a few views, posters load near the screen only; to measure with `tools/measure.sh`.
    - **Review 2** (2026-12-28): Home's extra rows cut to 2 curated + 1 "Because you loved" + Watch again (48 cards at
      most, was 84: Posters' near-screen walk and showMine's rebuild grow with Home's 160 cards; still to measure). Watch
      again is by id with the start moved on 12 a day (Lampa's hash of day + id is linear, so it kept ids in order and
      showed the same ones); sittings are told apart by reported plays only (a failed start no longer hides the 5 % stop
      after it); "Because you loved" comes from the newest Loved with 4 usable films and one with fewer takes none; a
      theme needs 4 picks from the pool (else free-form, whose discover adds), the holiday theme is free-form, and the
      free-form reading after a theme's pool gets only what is left of 26 s (CUB's mirrors and both models included);
      a refused curated title takes no franchise count; New in 4K parses its 20 only; Anthropic's call uses `within`.
    - **Review 3** (passed, notes fixed 2026-12-28): given up on also needs the last sitting to get no further than the
      one before (15 % then 35 % is a film watched in short sittings); a theme's D1 failure (or no `curated` table) is the
      free-form way, not a 500; the pool's models end by what is left of the theme's 26 s (`askModel`'s `until`); the
      curator reads only the grade fields it needs from D1 (`gradeFields`), not 465 whole cards an hour; a curated row
      takes its picks only once it reaches 4; `inBecause` gone (one row); `extra` split once.
    - **Merged review** (with step 15, 2026-12-28): the curator's whole rebuild (pool, Because you loved, Watch again,
      the model) runs once a night, or each hour until an account's rows are made (other hours repeated the same answer
      on the 10 ms of CPU); Watch again leaves out Not interested and Finish later only (Watched it is its point), in the
      cron and /mine; a series' playlist (`episodesFrom`) ends before the first disc file (.m2ts/.mts/.vob/.iso), and
      skips samples with `isSample`.
15. **Plays that fail, after the research of 2026-12-28** (docs of the research repo, items 1, 4, 7, 8), built 2026-12-28, not
    yet on a stick; needs `worker/setup.sh` (play_log's new columns, the `discs` table) and the DDD fork's play-error build.
    - **The play log says how a play ended and what it played.** DDD's answer had only completion/limit/user, even after
      its own error, and with no duration `Playing.saved()` returned null and nothing was posted: a failed start looked
      like a quick Back ("0/0m null", The Duchess 12-23). The fork now answers `end_by` "error" with `error_code` and
      `error_name` (`player.playerError` at close). The app posts every answer: with no point to save, a log-only entry
      (`{hash, log: true, end…}`: no resume point, a 0 would win as the newest), and with each answer the audio track DDD
      played, the `audio_lang` asked (kept in the "playing" file), the subtitles, the speed. Worker: play_log's `audio`,
      `lang`, `sub`, `speed`, `error` (setup.sh's ALTERs), in `GET /plays`; a playlist's next episode ends the play before
      it with `end_by` "next", so null means no answer came. Review 1: one UPDATE for points and log-only answers
      (COALESCE over the point's columns), so a later episode that fails to start gets its row too, and a report moves a
      row only while it is its card's newest play (yesterday's E2 isn't today's).
    - **Files the stick won't play.** A file name ending .m2ts/.mts (Blu-ray's BDAV, which Media3 doesn't read: DDD's own
      comment), .vob or .iso is a Disc; not .ts (plain MPEG-TS plays). The Duchess's "BDRemux 1080p" has no file name in
      Torrentio's answer (checked 12-28), so the name can't tell: `/play` sees TorBox's `00001.m2ts`, answers 422 "a disc's
      stream: pick another" at once (four tries before) and keeps the hash (`discs`, audio.sql): its rows are a Disc from
      then on (only when nothing else in the torrent plays: a pack's .mkv titles keep their rows, Review 2), and the page's ▶ Play
      drops that pick (`Playback.discs`, `Sources.refused`). Review 3: refusals are kept by torrent and file
      (`Sources.refusal`), and the automatic picks pass them over (`Sources.best`, `Kids.find`, the ≡ sheet), so a refused
      .m2ts title in a pack the worker keeps isn't picked on every press; a sample.mkv beside a disc's .m2ts doesn't
      count as something that plays. A log-only answer doesn't read /mine again (no point changed). Review 4: a sample is
      one by its whole path (a Sample/ folder; `isSample`, shared with linkIn); a torrent with no video Play knows but a
      disc's files (a DVD's .vob, an .iso) gets the same 422 and `discs` row, not "No video in it.", and no link is asked
      for a disc; Continue's autoplay and Coming up's "Cached" pass refusals over; Kids' Play drops a second OK before its
      search. A release naming a
      stereo layout gets a "3D" badge, last and never picked (`Sources.plays`, the worker's `unplayable` for Kids):
      HSBS, HOU, Half-SBS, halfOU, BD3D, стереопара, 3D-Video alone; the ambiguous SBS, OU, side by side, over under only
      with a 3D/3Д within 40 characters (Review 1: "Side by Side" 2012, Korea's SBS, "TOUT OU RIEN"). "3D" alone doesn't
      count ("Step Up 3D", "Кот Гром … в 3Д"'s 2D release). The House of Magic's two 3D releases (OverUnder, halfOU) are 3D.
    - **Resume near the end.** Shang-Chi 12-27: Back at 7310 of 7941 s (92 %), then Play started it over (≥ 90 % is Watched,
      as Lampa) and it was scrubbed to the end. A film played to 90 % or more within two days, with a minute or more left
      after its point (`Timeline.nearEnd`; the point's `updated` is now kept), shows Continue as "Resume at 2:01:50" (its
      last source, from that point; `&from=` keeps the play log's start right) and Watch beside it as "Start over".
      A film DDD played to its very end has nothing after its point and isn't offered. Kids mode too (Review 2: a child
      after the credits): its points keep `updated` ("600 5400 11 <ms>"), and Resume starts there (`Kids.startMs`).
    - **A second OK right after DDD starts is dropped** (`Timeline.secondPress`, 2 s). The Grinch 12-26: two Play rows
      1.7 s apart, DDD's reports all on the second: `m.asking` ends with the link, and until DDD's window covers ours a
      second press asks for another link (and a second row, which took the first one's reports). Loki S1E1 12-25 was not
      one (5.7 s after an answer).
    - Not done: stall reporting (item 5) needs counting in DDD's buffering, not a small change.

16. **After the research of 2026-12-28 part 3** (docs/research-2026-12-28-part3.md), built 2026-12-28:
    - **Mic helper** (item 1): Fire OS's fosservices AudioRecordPermissionEnforcer revokes RECORD_AUDIO from every
      sideloaded app at each sync and Android kills it (exit-info: daily at one time of day, twice on
      screen). RECORD_AUDIO moved to `app/mic` (`local.lampanative.mic`, a service behind a signature permission that
      writes the audio into a pipe); `tools/install.sh` installs both, grant-mic.sh re-grants the helper.
    - **Home server asked once** (item 3): `Main.homeLooksUp` in the background ("up" kept 3 min, "down" 30 s,
      `Voice.homeOld`), asked again when old at the start, back from DDD, a film page, the ≡ sheet and a voice or theme
      press (`askHome` waits for a check under way); down: no "Previously", DDD's normal player, voice and notes fail at once
      while it is fresh, and after 1 s connecting once older (5 s while up or not asked); `askHome`'s own connection is
      the answer otherwise. The mic helper is bound at the first voice press, not on every screen.
    - **Where a play came from** (item 4): `&via=` (home:<row>, search, voice, history, film:more, …) and `&opened=`
      (app start → first play) → play_log.via / opened.
    - **Health** (items 5, 8): health.sql, each scheduled job, /play, TorBox and addon failures; in GET /plays. Home's
      orange line when TorBox's plan ends in ≤ 7 days. A test fails above 30 of the hourly run's 32 subrequests.
    - **Kids picks** (item 7): never a bootleg (the worker's "Bootleg" badge: TELECINE/CAM/TS/screener in the torrent's
      or the file's name; ▶ Play and autoplay skip it too); one page read, with the worker's best of the rest (`&heard`, `&prefer`, `&not`: none /play refused this run); the rest (from=6) read once only after a refusal; a release with the kids' language track, else one whose
      tracks aren't known, before one known to have none in it. No 1080p-over-4K rule (no evidence remuxes fail).
    - Not built: item 6 (next season, same team): the log's two season changes wouldn't have been fixed by it.
    - DDD (branch sleep-timer): screen kept on only while playing; Sleep timer (End of episode, 30/60/90 min);
      `stop_after_item`; Down on the next-episode card = Stop here.

17. **Next in the collection, spoiler-safe episodes** (research 2026-12-28 part 4, user yes), built 2026-12-28: after a
    finished film's grade (or Later) a bar "Next: <title> ▶" opens the collection's next part released and not watched
    (worker /card `next`: ids by full release date, up to today); Episodes hides the still, title and overview of episodes
    after the next unwatched one ("Episode N · Not watched yet"), never while the marks are unknown.

## Needs from you

- A TMDB key (free account at themoviedb.org): copy the "API Read Access Token" (the "API Key" also works),
  run `worker/set-tmdb-key.sh` → worker secret `TMDB_API_KEY`, never on disk or in the APK.
- ~~CUB login in the app~~: done in 6a (Settings → CUB account, a code confirmed on the phone).

## Measurement log

In [docs/measurements.md](docs/measurements.md): every measurement, newest last. Add the numbers there.
