package local.lampanative;

import java.util.List;

class KidsTest {
    private static final long MIN = 60_000;
    private static final byte[] SALT = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, -16};
    private static final Home.Card FILM = new Home.Card(1, "movie", "Paddington 2", "2017", "/p.jpg", 78, "/b.jpg");
    private static final Home.Card SHOW = new Home.Card(1, "tv", "Bluey", "2018", "/q.jpg", 85, "");

    void testPin() {
        String kept = Kids.hash("1234", SALT);
        assert kept.startsWith("0102030405060708090a0b0c0d0e0ff0:") && kept.length() == 33 + 64 : kept;
        assert Kids.matches("1234", kept);
        assert !Kids.matches("1235", kept) && !Kids.matches("", kept) && !Kids.matches("12345", kept);
        assert !kept.equals(Kids.hash("1234", new byte[16])) : "the salt counts";
        for (String none : new String[] {null, "", ":", "zz:zz", kept.substring(0, 40)}) assert !Kids.matches("1234", none) : none;
    }

    void testPinWaits() {
        for (int wrong = 0; wrong <= 4; wrong++) assert Kids.waitMs(wrong, 1000, 1000) == 0 : wrong;
        assert Kids.waitMs(5, 1000, 1000) == MIN;
        assert Kids.waitMs(5, 1000, 1000 + MIN - 1) == 1;
        assert Kids.waitMs(5, 1000, 1000 + MIN) == 0;
        assert Kids.waitMs(6, 0, 0) == 2 * MIN && Kids.waitMs(7, 0, 0) == 4 * MIN && Kids.waitMs(9, 0, 0) == 15 * MIN;
        assert Kids.waitMs(1_000_000, 0, 0) == 15 * MIN;
        assert Kids.waitMs(5, 500_000, 10) == MIN : "rebooted: the whole wait, not none";
        assert Kids.waitText(1).equals("Too many tries. Wait 1 minute.");
        assert Kids.waitText(2 * MIN).equals("Too many tries. Wait 2 minutes.");
    }

    // The clock moved back: the latest day's count stays; a later day starts anew.
    void testDay() {
        Kids.Day d = new Kids.Day(100, 0, 0).on(100);
        assert d.left(90) == 90 * MIN;
        d = d.played(20 * MIN);
        assert d.left(90) == 70 * MIN && d.on(100).equals(d);
        assert d.on(99).left(90) == 70 * MIN && d.on(5).left(90) == 70 * MIN : "back: no time given";
        assert d.on(101).left(90) == 90 * MIN;
        assert d.on(99).played(MIN).on(100).left(90) == 69 * MIN : "back and forth: still the same day's";
        assert d.started(100).equals(d) && d.started(50).left(90) == 90 * MIN : "a grown-up starts Kids: a wrong clock's day goes";
        assert d.played(69 * MIN + 1).left(90) == 0 : "the last minute's rest is none";
        assert d.played(500 * MIN).left(90) == 0;
        assert d.spent(90).left(90) == 0 && d.spent(90).more(90).left(90) == 30 * MIN;
        assert d.more(90).left(90) == 100 * MIN : "+30 on top of what is left";
        assert d.played(500 * MIN).more(90).left(90) == 30 * MIN : "over the day's: 30 from now all the same";
        assert d.played(500 * MIN).spent(90).usedMs() == 520 * MIN;
        assert Kids.Day.of(d.more(90).save()).equals(d.more(90));
        for (String bad : new String[] {"", "x", "1 2", "1 2 z"}) assert Kids.Day.of(bad).equals(new Kids.Day(0, 0, 0)) : bad;
        assert Kids.Day.of("").on(20_000).left(90) == 90 * MIN;
    }

    // Between two reports: how far the position moved, never more than the time that passed.
    void testPlayed() {
        assert Kids.played(10_000, 40_000, true, 0, 30_000, true) == 30_000;
        assert Kids.played(10_000, 40_000, true, 0, 600_000, true) == 30_000 : "paused nine minutes";
        assert Kids.played(10_000, 10_000, true, 0, 600_000, true) == 0 : "paused all along";
        assert Kids.played(10_000, 1_210_000, true, 0, 30_000, true) == 30_000 : "skipped 20 minutes on";
        assert Kids.played(900_000, 0, true, 0, 30_000, true) == 30_000 : "rewound: a report's time";
        assert Kids.played(900_000, 0, true, 0, 9_000_000, true) == 30_000 : "and no more after a pause";
        assert Kids.played(1_300_000, 5_000, false, 0, 20_000, true) == 20_000 : "the next episode";
        assert Kids.played(0, 20_000, true, 9_000_000, 5_000, true) == 20_000 : "rebooted between";
        assert Kids.played(0, 2_000_000, true, 9_000_000, 5_000, true) == Kids.REPORT_MS;
        // stock DDD reports nothing: its answer alone
        assert Kids.played(0, 3_000_000, true, 0, 9_000_000, false) == 3_000_000 : "one file: how far it went";
        assert Kids.played(0, 5_000, false, 0, 7_200_000, false) == 7_200_000 : "another episode: all that passed";
        assert Kids.played(600_000, 0, true, 0, 7_200_000, false) == 7_200_000 : "rewound before closing: the same";
    }

    void testTexts() {
        assert Kids.time(30).equals("30m") && Kids.time(60).equals("1h") && Kids.time(90).equals("1h 30m");
        assert Kids.leftToday(70 * MIN).equals("1h 10m left today") : Kids.leftToday(70 * MIN);
        assert Kids.leftToday(0).equals("No time left today");
        assert Ask.clock(2_890_000).equals("48:10") && Ask.clock(3_723_000).equals("1:02:03") && Ask.clock(5_000).equals("0:05");
        assert Kids.order("BG,RU").equals("Bulgarian, then Russian") && Kids.order("RU").equals("Russian");
        assert Kids.audio("BG,RU").equals("bg,ru");
        assert Kids.rules("Kids", 90, "BG,RU").equals("Kids' day: 1h 30m, rated up to PG, Bulgarian then Russian audio.");
        assert Kids.rules("Mia", 60, "RU").equals("Mia's day: 1h, rated up to PG, Russian audio.");
        assert Kids.nextLimit(90) == 120 && Kids.nextLimit(180) == 30;
        assert Kids.nextLangs("BG,RU").equals("RU,BG") && Kids.nextLangs("RU").equals("BG,RU");
        assert Kids.type("", "a").equals("A") && Kids.type("A", "b").equals("Ab") && Kids.type("abcdefghijkl", "m").length() == 12;
    }

    private static Kids.Entry film(int time, int percent) {
        return new Kids.Entry(FILM, "BG", 0, 0, 0, 0, time, 6000, percent);
    }

    void testEntries() {
        Kids.Entry show = new Kids.Entry(SHOW, "RU", 2, 3, 2, 4, 0, 0, 0);
        List<Kids.Entry> all = Kids.start(Kids.start(List.of(), film(0, 0)), show);
        assert all.get(0).equals(show) && all.size() == 2 : "movie_1 and tv_1 are two";
        all = Kids.at(all, "movie_1", 0, 0, new long[] {1980, 6000, 33});
        assert all.get(1).line().equals("Bulgarian dub · 1h 7m left") : all.get(1).line();
        all = Kids.start(all, film(0, 0)); // played again: in front, where it was
        assert all.get(0).percent() == 33 && all.get(1).equals(show);
        assert show.line().equals("Russian dub · S2 E3") : show.line();
        all = Kids.at(all, "tv_1", 2, 3, new long[] {100, 820, 12});
        assert all.get(1).line().equals("Russian dub · S2 E3 · 12m left") : all.get(1).line();
        all = Kids.at(all, "tv_1", 2, 3, new long[] {800, 820, 97});
        assert all.get(1).line().equals("Russian dub · up next") && !all.get(1).over();
        assert Kids.at(all, "tv_1", 2, 4, new long[] {800, 820, 97}).get(1).over() : "the series' last";
        assert film(5900, 98).over() && !film(0, 0).over();
        assert Kids.start(all, new Kids.Entry(SHOW, "BG", 2, 4, 2, 4, 0, 0, 0)).get(0).percent() == 0 : "another episode: from its start";
        assert Kids.entries(Kids.save(all)).equals(all);
        for (String bad : new String[] {"", "x", "[[1]]", "[[\"x\",\"movie\",\"n\",\"y\",\"p\",\"1\",\"b\",\"BG\",0,0,0,0,0,0,0]]"}) {
            assert Kids.entries(bad).isEmpty() : bad;
        }
        List<Kids.Entry> many = List.of();
        for (int i = 0; i < 30; i++) many = Kids.start(many, new Kids.Entry(new Home.Card(i, "movie", "n", "", "", 0, ""), "BG", 0, 0, 0, 0, 0, 0, 0));
        assert many.size() == Kids.KEPT && many.get(0).card().id() == 29;
    }

    // Home's Continue row is drawn by the code that draws /mine's.
    void testMine() throws Exception {
        assert Kids.mine(List.of()).isEmpty() && Kids.mine(List.of(film(5900, 98))).isEmpty();
        String body = Kids.mine(List.of(film(1980, 33), new Kids.Entry(SHOW, "RU", 1, 1, 9, 9, 800, 820, 97)));
        List<Home.Row> rows = Home.parse(body);
        assert rows.size() == 1 && rows.get(0).title().equals("Continue") && rows.get(0).cards().equals(List.of(FILM, SHOW)) : rows;
        Cub.Mine mine = Cub.Mine.parse(body);
        assert mine.percent().get("movie_1").equals("33") && mine.percent().get("tv_1") == null;
        assert mine.next().get("tv_1").equals("Russian dub · up next");
        assert mine.grades().isEmpty() && mine.list().isEmpty();
    }

    void testPoints() {
        Timeline.Point p = new Timeline.Point(600, 5400, 11);
        assert Kids.point(Kids.save(p)).equals(p) && Kids.point("x") == null && Kids.point("1 2") == null;
    }

    // A child's film left near its end offers Resume at … as the grown-ups' does: the point keeps when it was saved, and
    // Resume starts there (the point alone starts it over at 90 %).
    void testResumeNearTheEnd() {
        long now = 1_798_200_000_000L;
        Timeline.Point left = Kids.point(Kids.save(new Timeline.Point(4810, 5108, 94, now - 60_000)));
        assert left.updated() == now - 60_000 && Timeline.nearEnd(left, now) : left;
        assert Kids.point("4810 5108 94").updated() == 0 : "kept before: not known, not offered";
        assert Timeline.startMs(left.time(), left.percent()) == 0 : "Start over (Resume at … passes its own fromMs)";
        assert Timeline.startMs(600, 11) == 600_000;
    }

    // Only a clear yes opens a title.
    void testRefusal() {
        assert Kids.refusal(200, "{\"ok\": true}", "Em") == null;
        assert Kids.refusal(200, "{\"ok\": false, \"why\": \"rating\"}", "Kids").equals("This one isn't in Kids yet. Pick another.");
        for (Object[] x : new Object[][] {{200, "{}"}, {200, "<html>"}, {500, "{\"ok\": true}"}, {403, ""}, {0, "{\"ok\": true}"}}) {
            assert Kids.refusal((int) x[0], (String) x[1], "Kids").startsWith("Can't check") : x[1];
        }
    }

    void testRoutes() {
        assert Kids.home("https://w", "BG,RU").equals("https://w/kids/home?langs=BG,RU");
        assert Kids.check(SHOW, "RU").equals("/kids/check/tv/1?langs=RU");
        Home.worker = "https://w";
        assert Kids.search(Search.url("a b"), "BG").equals("https://w/kids/search?v=2&q=a+b&langs=BG") : Kids.search(Search.url("a b"), "BG");
        Home.worker = "";
    }

    // The page's film: nothing that leads away from it.
    void testPage() {
        Film f = new Film("Up", "Up", "2009", "An old man.", List.of(new Film.Score("RT", "98%", 98)), List.of(), "tt1", List.of(), "Pete Docter",
            List.of(new Film.Actor("Ed Asner", "Carl", "/a.jpg", 1)), "Up Collection", List.of(FILM), "abcdefgh", 96, List.of(FILM), "On Disney+", true, "PG");
        Film p = Kids.page(f);
        assert p.imdb().equals("tt1") && p.runtime() == 96 && p.overview().equals("An old man.");
        assert p.cast().isEmpty() && p.parts().isEmpty() && p.similar().isEmpty() && p.trailer().isEmpty() && p.where().isEmpty()
            && p.people().isEmpty() && p.scores().isEmpty();
    }

    void testKeyed() {
        Film f = new Film("Foo", "", "", "", List.of(), List.of(), "", List.of(), "", List.of(), "", List.of());
        Timeline.Episode e = Kids.keyed(List.of(new Timeline.Episode(1, 5, "", "f.mkv", "u")), f).get(0);
        assert e.key().equals(Timeline.key("Foo", 1, 5)) && e.url().equals("u") && e.name().equals("f.mkv");
    }

    private static Sources.Source source(String hash, int cached, int seeders, String... badges) {
        return new Sources.Source(hash, 0, hash, List.of(badges), "1 GB", seeders, "x", List.of("BG"), cached, null, null);
    }

    void testFind() throws Exception {
        List<Sources.Source> all = List.of(source("disc", 1, 9, "Disc"), source("big", 1, 9), source("same", 1, 9), source("cold", 0, 9));
        assert Kids.pick(all, "same", java.util.Set.of()).hash().equals("same") && Kids.pick(all, null, java.util.Set.of()).hash().equals("big");
        assert Kids.pick(all, "cold", java.util.Set.of()).hash().equals("big") : "last played, no longer cached";
        java.util.Map<String, Sources.Page> pages = new java.util.HashMap<>();
        pages.put("BG0", page(6, source("a", 0, 3)));
        pages.put("BG6", page(0, source("b", 0, 2), source("dead", 0, 0), source("disc", 0, 5, "Disc"), source("master", 0, 4, "Cinema"), source("?", -1, 5)));
        pages.put("RU0", page(6, source("c", 0, 9)));
        pages.put("RU6", page(0, source("d", 1, 9)));
        Kids.Pages from = (lang, at) -> pages.get(lang + at);
        assert Kids.find("BG,RU", null, java.util.Set.of(), from).equals(new Kids.Found(source("d", 1, 9), "RU")) : "cached in the next language, on its second page";
        pages.put("RU6", page(0));
        assert Kids.find("BG,RU", null, java.util.Set.of(), from).equals(new Kids.Found(source("b", 0, 2), "BG")) : "none cached: the first language's smallest";
        pages.put("BG6", page(0, source("e", 1, 1)));
        assert Kids.find("BG,RU", null, java.util.Set.of(), from).equals(new Kids.Found(source("e", 1, 1), "BG"));
        assert Kids.find("BG", null, java.util.Set.of(), (lang, at) -> page(0, source("dead", 0, 0))) == null;
        assert Kids.find("BG", null, java.util.Set.of(), (lang, at) -> page(0)) == null : "no releases: nothing, not an error";
        try {
            Kids.find("BG,RU", null, java.util.Set.of(), (lang, at) -> page(0, source("?", -1, 5)));
            assert false : "TorBox unchecked: not \"nothing ready\"";
        } catch (java.io.IOException e) {
            // KidsScreen: "Can't find it now. Try again."
        }
        // the first page's best (the worker's pick past its rows): taken without asking for the next page
        Sources.Page withBest = new Sources.Page(List.of(source("x", 0, 9)), 6, 20, List.of(), source("far", 1, 9));
        Kids.Pages once = (lang, at) -> {
            assert at == 0 : "no from=6";
            return withBest;
        };
        assert Kids.find("RU", null, java.util.Set.of(), once).equals(new Kids.Found(source("far", 1, 9), "RU"));
        assert Kids.find("RU", "far", java.util.Set.of(), once).source().hash().equals("far");
        // /play refused a release as a disc's stream (an .m2ts title in a pack the worker keeps): the next one, not the
        // same 422 on every press
        Kids.Pages two = (lang, at) -> page(0, source("m2ts", 1, 9), source("mkv", 1, 5));
        assert Kids.find("RU", null, java.util.Set.of(), two).source().hash().equals("m2ts");
        java.util.Set<String> refused = java.util.Set.of(Sources.refusal("m2ts", source("m2ts", 1, 9).fileIdx()));
        assert Kids.find("RU", "m2ts", refused, two).source().hash().equals("mkv") : "last played, but refused";
        assert Kids.find("RU", null, refused, once).source().hash().equals("far");
        Sources.Page alone = new Sources.Page(List.of(source("x", 0, 9)), 0, 1, List.of(), source("far", 1, 9));
        assert Kids.find("RU", null, java.util.Set.of(Sources.refusal("far", source("far", 1, 9).fileIdx())), (lang, at) -> alone)
            .source().hash().equals("x") : "the worker's pick refused: the seeded one, not it";
        java.util.Map<String, Sources.Page> other = java.util.Map.of("RU0", withBest, "RU6", page(0, source("last", 1, 9)));
        assert Kids.find("RU", "last", java.util.Set.of(), (lang, at) -> other.get(lang + at)).source().hash().equals("last")
            : "another one played last: looked for on the next page";
    }

    private static Sources.Page page(int next, Sources.Source... s) {
        return new Sources.Page(List.of(s), next, s.length, List.of(), null);
    }
}
