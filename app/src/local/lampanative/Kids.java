package local.lampanative;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.stream.Collectors;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Kids mode's rules: the day's time, the PIN, the audio order, and what was watched in it (kept on the TV only). No
 * android.* here: tested on the Mac (KidsTest). Which titles are for kids: the worker (/kids).
 */
final class Kids {
    private Kids() {}

    static final int[] LIMITS = {30, 60, 90, 120, 180}; // minutes a day
    static final int LIMIT = 90;
    static final int MORE = 30; // Grown-up → +30 minutes today
    static final List<String> LANGS = List.of("BG,RU", "RU,BG", "BG", "RU"); // the worker's KIDS_LANGS, in order

    static String language(String code) {
        return code.equals("BG") ? "Bulgarian" : "Russian";
    }

    // "Bulgarian, then Russian", "Russian"
    static String order(String langs) {
        return Sources.codes(langs).stream().map(Kids::language).collect(Collectors.joining(", then "));
    }

    // DDD's audio_lang: "bg,ru"
    static String audio(String langs) {
        return langs.toLowerCase(Locale.ROOT);
    }

    // The limit or the audio order after this one (Settings' rows go round)
    static int nextLimit(int minutes) {
        for (int l : LIMITS) if (l > minutes) return l;
        return LIMITS[0];
    }

    static String nextLangs(String langs) {
        return LANGS.get((LANGS.indexOf(langs) + 1) % LANGS.size());
    }

    static String rules(String name, int minutes, String langs) {
        return name + (name.endsWith("s") ? "' day: " : "'s day: ") + time(minutes) + ", rated up to PG, " + order(langs).replace(",", "")
            + " audio.";
    }

    // "1h 30m", "45m", "2h"
    static String time(int minutes) {
        return minutes < 60 ? minutes + "m" : minutes / 60 + "h" + (minutes % 60 > 0 ? " " + minutes % 60 + "m" : "");
    }

    static String leftToday(long leftMs) {
        return leftMs <= 0 ? "No time left today" : time((int) (leftMs / 60_000)) + " left today";
    }

    /**
     * The day's time (day: the local date's epoch day). A clock moved back keeps the latest day seen and what was used
     * in it; only a later day starts anew. ponytail: a clock moved forward does start one
     */
    record Day(long day, long usedMs, long extraMs) {
        Day on(long today) {
            return today > day ? new Day(today, 0, 0) : this;
        }

        // A grown-up starting Kids: a clock that once ran ahead doesn't hold tomorrow's time back
        Day started(long today) {
            return today != day ? new Day(today, 0, 0) : this;
        }

        // What may still be played (ms); the last minute's rest counts as none
        long left(int limitMin) {
            long left = limitMin * 60_000L + extraMs - usedMs;
            return left < 60_000 ? 0 : left;
        }

        Day played(long ms) {
            return new Day(day, usedMs + ms, extraMs);
        }

        // The player stopped at the limit (end_by "limit"): all of it is used, whatever was counted here
        Day spent(int limitMin) {
            return new Day(day, Math.max(usedMs, limitMin * 60_000L + extraMs), extraMs);
        }

        // MORE minutes from now: on top of what is left, also when more than the day's was played
        Day more(int limitMin) {
            return new Day(day, usedMs, Math.max(extraMs, usedMs - limitMin * 60_000L) + MORE * 60_000L);
        }

        String save() {
            return day + " " + usedMs + " " + extraMs;
        }

        static Day of(String s) {
            try {
                String[] a = s.split(" ");
                return new Day(Long.parseLong(a[0]), Long.parseLong(a[1]), Long.parseLong(a[2]));
            } catch (RuntimeException e) { // none, or damaged
                return new Day(0, 0, 0);
            }
        }
    }

    static final long REPORT_MS = 30_000; // DDD's report while it plays; on pause too

    // The time played between two of DDD's reports: as far as the position moved, never more than the time that passed
    // (elapsed, ms since boot; a skip forward counts as its watching). Not from the clock alone: DDD reports a pause, then
    // nothing while it lasts. Another file, a step back or no answer says nothing of how long: a report's time at most, or
    // all that passed when DDD reports nothing (reported false: stock DDD), pauses too.
    static long played(long from, long to, boolean same, long elapsedFrom, long elapsedTo, boolean reported) {
        long passed = elapsedTo >= elapsedFrom ? elapsedTo - elapsedFrom : REPORT_MS; // rebooted meanwhile
        return same && to >= from ? Math.min(to - from, passed) : reported ? Math.min(passed, REPORT_MS) : passed;
    }

    // --- the PIN: PBKDF2 with a salt of its own, "salt:hash" in hex in the app's private prefs

    static final int PIN_DIGITS = 4;
    private static final int ROUNDS = 10_000; // ~0.1-0.3 s on the stick
    static final int FREE_TRIES = 4;

    static String hash(String pin, byte[] salt) {
        try {
            byte[] h = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(
                new PBEKeySpec(pin.toCharArray(), salt, ROUNDS, 256)).getEncoded();
            return hex(salt) + ":" + hex(h);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e); // both are in every Android since 8
        }
    }

    // False for no PIN kept, or a damaged one: nothing opens it
    static boolean matches(String pin, String kept) {
        try {
            String salt = kept.substring(0, kept.indexOf(':'));
            return MessageDigest.isEqual(hash(pin, unhex(salt)).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                kept.getBytes(java.nio.charset.StandardCharsets.UTF_8)); // constant time
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format(Locale.ROOT, "%02x", x));
        return s.toString();
    }

    private static byte[] unhex(String s) {
        byte[] b = new byte[s.length() / 2];
        for (int i = 0; i < b.length; i++) b[i] = (byte) Integer.parseInt(s.substring(2 * i, 2 * i + 2), 16);
        return b;
    }

    // After the 5th wrong PIN in a row: a minute, then twice as long each time, 15 at most. Time since boot, so the
    // clock can't shorten it; after a reboot (now before it) the whole wait again.
    static long waitMs(int wrong, long lastAt, long now) {
        if (wrong <= FREE_TRIES) return 0;
        long wait = 60_000L * Math.min(15, 1L << Math.min(wrong - FREE_TRIES - 1, 10));
        return now < lastAt ? wait : Math.max(0, wait - (now - lastAt));
    }

    static String waitText(long ms) {
        long m = (ms + 59_999) / 60_000;
        return "Too many tries. Wait " + m + (m == 1 ? " minute." : " minutes.");
    }

    // --- what was watched, newest first

    static final int KEPT = 20;

    /**
     * A film or series played in Kids mode: its card, the dub it played with, the episode last played (0: a film), the
     * series' last one, and how far (seconds, percent).
     */
    record Entry(Home.Card card, String lang, int season, int episode, int lastSeason, int lastEpisode, int time,
                 int duration, int percent) {
        String key() {
            return Timeline.card(card);
        }

        // Watched to its end: off the row
        boolean over() {
            return percent >= 90 && (season == 0 || season == lastSeason && episode == lastEpisode);
        }

        // "Bulgarian dub · 1h 7m left", "Russian dub · S2 E3 · 12m left", "Bulgarian dub · up next"
        String line() {
            String dub = language(lang) + " dub", left = duration > time ? Timeline.posterLeft(String.valueOf(duration - time)) : null;
            if (season > 0 && percent >= 90) return dub + " · up next";
            return dub + (season > 0 ? " · S" + season + " E" + episode : "") + (left == null ? "" : " · " + left);
        }

        Entry at(int s, int e, long[] t) {
            return new Entry(card, lang, s, e, lastSeason, lastEpisode, (int) t[0], (int) t[1], (int) t[2]);
        }
    }

    // Started: at the front; the same episode (or film) again keeps how far it was
    static List<Entry> start(List<Entry> all, Entry e) {
        List<Entry> out = new ArrayList<>();
        Entry was = find(all, e.key());
        out.add(was != null && was.season() == e.season() && was.episode() == e.episode()
            ? e.at(e.season(), e.episode(), new long[] {was.time(), was.duration(), was.percent()}) : e);
        for (Entry x : all) if (!x.key().equals(e.key()) && out.size() < KEPT) out.add(x);
        return out;
    }

    static Entry find(List<Entry> all, String card) {
        for (Entry x : all) if (x.key().equals(card)) return x;
        return null;
    }

    // DDD's position for what is playing ({time, duration, percent}: Playing.saved)
    static List<Entry> at(List<Entry> all, String card, int season, int episode, long[] t) {
        List<Entry> out = new ArrayList<>(all);
        out.replaceAll(x -> x.key().equals(card) ? x.at(season, episode, t) : x);
        return out;
    }

    static String save(List<Entry> all) {
        JSONArray a = new JSONArray();
        for (Entry e : all) {
            a.put(new JSONArray(Arrays.asList(e.card().save())).put(e.lang()).put(e.season()).put(e.episode())
                .put(e.lastSeason()).put(e.lastEpisode()).put(e.time()).put(e.duration()).put(e.percent()));
        }
        return a.toString();
    }

    static List<Entry> entries(String saved) {
        List<Entry> out = new ArrayList<>();
        try {
            JSONArray a = new JSONArray(saved);
            for (int i = 0; i < a.length(); i++) {
                JSONArray x = a.getJSONArray(i);
                String[] card = new String[7];
                for (int k = 0; k < 7; k++) card[k] = x.getString(k);
                out.add(new Entry(Home.Card.of(card), x.getString(7), x.getInt(8), x.getInt(9), x.getInt(10), x.getInt(11),
                    x.getInt(12), x.getInt(13), x.getInt(14)));
            }
        } catch (JSONException | NumberFormatException e) {
            // none yet, or damaged: what came before
        }
        return out;
    }

    // Home's Continue row, shaped as the worker's /mine (Main.showMine draws it); "": nothing to go on with.
    static String mine(List<Entry> all) {
        try {
            JSONArray cards = new JSONArray();
            JSONObject percent = new JSONObject(), next = new JSONObject();
            for (Entry e : all) {
                if (e.over()) continue;
                Home.Card c = e.card();
                cards.put(new JSONArray().put(c.id()).put(c.type()).put(c.name()).put(c.year()).put(c.poster()).put(c.score())
                    .put(c.backdrop()));
                next.put(e.key(), e.line());
                if (e.percent() > 0 && e.percent() < 90) percent.put(e.key(), String.valueOf(e.percent()));
            }
            return cards.length() == 0 ? "" : new JSONObject().put("rows", new JSONArray().put(new JSONArray().put(CONTINUE)
                .put(cards))).put("percent", percent).put("next", next).toString();
        } catch (JSONException e) {
            throw new AssertionError(e); // strings and numbers only
        }
    }

    static final String CONTINUE = "Continue";

    // Points (Timeline.Point) as the prefs keep them: "600 5400 11 1798140920322", the last when it was saved (ms: Resume
    // at … near the end, Timeline.nearEnd); one kept before it has three ("600 5400 11": not known)
    static String save(Timeline.Point p) {
        return p.time() + " " + p.duration() + " " + p.percent() + " " + p.updated();
    }

    static Timeline.Point point(String s) {
        try {
            String[] a = s.split(" ");
            return new Timeline.Point(Integer.parseInt(a[0]), Integer.parseInt(a[1]), Integer.parseInt(a[2]),
                a.length > 3 ? Long.parseLong(a[3]) : 0);
        } catch (RuntimeException e) {
            return null;
        }
    }

    // The worker's playlist carries no keys in Kids mode (nothing of it goes to the household's points): the app's own.
    static List<Timeline.Episode> keyed(List<Timeline.Episode> list, Film f) {
        return list.stream().map(e -> new Timeline.Episode(e.season(), e.episode(), Timeline.key(f, e.season(), e.episode()),
            e.name(), e.url())).collect(Collectors.toList());
    }

    // A film page in Kids mode: nothing that leads away from it (cast, collection, More like this, the trailer's YouTube) and
    // no scores.
    static Film page(Film f) {
        return new Film(f.name(), f.original(), f.line(), f.overview(), List.of(), List.of(), f.imdb(), f.episodes(), "",
            List.of(), "", List.of(), "", f.runtime());
    }

    // --- the worker's routes

    static String home(String worker, String langs) {
        return worker + "/kids/home?langs=" + langs;
    }

    static String check(Home.Card c, String langs) {
        return "/kids/check/" + c.type() + "/" + c.id() + "?langs=" + langs;
    }

    static String search(String address, String langs) {
        return address.replace("/search?", "/kids/search?") + "&langs=" + langs;
    }

    // What a title's page says instead of it; null: it may be shown. Only a clear yes is one.
    static String refusal(int code, String body, String name) {
        try {
            if (code == 200) return new JSONObject(body).getBoolean("ok") ? null : "This one isn't in " + name + " yet. Pick another.";
        } catch (JSONException e) {
            // below
        }
        return "Can't check this one now. Press Back and try again.";
    }

    /** A title's page of sources in a language from row from, asked with query(lang, prefer, refused) (SourcesScreen.page). */
    interface Pages {
        Sources.Page page(String lang, int from) throws IOException, JSONException;
    }

    // What Kids' Play adds to its ask of a language's sources: the worker's best of the rows past the first page is the
    // one last played (prefer, null none), else the biggest heard in lang, else as pick() (the worker's sources(): so one
    // page is read, not up to 94 more rows), never one /play refused this run (refused: Sources.refusal keys, &not). The
    // film page's preload asks the same, so Play reads it from the disk.
    static String query(String lang, String prefer, Set<String> refused) {
        return "&heard=" + lang + (prefer == null ? "" : "&prefer=" + prefer)
            + (refused.isEmpty() ? "" : "&not=" + String.join(",", new java.util.TreeSet<>(refused)));
    }

    record Found(Sources.Source source, String lang) {}

    // Kids' Play: in the first language that has a cached release, the one last played (prefer), else pick()'s, from
    // each language's first page (the biggest) and the worker's best of the rest (query). None cached in any: the
    // smallest seeded one on the first page of the first language that has one (TorBox starts getting it); null:
    // nothing. TorBox not answering (every row's cached unknown) and nothing found: an IOException (try again), not
    // "nothing". refused: what /play refused this run as a disc's stream (Sources.refusal keys): passed over, else every
    // press would pick it again; after one, none cached that plays on the first page or as best: the rest (from=6) read
    // once. A bootleg never, cached or not (the worker's badge: Sources.picked).
    static Found find(String langs, String prefer, Set<String> refused, Pages pages) throws IOException, JSONException {
        Found later = null;
        boolean rows = false, checked = false;
        for (String lang : Sources.codes(langs)) {
            Sources.Page p = pages.page(lang, 0);
            List<Sources.Source> seen = new ArrayList<>(p.streams()); // biggest first
            if (p.best() != null) seen.add(p.best());
            Sources.Source s = pick(seen, prefer, refused, lang);
            if (s == null && !refused.isEmpty() && p.next() > 0) s = pick(pages.page(lang, p.next()).streams(), prefer, refused, lang);
            if (s != null) return new Found(s, lang);
            Sources.Source cold = null;
            for (Sources.Source x : p.streams()) { // biggest first
                if (x.cached() == 0 && x.seeders() > 0 && Sources.picked(x) && !Sources.refused(x, refused)) cold = x;
            }
            rows |= !p.streams().isEmpty();
            checked |= !p.streams().isEmpty() && !Sources.unchecked(p.streams());
            if (later == null && cold != null) later = new Found(cold, lang);
        }
        if (later == null && rows && !checked) throw new IOException("TorBox didn't answer the cache check");
        return later;
    }

    // Among the cached ones that play (found: biggest first): the one last played (prefer); else the biggest heard in
    // lang (its tracks known: read from its file or MaxVol's); else the biggest whose tracks aren't known (it may have
    // lang: the addon listed it under it); else the biggest known to have none in lang. A bootleg never (Sources.picked).
    static Sources.Source pick(List<Sources.Source> found, String prefer, Set<String> refused, String lang) {
        Sources.Source inLang = null, unknown = null, other = null;
        for (Sources.Source s : found) {
            if (s.cached() != 1 || !Sources.picked(s) || Sources.refused(s, refused)) continue;
            if (s.hash().equals(prefer)) return s;
            List<String> heard = heard(s);
            if (heard.contains(lang)) inLang = inLang == null ? s : inLang;
            else if (heard.isEmpty()) unknown = unknown == null ? s : unknown;
            else other = other == null ? s : other;
        }
        return inLang != null ? inLang : unknown != null ? unknown : other;
    }

    // The languages of a release's audio tracks as known: read from its file, else MaxVol's (its ffprobe); none: not
    // read, or nothing readable (an .avi, tracks with no language said).
    static List<String> heard(Sources.Source s) {
        List<Sources.Track> tracks = Sources.fileRead(s) ? s.audio() : s.maxvol();
        List<String> out = new ArrayList<>();
        if (tracks != null) for (Sources.Track t : tracks) if (!t.lang().isEmpty() && !out.contains(t.lang())) out.add(t.lang());
        return out;
    }

    // A name being typed: its first letter a capital, 12 at most.
    static String type(String name, String key) {
        if (name.length() >= 12) return name;
        return name + (name.isEmpty() ? key.toUpperCase(Locale.ROOT) : key);
    }
}
