package local.lampanative;

import java.util.List;

class SourcesTest {
    // The worker's live answer for Dune: Part Two, RU/UA, trimmed to one row.
    static final String JSON = """
        {"streams": [["9c1cf8aa4f0a00fda70d149238e7d0fe0b352a00", 0, "Dune.Part.Two.2024.2160p.UHD.BDREMUX.mkv",
                      ["4K", "DV", "HDR", "REMUX"], "69.35 GB", 359, "Rutracker", ["RU", "UA", "EN"], 1]],
         "next": 8, "total": 39, "languages": [["RU", 39], ["UA", 33], ["EN", 100]]}""";

    void testParsesAPage() throws Exception {
        Sources.Page p = Sources.parse(JSON);
        assert p.streams().equals(List.of(new Sources.Source("9c1cf8aa4f0a00fda70d149238e7d0fe0b352a00", 0,
            "Dune.Part.Two.2024.2160p.UHD.BDREMUX.mkv", List.of("4K", "DV", "HDR", "REMUX"), "69.35 GB", 359,
            "Rutracker", List.of("RU", "UA", "EN"), 1, null, null))) : p.streams();
        assert p.next() == 8 && p.total() == 39 : p;
        assert p.languages().equals(List.of(new Sources.Language("RU", 39), new Sources.Language("UA", 33),
            new Sources.Language("EN", 100))) : p.languages();
    }

    // The row a source list focuses: the release asked for (Continue), else the first.
    void testFocus() {
        java.util.function.Function<String, Sources.Source> src = h -> new Sources.Source(h, 0, "", List.of(), "", 0,
            "", List.of(), 1, null, null);
        List<Sources.Source> list = List.of(src.apply("a"), src.apply("b"), src.apply("c"));
        assert Sources.focus(list, "c") == 2;
        assert Sources.focus(list, "x") == 0 && Sources.focus(list, null) == 0;
    }

    // Torrentio refused the worker (its 502) lately: the stick asks it for 10 minutes, every page.
    void testFallsBack() {
        assert Sources.fallsBack(502) : "Torrentio refused the worker";
        assert !Sources.fallsBack(500) && !Sources.fallsBack(404) && !Sources.fallsBack(400);
    }

    // The languages offered with no list's counts: the defaults first, then the ones chosen, each once.
    void testUncounted() {
        assert Sources.uncounted("").equals(List.of(new Sources.Language("RU", -1), new Sources.Language("UA", -1),
            new Sources.Language("EN", -1)));
        assert Sources.uncounted("BG,RU").equals(List.of(new Sources.Language("RU", -1), new Sources.Language("UA", -1),
            new Sources.Language("EN", -1), new Sources.Language("BG", -1))) : Sources.uncounted("BG,RU");
    }

    // Play got TorBox's 202 (downloading): that title's list past the HTTP cache for 10 minutes.
    void testFresh() {
        assert !Sources.fresh(null, 5_000_000);
        assert Sources.fresh(1_000_000L, 1_000_000 + 599_000);
        assert !Sources.fresh(1_000_000L, 1_000_000 + 600_000);
    }

    void testRefusedLately() {
        assert !Sources.refusedLately(0, 5_000_000);
        assert Sources.refusedLately(1_000_000, 1_000_000 + 599_000);
        assert !Sources.refusedLately(1_000_000, 1_000_000 + 600_000);
    }

    void testUrls() {
        assert Sources.url("tt15239678", 0, 0, "RU,UA", 0).equals(Home.worker + "/streams/movie/tt15239678?lang=RU,UA");
        assert Sources.url("tt10919420", 1, 2, "RU,UA", 8)
            .equals(Home.worker + "/streams/series/tt10919420/1/2?lang=RU,UA&from=8");
        assert Sources.url("tt1", 0, 0, "", 0).endsWith("/streams/movie/tt1?lang=") : "empty = every language";
        assert Sources.path("tt1", 1, 2, "RU", 0).equals("/streams/series/tt1/1/2?lang=RU") : "for ask(): POST";
        // the stick asks the streams addon itself when the worker can't (429)
        assert Sources.addon("https://a.example/", "tt1", 0, 0).equals("https://a.example/stream/movie/tt1.json");
        assert Sources.addon("https://a.example/c=x", "tt2", 1, 2).equals("https://a.example/c=x/stream/series/tt2:1:2.json");
    }

    // The second line of a row: size, tracker, audio languages; seeders only when TorBox doesn't have it cached
    // (then TorBox has to download it, and seeders say how fast; a cached one streams from TorBox's copy).
    void testDetails() throws Exception {
        Sources.Source s = Sources.parse(JSON).streams().get(0);
        assert Sources.details(s, true).equals("69.35 GB · Rutracker · RU UA EN") : Sources.details(s, true);
        for (int cached : new int[] {0, -1}) {
            Sources.Source other = new Sources.Source(s.hash(), s.fileIdx(), s.title(), s.badges(), s.size(), s.seeders(),
                s.tracker(), s.languages(), cached, null, null);
            assert Sources.details(other, true).equals("69.35 GB · 359 seeders · Rutracker · RU UA EN") : Sources.details(other, true);
        }
        assert Sources.cachedLabel(1).equals("⚡\uFE0E Cached") && Sources.cachedLabel(0).equals("Not cached");
        assert Sources.cachedLabel(-1).isEmpty() : "unknown: say nothing";
        Sources.Source bare = new Sources.Source("h", 0, "t", List.of(), "1 GB", 5, "1337x", List.of(), 1, null, null);
        assert Sources.details(bare, true).equals("1 GB · 1337x") : "no languages, no trailing dot: " + Sources.details(bare, true);
    }

    void testBadgeColorsByKind() {
        assert Sources.badgeColor("DV") == Sources.VISION;
        assert Sources.badgeColor("HDR") == Sources.HDR && Sources.badgeColor("HDR10+") == Sources.HDR;
        assert Sources.badgeColor("REMUX") == Sources.REMUX;
        for (String audio : List.of("Atmos", "TrueHD", "DTS", "DD+", "DD")) assert Sources.badgeColor(audio) == Sources.AUDIO;
        for (String other : List.of("4K", "1080p", "720p", "HEVC", "AV1", "new")) assert Sources.badgeColor(other) == Sources.PLAIN;
    }

    // The language setting: "RU,UA" by default, "" for all; toggling keeps the order the codes were added in.
    void testToggleLanguages() {
        assert Sources.toggle("RU,UA", "EN").equals("RU,UA,EN");
        assert Sources.toggle("RU,UA,EN", "UA").equals("RU,EN");
        assert Sources.toggle("RU", "RU").isEmpty() : "none left = all";
        assert Sources.toggle("", "EN").equals("EN") : "from all languages to one";
    }

    // The picker's tick marks.
    void testSelected() {
        assert Sources.selected("RU,UA", "UA") && !Sources.selected("RU,UA", "EN");
        assert !Sources.selected("RU,UAE", "UA") : "whole codes only";
        assert !Sources.selected("", "RU") : "all languages: nothing ticked, the All row says so";
    }

    // DDD's audio for this film (its audio_lang extra): Russian first when RU or UA is picked; else DDD's own setting.
    void testAudioLanguages() {
        assert Sources.audio("RU,UA").equals("ru,uk");
        assert Sources.audio("UA,EN,RU").equals("ru,uk") : "Russian first whatever the order";
        assert Sources.audio("UA").equals("uk");
        assert Sources.audio("EN").isEmpty() && Sources.audio("").isEmpty() : "no RU/UA: DDD decides";
    }

    // ▶ Play's pick: the biggest cached, never a disc; its line.
    void testBest() {
        Sources.Source disc = new Sources.Source("a", 0, "Disc", List.of("Disc", "4K"), "90 GB", 9, "x", List.of("RU"), 1, null, null);
        Sources.Source big = new Sources.Source("b", 0, "Big", List.of("4K", "DV", "REMUX", "HEVC", "Atmos"), "74.3 GB", 9, "x",
            List.of("RU"), 0, null, null);
        Sources.Source cached = new Sources.Source("c", 0, "Cached", List.of("4K", "DV", "HDR", "DD+"), "21.7 GB", 9, "x",
            List.of("RU", "UA"), 1, null, null);
        assert Sources.best(List.of(disc, big, cached), java.util.Set.of()) == cached;
        assert Sources.best(List.of(disc, big), java.util.Set.of()) == null;
        Sources.Source cinema = new Sources.Source("c", 0, "Film.DCP.mov", List.of("Cinema"), "182 GB", 9, "x", List.of("RU"), 1, null, null);
        assert Sources.best(List.of(cinema, cached), java.util.Set.of()) == cached; // Zootopia 2's DCP master was picked biggest-first
        assert Kids.pick(List.of(cinema, cached), "c", java.util.Set.of(), "RU") == cached; // nor when it is the one remembered
        Sources.Source stereo = new Sources.Source("s", 0, "TheHouseOfMagic(2013)3D-halfOU.mkv", List.of("3D", "1080p"), "30 GB",
            9, "x", List.of("RU"), 1, null, null);
        assert Sources.best(List.of(stereo, cached), java.util.Set.of()) == cached : "The House of Magic's 3D releases were tried first";
        assert Kids.pick(List.of(stereo, cached), "s", java.util.Set.of(), "RU") == cached && !Sources.autoplays(stereo, true, "s", java.util.Set.of());
        Sources.Source bootleg = new Sources.Source("b", 0, "Film.2026.mkv", List.of("Bootleg", "1080p"), "40 GB", 9, "x",
            List.of("RU"), 1, null, null);
        assert Sources.best(List.of(bootleg, cached), java.util.Set.of()) == cached && !Sources.autoplays(bootleg, true, "b", java.util.Set.of())
            : "the worker's Bootleg badge: never picked for anyone";
        // /play refused it as a disc's stream (422) after the page picked it: ▶ Play lists the sources instead. Keyed by
        // torrent and file: the pack's other files aren't refused
        java.util.Set<String> refused = java.util.Set.of(Sources.refusal("c", 0));
        assert Sources.refusal("c", 0).equals("c/0");
        assert Sources.refused(cached, refused) && !Sources.refused(cached, java.util.Set.of());
        assert !Sources.refused(cached, java.util.Set.of(Sources.refusal("c", 3))) : "another file of it";
        Sources.Source next = new Sources.Source("n", 0, "Next", List.of("1080p"), "9 GB", 9, "x", List.of("RU"), 1, null, null);
        assert Sources.best(List.of(cached, next), refused) == next : "the next cached release, not the refused one again";
        assert Sources.best(new Sources.Page(List.of(), 0, 0, List.of(), cached), refused) == null : "nor the worker's pick";
        assert !Sources.readsAudio(cinema, false, "", 3); // no MKV or MP4 in it to read
        java.util.Set<String> none = java.util.Set.of();
        assert !Sources.autoplays(cinema, true, "c", none) && !Sources.autoplays(disc, true, "a", none)
            && Sources.autoplays(cached, true, cached.hash(), none) && !Sources.autoplays(cached, false, cached.hash(), none);
        // Continue onto a season pack's .m2ts episode /play refused: the list stays, no autoplay into the same 422
        assert !Sources.autoplays(cached, true, cached.hash(), java.util.Set.of(Sources.refusal("c", 0)));
        assert Sources.picture(big).equals(List.of("4K", "DV", "REMUX"));
        assert Sources.playsText(cached, "RU").equals("4K DV HDR · RU UA · ⚡\uFE0E cached, 21.7 GB")
            : Sources.playsText(cached, "RU");
        List<String> many = List.of("EN", "JP", "RU", "IT", "UA", "FR");
        assert Sources.tracks(many, "RU,UA").equals("RU UA +4") : Sources.tracks(many, "RU,UA");
        assert Sources.tracks(many, "").equals("EN JP RU +3") : Sources.tracks(many, "");
        assert Sources.tracks(many, "DE").equals("EN JP RU +3");
    }

    // The worker's best: a cached one past the first page's rows (Arrival's at row 9) is ▶ Play's when none of the rows is.
    void testBestPastTheFirstRows() throws Exception {
        String cold = JSON.replace(", 1]],", ", 0]],");
        assert Sources.best(Sources.parse(cold), java.util.Set.of()) == null && Sources.parse(cold).best() == null : "an old worker: none";
        Sources.Page p = Sources.parse(cold.replace("\"next\"", "\"best\": [\"bb\", 2, \"Arrival.mkv\", [\"1080p\"], \"9 GB\", 4, "
            + "\"x\", [\"RU\"], 1, null, null], \"next\""));
        assert Sources.best(p, java.util.Set.of()).hash().equals("bb") && Sources.best(p, java.util.Set.of()).fileIdx() == 2 && Sources.best(p, java.util.Set.of()).audio() == null : p;
        Sources.Page first = Sources.parse(JSON.replace("\"next\"", "\"best\": [\"bb\", 2, \"A\", [], \"9 GB\", 4, \"x\", [], 1], \"next\""));
        assert Sources.best(first, java.util.Set.of()).hash().startsWith("9c1c") : "a row's own first";
    }

    // TorBox not answering: every row's cached -1. Not "nothing cached".
    void testUnchecked() throws Exception {
        Sources.Source s = Sources.parse(JSON).streams().get(0);
        Sources.Source unknown = new Sources.Source("u", 0, "", List.of(), "", 0, "", List.of(), -1, null, null);
        assert Sources.unchecked(List.of(unknown, unknown)) && !Sources.unchecked(List.of(unknown, s));
        assert !Sources.unchecked(List.of()) : "nothing listed: nothing to check";
    }

    void testFound() {
        assert Sources.found(12).equals("12 found · biggest first, Disc, Cinema, 3D last") : Sources.found(12);
        assert Sources.found(100).equals("100 found · biggest first, Disc, Cinema, 3D last");
        assert Sources.found(340).equals("340 found · the biggest 100, Disc, Cinema, 3D last") : Sources.found(340);
    }

    // Read audio (the worker's /audio, or a /streams row's 10th field): Dune: Part Two's remux and Wakanda Forever's
    // MP4 as the worker read them from TorBox (2026-11-09).
    static final String DUNE = """
        [["RU","DD+",6,0,"Дубляж Bravo Records Georgia / Movie Dubbing"],["RU","DD",6,0,"Дубляж Red Head Sound"],
         ["RU","DD",2,0,"Дубляж Jaskier"],["RU","DD+",6,0,"MVO LostFilm"],["UA","DD",6,0,"Дубляж Postmodern"],
         ["EN","TrueHD",8,1,"Original"],["EN","DD",6,0,"Original Core"],["EN","AC3",2,0,"Commentary by the director"]]""";
    static final String WAKANDA = """
        [["RU","DD",6,0,"Dub, MovieDalen"],["RU","DD+",8,0,"MVO, HDrezka Studio"],["RU","DD",6,0,"MVO, TVShows"],
         ["UA","DD",6,0,"Dub, LeDoyen"],["EN","DD+",6,1,"Original"]]""";

    static List<Sources.Track> tracks(String json) throws Exception {
        return Sources.tracks(new org.json.JSONArray(json));
    }

    void testParsesReadAudio() throws Exception {
        Sources.Page p = Sources.parse(JSON.replace(", 1]],", ", 1, " + DUNE + "]],"));
        assert p.streams().get(0).audio().size() == 8 : p.streams().get(0);
        assert p.streams().get(0).audio().get(5).equals(new Sources.Track("EN", "TrueHD", 8, true, "Original"));
        assert Sources.parse(JSON).streams().get(0).audio() == null : "not read yet";
        assert Sources.parse(JSON.replace(", 1]],", ", 1, null]],")).streams().get(0).audio() == null;
        Sources.Source both = Sources.parse(JSON.replace(", 1]],", ", 1, null, " + WAKANDA + "]],")).streams().get(0);
        assert both.audio() == null && both.maxvol().size() == 5 : both;
        assert both.withAudio(tracks(DUNE)).maxvol() == both.maxvol() : "a read keeps MaxVol's";
    }

    // Per language shown (picked ones, then English), its best track: Atmos, more channels, the better codec;
    // commentaries never.
    void testAudioChips() throws Exception {
        assert Sources.audioChips(tracks(DUNE), "RU,UA").equals(List.of("RU DD+ 5.1", "UA DD 5.1", "EN TrueHD Atmos"))
            : Sources.audioChips(tracks(DUNE), "RU,UA");
        assert Sources.audioChips(tracks(WAKANDA), "RU,UA").equals(List.of("RU DD+ 7.1", "UA DD 5.1", "EN DD+ Atmos"))
            : Sources.audioChips(tracks(WAKANDA), "RU,UA");
        assert Sources.audioChips(tracks(WAKANDA), "").equals(List.of("RU DD+ 7.1", "EN DD+ Atmos")) : "every language";
        assert Sources.audioChips(tracks(WAKANDA), "EN").equals(List.of("EN DD+ Atmos"));
        List<Sources.Track> commentaryOnly = List.of(new Sources.Track("EN", "DD", 2, false, "Commentary"));
        assert Sources.audioChips(commentaryOnly, "RU").isEmpty();
        assert Sources.layout(7).equals("6.1") && Sources.layout(3).equals("3ch");
    }

    // Read: the name's audio guesses (Atmos, DD+…) give way to the tracks per language, the languages leave the
    // details (the chips say them); not read: as before.
    void testChipsOnARow() throws Exception {
        Sources.Source s = new Sources.Source("h", 0, "Dune.mkv", List.of("4K", "DV", "HEVC", "Atmos", "DD+"), "38 GB", 9,
            "Rutracker", List.of("RU", "UA", "EN"), 1, null, null);
        assert Sources.heard(s, "RU,UA").isEmpty() : "not read, not on MaxVol";
        assert Sources.badges(s, false).equals(s.badges());
        assert Sources.badges(s, true).equals(List.of("4K", "DV", "HEVC")) : "the name's audio guesses go";
        assert !Sources.fileRead(s) && Sources.fileRead(s.withAudio(tracks(DUNE)));
        Sources.Source onlyMaxvol = new Sources.Source("h", 0, "", List.of(), "", 0, "", List.of(), 1, null, tracks(DUNE));
        assert !Sources.fileRead(onlyMaxvol) : "MaxVol alone: the name's Atmos chip stays (its ffprobe can't see Atmos)";
        List<String> dune = List.of("RU DD+ 5.1", "UA DD 5.1", "EN TrueHD Atmos");
        assert Sources.heard(s.withAudio(tracks(DUNE)), "RU,UA").equals(dune);
        Sources.Source mv = new Sources.Source("h", 0, "", List.of(), "", 0, "", List.of(), 1, null, tracks(DUNE));
        assert Sources.heard(mv, "RU,UA").equals(dune) : "not read: MaxVol's";
        assert Sources.heard(mv.withAudio(tracks(WAKANDA)), "RU,UA").equals(List.of("RU DD+ 7.1", "UA DD 5.1", "EN DD+ Atmos"))
            : "they differ: the file's, one set, no source named";
        assert Sources.details(s, false).equals("38 GB · Rutracker") : Sources.details(s, false);
        assert Sources.audioChips(List.of(), "RU,UA").isEmpty() : "read, not MKV/MP4: as if not read";
        assert Sources.badgeColor("RU DD+ 7.1") == Sources.AUDIO && Sources.badgeColor("HEVC") == Sources.PLAIN;
        assert Sources.audioPath(s).equals("/audio/h?file=0&name=Dune.mkv");
        assert Sources.readsAudio(s, false, null, 1) && !Sources.readsAudio(s, false, null, 0) : "while reads last";
        assert !Sources.readsAudio(s, true, "h", 1) && Sources.readsAudio(s, true, "x", 1) : "autoplay's: Play reads it";
        assert !Sources.readsAudio(s.withAudio(List.of()), false, null, 1) : "read before";
        Sources.Source disc = new Sources.Source("d", 0, "Film.ISO", List.of("4K", "Disc"), "60 GB", 9, "Rutracker",
            List.of("EN"), 1, null, null);
        assert !Sources.readsAudio(disc, false, null, 1) : "a disc has no MKV or MP4 to read";
        Sources.Source bootleg = new Sources.Source("b", 0, "Film.2026.TELESYNC.mkv", List.of("Bootleg", "1080p"), "4 GB", 9,
            "Rutracker", List.of("RU"), 1, null, null);
        assert Sources.readsAudio(bootleg, false, null, 1) && Sources.plays(bootleg) && !Sources.picked(bootleg)
            : "a bootleg's .mkv plays and is read (its chips, chosen by hand), never picked";
        assert !Sources.readsAudio(new Sources.Source("h", 0, "", List.of(), "", 0, "", List.of(), 0, null, null), false,
            null, 1) : "cached only";
        Sources.Source spaced = new Sources.Source("h", 2, "Дюна 2 [4K].mkv", List.of(), "", 0, "", List.of(), 1, null, null);
        assert Sources.audioPath(spaced).equals("/audio/h?file=2&name=%D0%94%D1%8E%D0%BD%D0%B0+2+%5B4K%5D.mkv")
            : Sources.audioPath(spaced);
    }

    // Story so far goes in the first audio language picked; English or any language: English.
    void testStoryLang() {
        assert Sources.storyLang("RU,UA").equals("RU") && Sources.storyLang("UA").equals("UA");
        assert Sources.storyLang("") == null && Sources.storyLang("RU,EN") == null;
    }
}
