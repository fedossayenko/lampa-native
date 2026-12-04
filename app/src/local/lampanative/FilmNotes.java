package local.lampanative;

import static local.lampanative.Net.*;

import android.content.res.ColorStateList;
import android.graphics.Color;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.IOException;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONException;

/**
 * Claude's notes on a film from its Wikipedia article (Note): Did you know and The ending, explained, side sheets from ⋯,
 * and the parents' note on a family title's page. The worker's kept one, else the home server writes it: without one in
 * the build there are none of these, as Story so far's recap.
 */
final class FilmNotes extends Main.Part {
    FilmNotes(Main m) {
        super(m);
    }

    final Set<String> asked = ConcurrentHashMap.newKeySet(); // parents' notes the home server was asked to write

    // ⋯'s rows; the ending's once the film is watched. None without a home server or an IMDb id to find the article by.
    void rows(LinearLayout list, Home.Card c, Film f) {
        if (m.homeServer.isEmpty() || f.imdb().isEmpty()) return;
        list.addView(m.ux.sheetRow("Did you know", "Three facts from how it was made, no spoilers", null,
            v -> show(Note.FACTS, c, f)));
        String key = Timeline.card(c);
        if (Note.watched(c, m.marks.get(Timeline.key(f, 0, 0)), m.cub.marks().get(key), m.cub.grades().get(key),
            m.cub.seen().contains(key))) {
            list.addView(m.ux.sheetRow("The ending, explained", "From Wikipedia. Spoilers", null, v -> show(Note.ENDING, c, f)));
        }
        list.addView(m.ux.divider());
    }

    void show(String kind, Home.Card c, Film f) {
        boolean ending = kind.equals(Note.ENDING);
        LinearLayout list = m.ux.sheet(ending ? "The ending, explained" : "Did you know",
            ending ? c.name() : "From how it was made · no plot spoilers", null);
        m.overlayBack = () -> m.filmPage.marksSheet(c, f);
        TextView sub = (TextView) list.getChildAt(1);
        if (ending) spoilers(list);
        View waiting = reading("", "Claude is reading its Wikipedia article…");
        list.addView(waiting);
        String lang = Sources.storyLang(m.langs());
        Main.thread("note", () -> { // its own thread, as Story so far's
            Note.Got got = Note.fetch(() -> m.ask(Note.path(kind, c, lang), null), () -> write(kind, c, f.imdb(), lang, 150000));
            Note note = got.note();
            String why = Note.failed(got.code());
            if (note == null) Log.w(Main.TAG, "note: " + got.code() + " " + why);
            m.ui.post(() -> {
                if (!list.isAttachedToWindow()) return;
                if (note == null || note.lines().isEmpty()) list.addView(reading("", note == null ? why : note.empty(kind)));
                else for (Note.Line l : note.lines()) list.addView(reading(l.label(), l.text()));
                list.getChildAt(list.indexOfChild(waiting) + 1).requestFocus();
                list.removeView(waiting);
                if (note == null) return;
                if (!note.question().isEmpty()) sub.setText(note.question());
                if (!note.credit(kind).isEmpty()) m.ux.footer(list).setText(note.credit(kind));
            });
        });
    }

    // The home server writes one and has the worker keep it: ~10 s.
    private Answer write(String kind, Home.Card c, String imdb, String lang, int timeout) throws IOException, JSONException {
        return m.askHome("/note", Note.body(kind, c, imdb, lang, Settings.language(lang)), timeout);
    }

    // The red label beside the sheet's title.
    private void spoilers(LinearLayout list) {
        View title = list.getChildAt(0);
        list.removeView(title);
        LinearLayout head = new LinearLayout(m);
        head.setGravity(Gravity.CENTER_VERTICAL);
        head.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        TextView label = m.ux.chip(m.ux.text("Spoilers", 15, Color.WHITE), 0xffb03a2e);
        label.setTypeface(m.medium);
        LinearLayout.LayoutParams lp = Ui.wrap();
        lp.setMarginEnd(m.dp(12));
        head.addView(label, lp);
        list.addView(head, 0);
    }

    // A sheet's row to read, whole, its heading over it; OK does nothing.
    private View reading(String label, String text) {
        LinearLayout r = m.ux.sheetRow(text, null, null, v -> { });
        TextView t = (TextView) r.getChildAt(0);
        t.setSingleLine(false);
        t.setEllipsize(null);
        if (label.isEmpty()) return r;
        TextView over = m.ux.text(label, 15, 0xff9a9a9a);
        over.setTextColor(new ColorStateList(new int[][] {Main.FOCUSED, {}}, new int[] {0xff4a4a4a, 0xff9a9a9a}));
        over.setDuplicateParentStateEnabled(true);
        r.addView(over, 0);
        t.setPadding(0, m.dp(2), 0, 0);
        return r;
    }

    // A family title's line under the scores: its rating, and the parents' note once the worker has it. The page doesn't
    // wait for one: the home server writes it meanwhile, for the next time the page opens.
    void parents(LinearLayout info, Home.Card c, Film f, View level) {
        boolean note = !m.homeServer.isEmpty() && !f.imdb().isEmpty();
        if (!note && f.cert().isEmpty()) return;
        LinearLayout line = new LinearLayout(m);
        if (!f.cert().isEmpty()) {
            TextView cert = m.ux.text(f.cert(), 15, Color.WHITE);
            cert.setTypeface(m.medium);
            cert.setBackground(m.ux.shape(6 * m.dp, 0, 0x80ffffff));
            cert.setPadding(m.dp(7), m.dp(1), m.dp(7), m.dp(1));
            LinearLayout.LayoutParams lp = Ui.wrap();
            lp.setMarginEnd(m.dp(10));
            line.addView(cert, lp);
        }
        TextView text = m.ux.text("", 15, 0xffdddddd);
        text.setMaxWidth(m.dp(480));
        text.setMaxLines(2);
        text.setEllipsize(TextUtils.TruncateAt.END);
        line.addView(text, Ui.wrap());
        line.setVisibility(f.cert().isEmpty() ? View.GONE : View.VISIBLE);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.topMargin = m.dp(14);
        info.addView(line, lp);
        if (!note) return;
        String lang = Sources.storyLang(m.langs());
        String path = Note.path(Note.PARENTS, c, lang);
        m.load(level, "parents' note", () -> {
            Answer a = m.ask(path, null);
            if (a.code() == 404 && asked.add(path)) Main.thread("parents' note", () -> {
                int code = Note.NO_HOME;
                try {
                    code = write(Note.PARENTS, c, f.imdb(), lang, 5000).code(); // 202 at once
                } catch (IOException | JSONException e) {
                    Log.w(Main.TAG, "parents' note", e);
                }
                if (Note.askAgain(code)) asked.remove(path);
            });
            return a.code() == 200 ? Note.parse(a.body()) : null;
        }, got -> {
            if (got == null || got.lines().isEmpty()) return;
            SpannableStringBuilder s = new SpannableStringBuilder("Claude: ").append(got.sentence());
            s.setSpan(new ForegroundColorSpan(0xff9a9a9a), 0, 7, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            text.setText(s);
            line.setVisibility(View.VISIBLE);
        }, () -> { });
    }
}
