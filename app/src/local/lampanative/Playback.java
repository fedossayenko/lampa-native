package local.lampanative;

import static local.lampanative.Net.*;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.graphics.Color;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.FileNotFoundException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * Playback: OK on a source asks the worker for TorBox's link (with the skip times and the season's stills), hands it to DDD, and
 * takes DDD's answer back (position, tracks, speed) into the marks and the worker's timeline. What is playing and whether a
 * link is being asked stay in Main (the key handler, onCreate and Progress read them).
 */
final class Playback extends Main.Part {
    Playback(Main m) {
        super(m);
    }

    static final int PLAY = 1;

    static final String DDD = "top.rootu.dddplayer";

    // OK on a source: TorBox's link from the worker (~1 s) with the resume point (Lampa's key: the worker shares it
    // with Lampa), then DDD from there. DDD hands back where it stopped: onActivityResult.
    // level: the source list (or the film page, Continue) it was asked from: gone meanwhile, no DDD.
    void play(Film f, Home.Card c, int season, int episode, String hash, int fileIdx, String name,
                      View level) {
        play(f, c, season, episode, hash, fileIdx, name, level, -1);
    }

    // fromMs: where DDD starts (Continue's Resume at …, a point the worker would start over), -1: the worker's point.
    void play(Film f, Home.Card c, int season, int episode, String hash, int fileIdx, String name,
                      View level, long fromMs) {
        if (justStarted()) return; // DDD is starting from the first press
        if (busyIfAsking()) return; // a second OK while the link comes: one DDD, one playback
        if (m.kids && !m.kidsScreen.mayPlay(c)) return; // Continue's too: checked, and time left today
        m.asking = true;
        String key = Timeline.key(f, season, episode);
        // Kids mode: no point of the household's, no play log row (the worker's &kids), no Ask about this moment; nor
        // while the home server isn't answering (the Ask couldn't): DDD's own player then
        boolean ask = !m.kids && m.homeLooksUp();
        String path = Timeline.playPath(hash, fileIdx, name, m.kids ? "" : key, season > 0 ? Timeline.original(f) : null)
            + (m.kids ? "&kids=1" : Timeline.playLog(Timeline.card(c), f.name(), season, episode, m.cameFrom(),
                Timeline.openedS(m.playedOnce, m.openedAt, SystemClock.elapsedRealtime()))
                + (ask ? "&ask=1" : "")) // a film's /stream address, for Ask about this moment
            + (fromMs >= 0 ? "&from=" + fromMs / 1000 : ""); // the play log's start

        waiting("Getting the link…");
        // Our DDD fork's skip times (intro, recap, credits) from the worker, asked alongside the link
        String skipPath = Timeline.segmentsPath(c, f.imdb(), season, episode, hash, fileIdx, name, Timeline.original(f));
        FutureTask<Answer> skipsAsked = skipPath == null ? null : new FutureTask<>(() -> m.ask(skipPath, null));
        // The season's stills and overviews for our DDD fork's next episode card and paused screen (the page has
        // read it: the HTTP cache's)
        FutureTask<List<Film.Episode>> stillsAsked = season < 1 ? null : new FutureTask<>(() -> Film.season(
            new String(read(Film.seasonUrl(c, season)), StandardCharsets.UTF_8)));
        // their own threads: the link's task below waits for them, and the pool's three may all be busy
        if (skipsAsked != null) Main.thread("segments", skipsAsked);
        if (stillsAsked != null) Main.thread("stills", stillsAsked);
        m.async(() -> {
            String message;
            boolean disc = false; // 422: a disc's stream (the worker's /play)
            try {
                Answer a = m.ask(path, null);
                Timeline.Link l = Timeline.link(a.code(), a.body());
                if (l.url() != null) {
                    m.playedOnce = true; // the worker logged it
                    Map<String, String> skips = Map.of();
                    try { // a second more at most: no skip button beats a late film
                        if (skipsAsked != null) {
                            Answer s = skipsAsked.get(1, TimeUnit.SECONDS);
                            skips = Timeline.segments(s.code(), s.body());
                        }
                    } catch (Exception e) {
                        Log.w(Main.TAG, "segments " + skipPath, e);
                    }
                    Map<String, String> skip = skips;
                    Map<Integer, Film.Episode> of = new HashMap<>(); // this season's episodes by number
                    try {
                        if (stillsAsked != null) {
                            for (Film.Episode e : stillsAsked.get(1, TimeUnit.SECONDS)) of.put(e.number(), e);
                        }
                    } catch (Exception e) {
                        Log.w(Main.TAG, "stills " + c.id() + "/" + season, e);
                    }
                    String[] stills = l.playlist().stream().map(e -> e.season() == season && of.containsKey(e.episode())
                        && !of.get(e.episode()).still().isEmpty() ? Main.STILL + of.get(e.episode()).still() : "")
                        .toArray(String[]::new);
                    String[] overviews = l.playlist().stream().map(e -> season < 1 ? f.overview()
                        : e.season() == season && of.containsKey(e.episode()) ? of.get(e.episode()).overview() : "")
                        .toArray(String[]::new);
                    m.ui.post(() -> {
                        answered();
                        // Back, Home or onDestroy meanwhile: no DDD (level null: from Home, ≡ on a poster)
                        if (m.stopped || level != null && !m.alive(level)) return;
                        // Continue plays it again (Last)
                        // ponytail: ~150 B a film played, in their own file (settings stays small); trim past ~1000
                        if (m.kids && !m.kidsScreen.mayPlay(c)) return; // the time while the link came
                        m.kept("last").edit().putString(Timeline.card(c),
                            new Timeline.Last(season, episode, hash, fileIdx, name).save()).apply();
                        m.addHistory(c);
                        String[] titles = l.playlist().stream().map(e -> f.heading(e.season(), e.episode()))
                            .toArray(String[]::new);
                        long startMs = fromMs >= 0 ? fromMs : l.startMs();
                        List<Timeline.Episode> playlist = l.playlist();
                        if (m.kids) {
                            Timeline.Point at = m.kidsScreen.point(key);
                            if (fromMs < 0) startMs = Timeline.startMs(at.time(), at.percent()); // Resume at …: fromMs
                            playlist = Kids.keyed(playlist, f);
                            m.kidsScreen.started(f, c, season, episode);
                        }
                        startPlayer(l.url(), f.heading(season, episode), m.kids ? Kids.audio(m.kidsScreen.langs())
                            : Sources.audio(m.langs()), new Timeline.Playing(key, Timeline.card(c), season, episode, startMs,
                            playlist), titles, stills, overviews, skip, ask ? Ask.film(f, c, l.stream()) : null);

                    });
                    return;
                }
                message = l.message();
                // its list: past the HTTP cache a while (422: a disc's stream, which the next list shows as a Disc)
                if (a.code() == 202 || a.code() == 422) m.sourcesScreen.downloading(f.imdb());
                disc = a.code() == 422;
                Log.w(Main.TAG, "play " + hash + ": HTTP " + a.code() + " " + message); // the code: here, not on screen
            } catch (Exception e) {
                Log.w(Main.TAG, "play " + hash, e);
                message = e instanceof FileNotFoundException ? e.getMessage() : Timeline.AGAIN;
            }
            String told = message;
            boolean refused = disc;
            m.ui.post(() -> {
                answered();
                if (refused) discs.add(Sources.refusal(hash, fileIdx)); // no automatic pick takes it again (Sources.best)
                Toast.makeText(m, told, Toast.LENGTH_LONG).show();
            });
        });
    }

    // While a link comes (m.asking: ~1 s, up to ~40 s when TorBox is slow): a line at the foot of the screen, on the
    // window's decor as the stats meter (over Home, pages and sheets alike); the answer hides it (answered()), so what
    // that says shows at once. In the app's own window: never over another app, no timer.
    private TextView waiting;

    void waiting(String text) {
        if (waiting == null) {
            waiting = m.ux.text("", 18, Color.WHITE);
            waiting.setBackground(m.ux.shape(m.pill, 0xe6202020, 0x26ffffff));
            waiting.setPadding(m.dp(24), m.dp(10), m.dp(24), m.dp(10));
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            lp.bottomMargin = m.dp(40);
            ((ViewGroup) m.getWindow().getDecorView()).addView(waiting, lp);
        }
        waiting.setText(text);
        waiting.setVisibility(View.VISIBLE);
    }

    // The link's answer (or none): asking ends, its line goes.
    void answered() {
        m.asking = false;
        if (waiting != null) waiting.setVisibility(View.GONE);
    }

    // OK, ≡ or the voice button while a link comes: told, not dropped without a word. False: none comes.
    boolean busyIfAsking() {
        if (!m.asking) return false;
        Toast.makeText(m, "Just a moment: still on it…", Toast.LENGTH_SHORT).show();
        return true;
    }

    // When DDD was last started (uptime ms): a second OK right after it is dropped (Timeline.secondPress); 0 once it
    // answered or couldn't start
    private long startedAt;

    // Releases /play refused this run as a disc's stream (422), Sources.refusal keys: the automatic picks pass them over
    // (Sources.best, Kids.find), a page's ▶ Play read before drops its pick (Sources.refused)
    final Set<String> discs = java.util.concurrent.ConcurrentHashMap.newKeySet(); // read off the UI thread too

    // A second OK right after DDD was started (Timeline.secondPress): dropped, here and in Kids' Play before its search
    boolean justStarted() {
        return Timeline.secondPress(startedAt, SystemClock.uptimeMillis());
    }

    // titles: the playlist's (an episode and the ones after it in its torrent): DDD goes on to the next by itself.
    // skips: the worker's skip times by "season:episode" ("0:0": a film). film: Ask about this moment's (Ask.film).
    void startPlayer(String url, String title, String audio, Timeline.Playing p, String[] titles,
                             String[] stills, String[] overviews, Map<String, String> skips, String film) {
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(Uri.parse(url), "video/*");
        i.setPackage(DDD);
        i.putExtra("title", title);
        if (titles.length > 1) { // position (below) is for the item at url, the first
            i.putExtra("video_list", p.playlist().stream().map(e -> Uri.parse(e.url())).toArray(Uri[]::new));
            i.putExtra("video_list.name", titles);
            i.putExtra("video_list.thumbnail", stills); // our DDD fork's next episode card ("" for none)
            i.putExtra("video_list.overview", overviews); // and its paused screen
            // Our DDD fork: a button to skip each one's intro, recap or credits ("" for none)
            i.putExtra("video_list.segments", p.playlist().stream()
                .map(e -> skips.getOrDefault(e.season() + ":" + e.episode(), "")).toArray(String[]::new));
        } else if (skips.containsKey(p.season() + ":" + p.episode())) {
            i.putExtra("segments", skips.get(p.season() + ":" + p.episode()));
        }
        if (titles.length <= 1 && overviews.length > 0 && !overviews[0].isEmpty()) i.putExtra("overview", overviews[0]);
        i.putExtra("position", p.startMs()); // ms; 0: from the start
        if (!audio.isEmpty()) i.putExtra("audio_lang", audio); // our DDD fork: this film's audio, "ru,uk"
        // Our DDD fork: the film's or series' tracks and speed as DDD last answered them (onActivityResult). The audio
        // key goes even empty: DDD then carries a track picked now on to the playlist's next episodes.
        SharedPreferences tracks = m.kept("tracks");
        i.putExtra("audio_track", tracks.getString(p.card() + " audio", ""));
        String sub = tracks.getString(p.card() + " sub", null);
        if (sub != null) i.putExtra("subtitle_track", sub);
        if (tracks.contains(p.card() + " speed")) i.putExtra("speed", tracks.getFloat(p.card() + " speed", 1f));
        i.putExtra("return_result", true); // else DDD sends nothing back
        i.putExtra("return_progress", true); // our DDD fork: the position while it plays too (Progress)
        // our DDD fork: the playing time left today, then it closes with end_by "limit"
        if (m.kids) i.putExtra("stop_after_ms", m.kidsScreen.left());
        if (film != null) { // our DDD fork: Ask about this moment (null: none, play() says)
            i.putExtra("ask_intent", askIntent(film));
            // its activity that alone carries Fire TV's can_accept_voice_input: the mic key comes to it, not Alexa
            i.setComponent(new ComponentName(DDD, DDD + ".ui.PlayerAskActivity"));
        }

        m.playing = p;
        SharedPreferences.Editor now = m.getSharedPreferences("playing", Context.MODE_PRIVATE).edit().clear()
            .putString("now", p.toJson()).putString("url", url).putString("lang", audio); // lang: for the play log
        if (m.kids) m.kidsScreen.counting(now, url, p.startMs());
        now.apply();
        startedAt = SystemClock.uptimeMillis();
        try {
            try {
                m.startActivityForResult(i, PLAY);
            } catch (ActivityNotFoundException e) { // an older DDD hasn't it (no resolveActivity: no <queries>)
                if (i.getComponent() == null) throw e;
                m.startActivityForResult(i.setComponent(null), PLAY);
            }
        } catch (ActivityNotFoundException e) {
            startedAt = 0;
            m.playing = null;
            m.getSharedPreferences("playing", Context.MODE_PRIVATE).edit().clear().apply(); // nothing is playing
            Toast.makeText(m, "DDD player isn't installed.", Toast.LENGTH_LONG).show();
        }
    }

    // What DDD starts from its paused screen, with the moment filled in. It can be filled in, so it has to be mutable: it
    // names our own activity, which isn't exported, and an extra of its own (the film) beats a filled-in one; AskActivity
    // checks the address it is told against what is playing. Only DDD gets it.
    PendingIntent askIntent(String film) {
        return PendingIntent.getActivity(m, 0, new Intent(m, AskActivity.class).putExtra("film", film),
            PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0));
    }

    // DDD's answer: position and duration (ms), end_by "completion" or "user", and the address it stopped on (a
    // playlist: a later episode; the ones before it ended). Saved by the worker (stamped there: newest wins), where
    // Lampa picks it up; the worker also marks an episode watched when DDD goes on from it (/stream), in case DDD
    // never answers.
    void result(int request, int result, Intent data) {
        Timeline.Playing started = m.playing;
        m.playing = null;
        // Its answer carries the final position: the reports of Progress end with the playback (else its address
        // would stay good for any later broadcast that knew it)
        if (request == PLAY && m.kids) m.kidsScreen.ended(data);
        SharedPreferences playing = m.getSharedPreferences("playing", Context.MODE_PRIVATE);
        String lang = playing.getString("lang", null); // the audio_lang it was started with
        if (request == PLAY) {
            playing.edit().clear().apply();
            startedAt = 0; // DDD is gone: the next OK plays, however soon (an error or a quick Back)
        }
        if (request != PLAY || started == null) return;
        if (result == Activity.RESULT_OK && data != null) answered(started, data, lang);
        if (m.kids) m.kidsScreen.afterPlay(started.card());
    }

    private void answered(Timeline.Playing started, Intent data, String lang) {
        String at = data.getData() == null ? null : data.getData().toString();
        Timeline.Playing p = started.at(at);
        for (Timeline.Episode e : started.before(at)) {
            m.marks.put(e.key(), new Timeline.Point(0, 0, 100));
            m.played.add(e.key());
            if (m.kids) m.kidsScreen.watched(e);
        }
        if (p != started) { // Continue goes on from the episode DDD stopped on, the same release
            SharedPreferences last = m.kept("last");
            Timeline.Last was = Timeline.Last.of(last.getString(p.card(), null));
            Timeline.Episode e = started.playlist().stream().filter(x -> x.key().equals(p.key())).findFirst().orElseThrow();
            if (was != null) last.edit().putString(p.card(), new Timeline.Last(e.season(), e.episode(), was.hash(), -1,
                e.name()).save()).apply();
        }
        // The tracks and speed it played with, for the next time (startPlayer). No speed: DDD's default.
        SharedPreferences.Editor tracks = m.kept("tracks").edit();
        String audio = data.getStringExtra("audio_track"), sub = data.getStringExtra("subtitle_track");
        if (audio != null) tracks.putString(p.card() + " audio", audio);
        if (sub != null) tracks.putString(p.card() + " sub", sub);
        if (data.hasExtra("speed")) tracks.putFloat(p.card() + " speed", data.getFloatExtra("speed", 1f));
        else tracks.remove(p.card() + " speed");
        tracks.apply();
        // How it ended and what it played, for the play log. error_name, error_code: our DDD fork's, with end_by "error"
        String error = data.getStringExtra("error_name");
        if (error == null && data.hasExtra("error_code")) error = String.valueOf(data.getIntExtra("error_code", 0));
        Timeline.Ended ended = new Timeline.Ended(data.getStringExtra("end_by"), audio, lang, sub,
            data.hasExtra("speed") ? data.getFloatExtra("speed", 1f) : null, error);
        // DDD puts Kotlin Longs (checked: 4030 s of The Dark Knight came back)
        long[] t = p.saved(data.getLongExtra("position", 0), data.getLongExtra("duration", 0),
            "completion".equals(data.getStringExtra("end_by")));
        if (t == null) { // nothing to resume from (it never started: no duration; or back in its first seconds)
            if (!m.kids) send(p.body(null, ended), false); // still how it ended: a failed start was a "0/0m null" row
            return;
        }
        m.marks.put(p.key(), new Timeline.Point((int) t[0], (int) t[1], (int) t[2], System.currentTimeMillis()));
        m.played.add(p.key());
        m.filmPage.remark(); // the episode's row under the sources
        if (m.kids) { // stays on the TV: no grade asked, nothing sent
            KidsScreen.save(m, p, t);
            return;
        }
        if (p.season() == 0 && t[2] >= 90 && !m.cub.grades().containsKey(p.card()) && m.account() != null) {
            m.filmPage.askGradeFor = p.card();
            m.filmPage.askGrade();
        }
        send(p.body(t, ended), true);
    }

    // The answer to the worker's /timeline (the point, how it ended). point: a resume point changed, so Continue
    // browsing (/mine) is read again; a log-only answer changes nothing there.
    private void send(String json, boolean point) {
        m.load(null, "timeline", () -> m.ask("/timeline", json.getBytes(StandardCharsets.UTF_8)).code(), code -> {
            if (code != 204) Log.w(Main.TAG, "timeline: HTTP " + code);
            if (point) m.loadMine(); // the film just played, in Continue browsing
        }, () -> { }); // ponytail: lost; keep it on the stick and send it later if this shows up
    }
}
