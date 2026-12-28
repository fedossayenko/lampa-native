package local.lampanative;

import static local.lampanative.Net.*;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.SystemClock;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.security.SecureRandom;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Future;
import java.util.function.Consumer;

/**
 * Kids mode (Kids' rules): its setup in Settings, the name and time left beside the tabs, the check of every title opened,
 * Play in its audio languages, the day's time and "That's all for today", and the Grown-up sheet with the PIN. Entering and
 * leaving restart the app (Main.kids never changes while it runs), so nothing of one mode stays in memory for the other.
 * Its own points, tracks and Continue row stay on the TV ("kids" prefs): nothing goes to the household's account.
 */
final class KidsScreen extends Main.Part {
    KidsScreen(Main m) {
        super(m);
    }

    TextView homeTime; // Home's pill's "1h 10m left today" (Search's: remark())
    final Set<String> allowed = new HashSet<>(); // titles the worker said yes to since the start
    final Map<String, String> dubs = new HashMap<>(); // the language of the release picked, by card
    View limit; // "That's all for today", while it is a level

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("kids", Context.MODE_PRIVATE);
    }

    static SharedPreferences points(Context c) {
        return c.getSharedPreferences("kids_points", Context.MODE_PRIVATE);
    }

    String name() {
        return prefs(m).getString("name", "Kids");
    }

    String langs() {
        return prefs(m).getString("langs", Kids.LANGS.get(0));
    }

    static int minutes(Context c) {
        return prefs(c).getInt("limit", Kids.LIMIT);
    }

    static Kids.Day day(Context c) {
        return Kids.Day.of(prefs(c).getString("day", "")).on(LocalDate.now().toEpochDay());
    }

    static void saveDay(Context c, Kids.Day d) {
        prefs(c).edit().putString("day", d.save()).apply();
    }

    long left() {
        return day(m).left(minutes(m));
    }

    List<Kids.Entry> entries() {
        return Kids.entries(prefs(m).getString("entries", ""));
    }

    String mine() {
        return Kids.mine(entries());
    }

    // Back on Home or from the player: the pills' time (a new day may have come) and the Continue row.
    void refresh() {
        homeTime.setText(Kids.leftToday(left()));
        m.filmPage.remark();
        m.showMine(mine());
    }

    // At the tab bar's right end: the letter on its round, the name, the time left. OK: Grown-up.
    View pill(String tab) {
        LinearLayout p = new LinearLayout(m);
        p.setGravity(Gravity.CENTER_VERTICAL);
        p.setFocusable(true);
        p.setMinimumHeight(m.dp(40));
        p.setPadding(m.dp(6), 0, m.dp(16), 0);
        p.setBackground(m.ux.glass(m.pill, 0x14ffffff, 0x26ffffff));
        String name = name();
        TextView letter = m.ux.text(name.substring(0, 1), 15, 0xff111111);
        letter.setTypeface(m.medium);
        letter.setGravity(Gravity.CENTER);
        letter.setBackground(m.ux.shape(m.pill, 0xfff0a030, 0));
        p.addView(letter, m.dp(28), m.dp(28));
        TextView who = focusText(name, 17, Color.WHITE, 0xff111111), time = focusText(Kids.leftToday(left()), 17, 0xffb0b0b0, 0xff4a4a4a);
        who.setTypeface(m.medium);
        for (TextView t : List.of(who, time)) {
            LinearLayout.LayoutParams lp = Ui.wrap();
            lp.setMarginStart(m.dp(10));
            p.addView(t, lp);
        }
        if (tab.equals("Home")) homeTime = time;
        else time.setTag((Runnable) () -> time.setText(Kids.leftToday(left())));
        p.setOnClickListener(v -> grownUp());
        return p;
    }

    private TextView focusText(String s, int sp, int color, int focused) {
        TextView t = m.ux.text(s, sp, color);
        t.setTextColor(new android.content.res.ColorStateList(new int[][] {Main.FOCUSED, {}}, new int[] {focused, color}));
        t.setDuplicateParentStateEnabled(true);
        return t;
    }

    // --- a title: checked when its page opens (FilmPage.showFilm), played in the first language that has it

    // Off the UI thread: null when the title may be shown, else what its page says.
    String refusal(Home.Card c) {
        try {
            Answer a = m.ask(Kids.check(c, langs()), null);
            return Kids.refusal(a.code(), a.body(), name());
        } catch (IOException e) {
            Log.w(Main.TAG, "kids check " + c.id(), e);
            return Kids.refusal(0, "", name());
        }
    }

    // Whether a play may go on: its title checked, and time left (else "That's all for today").
    boolean mayPlay(Home.Card c) {
        if (!allowed.contains(Timeline.card(c))) return false;
        if (left() > 0) return true;
        showLimit(c);
        return false;
    }

    // ▶ Play, an episode, Continue on another episode: no source list, the best cached release (Kids.pick) by language.
    void play(Film f, Home.Card c, int season, int episode) {
        // a second OK right after DDD started: dropped before the search, not after it (past Playback's 2 s by then)
        if (m.playback.justStarted() || m.playback.busyIfAsking() || !mayPlay(c)) return;
        View level = m.pageTop;
        String langs = langs();
        Timeline.Last last = m.filmPage.last(c); // the same release (its dub) for the next episode
        String prefer = last == null ? null : last.hash();
        m.asking = true; // a second OK asks nothing
        m.playback.waiting("Finding it…");
        Future<?> before = m.preload; // the film page's: its answer is this one's first
        m.preload = null;
        m.load(null, "kids sources " + c.id(), () -> {
            try {
                if (before != null) before.get();
            } catch (Exception e) {
                // asked again below
            }
            return Kids.find(langs, prefer, m.playback.discs, (lang, from) -> m.sourcesScreen.page(f.imdb(), season, episode, lang, from,
                Kids.query(lang, prefer, m.playback.discs)));
        }, got -> {
            m.playback.answered();
            if (level != m.pageTop) return; // left meanwhile
            if (got == null) {
                Toast.makeText(m, "This one isn't ready to play now. Pick another.", Toast.LENGTH_LONG).show();
                return;
            }
            dubs.put(Timeline.card(c), got.lang());
            Sources.Source s = got.source();
            m.playback.play(f, c, season, episode, s.hash(), s.fileIdx(), s.title(), level);
        }, () -> {
            m.playback.answered();
            Toast.makeText(m, "Can't find it now. Try again.", Toast.LENGTH_LONG).show();
        });
    }

    // The player is about to start: what it counts from (count()), and its place in Continue.
    void started(Film f, Home.Card c, int season, int episode) {
        List<Kids.Entry> all = entries();
        Kids.Entry was = Kids.find(all, Timeline.card(c));
        String lang = dubs.getOrDefault(Timeline.card(c), was != null ? was.lang() : Sources.codes(langs()).get(0));
        Film.Season last = f.episodes().isEmpty() ? new Film.Season(0, 0) : f.episodes().get(f.episodes().size() - 1);
        prefs(m).edit().putString("entries", Kids.save(Kids.start(all, new Kids.Entry(c, lang, season, episode, last.number(),
            last.episodes(), 0, 0, 0)))).apply();
    }

    void counting(SharedPreferences.Editor playing, String url, long startMs) {
        playing.putBoolean("kids", true).putString("count_url", url).putLong("count_pos", startMs)
            .putLong("count_at", SystemClock.elapsedRealtime()).putBoolean("count_reported", false).putLong("count_day", day(m).day());
    }

    // A report or the answer of DDD about a Kids playback: the time played since the one before it (Progress calls it with
    // the app closed, the answer with it open: the main thread both times).
    // position < 0: not known.
    static void count(Context c, String at, long position) {
        SharedPreferences now = c.getSharedPreferences("playing", Context.MODE_PRIVATE);
        if (!now.getBoolean("kids", false)) return;
        String url = at == null ? now.getString("count_url", "") : at;
        long t = SystemClock.elapsedRealtime();
        saveDay(c, day(c).played(Kids.played(now.getLong("count_pos", 0), position, position >= 0
            && url.equals(now.getString("count_url", "")), now.getLong("count_at", t), t, now.getBoolean("count_reported", false))));
        now.edit().putString("count_url", url).putLong("count_pos", position).putLong("count_at", t)
            .putBoolean("count_reported", true).apply();
    }

    // Where an episode or a film is ({time, duration, percent}): its point and its Continue tile.
    static void save(Context c, Timeline.Playing p, long[] t) {
        points(c).edit().putString(p.key(), Kids.save(new Timeline.Point((int) t[0], (int) t[1], (int) t[2],
            System.currentTimeMillis()))).apply();
        prefs(c).edit().putString("entries", Kids.save(Kids.at(Kids.entries(prefs(c).getString("entries", "")), p.card(),
            p.season(), p.episode(), t))).apply();
    }

    void watched(Timeline.Episode e) {
        points(m).edit().putString(e.key(), "0 0 100").apply();
    }

    Timeline.Point point(String key) {
        Timeline.Point p = Kids.point(points(m).getString(key, ""));
        return p == null ? new Timeline.Point(0, 0, 0) : p;
    }

    // The marks of a film's page: all of them are kept here.
    void loadMarks() {
        points(m).getAll().forEach((k, v) -> {
            Timeline.Point p = Kids.point(String.valueOf(v));
            if (p != null) m.marks.put(k, p);
        });
        m.filmPage.remark();
    }

    // DDD closed, before its playback is forgotten: its answer's time (data null: none came, it crashed), all of the day's
    // when it says the limit ended it.
    void ended(Intent data) {
        if (data == null) {
            count(m, null, -1);
            return;
        }
        count(m, data.getData() == null ? null : data.getData().toString(), data.getLongExtra("position", -1));
        long day = m.getSharedPreferences("playing", Context.MODE_PRIVATE).getLong("count_day", -1);
        if ("limit".equals(data.getStringExtra("end_by")) && day(m).day() == day) saveDay(m, day(m).spent(minutes(m)));
    }

    // Back from the player: no time left shows the end of the day.
    void afterPlay(String card) {
        refresh();
        Kids.Entry e = Kids.find(entries(), card);
        if (left() <= 0 && e != null) showLimit(e.card());
    }

    // --- That's all for today

    void showLimit(Home.Card c) {
        if (limit != null && limit == m.pageTop || m.page == null) return;
        Kids.Entry e = Kids.find(entries(), Timeline.card(c));
        LinearLayout v = new LinearLayout(m);
        v.setOrientation(LinearLayout.VERTICAL);
        v.setPadding(m.dp(60), m.dp(110), m.dp(440), 0);
        v.addView(m.ux.text(name() + " · " + Kids.time(minutes(m) + (int) (day(m).extraMs() / 60_000)) + " today", 15, 0xffb0b0b0));
        TextView head = m.ux.text("That's all for today", 36, Color.WHITE);
        head.setTypeface(m.medium);
        head.setPadding(0, m.dp(6), 0, 0);
        v.addView(head);
        boolean at = e != null && e.percent() < 90 && e.time() > 10;
        TextView line = m.ux.text(at ? c.name() + " waits here, at " + Ask.clock(e.time() * 1000L) + ". More tomorrow."
            : "More tomorrow.", 20, 0xffdddddd);
        line.setPadding(0, m.dp(12), 0, m.dp(24));
        v.addView(line);
        LinearLayout buttons = m.ux.line();
        TextView ok = m.ux.button("OK", x -> {
            limit = null;
            m.back();
        });
        buttons.addView(ok);
        buttons.addView(m.ux.button("Grown-up", x -> grownUp()), m.ux.spaced());
        v.addView(buttons);
        limit = v;
        m.pushLevel(v, c.backdrop(), new ArrayList<>(), true);
        ok.requestFocus();
    }

    // --- Grown-up: the PIN, then more time or out

    void grownUp() {
        LinearLayout list = m.ux.sheet("Grown-up", "Your PIN, then more time or leave Kids", null);
        LinearLayout more = m.ux.sheetRow("+" + Kids.MORE + " minutes today", null, "after the PIN", v -> {
            saveDay(m, day(m).more(minutes(m)));
            m.closeOverlay();
            refresh();
            if (limit != null && limit == m.pageTop) m.back();
            limit = null;
        });
        LinearLayout leave = m.ux.sheetRow("Leave Kids", null, "after the PIN", v -> switchTo(false));
        for (LinearLayout r : List.of(more, leave)) {
            r.setFocusable(false);
            r.setClickable(false);
            r.setAlpha(0.55f);
        }
        pad(list, pin -> check(list, pin, () -> {
            for (LinearLayout r : List.of(more, leave)) {
                r.setFocusable(true);
                r.setClickable(true);
                r.setAlpha(1);
                ((TextView) r.getChildAt(1)).setText("");
            }
            more.requestFocus();
        }));
        list.addView(more);
        list.addView(leave);
        TextView foot = m.ux.footer(list);
        foot.setText(Kids.rules(name(), minutes(m), langs()));
    }

    boolean checking; // a PIN being hashed (~0.2 s)

    // right runs when the PIN is the one kept. Wrong ones in a row are counted on the TV (a restart doesn't forget them).
    @SuppressLint("ApplySharedPref") // commit: the app killed right after a wrong try still counts it
    void check(LinearLayout list, String pin, Runnable right) {
        if (checking) return;
        TextView sub = (TextView) list.getChildAt(1);
        SharedPreferences p = prefs(m);
        int wrong = p.getInt("wrong", 0);
        long now = SystemClock.elapsedRealtime(), at = p.getLong("wrong_at", 0), wait = Kids.waitMs(wrong, at, now);
        if (wait > 0) {
            if (now < at) p.edit().putLong("wrong_at", now).commit(); // rebooted: the wait again, from now
            sub.setText(Kids.waitText(wait));
            return;
        }
        // counted before it is checked, so a process killed meanwhile gave no free try
        p.edit().putInt("wrong", wrong + 1).putLong("wrong_at", now).commit();
        checking = true;
        m.load(null, "pin", () -> Kids.matches(pin, p.getString("pin", "")), ok -> {
            checking = false;
            if (ok) p.edit().putInt("wrong", 0).commit();
            if (!list.isAttachedToWindow()) return;
            if (ok) {
                sub.setText("Your PIN, then more time or leave Kids");
                right.run();
                return;
            }
            long next = Kids.waitMs(wrong + 1, now, SystemClock.elapsedRealtime());
            sub.setText(next > 0 ? Kids.waitText(next) : "That's not the PIN. Try again.");
        }, () -> checking = false);
    }

    // The PIN pad: four dots and the keys; OK with four digits hands them over and empties the dots.
    void pad(LinearLayout list, Consumer<String> done) {
        LinearLayout dots = new LinearLayout(m);
        dots.setGravity(Gravity.CENTER);
        dots.setPadding(0, 0, 0, m.dp(14));
        for (int i = 0; i < Kids.PIN_DIGITS; i++) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(m.dp(16), m.dp(16));
            lp.setMargins(m.dp(7), 0, m.dp(7), 0);
            dots.addView(new View(m), lp);
        }
        list.addView(dots);
        StringBuilder pin = new StringBuilder();
        Runnable draw = () -> {
            for (int i = 0; i < Kids.PIN_DIGITS; i++) {
                android.graphics.drawable.GradientDrawable d = m.ux.shape(m.pill, i < pin.length() ? Color.WHITE : 0, 0);
                d.setStroke(m.dp(2), i < pin.length() ? Color.WHITE : 0x80ffffff);
                dots.getChildAt(i).setBackground(d);
            }
        };
        draw.run();
        LinearLayout row = null;
        for (String k : List.of("1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0", "OK")) {
            if (row == null || row.getChildCount() == 3) {
                row = new LinearLayout(m);
                row.setPadding(m.dp(12), 0, m.dp(8), 0); // the last key's own gap
                list.addView(row);
            }
            View key = m.ux.key(k, 1, v -> {
                if (k.equals("⌫")) {
                    if (pin.length() > 0) pin.setLength(pin.length() - 1);
                } else if (!k.equals("OK")) {
                    if (pin.length() < Kids.PIN_DIGITS) pin.append(k);
                } else if (pin.length() == Kids.PIN_DIGITS) {
                    String typed = pin.toString();
                    pin.setLength(0);
                    draw.run();
                    done.accept(typed);
                    return;
                }
                draw.run();
            });
            LinearLayout.LayoutParams lp = (LinearLayout.LayoutParams) key.getLayoutParams();
            lp.width = 0;
            lp.weight = 1;
            row.addView(key);
            if (k.equals("5")) key.post(key::requestFocus); // the middle: the nearest to every key
        }
    }

    // --- Settings → Kids mode

    void setup(Runnable back) {
        LinearLayout list = m.ux.sheet("Kids mode", "Films and series rated for kids, some time a day. Only the PIN leaves it.", null);
        m.overlayBack = back;
        Runnable again = () -> setup(back);
        list.addView(m.ux.sheetRow("Name", null, name(), v -> {
            nameSheet();
            m.overlayBack = again;
        }));
        list.addView(m.ux.sheetRow("Audio", "The first one there is plays", Kids.order(langs()), v -> {
            prefs(m).edit().putString("langs", Kids.nextLangs(langs())).apply();
            ((TextView) ((ViewGroup) v).getChildAt(1)).setText(Kids.order(langs()));
        }));
        list.addView(m.ux.sheetRow("Time a day", null, Kids.time(minutes(m)), v -> {
            prefs(m).edit().putInt("limit", Kids.nextLimit(minutes(m))).apply();
            ((TextView) ((ViewGroup) v).getChildAt(1)).setText(Kids.time(minutes(m)));
        }));
        boolean has = prefs(m).contains("pin");
        list.addView(m.ux.sheetRow("PIN", null, has ? "Change" : "Not set", v -> {
            pinSheet(null, again);
            m.overlayBack = again;
        }));
        list.addView(m.ux.divider());
        list.addView(m.ux.sheetRow("Start Kids mode", "The app opens in it until the PIN. The remote's Home button still leaves "
            + "the app: Fire TV itself isn't locked.", null, v -> {
                if (prefs(m).contains("pin")) {
                    switchTo(true);
                } else {
                    pinSheet(null, () -> switchTo(true));
                    m.overlayBack = again;
                }
            }));
    }

    void nameSheet() {
        LinearLayout list = m.ux.sheet("Name", "Shown beside the tabs; it stays on this TV", null);
        String[] name = {name()};
        TextView shown = m.ux.text(name[0], 26, Color.WHITE);
        shown.setPadding(m.dp(12), 0, 0, m.dp(12));
        shown.setSingleLine();
        shown.setEllipsize(TextUtils.TruncateAt.START);
        list.addView(shown);
        LinearLayout keys = new LinearLayout(m);
        keys.setOrientation(LinearLayout.VERTICAL);
        keys.setPadding(m.dp(12), 0, 0, 0);
        list.addView(keys);
        Consumer<String> set = n -> {
            name[0] = n;
            shown.setText(n.isEmpty() ? "Kids" : n);
            prefs(m).edit().putString("name", n.isEmpty() ? "Kids" : n).apply();
        };
        boolean[] ru = {false};
        Runnable[] layout = {null};
        layout[0] = () -> {
            keys.removeAllViews();
            String all = ru[0] ? Search.RU : Search.EN.substring(0, 26);
            LinearLayout row = null;
            for (int i = 0; i < all.length(); i++) {
                if (i % 6 == 0) keys.addView(row = new LinearLayout(m));
                String k = all.substring(i, i + 1);
                row.addView(m.ux.key(k, 1, v -> set.accept(Kids.type(name[0], k))));
            }
            keys.addView(row = new LinearLayout(m));
            row.addView(m.ux.key("⌫", 1, v -> set.accept(Search.erase(name[0]))));
            row.addView(m.ux.key("Clear", 2, v -> set.accept("")));
            row.addView(m.ux.key(ru[0] ? "EN" : "RU", 1, v -> {
                ru[0] = !ru[0];
                layout[0].run();
                keys.getChildAt(0).requestFocus();
            }));
        };
        layout[0].run();
    }

    // A new PIN, twice.
    @SuppressLint("ApplySharedPref") // commit: Start Kids mode ends the process right after
    void pinSheet(String first, Runnable done) {
        LinearLayout list = m.ux.sheet("PIN", first == null ? "Four digits only a grown-up knows" : "The same again", null);
        pad(list, pin -> {
            Runnable back = m.overlayBack; // Settings' Kids sheet, from either
            if (first == null) {
                pinSheet(pin, done);
                m.overlayBack = back;
            } else if (!pin.equals(first)) {
                Toast.makeText(m, "Not the same. Once more.", Toast.LENGTH_SHORT).show();
                pinSheet(null, done);
                m.overlayBack = back;
            } else {
                byte[] salt = new byte[16];
                new SecureRandom().nextBytes(salt);
                m.load(null, "pin", () -> Kids.hash(pin, salt), kept -> {
                    prefs(m).edit().putString("pin", kept).putInt("wrong", 0).commit();
                    Log.i(Main.TAG, "kids: PIN set");
                    if (list.isAttachedToWindow()) done.run();
                }, () -> Toast.makeText(m, "The PIN wasn't saved. Try again.", Toast.LENGTH_LONG).show());
            }
        });
    }

    // Into Kids or out of it: on disk, then the app from its start in the other mode.
    @SuppressLint("ApplySharedPref") // commit: this process ends below
    void switchTo(boolean kids) {
        if (kids) saveDay(m, day(m).started(LocalDate.now().toEpochDay()));
        prefs(m).edit().commit(); // what apply() has still to write
        m.settings().edit().putBoolean("kids", kids).commit();
        m.settingsScreen.restart();
    }
}
