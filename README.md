# Lampa Native

An unofficial native Android TV app in the spirit of [Lampa](https://github.com/yumata/lampa): browse films and
series from TMDB, pick a release, and play it from your TorBox account in
[DDD player](https://github.com/usmanec/dddplayer). Built for a Fire TV Stick 4K (Android 11, 1.7 GB RAM), so it
uses as little memory and CPU as it can: plain Java views, no libraries, no Gradle.

<p>
  <img src="docs/home.jpg" width="49%" alt="Home: TMDB rows with scores">
  <img src="docs/film.jpg" width="49%" alt="A film's page over its backdrop">
</p>

Measured on the stick (the same 39 remote presses; details in [docs/measurements.md](docs/measurements.md)):

| | Lampa (web app) | Lampa Native |
|---|---|---|
| Memory on Home | 386–417 MB | 25–32 MB (software drawing), 55–76 MB (GPU) |
| CPU while scrolling | 6–14 % | 3–11 % |
| CPU idle on a screen | 3–8 % | 0 % |

## What it does

- Home: Continue browsing, My list, For you (with the graded film each pick comes from: "because you loved Up"), New in 4K, Netflix's own Top 10 series and films of your country
  (Settings → Country, from Netflix's weekly lists), what is popular there on Disney+, HBO Max, Prime Video, Apple TV
  and SkyShowtime (JustWatch's streaming charts, through its site's unofficial API), the best-reviewed (Best of the year, Best new at home, Best new series:
  TMDB's picks ranked by the film page's verdict, critics' scores required; with MDBList) and TMDB's rows; a tab bar with Search, Coming up and Settings.
- Film and series pages: scores (TMDB, IMDb, Rotten Tomatoes, Metacritic, Letterboxd), cast, collection, trailer,
  seasons and episodes with watch marks, every episode's IMDb rating on one grid (⋯ → Episode ratings; IMDb's
  non-commercial datasets with the weekly job of a Mac at home, else TMDB's scores; coloured on IMDb's 9.5/9.0/8.0 steps, or by the series' own quarters when its scores sit lower), Story so far, More like this, a person's films, follow a person, and where
  to stream it in your country ("On Netflix · Disney+", JustWatch's data through TMDB).
- With a home server, in a film's ⋯: Did you know (three facts of how it was made, no spoilers) and, once it is watched,
  The ending, explained; on a family title's page its rating and a parents' note. Claude writes them from the film's
  Wikipedia article (CC BY-SA), each claim checked against the sentence it came from, once: the worker keeps them.
- Sources: a Torrentio-style Stremio addon's releases filtered by audio language, TorBox's cached ones marked, each
  cached one's audio per language read from its file ("RU DD+ 7.1", "EN TrueHD Atmos"); ▶ Play picks the biggest
  cached one in your languages. Bulgarian audio also from zamunda.life's index of the Bulgarian trackers (the cached
  or seeded ones).
- Plays in DDD player with the resume point, and keeps it in sync with Lampa (resume points through the worker,
  history, My list, marks and grades through a CUB account).
- Voice search with the Fire TV remote's microphone button, and Search's themes (Something light, Like what I
  loved, On my services, …, New Year and Christmas films from 1 December to 14 January, then Something different) that
  recommend from your grades, marks and history.
- Kids mode (Settings → Kids mode): a simple Home and Search of films and series rated G, PG, TV-Y, TV-Y7, TV-G or TV-PG
  in the US (unrated ones aren't shown) with a Bulgarian or Russian dub, the first audio you pick first (after the worker's
  first deploy, the first titles come within a few hours and all of them within about a day); a time limit a day,
  counted from what really plays; kept through restarts, left only with a PIN. What is watched in it stays on the TV, off
  your history, resume points, play log, grades and For you. It can't lock the Fire TV itself: the Home button leaves the
  app, and the player and other apps open from there (and `adb shell pm clear` or the TV's own "Clear data" ends it).
- Ask about this moment: with the DDD fork and a home server, a question about the film paused, spoken (the remote's mic key; the app opens the fork's PlayerAskActivity for it) or ready-made
  ("What did he just say?"): Claude answers from the subtitles up to the pause, the frame and the cast, nothing after it.
- A play log (what was played, which release, how far, how it ended) and Your <year>, late November to January.
- Settings: software or GPU drawing, a memory and CPU overlay, an internet speed test, CUB account and profile, audio languages,
  and an Update row when GitHub has a newer release (its notes; OK downloads, checks and installs it; not in a build made by hand).

## How it works

```
TV: Lampa Native ──https──▶ your worker (Cloudflare Workers, free plan) ──▶ TMDB, MDBList, CUB, TorBox,
        │                     KV + D1, cron jobs, keys kept as secrets        a streams addon
        └── intent ──▶ DDD player ──▶ TorBox's link
```

The TV does as little as it can: the worker merges each screen into one small JSON answer and holds the API keys
(TMDB, TorBox, MDBList), so none is on the TV or in the APK. Everything is yours: you deploy the worker to your own
Cloudflare account. Besides it, the app talks to TMDB's image server, CUB (sign-in), the streams addon directly when
the addon refuses the worker (so its address must carry no key), the home server if your build has one, Cloudflare's
speed test server when you run Settings → Speed test, GitHub (an APK from Releases only: the latest release, asked when
Settings opens at most every four hours, and its APK when you press OK on Update), and whatever app opens YouTube links for trailers.

## You need

- An Android TV device with Android 11 or later (a Fire TV on Fire OS 8, such as the 2023 Fire TV Stick 4K, a Chromecast with Google TV, …) and
  [adb](https://developer.android.com/tools/adb) on a computer, with ADB debugging on in the TV's developer options.
- [DDD player](https://github.com/usmanec/dddplayer/releases) on the TV.
- A [TorBox](https://torbox.app) account (paid) and a [TMDB API key](https://www.themoviedb.org/settings/api) (free).
- The address of a Torrentio-style [Stremio addon](https://github.com/Stremio/stremio-addon-sdk) (its stream titles
  carry 👤 seeders, 💾 size and language flags).
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account and Node.js 22+ for the worker.
- Optional: a [CUB](https://cub.red) account (Lampa's sync: history, My list, marks, grades shared with Lampa) and an
  [MDBList](https://mdblist.com) key (more scores).

## Setup

1. **The worker.** In `worker/`: `npx wrangler@4 login`, then `./setup.sh` (it makes the KV namespace, the D1
   database and its tables, and deploys; `NAME=<name>` to call it something else than `lampa-native`). Then its
   secrets, as setup.sh lists them (on a Mac the two key scripts read the clipboard, so copy the key first; elsewhere
   they ask):

   ```sh
   ./set-tmdb-key.sh                          # TMDB (checked before it's stored)
   ./set-torbox-key.sh                        # TorBox (checked before it's stored)
   npx wrangler@4 secret put STREAM_ADDON     # the streams addon's address, without /manifest.json and no key in it
   npx wrangler@4 secret put MDBLIST_API_KEY  # optional
   ```

2. **The app.** Download the APK from [Releases](../../releases) or build it (below), then
   `adb connect <tv ip>:5555` and `adb -s <tv ip>:5555 install lampa-native-v*.apk` (and `lampa-mic-v*.apk` beside it
   for voice: 4 below).

3. **Connect the TV to the worker**, from the repository's root:

   ```sh
   WORKER=https://lampa-native.<account>.workers.dev STICK=<tv ip>:5555 tools/connect.sh
   ```

   This makes a play token (kept in `~/.config/lampa-native/play_token`), stores it in the worker, hands the
   worker's address and the token to the app over adb, and prints the app's answer: `setup: connected to …`. The app
   takes them together and only while it has neither, so another app can't point it elsewhere; if one did first,
   the answer says `setup: kept <its worker>`. To connect again: `adb shell pm clear local.lampanative` first.
   Every request the app makes to the worker carries the token. Playing, sources, resume points, voice and TorBox's
   account need it, and the film page (it spends the MDBList key); the other TMDB screens (home, seasons, person,
   search, genres, discover) stay open, cached at Cloudflare's edge.

4. **Optional:**
   - CUB: Settings → CUB account shows a code to confirm at cub.red. The worker serves only the CUB accounts you list:
     run `npx wrangler@4 tail` in `worker/`, open Home, and it logs `CUB account <id> isn't in CUB_ACCOUNTS`;
     then `npx wrangler@4 secret put CUB_ACCOUNTS` with that id (comma-separated for several).
   - Voice search: install `app/build/lampa-native-mic.apk` too (a release's `lampa-mic-<tag>.apk`; `tools/install.sh` does) and
     `adb shell pm grant local.lampanative.mic android.permission.RECORD_AUDIO`. The microphone is in that helper,
     not the app: Fire OS takes it back at its daily config sync (it revokes the microphone from apps outside Amazon's
     allowlist), and Android kills the app it revokes from. On a rooted stick `tools/stick/grant-mic.sh` (a Magisk
     `service.d` script, 755) watches for that and grants it again within seconds, logging to `/data/adb/grant-mic.log`.
   - Extensions: another worker of yours, bound as `EXT_<NAME>` in `wrangler.toml` (`[[services]]`, see
     `wrangler.example.toml`), is reached at `/ext/<name>/…` for the TV only, so the TV holds no token for it. With
     `EXT_LEARN` the film page shows the extension's estimate of how comfortably you'd watch the film, on a line of its own
     (`estimate: {band, to_next}` in `/learn/status`: Hard, Weak, Good or Comfortable and the words to the next band; the
     page asks for one with `POST /learn/estimate`, which answers like the status), and `/mine` carries `learned` from its
     `/learn/progress`. Its Learn button (`/learn/status`, `/learn/queue`) is hidden for now: `LEARN_BUTTON` in
     `FilmPage.java`. No extension, no line.
   - Skip times: `worker/set-theintrodb-key.sh` (TheIntroDB, more requests a day).
   - A home server: `worker/home-server/` has Claude Code for voice search (`voice-claude.py`), a film's notes
     (`film_notes.py`, beside it) and Ask about this moment (`ask.py`; needs `ffmpeg` for the frame and
     `~/.lampa-intros/worker`; an OpenSubtitles API key in `~/.lampa-intros/opensubtitles_key`, optional, for files without
     text subtitles to read), an intro finder by sound (`intro-detect.py`) and the weekly episode ratings
     (`imdb-ratings.py`), for a Mac at home; the plists say where the files go (the play
     token in `~/.lampa-intros/play_token`, the worker's address in `~/.lampa-intros/worker`). Voice search there
     runs Claude Code under your own sign-in, so check your plan allows it. Build the app with
     `HOME_SERVER=<ip>:8790` (in `app/local.env`): it then talks plain http to that address only, signing each request
     (time and body) with a key made from the play token, so a copy sniffed on the network can't be sent again. The
     server listens on the Mac's home-network address only (with a VPN owning the Mac's default route, set
     `LAMPA_BIND` to the `HOME_SERVER` address in `voice-claude.plist`).

5. **Updating** to a newer release: `git pull`, run `./setup.sh` again in `worker/` (it adds new bindings, tables
   and columns, then deploys; a plain `wrangler deploy` doesn't), then update the app. With an APK from Releases
   (the first after v0.2.0 or later), Settings shows an **Update** row ("0.2.1 is out", with the notes, and whether the
   worker needs `./setup.sh` first) when there is a newer one: OK downloads it from GitHub, checks its size, checksum
   and signature, and Fire TV asks to install it. Your settings and history stay; the app closes, open it again. The
   first time, Lampa Native has to be allowed to install apps: Settings > My Fire TV > Developer options > Install
   unknown apps (some Fire OS 8 builds leave apps off that list: `adb shell appops set local.lampanative
   REQUEST_INSTALL_PACKAGES allow`). Or `adb install -r` the new APK. An APK you built yourself has no Update row:
   build the new one and `tools/install.sh` it. The two are signed with different keys, so Android refuses one over
   the other. Switching between the two kinds needs `adb uninstall local.lampanative` first, and then step 3 again.

The app shows the worker it uses and TMDB's notice under Settings → Worker and About. If you also use the
[Lampa TorBox plugin](https://github.com/fedossayenko/lampa-torbox-en), the worker can be its CORS proxy too:
`PASS_THROUGH = "1"` under `[vars]` in `worker/wrangler.toml` (off by default: `?url=` and `/mdblist` are open to
anyone and spend your MDBList key).

## DDD player

The app hands the film to `top.rootu.dddplayer` with the resume point and gets the position back when you leave the
player. A [fork](https://github.com/fedossayenko/dddplayer/tree/feat/audio-lang-extra) adds what the app sends
on top: the audio language and tracks you picked last time, skip intro/recap/credits, a next-episode card, the
position every 30 seconds (so a power cut loses nothing), Ask about this moment on the paused screen, and Kids mode's time left (`stop_after_ms`: it closes by itself
when that has played). Stock DDD ignores those and plays all the same: Kids mode then counts when the player closes (with
pauses, when it can't tell them apart), and the limit shows only there.

## Development

Needs JDK 21, Node 22.8+, Python 3, [shellcheck](https://www.shellcheck.net), and the Android SDK (`ANDROID_HOME`:
build-tools 36.1.0, platform 36, and `cmdline-tools/latest/bin` on the PATH for `lint`).

```sh
app/build.sh                # app/build/lampa-native.apk (SDK build-tools 36.1.0, platform 36, JDK 21; ANDROID_HOME)
tools/check.sh              # shellcheck, javac -Xlint:all -Werror, the app's host tests and the worker's
tools/lint.sh               # Android Lint, warnings as errors (after build.sh)
tools/install-hooks.sh      # once per clone: check.sh before each commit, + build and lint before each push
ANDROID_SERIAL=<tv>:5555 tools/install.sh   # install and compile ahead of time (rooted: also deletes older installs' compiled code)
ANDROID_SERIAL=<tv>:5555 tools/measure.sh local.lampanative   # memory, CPU and frames over 39 presses
```

- Logic lives in classes that import nothing from `android.*` and is tested on the computer's JVM first
  (`app/test`, `tools/TestRunner.java`); `Main.java` and its screens (`FilmPage`, `SourcesScreen`, `Settings`,
  `History`, `VoiceSearch`, `Year`, `Playback`, `Posters`, `Discover`, `Episodes`, `RatingsScreen`, `SearchScreen`, `SignIn`, `KidsScreen`, each a `Main.Part`; `AskActivity`, over the player) are the view glue, `Net.java` the HTTP.
- Every change keeps to [PLAN.md](PLAN.md)'s budgets and design rules (no libraries, no animations, nothing kept in
  memory while the player plays) and is measured on a real stick. [docs/measurements.md](docs/measurements.md) is the log of every measurement.
- The worker: `worker/cloudflare-worker.js`, tests in `worker/native.test.js` (`node --test`, fetch mocked).
- `tools/emulator.sh` runs an Android TV emulator shaped like the stick, for looking at screens.

Pull requests are welcome; please run `tools/check.sh` first. Security problems: please report them privately
through GitHub's security advisories, not in an issue.

## Disclaimer

Lampa Native is not made by, affiliated with or endorsed by Lampa, CUB, TorBox, Stremio, Torrentio, DDD player or
TMDB. It hosts no media and has no built-in source: it shows what the services you configure return, through a
worker you deploy yourself. You are responsible for what you watch and for following the law where you live and the
terms of the services you use. CUB's API is undocumented and may change; the app signs in to it as Lampa's device
login does.

<img src="docs/tmdb.svg" height="14" alt="TMDB"> This application uses TMDB and the TMDB APIs but is not
endorsed, certified, or otherwise approved by TMDB.

Episode ratings: Information courtesy of IMDb (https://www.imdb.com). Used with permission. IMDb's datasets are for
personal, non-commercial use.

## License

[MIT](LICENSE)
