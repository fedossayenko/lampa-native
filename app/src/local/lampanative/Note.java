package local.lampanative;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Collectors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * What Claude wrote about a film from its Wikipedia article: Did you know's facts, the ending explained, the parents'
 * note's parts. The worker keeps it, the home server writes it (film_notes.py). article: its title, "" when there is none;
 * lines empty: the article says nothing of it. Tested on the Mac (NoteTest).
 */
record Note(String article, String question, List<Line> lines) {
    static final String FACTS = "facts", ENDING = "ending", PARENTS = "parents";

    /** A row: its heading ("" none) and its text. */
    record Line(String label, String text) {}

    private static final String[][] PARTS = {{"shows", "What the film shows"}, {"makers", "What the makers have said"},
        {"fans", "What fans noticed · a theory"}};

    // The worker's address of a kept one; lang: Sources.storyLang's ("RU", null English).
    static String path(String kind, Home.Card c, String lang) {
        return "/notes/" + c.type() + "/" + c.id() + "/" + kind + "?lang=" + (lang == null ? "EN" : lang);
    }

    // POST /note to the home server: to write one.
    static String body(String kind, Home.Card c, String imdb, String lang, String language) throws JSONException {
        return new JSONObject().put("kind", kind).put("type", c.type()).put("id", c.id()).put("imdb", imdb)
            .put("name", c.name()).put("year", c.year()).put("lang", lang == null ? "EN" : lang)
            .put("language", language).toString();
    }

    static Note parse(String json) throws JSONException {
        JSONObject o = new JSONObject(json);
        List<Line> lines = new ArrayList<>();
        for (String list : new String[] {FACTS, "items"}) {
            JSONArray a = o.optJSONArray(list);
            for (int i = 0; a != null && i < a.length(); i++) lines.add(new Line("", a.getJSONObject(i).getString("text")));
        }
        for (String[] p : PARTS) {
            if (o.has(p[0])) lines.add(new Line(p[1], o.getJSONObject(p[0]).getString("text")));
        }
        return new Note(o.getString("article"), o.optString("question"), lines);
    }

    // What the sheet says when there is nothing to show.
    String empty(String kind) {
        if (article.isEmpty()) return "Wikipedia has no English article about it.";
        return "Its Wikipedia article says nothing about " + (kind.equals(ENDING) ? "the ending." : "how it was made.");
    }

    static final int NO_WORKER = 0, NO_HOME = -1;

    /** A request that may not be answered. */
    interface Call {
        Net.Answer get() throws IOException, JSONException;
    }

    /** What the sheet shows: the note, else why not (failed()'s code). */
    record Got(Note note, int code) {}

    // The worker's kept one; on its 404 (none yet) the home server writes it. Any other answer is the worker's.
    static Got fetch(Call worker, Call home) {
        int code = NO_WORKER;
        try {
            Net.Answer a = worker.get();
            code = NO_HOME;
            if (a.code() == 404) a = home.get();
            code = a.code();
            if (code == 200) return new Got(parse(a.body()), 200);
        } catch (IOException | JSONException e) {
            // code says whose
        }
        return new Got(null, code);
    }

    // After asking the home server for a parents' note (code: its answer, NO_HOME none): ask again when the page opens
    // next unless it took it (202). Asleep, busy (429) or failing: yes.
    static boolean askAgain(int code) {
        return code != 202;
    }

    // What the sheet says when none came; code: the last answer's, or who didn't answer. 200: it wasn't a note.
    static String failed(int code) {
        return switch (code) {
            case 429 -> "Claude is still writing this one or another: try again in a minute."; // its first ask, left, goes on
            case 502 -> "Claude wrote nothing the article backs, or didn't answer: try again.";
            case NO_WORKER -> "The worker isn't answering: try again.";
            case NO_HOME -> "Claude isn't answering (the home server).";
            case 200 -> "Couldn't read the answer: try again.";
            default -> "Couldn't get it: try again."; // the code is logged (FilmNotes)
        };
    }

    // Wikipedia's attribution, the sheet's last line ("" without an article).
    String credit(String kind) {
        return article.isEmpty() ? "" : "From Wikipedia: " + article + " (CC BY-SA 4.0), shortened by Claude"
            + (kind.equals(ENDING) ? ". A theory is marked as one." : "");
    }

    // The parents' note: "cartoon-style traps and falls, some rude words."
    String sentence() {
        return lines.stream().map(Line::text).collect(Collectors.joining(", ", "", "."));
    }

    // Whether a film was watched, so its ending spoils nothing: a point at its end (seen: CUB's, the same), the mark
    // Watched it, or a grade. Given up on ("thrown") or "Didn't watch / not mine" ("skip") isn't. A series: never.
    static boolean watched(Home.Card c, Timeline.Point point, String mark, String grade, boolean seen) {
        return c.type().equals("movie") && (Timeline.state(point) == Timeline.State.WATCHED || seen || "viewed".equals(mark)
            || grade != null && !grade.equals("skip"));
    }
}
