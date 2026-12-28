package local.lampanative;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The worker's /streams answer: one film's (or episode's) TorBox sources. Tested on the Mac (SourcesTest). */
final class Sources {
    static final int VISION = 0xff6a1b9a, HDR = 0xffa86400, REMUX = 0xff2e7d32, AUDIO = 0xff1565c0, PLAIN = 0xff455a64;

    /** cached: 1 TorBox has it (plays at once), 0 it doesn't, -1 unknown. audio: its tracks read from its file, null =
     *  not read yet; maxvol: as MaxVol lists them (its ffprobe), null = not there, or its own tracks are read. */
    record Source(String hash, int fileIdx, String title, List<String> badges, String size, int seeders, String tracker,
                  List<String> languages, int cached, List<Track> audio, List<Track> maxvol) {
        Source withAudio(List<Track> tracks) {
            return new Source(hash, fileIdx, title, badges, size, seeders, tracker, languages, cached, tracks, maxvol);
        }
    }

    /** An audio track read from the release's file (the worker's /audio): lang the app's code (RU, UA, EN; "" not
     *  said), codec (TrueHD, DTS-HD, DTS, DD+, DD, AAC…), channels, Atmos (TrueHD's 16 channels or E-AC-3's
     *  objects, from its first frame), and its name ("Дубляж Red Head Sound"). */
    record Track(String lang, String codec, int channels, boolean atmos, String name) {}

    record Language(String code, int releases) {}

    /** next: ask from=next for the rest, 0 when there is no more. total: all that match, the list has the first LISTED.
     *  best: the worker's pick past the first page's rows (a first page with no cached one that plays), else null. */
    record Page(List<Source> streams, int next, int total, List<Language> languages, Source best) {}

    static final int LISTED = 100; // the worker's MAX

    private Sources() {}

    // season 0 = a film. langs: "RU,UA", "" = every language.
    static String url(String imdb, int season, int episode, String langs, int from) {
        return url(imdb, season, episode, langs, from, "");
    }

    // more: what else the query says ("&heard=…": Kids.query)
    static String url(String imdb, int season, int episode, String langs, int from, String more) {
        return Home.worker + path(imdb, season, episode, langs, from, more);
    }

    static String path(String imdb, int season, int episode, String langs, int from) {
        return path(imdb, season, episode, langs, from, "");
    }

    static String path(String imdb, int season, int episode, String langs, int from, String more) {
        String what = season > 0 ? "series/" + imdb + "/" + season + "/" + episode : "movie/" + imdb;
        return "/streams/" + what + "?lang=" + langs + (from > 0 ? "&from=" + from : "") + more;
    }

    // The row a source list focuses: the release asked for (Continue: the one last played), else the first.
    static int focus(List<Source> streams, String hash) {
        for (int i = 0; hash != null && i < streams.size(); i++) {
            if (streams.get(i).hash().equals(hash)) return i;
        }
        return 0;
    }

    // The worker's 502 is Torrentio refusing it (TorBox failing only marks rows unknown): the stick asks Torrentio.
    static boolean fallsBack(int code) {
        return code == 502;
    }

    // A title whose Play got TorBox's 202 (startedAt; null: none) in the last 10 minutes (the worker's max-age): its
    // source list is read past the HTTP cache, so a finished download shows cached.
    static boolean fresh(Long startedAt, long now) {
        return startedAt != null && now - startedAt < 600_000;
    }

    // The streams addon refused the worker (its 502) in the last 10 minutes: the stick asks it itself, every page.
    // refusedAt: 0 = never.
    static boolean refusedLately(long refusedAt, long now) {
        return refusedAt > 0 && now - refusedAt < 600_000;
    }

    // The streams addon's own list (addon: its address, the worker's /addon), which the stick posts to the worker when
    // the addon refuses the worker (Torrentio's 429: Cloudflare's shared IPs).
    static String addon(String addon, String imdb, int season, int episode) {
        return addon.replaceAll("/+$", "") + "/stream/" + (season > 0 ? "series/" + imdb + ":" + season + ":" + episode
            : "movie/" + imdb) + ".json";
    }

    static Page parse(String json) throws JSONException {
        JSONObject o = new JSONObject(json);
        JSONArray rows = o.getJSONArray("streams"), langs = o.getJSONArray("languages");
        List<Source> streams = new ArrayList<>(rows.length());
        for (int i = 0; i < rows.length(); i++) streams.add(source(rows.getJSONArray(i)));
        List<Language> languages = new ArrayList<>(langs.length());
        for (int i = 0; i < langs.length(); i++) {
            languages.add(new Language(langs.getJSONArray(i).getString(0), langs.getJSONArray(i).getInt(1)));
        }
        JSONArray best = o.optJSONArray("best"); // none: a cached one is among the rows, or none at all
        return new Page(streams, o.getInt("next"), o.getInt("total"), languages, best == null ? null : source(best));
    }

    private static Source source(JSONArray r) throws JSONException {
        JSONArray audio = r.optJSONArray(9), maxvol = r.optJSONArray(10); // null: not read yet, not on MaxVol
        return new Source(r.getString(0), r.getInt(1), r.getString(2), strings(r.getJSONArray(3)),
            r.getString(4), r.getInt(5), r.getString(6), strings(r.getJSONArray(7)), r.getInt(8),
            audio == null ? null : tracks(audio), maxvol == null ? null : tracks(maxvol));
    }

    // The worker's [[lang, codec, channels, atmos, name], ...] (a /streams row's, or /audio's "tracks").
    static List<Track> tracks(JSONArray a) throws JSONException {
        List<Track> out = new ArrayList<>(a.length());
        for (int i = 0; i < a.length(); i++) {
            JSONArray t = a.getJSONArray(i);
            out.add(new Track(t.getString(0), t.getString(1), t.getInt(2), t.getInt(3) == 1, t.optString(4)));
        }
        return out;
    }

    // GET /audio/<hash>?file=&name= (ask(): the play token): a cached release's tracks, read from its file the first
    // time (~1-3 s, a TorBox add the worker budgets), at once after that. The file Play would pick.
    static String audioPath(Source s) {
        try { // the String charset form: (String, Charset) is Android 13's
            return "/audio/" + s.hash() + "?file=" + s.fileIdx() + "&name=" + URLEncoder.encode(s.title(), "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new AssertionError(e); // UTF-8 is always there
        }
    }

    static final List<String> NAMED_AUDIO = List.of("Atmos", "TrueHD", "DTS", "DD+", "DD");

    // Whether the row's tracks were read from its file: only then its name's audio guesses give way (MaxVol's ffprobe
    // can't see Atmos, so a "TrueHD.Atmos" name heard only by MaxVol keeps its Atmos chip).
    static boolean fileRead(Source s) {
        return s.audio() != null && !s.audio().isEmpty();
    }

    // A row's own chips (4K, DV, REMUX, HEVC…), and what its name says of its audio (Atmos, TrueHD, DTS, DD+, DD: some,
    // for any language) unless its file's tracks are read (fileRead; heard()'s chips follow then).
    static List<String> badges(Source s, boolean heard) {
        if (!heard) return s.badges();
        List<String> out = new ArrayList<>();
        for (String b : s.badges()) if (!NAMED_AUDIO.contains(b)) out.add(b);
        return out;
    }

    // Its audio chips (audioChips'): from its file when read, else MaxVol's.
    static List<String> heard(Source s, String langs) {
        List<String> file = audioChips(s.audio(), langs);
        return file.isEmpty() ? audioChips(s.maxvol(), langs) : file;
    }

    // Whether a row asks the worker to read its file's audio (GET /audio): cached, not read yet, while the list's
    // reads last (reads: the ones left), and not the release autoplay plays (Play reads that one itself).
    static boolean readsAudio(Source s, boolean autoplay, String prefer, int reads) {
        return s.cached() == 1 && s.audio() == null && plays(s) // no MKV or MP4 to read
            && !(autoplay && s.hash().equals(prefer)) && reads > 0;
    }

    // "RU DD+ 7.1", "EN TrueHD Atmos": per language, the picked ones in their order then English (the original),
    // its best track: Atmos, then more channels, then the better codec. Commentaries left out. langs "" (every
    // language): the release's first language and English. Not read (null): none.
    static List<String> audioChips(List<Track> audio, String langs) {
        if (audio == null) return List.of();
        List<String> order = codes(langs);
        if (order.isEmpty()) for (Track t : audio) if (!t.lang().isEmpty() && !commentary(t)) {
            order.add(t.lang());
            break;
        }
        if (!order.contains("EN")) order.add("EN");
        List<String> chips = new ArrayList<>();
        for (String lang : order) {
            Track best = null;
            for (Track t : audio) {
                if (t.lang().equals(lang) && !commentary(t) && (best == null || better(t, best))) best = t;
            }
            if (best != null) chips.add(lang + " " + best.codec() + " " + (best.atmos() ? "Atmos" : layout(best.channels())));
        }
        return chips;
    }

    private static final Pattern COMMENTARY = Pattern.compile("(?iu)comment|коммент");
    // Lossless first, then by how much each carries
    private static final List<String> CODECS = List.of("TrueHD", "DTS-HD", "FLAC", "PCM", "DD+", "DTS", "DD", "AAC",
        "Opus");

    private static boolean commentary(Track t) {
        return COMMENTARY.matcher(t.name()).find();
    }

    private static boolean better(Track a, Track b) {
        if (a.atmos() != b.atmos()) return a.atmos();
        if (a.channels() != b.channels()) return a.channels() > b.channels();
        return rank(a.codec()) < rank(b.codec());
    }

    private static int rank(String codec) {
        int i = CODECS.indexOf(codec);
        return i < 0 ? CODECS.size() : i;
    }

    static String layout(int channels) {
        return switch (channels) {
            case 8 -> "7.1";
            case 7 -> "6.1";
            case 6 -> "5.1";
            case 2 -> "2.0";
            case 1 -> "1.0";
            default -> channels + "ch";
        };
    }

    private static List<String> strings(JSONArray a) throws JSONException {
        List<String> out = new ArrayList<>(a.length());
        for (int i = 0; i < a.length(); i++) out.add(a.getString(i));
        return out;
    }

    // Seeders only matter when TorBox has to download it; a cached one streams from TorBox's own copy. The languages
    // unless audio chips say them (then the line fits).
    static String details(Source s, boolean languages) {
        String seeders = s.cached() == 1 ? "" : s.seeders() + " seeders · ";
        String langs = s.languages().isEmpty() || !languages ? "" : " · " + String.join(" ", s.languages());
        return s.size() + " · " + seeders + s.tracker() + langs;
    }

    // ⚡ from the symbols font (U+FE0E asks for the plain glyph): the color emoji one costs 18 MB on the stick for the
    // rest of the session (the emoji font read in, an 8 MB color glyph texture; measured).
    static final String BOLT = "⚡\uFE0E";

    static String cachedLabel(int cached) {
        return switch (cached) {
            case 1 -> BOLT + " Cached";
            case 0 -> "Not cached";
            default -> "";
        };
    }

    // ▶ Play's release (Settings → Play picks: Best cached): the first cached one, the list being biggest first; never
    // a whole disc or a cinema master (DDD can't play them) or a bootleg (picked), nor one /play refused this run (refused: refusal keys,
    // Playback.discs). null: none cached.
    static Source best(List<Source> streams, Set<String> refused) {
        for (Source s : streams) if (s.cached() == 1 && picked(s) && !refused(s, refused)) return s;
        return null;
    }

    // The same for a first page: its rows', else the worker's pick among the rest (best), so a cached release past the
    // first rows is found too.
    static Source best(Page p, Set<String> refused) {
        Source s = best(p.streams(), refused);
        return s != null ? s : p.best() != null && !refused(p.best(), refused) ? p.best() : null;
    }

    // A release /play refused as a disc's stream (422), by its torrent and file: one .m2ts title in a pack doesn't
    // refuse the pack's .mkv ones (the worker keeps their rows too).
    static String refusal(String hash, int fileIdx) {
        return hash + "/" + fileIdx;
    }

    static boolean refused(Source s, Set<String> refused) {
        return refused.contains(refusal(s.hash(), s.fileIdx()));
    }

    // TorBox didn't answer the check (cached -1 on every row: down, or no key): "nothing cached" isn't known then.
    static boolean unchecked(List<Source> streams) {
        return !streams.isEmpty() && streams.stream().allMatch(s -> s.cached() == -1);
    }

    // The list's head after the title: "12 found · biggest first, Disc, Cinema, 3D last" (those don't play here);
    // past LISTED, how many of them the list has.
    static String found(int total) {
        return total + " found · " + (total > LISTED ? "the biggest " + LISTED : "biggest first") + ", Disc, Cinema, 3D last";
    }

    // Continue's autoplay: the release remembered, unless it can't play (a master tried once isn't tried again), nor
    // the file /play refused (a season pack's .m2ts episode beside .mkv ones: the list stays to pick another)
    static boolean autoplays(Source s, boolean autoplay, String prefer, Set<String> refused) {
        return autoplay && picked(s) && s.hash().equals(prefer) && !refused(s, refused);
    }

    // Not a whole disc nor a cinema master (DCP, ProRes), nor 3D (both eyes in one frame): the worker's badges for what
    // the stick can't play.
    static boolean plays(Source s) {
        return !s.badges().contains("Disc") && !s.badges().contains("Cinema") && !s.badges().contains("3D");
    }

    // What is picked for someone (▶ Play, autoplay, Kids): one that plays, not a bootleg (filmed in a cinema, a telecine,
    // a screener): it plays, but nobody wants it picked for them; listed, it can still be chosen (its tracks read too).
    static boolean picked(Source s) {
        return plays(s) && !s.badges().contains("Bootleg");
    }

    private static final List<String> PICTURE = List.of("4K", "1080p", "720p", "DV", "HDR", "HDR10+", "REMUX");

    // A release's picture badges (4K, DV, HDR, REMUX): what "Plays …" shows; codecs and sound left out.
    static List<String> picture(Source s) {
        List<String> out = new ArrayList<>();
        for (String b : s.badges()) if (PICTURE.contains(b)) out.add(b);
        return out;
    }

    // The same in one line of plain text (≡ on a poster): "4K DV · RU · ⚡ cached, 74.3 GB".
    static String playsText(Source s, String langs) {
        String picture = String.join(" ", picture(s));
        return (picture.isEmpty() ? "" : picture + " · ") + tracks(s.languages(), langs) + " · " + BOLT + " cached, "
            + s.size();
    }

    // A release's audio on one line: all of a few; of many, the picked ones it has (none: its first three) and how
    // many more, "RU UA +25" (a remux can carry 27).
    static String tracks(List<String> all, String langs) {
        if (all.size() <= 4) return String.join(" ", all);
        List<String> shown = new ArrayList<>();
        for (String code : all) if (selected(langs, code)) shown.add(code);
        if (shown.isEmpty()) shown = all.subList(0, 3);
        return String.join(" ", shown) + " +" + (all.size() - shown.size());
    }

    static int badgeColor(String badge) {
        return switch (badge) {
            case "DV" -> VISION;
            case "HDR", "HDR10+" -> HDR;
            case "REMUX" -> REMUX;
            default -> NAMED_AUDIO.contains(badge) || badge.contains(" ") ? AUDIO : PLAIN; // " ": "RU DD+ 7.1"
        };
    }

    // The language setting, "RU,UA" by default: adds the code or takes it out. Nothing left = every language.
    static String toggle(String langs, String code) {
        List<String> list = codes(langs);
        if (!list.remove(code)) list.add(code);
        return String.join(",", list);
    }

    static boolean selected(String langs, String code) {
        return codes(langs).contains(code);
    }

    // Story so far's language (in the language heard): the first audio language picked, "RU"; null: English (English
    // among them, or any language)
    static String storyLang(String langs) {
        List<String> codes = codes(langs);
        return codes.isEmpty() || codes.contains("EN") ? null : codes.get(0);
    }

    // DDD's audio_lang for the picked languages: Russian first (then Ukrainian) when picked; "" = DDD's own setting.
    static String audio(String langs) {
        List<String> picked = codes(langs), audio = new ArrayList<>(2);
        if (picked.contains("RU")) audio.add("ru");
        if (picked.contains("UA")) audio.add("uk");
        return String.join(",", audio);
    }

    // The languages to pick from without a source list's counts (releases -1): the app's default ones, then those chosen.
    static List<Language> uncounted(String langs) {
        Set<String> codes = new LinkedHashSet<>(List.of("RU", "UA", "EN"));
        codes.addAll(codes(langs));
        List<Language> all = new ArrayList<>();
        for (String code : codes) all.add(new Language(code, -1));
        return all;
    }

    static List<String> codes(String langs) {
        List<String> list = new ArrayList<>(Arrays.asList(langs.split(",")));
        list.remove(""); // "".split(",") is [""]
        return list;
    }
}
