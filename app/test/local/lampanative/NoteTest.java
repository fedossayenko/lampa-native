package local.lampanative;

import java.util.List;
import org.json.JSONException;
import org.json.JSONObject;

class NoteTest {
    static final Home.Card ALONE = new Home.Card(771, "movie", "Home Alone", "1990", "/p", 77, "/b");

    void testAddressAndRequest() throws Exception {
        assert Note.path(Note.FACTS, ALONE, null).equals("/notes/movie/771/facts?lang=EN");
        assert Note.path(Note.ENDING, ALONE, "RU").equals("/notes/movie/771/ending?lang=RU");
        JSONObject o = new JSONObject(Note.body(Note.PARENTS, ALONE, "tt0099785", "RU", "Russian"));
        assert o.similar(new JSONObject("""
            {"kind": "parents", "type": "movie", "id": 771, "imdb": "tt0099785", "name": "Home Alone", "year": "1990",
             "lang": "RU", "language": "Russian"}""")) : o;
        assert new JSONObject(Note.body(Note.FACTS, ALONE, "tt0099785", null, "English")).getString("lang").equals("EN");
    }

    void testFacts() throws Exception {
        Note n = Note.parse("""
            {"article": "Home Alone", "facts": [{"text": "One.", "quote": "q"}, {"text": "Two.", "quote": "q"}]}""");
        assert n.equals(new Note("Home Alone", "", List.of(new Note.Line("", "One."), new Note.Line("", "Two.")))) : n;
        assert n.credit(Note.FACTS).equals("From Wikipedia: Home Alone (CC BY-SA 4.0), shortened by Claude") : n.credit(Note.FACTS);
    }

    // The makers' words and the theory only when the article has them; a theory is called one.
    void testEnding() throws Exception {
        Note n = Note.parse("""
            {"article": "Inception", "question": "Does the top fall?", "shows": {"text": "It wobbles.", "quote": "q"},
             "makers": {"text": "He left it behind.", "quote": "q"}, "fans": {"text": "No ring.", "quote": "q"}}""");
        assert n.question().equals("Does the top fall?");
        assert n.lines().equals(List.of(new Note.Line("What the film shows", "It wobbles."),
            new Note.Line("What the makers have said", "He left it behind."),
            new Note.Line("What fans noticed · a theory", "No ring."))) : n;
        Note less = Note.parse("""
            {"article": "Inception", "question": "Q?", "shows": {"text": "It wobbles.", "quote": "q"}}""");
        assert less.lines().size() == 1 : less;
        assert n.credit(Note.ENDING).endsWith("shortened by Claude. A theory is marked as one.") : n.credit(Note.ENDING);
    }

    void testNothingToSay() throws Exception {
        Note none = Note.parse("{\"article\": \"Film\", \"none\": true}"), noArticle = Note.parse("{\"article\": \"\", \"none\": true}");
        assert none.lines().isEmpty() && noArticle.lines().isEmpty();
        assert none.empty(Note.FACTS).equals("Its Wikipedia article says nothing about how it was made.");
        assert none.empty(Note.ENDING).equals("Its Wikipedia article says nothing about the ending.");
        assert noArticle.empty(Note.ENDING).equals("Wikipedia has no English article about it.");
        assert !none.credit(Note.FACTS).isEmpty() && noArticle.credit(Note.FACTS).isEmpty();
    }

    void testParentsLine() throws Exception {
        Note n = Note.parse("""
            {"article": "Home Alone", "items": [{"text": "cartoon-style traps and falls", "quote": "q"},
             {"text": "some rude words", "quote": "q"}]}""");
        assert n.sentence().equals("cartoon-style traps and falls, some rude words.") : n.sentence();
    }

    void testWhyNone() {
        assert Note.failed(429).contains("still writing");
        assert Note.failed(502).contains("try again");
        assert Note.failed(Note.NO_HOME).contains("home server") && Note.failed(Note.NO_WORKER).contains("worker");
        assert Note.failed(200).startsWith("Couldn't read");
        assert Note.failed(500).equals("Couldn't get it: try again.") : "no bare code on screen";
    }

    // The worker first; the home server only on its 404 (none kept yet); the sheet says whose answer failed.
    void testFetch() {
        Note.Call none = () -> new Net.Answer(404, "{}"), down = () -> {
            throw new java.io.IOException("timed out");
        }, kept = () -> new Net.Answer(200, "{\"article\": \"A\", \"none\": true}");
        Note.Call never = () -> {
            throw new AssertionError("the home server asked");
        };
        assert Note.fetch(kept, never).note().article().equals("A");
        assert Note.fetch(none, kept).code() == 200 && Note.fetch(none, kept).note() != null;
        assert Note.fetch(down, never).code() == Note.NO_WORKER;
        assert Note.fetch(none, down).code() == Note.NO_HOME : "a 404, then the home server's timeout";
        assert Note.fetch(() -> new Net.Answer(503, "{}"), never).code() == 503 : "no D1: no note written";
        assert Note.fetch(none, () -> new Net.Answer(429, "{}")).code() == 429;
        Note.Got bad = Note.fetch(() -> new Net.Answer(200, "[]"), never);
        assert bad.note() == null && bad.code() == 200;
    }

    void testAskAgain() {
        assert !Note.askAgain(202);
        assert Note.askAgain(429) && Note.askAgain(Note.NO_HOME) && Note.askAgain(502) : "busy, asleep, failing";
    }

    void testNotANote() {
        for (String bad : new String[] {"", "[]", "{\"facts\": [1]}", "{\"shows\": \"x\"}"}) {
            try {
                Note.parse(bad);
                assert false : bad;
            } catch (JSONException e) {
                // the sheet says so
            }
        }
    }

    // The ending is offered once the film is watched: to the end here or in Lampa, marked so, or graded; not a film
    // given up on, "not mine", or a series.
    void testEndingOnlyOnceWatched() {
        Timeline.Point end = new Timeline.Point(6000, 6200, 97), half = new Timeline.Point(3000, 6200, 48);
        assert Note.watched(ALONE, end, null, null, false);
        assert Note.watched(ALONE, null, "viewed", null, false);
        assert Note.watched(ALONE, null, null, "2", false);
        assert Note.watched(ALONE, half, null, null, true);
        assert !Note.watched(ALONE, null, null, null, false);
        assert !Note.watched(ALONE, half, "scheduled", null, false);
        assert !Note.watched(ALONE, half, "thrown", null, false);
        assert !Note.watched(ALONE, null, null, "skip", false);
        Home.Card series = new Home.Card(1399, "tv", "Thrones", "2011", "/p", 84, "/b");
        assert !Note.watched(series, end, "viewed", "2", true);
    }
}
