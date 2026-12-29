package local.lampanative;

import static local.lampanative.Net.*;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.HttpResponseCache;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.ZoneId;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Home screen: Lampa's TMDB rows from the worker's /home, drawn with plain views. Memory rules from PLAN.md:
 * only pictures near the viewport of the level shown hold a bitmap, and none do while the app is in the background.
 */
@SuppressWarnings("this-escape") // the screens' parts (ux, filmPage, ...) are made with the activity and only keep it
public class Main extends Activity {
    static final String TAG = "LampaNative";
    static final String POSTER = "https://image.tmdb.org/t/p/w300"; // 300×450 = the card at density 2, no scaling
    // w780 looked soft on the 1080p screen; w1280 costs +6 MB and +20-40 ms CPU per page, original 2× the memory
    static final String BACKDROP = "https://image.tmdb.org/t/p/w1280";
    static final String STILL = "https://image.tmdb.org/t/p/w300"; // an episode's 300×169 = 150×84 dp at density 2
    static final String TILE = "https://image.tmdb.org/t/p/w780"; // a Continue tile: decoded at half size, 390×219
    static final int SURFACE = 0xff1d1f20; // the screens' ground: picture corners and the backdrop's fades go to it
    static final int[] FOCUSED = {android.R.attr.state_focused};

    final ExecutorService pool = Executors.newFixedThreadPool(3); // one core left for the UI thread
    // Backdrop preloads go one at a time on a low-priority thread, so posters coming on screen aren't stuck behind a
    // 300 KB download.
    final ExecutorService background = Executors.newSingleThreadExecutor(r -> {
        Thread th = new Thread(r, "preload");
        th.setPriority(Thread.MIN_PRIORITY);
        return th;
    });
    // Source rows' audio reads (~1-3 s each, up to the worker's 30 s): their own low-priority thread, one at a time,
    // so neither the pool's pages nor background's preloads wait behind them. The thread goes 5 s after the last.
    final ExecutorService audioReads = new ThreadPoolExecutor(0, 1, 5, TimeUnit.SECONDS, new LinkedBlockingQueue<>(), r -> {
        Thread th = new Thread(r, "audio");
        th.setPriority(Thread.MIN_PRIORITY);
        return th;
    });
    final Handler ui = new Handler(Looper.getMainLooper());
    final VoiceSearch voiceSearch = new VoiceSearch(this); // the voice button: record, hear, understand
    final Mic mic = new Mic(); // its microphone: bound at a voice press until Mic.IDLE_MS after it, or onStop
    final History historyScreen = new History(this); // Continue browsing's History tile and the History page
    final Year yearScreen = new Year(this); // and Your <year>'s, late November to January
    final Settings settingsScreen = new Settings(this); // the Settings tab, its sheets and the stats meter
    final Updater updater = new Updater(this); // Settings' Update row: GitHub's latest release, downloaded and installed
    final KidsScreen kidsScreen = new KidsScreen(this); // Kids mode
    final SourcesScreen sourcesScreen = new SourcesScreen(this); // a film's or episode's source list
    final FilmPage filmPage = new FilmPage(this); // the film page, an actor's, marks and grades
    final FilmNotes filmNotes = new FilmNotes(this); // Did you know, the ending explained, the parents' note
    final Playback playback = new Playback(this); // OK on a source: the link, DDD, its answer
    final Posters pix = new Posters(this); // pictures: window, load, drop, Pic
    final Ui ux = new Ui(this); // widgets: text, buttons, rows, sheets, tiles
    final List<ImageView> posters = new ArrayList<>(); // Home's
    List<ImageView> pictures = List.of(); // the page's top level's: its poster, photos, collection posters
    // Bumped when another level is shown: a load queued for one not shown any more skips its download.
    volatile int shown;
    final int[] at = new int[2];
    ScrollView scroll;
    LinearLayout rows;
    // Your rows (/mine) above the TMDB ones; their posters (in posters too) and the answer they show ("" none)
    LinearLayout mine;
    final List<ImageView> minePosters = new ArrayList<>();
    String mineShown = "";
    Cub.Mine cub = Cub.Mine.NONE; // what /mine says: marks, grades, time left, Coming up, My list, follows, What's new
    TextView bellTab; // Home's "New 3"
    View firstCard; // the card Home focuses at start: still focused when /mine comes, it moves into your rows
    // A card-sized stand-in while a picture isn't loaded (Pic draws it gray in its own shape): a 300×450 poster then
    // replaces a 300×450 drawable, so loading or dropping one doesn't make the ImageView request a layout pass (it
    // does from or to null).
    GradientDrawable empty;
    final Paint gray = new Paint(Paint.ANTI_ALIAS_FLAG);
    Typeface medium; // titles, buttons: the system's sans-serif-medium, no font file
    FrameLayout page; // the open film page, null on Home
    View pageTop, from; // the page's current level and the card it was opened from
    ImageView pageBackdrop;
    String pageBackdropPath;
    // Levels under the current one (film → episodes → sources, or film → a film of its collection → …), each with
    // its focused child, its backdrop ("" for a list) and its pictures.
    record Level(View view, View focus, String backdrop, List<ImageView> pictures) {}
    final ArrayDeque<Level> levels = new ArrayDeque<>();
    Future<?> preload; // the open film's first sources going into the disk cache (UI thread only)
    // A side sheet or the grade bar over the screen (showOverlay), the focus under it when it opened, the screen's
    // own focusability, and what runs when it closes (the language picker reloads the sources)
    View overlay, overlayFrom;
    int overlayWas;
    Runnable overlayClosed;
    Runnable overlayBack; // Back on a sheet opened from another (Settings → Profile): that one again
    Runnable prefetch;
    // The process ends behind DDD (onStop): the state is saved, the "playing" file is on disk
    // (Progress's report of a pause or onStop still being sent, or a broadcast for it maybe queued behind this on the
    // main thread: 1 s later, so the position isn't lost with the process; AskActivity over the player too)
    final Runnable endBehindPlayer = () -> {
        if (!this.stopped || this.playing == null) return;
        if (AskActivity.open > 0 || Timeline.waitsForReport(Progress.SENDING.get(), this.ui.getLooper().getQueue().isIdle())) {
            this.ui.postDelayed(this.endBehindPlayer, 1000);
        }
        else Process.killProcess(Process.myPid());
    };
    Runnable prefetchBackdrop; // 1.5 s of rest on the same card
    String prefetched; // the film (its /card URL) whose page was last preloaded or opened
    volatile boolean stopped; // audioReads' thread reads it too
    Timeline.Playing playing; // the playback DDD will answer about
    boolean kids; // Kids mode (KidsScreen), as it was at the start: entering and leaving restart the app
    boolean soft; // Settings → Drawing: Software (pictures made their shown size: fit)
    TextView comingTab; // "Coming up 2": episodes out with your audio (told in the app, no Telegram)
    final Map<String, TextView> homeTabs = new HashMap<>(); // Home's own: Back from a tab lands on its one
    View settingsButton; // Back from Search opened by the voice button lands here when nothing on Home had focus
    boolean asking; // a /play under way (UI thread)
    volatile boolean recording; // the voice button held: what is said goes to the recorder thread (listen())
    boolean voiceDown; // the voice button down, since its first press (UI thread): a press waiting for the helper
    boolean restoring; // a restored film page waits for its /card to open its source list again (≡ waits too)
    // Episodes' resume points (Timeline.marks: hash → {time, duration, percent}) for the seasons' and episodes'
    // marks: from the worker when a series' seasons open, and from DDD's answers (UI thread)
    final Map<String, Timeline.Point> marks = new HashMap<>();
    final Set<String> played = new HashSet<>(); // keys DDD answered about this session: newer than the worker's
    final Set<String> marksOf = new HashSet<>(); // series (Timeline.original) whose marks came: Episodes hides only then
    volatile long refusedAt; // when the streams addon last refused the worker (Sources.refusedLately); 0: never
    static int alive; // Mains in this process (UI thread): AskActivity ends one that has none
    String updateRepo; // the build's UPDATE_REPO, "owner/name" ("" made by hand): whose releases Settings → Update offers
    // Story so far's recaps being written (UI thread): "id/season/episode language" -> the row that shows it, the newest
    // sheet's. A sheet opened again meanwhile waits for the same one instead of asking the worker again.
    final Map<String, TextView> recapping = new HashMap<>();
    String homeServer; // the build's HOME_SERVER, "host:port" ("" none): Claude for voice search and a film's notes
    // Whether it answers (askHomeUp, askHome's connection): the last answer and its time (elapsedRealtime, 0: not asked yet)
    volatile boolean homeAnswers;
    volatile long homeAskedAt;
    private Future<?> homeCheck = CompletableFuture.completedFuture(null); // homeLooksUp's GET (askHome waits for it)
    // Where a play came from, for the play log (the worker's &via, cameFrom): a Home card's row ("home:Netflix Top
    // 10"), a film level's opener ("search", "history", "film:more"). UI thread; gone with their views.
    final WeakHashMap<View, String> via = new WeakHashMap<>();
    String quickVia; // the via of the Home card ≡ was last pressed on: a play from its sheet came from its row
    volatile boolean playedOnce; // a link came since the start: only the first play's says how long after (&opened)
    Optional<Cub.Account> cubAccount; // account(): null until files/cub is read
    long startedAt; // the first poster's log (Posters clears it then)
    long openedAt; // elapsedRealtime at the start: the first play's &opened (Timeline.openedS)
    float dp;
    int cardW, cardH, gap;
    // The focus halo: a 3 dp ring 3 dp out from the picture, inside the 16 dp between cards
    int halo;
    float pill; // a radius big enough to round a button's ends

    // A screen of Main kept in its own file (Discover, Episodes, SearchScreen, SignIn): m is the activity, its views,
    // pools and helpers. Set by this constructor, so it is there for the part's own field initializers, run after it.
    abstract static class Part {
        final Main m;

        Part(Main m) {
            this.m = m;
        }
    }

    // Every task of the pool goes through here. A task that throws more than the IOException it catches (a decoder's
    // RuntimeException, an out-of-memory) would end its pool thread with an uncaught exception, which ends the app: it
    // is logged and the screen keeps what it has. After onDestroy (the pool is shut down) a running task's late post
    // can still reach a loader (loadMine after a grade saved): nothing is asked then.
    void async(Runnable task) {
        if (pool.isShutdown()) return;
        pool.execute(() -> {
            try {
                task.run();
            } catch (Throwable t) { // NOPMD: the point
                Log.w(TAG, "task failed", t);
            }
        });
    }

    // Work off the UI thread and its answer on it, for a screen: work runs on the pool; what it returns goes to ok on the
    // UI thread, while the level that asked (a page's top, a sheet's panel's screen) is still on the page; null: always.
    // If work throws, `what` and the exception are logged and fail runs, under the same check. Every loader wrote this
    // try, post and alive() again.
    <T> void load(View level, String what, Callable<T> work, Consumer<T> ok, Runnable fail) {
        async(() -> {
            T got;
            try {
                got = work.call();
            } catch (Exception e) {
                Log.w(TAG, what, e);
                ui.post(() -> {
                    if (level == null || alive(level)) fail.run();
                });
                return;
            }
            ui.post(() -> {
                if (level == null || alive(level)) ok.accept(got);
            });
        });
    }

    // A thread of our own, with async()'s guard: what its body throws is logged, not an uncaught exception, which ends
    // the app.
    static void thread(String name, Runnable body) {
        new Thread(() -> {
            try {
                body.run();
            } catch (Throwable t) { // NOPMD: the point
                Log.w(TAG, name + " failed", t);
            }
        }, name).start();
    }

    // dp to whole pixels: (int) (v * dp)
    int dp(float v) {
        return (int) (v * dp);
    }

    @Override
    protected void onCreate(Bundle saved) {
        // The manifest draws in software (the default); the GPU is switched on here when Settings
        // choose it (Android can switch a window's GPU on, never off). Software: about a third of the memory, ~30 ms
        // more a scroll step.
        soft = software();
        kids = settings().getBoolean("kids", false);
        if (!soft) {
            getWindow().setFlags(WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        }
        // Software drawing into a 16-bit window: its pictures are 16-bit already (RGB_565), and each frame fills half the
        // bytes. Measured over 39 presses: the UI thread 42 → 21 ms a press, the window's 3 buffers 24 → 12 MB,
        // still composed by the display hardware. (The GPU renderer keeps 32-bit surfaces whatever is asked: the log.)
        if (soft) getWindow().setFormat(PixelFormat.RGB_565);
        super.onCreate(saved);
        alive++;
        configure(getIntent());
        server(this);
        Film.country = country();
        homeServer = homeServer(this);
        updateRepo = meta(this, "update_repo");
        // killed while DDD played: its answer comes to this restored one (the file is the one Progress reads; it is
        // cleared when the answer is in, so a fresh start never finds a playback that ended some other way)
        // (what is restored is this mode's: never a film of the other one)
        if (saved != null && saved.getBoolean("kids") != kids) saved = null;
        playing = saved == null ? null
            : Timeline.Playing.fromJson(getSharedPreferences("playing", MODE_PRIVATE).getString("now", ""));
        startedAt = System.currentTimeMillis();
        openedAt = saved == null ? SystemClock.elapsedRealtime() : 0; // a restore isn't an app open (Timeline.openedS)
        try {
            HttpResponseCache.install(new File(getCacheDir(), "http"), 50L << 20);
        } catch (IOException e) {
            Log.w(TAG, "no HTTP cache", e);
        }
        dp = getResources().getDisplayMetrics().density;
        cardW = dp(150);
        cardH = dp(225);
        gap = dp(16);
        halo = dp(6);
        pill = 999 * dp;
        empty = new GradientDrawable(); // no color: draws nothing
        empty.setSize(cardW, cardH);
        gray.setColor(0xff2a2c2e);
        medium = Typeface.create("sans-serif-medium", Typeface.NORMAL);

        scroll = new ScrollView(this);
        scroll.setBackgroundColor(SURFACE);
        scroll.setSmoothScrollingEnabled(false);
        rows = new LinearLayout(this);
        rows.setOrientation(LinearLayout.VERTICAL);
        // a halo less on the left: the rows' titles take it back, their first card's halo shows (strip())
        rows.setPadding(dp(40) - halo, dp(24), 0, dp(40));
        scroll.addView(rows);
        // Above the rows (up from the first one), centered: the tabs, Home lit
        View bar = tabBar("Home");
        bar.setPadding(0, 0, dp(40) - halo, 0); // the rows' left padding: centered on the screen
        rows.addView(bar);
        if (!kids) bellTab = (TextView) ((ViewGroup) bar).getChildAt(1);
        comingTab = homeTabs.get("Coming up");
        settingsButton = homeTabs.get("Settings");
        mine = new LinearLayout(this);
        mine.setOrientation(LinearLayout.VERTICAL);
        rows.addView(mine);
        setContentView(scroll);
        // On the window's root (attached whenever the window shows, whatever content it holds), not on Home's
        // scroll: a view not yet attached holds its listeners until it is, and a restore (killed behind DDD) opens
        // the film page before Home ever is (setContentView(page)), so the page's photos and posters never loaded
        // until Home came back.
        View root = getWindow().getDecorView();
        root.getViewTreeObserver().addOnScrollChangedListener(pix::updateWindow);
        root.getViewTreeObserver().addOnGlobalLayoutListener(pix::updateWindow);
        // Killed while DDD played (or in the background): the film again, and its source list if it was open. Home
        // waits for the Back that closes the page: nothing built under it while DDD hands back.
        Home.Card film = saved == null ? null : Home.Card.of(saved.getStringArray("film"));
        if (film != null) filmPage.openFilm(film, null, kids ? null : saved.getIntArray("sources"));
        else loadHome();
    }

    @Override
    protected void onStart() {
        super.onStart();
        boolean back = stopped; // false the first time: the page (a restored one too) loads its own backdrop
        stopped = false;
        ui.removeCallbacks(endBehindPlayer); // back before it (DDD closed, or Home key): stay
        if (settings().getBoolean("stats", false)) settingsScreen.showMeter(true);
        // the home server asked now when its answer is old (at the start, back from DDD or the launcher; a film page, the ≡
        // sheet and a voice or theme press ask too): usually known by the time Play or a sheet reads it (Kids: none of them)
        if (!kids) homeLooksUp();
        if (back && kids && playing == null) kidsScreen.refresh(); // a new day; DDD's: its answer
        if (back && playing == null) loadMine(); // Lampa may have played something meanwhile; DDD's: its answer
        pix.updateWindow();
        if (back && page != null) filmPage.showBackdrop(System.currentTimeMillis());
    }

    // In the background (DDD playing) we keep no bitmaps; the disk cache makes the way back cheap. The GPU context
    // (~22 MB) stays until Android runs short and sends TRIM_MEMORY_COMPLETE (58 → 33 MB, measured): the call
    // that would release it now (WindowManagerGlobal.trimMemory) is a blocked hidden API on Android 11.
    @Override
    protected void onStop() {
        stopped = true;
        recording = false;
        voiceDown = false;
        mic.unbind(); // bound at a voice press (Mic.IDLE_MS); the helper may be killed behind DDD
        if (kids) closeOverlay(); // a Grown-up sheet left open with its PIN in
        settingsScreen.showMeter(false); // back at onStart: no sampling behind DDD
        Net.stopSpeed(); // nor a speed test's downloads (it shows no result)
        for (ImageView p : posters) p.setImageDrawable(empty);
        for (ImageView p : pictures) p.setImageDrawable(empty);
        for (Level l : levels) for (ImageView p : l.pictures()) p.setImageDrawable(empty); // a film under a list
        if (page != null) pageBackdrop.setImageDrawable(null);
        pix.collectSoon();
        // A card rested on just before Play or Home: its preloads not started yet stay unstarted (one already
        // downloading finishes); a backdrop cancelled so is preloaded when the card is rested on after the way back
        if (ui.hasCallbacks(prefetchBackdrop)) prefetched = null;
        ui.removeCallbacks(prefetch);
        ui.removeCallbacks(prefetchBackdrop);
        if (Timeline.endsBehindPlayer(!soft, playing != null, pageTop != null)) {
            ui.postDelayed(endBehindPlayer, Timeline.END_BEHIND_PLAYER_MS);
        }
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        // Loaders still running post back here when done: with the page closed their checks stop them before they
        // call the shut pool. Pending posts go too.
        closePage();
        ui.removeCallbacksAndMessages(null);
        alive--;
        pool.shutdownNow();
        background.shutdownNow();
        audioReads.shutdownNow();
        super.onDestroy();
    }

    void loadHome() {
        boolean signedIn = account() != null;
        async(() -> {
            try {
                // From the disk even past its hour (≤ a day; measured: first poster 370-410 ms after start instead
                // of 580-700), then a fresh one into the disk for the next start. Your rows as last seen, with it.
                List<Home.Row> data = Home.parse(new String(read(homeUrl(), true), StandardCharsets.UTF_8));
                String saved = kids ? kidsScreen.mine() : signedIn ? readFile(mineFile()) : "";
                ui.post(() -> {
                    if (mineShown.isEmpty()) showMine(saved); // not over a fresh one that came first
                    showRows(data);
                });
                background.execute(() -> {
                    try {
                        cache(homeUrl());
                    } catch (IOException e) {
                        // the next start shows this one again
                    }
                });
            } catch (Exception e) {
                Log.w(TAG, "home failed", e);
                ui.post(this::showError);
            }
        });
        loadMine();
    }

    int mineAsking; // the /mine asks under way (several at once: onStart's, a mark's, a follow's…)
    static final String COMING = "coming", NO_MINE = "no mine"; // Coming up's level; its note while no /mine is shown

    // A fresh /mine (the worker reads CUB: ~0.5-1 s), drawn when it differs and kept on the stick for the next start.
    void loadMine() {
        Cub.Account a = account();
        if (a == null) return;
        mineAsking++;
        Runnable done = () -> { // Coming up open and waiting for it: drawn again (no callback kept: no views held)
            mineAsking--;
            if (pageTop != null) comingAgain(pageTop);
            for (Level l : levels) comingAgain(l.view());
        };
        load(null, "mine", () -> {
            // lang: Coming up's "out" is out in these audio languages (the app English, the audio Russian)
            Answer r = send(withCub(open(Home.worker + "/mine?lang=" + langs(), 20000), a), null, null);
            if (r.code() != 200) throw new Status(r.code());
            return r;
        }, r -> {
            if (account() != a) { // signed out (or in again) meanwhile
                done.run();
                return;
            }
            String before = mineShown;
            showMine(r.body());
            done.run();
            if (!Home.keepMine(before, r.body(), mineShown)) return; // the same, or not drawn (not valid)
            try {
                Files.write(mineFile().toPath(), r.body().getBytes(StandardCharsets.UTF_8)); // ~2 KB
            } catch (IOException e) {
                Log.w(TAG, "mine not kept", e);
            }
        }, done); // the rows shown stay
    }

    // Your rows above the TMDB ones, drawn again only when the answer changed. Focus stays on the same film when it
    // was in them (the card a film page was opened from too), moves into them from the card Home focused at start,
    // and a row below keeps its place at the top.
    void showMine(String body) {
        if (body.equals(mineShown)) return;
        List<Home.Row> data;
        try {
            data = body.isEmpty() ? List.of() : Home.parse(body);
        } catch (JSONException e) {
            Log.w(TAG, "mine", e);
            return;
        }
        mineShown = body;
        cub = Cub.Mine.parse(body);
        if (comingTab != null) comingTab.setText(comingLabel(cub.comingOut())); // none in Kids mode
        bell(bellTab);
        View old = page != null ? from : overlay != null ? overlayFrom : scroll.findFocus();
        Object was = old != null && Ui.inside(old, mine) ? old.getTag() : null;
        posters.removeAll(minePosters);
        minePosters.clear();
        // Home's TMDB rows are built once: their badges follow your grades and films started (a film finished
        // mustn't keep its "53m left" for the days the app stays open)
        for (ImageView p : posters) {
            if (p.getParent() instanceof FrameLayout f && Ui.cardOf(p).getTag() instanceof Home.Card c) badges(f, c, null);
        }
        hideFinished(old);
        mine.removeAllViews();
        String plan = Home.torboxLine(cub.torboxDays());
        if (plan != null) mine.addView(ux.text(plan, 18, Home.ORANGE)); // never focused: the rows' keys pass it by
        int before = posters.size();
        int year = Year.shown(); // Your <year>'s tile after History's (0: not this month)
        for (Home.Row row : data) {
            TextView title = ux.text(row.title(), 22, Color.WHITE);
            // Continue browsing as landscape tiles with how far in, the rest as posters
            boolean tiles = row.title().equals("Continue browsing") || kids;
            boolean rate = row.title().equals("Rate what you watched"); // OK grades it here (rateBar)
            LinearLayout line = ux.strip(mine, title, (tiles ? dp(195) : cardW) + gap);
            boolean forYou = row.title().equals("For you");
            if (forYou) { // its why changes with focus: one line, so the rows below never move
                title.setSingleLine();
                title.setEllipsize(TextUtils.TruncateAt.END);
            }
            for (Home.Card c : row.cards()) {
                View card = tiles ? continueTile(c, title) : card(c, title);
                if (rate) card.setOnClickListener(v -> filmPage.rateBar(c, v, true));
                String why = forYou ? cub.because().get(Timeline.card(c)) : null;
                if (why != null) because(card, title, why); // one without: the card before it set the title back
                line.addView(card);
            }
            if (tiles && !kids) line.addView(historyScreen.historyTile(title));
            if (tiles && !kids && year > 0) line.addView(yearScreen.tile(title, year));
        }
        minePosters.addAll(posters.subList(before, posters.size()));
        List<Home.Card> tags = new ArrayList<>();
        for (ImageView p : minePosters) tags.add(Ui.cardOf(p).getTag() instanceof Home.Card c ? c : null);
        int at = Home.focusIndex(tags, was, old == null || old == firstCard);
        View target = at < 0 ? null : Ui.cardOf(minePosters.get(at));
        if (History.HISTORY.equals(was)) target = historyScreen.historyTile;
        if (Year.YEAR.equals(was) && year > 0) target = yearScreen.tile;
        if (target == null && was != null) target = firstShown();
        if (page != null) {
            if (was != null) from = target; // Back lands there
        } else if (overlay != null) {
            if (target != null) overlayFrom = target; // the sheet's close lands there
        } else if (target != null) {
            target.requestFocus();
        } else if (old != null) { // its row back at the top once laid out (the card's own focus listener)
            scroll.post(() -> {
                if (old.hasFocus() && old.getOnFocusChangeListener() != null) old.getOnFocusChangeListener().onFocusChange(old, true);
                // a Best row's card before it hidden: the strip keeps its scroll, so bring the card back in (alignedScroll)
                if (old.hasFocus()) old.requestRectangleOnScreen(new Rect(0, 0, old.getWidth(), old.getHeight()), true);
            });
        }
    }

    File mineFile() {
        return new File(getFilesDir(), "mine.json");
    }

    // A film played here goes to the front of Lampa's history (the worker writes it to CUB), as Lampa puts one
    // there when it plays one: Lampa's Continue browsing and recommendations come from it.
    void addHistory(Home.Card c) {
        Cub.Account a = account();
        if (a == null) return;
        async(() -> {
            int code = post("/mine/history/" + c.type() + "/" + c.id(), a, new byte[0], "text/plain");
            if (code != 204) Log.w(TAG, "history: HTTP " + code); // ponytail: lost; Lampa's history misses this one
        });
    }

    // First setup from a computer (tools/connect.sh): adb shell am start -S -n local.lampanative/.Main --es server
    // https://<worker> --es token <token>. Taken together and only while neither is set, so another app on the TV can't
    // point a set-up app elsewhere, nor slip its own worker in first unnoticed: connect.sh reads the "setup:" line.
    // To set them again: adb shell pm clear local.lampanative.
    void configure(Intent intent) {
        String server = intent.getStringExtra("server"), token = intent.getStringExtra("token");
        if (server == null && token == null) return;
        File s = new File(getFilesDir(), "server"), t = new File(getFilesDir(), "play_token");
        if (s.exists() != t.exists()) {
            Log.i(TAG, "setup: half set before, adb shell pm clear local.lampanative first");
        } else if (s.exists()) {
            Log.i(TAG, "setup: kept " + readFile(s).trim() + ", set before (adb shell pm clear local.lampanative first)");
        } else if (server == null || token == null || !Home.valid("server", server) || !Home.valid("token", token)) {
            Log.i(TAG, "setup: refused, it takes an https server and a token");
        } else {
            try {
                Files.write(t.toPath(), token.getBytes(StandardCharsets.UTF_8));
                Files.write(s.toPath(), server.getBytes(StandardCharsets.UTF_8));
                Log.i(TAG, "setup: connected to " + server);
            } catch (IOException e) {
                Log.w(TAG, "setup", e);
                t.delete(); // nothing half set
                s.delete();
            }
        }
    }

    // The worker's address and the play token (files/server, files/play_token): by the screen, or by Progress with the
    // app closed. Net sends the token with every request to the worker.
    static void server(Context c) {
        if (Home.worker.isEmpty()) Home.worker = readFile(new File(c.getFilesDir(), "server")).trim();
        if (Net.token == null) {
            String t = readFile(new File(c.getFilesDir(), "play_token")).trim();
            Net.token = t.isEmpty() ? null : t;
        }
    }

    static String homeServer(Context c) {
        return meta(c, "home_server");
    }

    // This build's versionName ("v1.4", a hash; null: not known): which helper APK goes with it (Mic).
    static String version(Context c) {
        try {
            return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
        } catch (PackageManager.NameNotFoundException e) {
            return null; // our own package: not reached
        }
    }

    // The build's manifest meta-data ("" none).
    static String meta(Context c, String key) {
        try {
            Bundle meta = c.getPackageManager().getApplicationInfo(c.getPackageName(), PackageManager.GET_META_DATA).metaData;
            return meta == null ? "" : meta.getString(key, "");
        } catch (PackageManager.NameNotFoundException e) {
            return "";
        }
    }

    TextView homeNote; // Home's error, then "Loading…" after OK on it until the rows (or the error again) come

    void showError() {
        if (homeNote != null) rows.removeView(homeNote);
        homeNote = ux.text("", 22, Color.WHITE);
        homeNote.setPadding(halo, 0, 0, 0);
        rows.addView(homeNote);
        ux.retry(homeNote, Home.worker.isEmpty() ? "No worker set: on a computer, run tools/connect.sh (README, Setup)."
            : "Can't load the home screen. Press OK to try again.", this::loadHome);
    }

    List<Home.Row> homeRows = List.of(); // the rows Home shows (Search's picks say which service each is on)

    void showRows(List<Home.Row> data) {
        homeRows = data;
        if (homeNote != null) rows.removeView(homeNote);
        homeNote = null;
        if (kids && data.isEmpty()) {
            TextView none = ux.text("The worker is still looking for titles with a dub: the first ones a few hours after it is set up, all in about a day. Try again later.", 18, 0xff9a9a9a);
            none.setPadding(halo, dp(28), 0, 0);
            rows.addView(none);
        }
        int stride = cardW + gap;
        for (Home.Row row : data) {
            TextView title = ux.text(row.title(), 22, Color.WHITE);
            LinearLayout line = ux.strip(rows, title, stride);
            for (Home.Card c : row.cards()) line.addView(card(c, title));
            if (row.title().startsWith("Best ")) bests.add(new Best(title, (View) line.getParent(), line));
        }
        hideFinished(null);
        firstCard = firstShown();
        if (firstCard != null) firstCard.requestFocus();
    }

    // The Best rows (Best of <year>, Best new at home, Best new series) leave out what you fully watched (Cub.finished),
    // shown again once it isn't (marked unwatched). Never back, the card focus is on or comes back to (a film page's
    // from, a sheet's overlayFrom): requestFocus fails on a hidden one. A row with none left goes, title too.
    // ponytail: GONE, not removed (Posters.near skips it)
    record Best(View title, View strip, LinearLayout line) {}
    final List<Best> bests = new ArrayList<>();

    void hideFinished(View back) {
        bests.removeIf(b -> b.strip().getParent() != rows); // Home built again
        for (Best b : bests) {
            boolean any = false;
            for (int i = 0; i < b.line().getChildCount(); i++) {
                View card = b.line().getChildAt(i);
                boolean hide = card != back && card.getTag() instanceof Home.Card c && cub.finished(Timeline.card(c));
                card.setVisibility(hide ? View.GONE : View.VISIBLE);
                any |= !hide;
            }
            b.title().setVisibility(any ? View.VISIBLE : View.GONE);
            b.strip().setVisibility(any ? View.VISIBLE : View.GONE);
        }
    }

    // Home's first card not hidden (null: none).
    View firstShown() {
        for (ImageView p : posters) if (Ui.cardOf(p).getVisibility() == View.VISIBLE) return Ui.cardOf(p);
        return null;
    }

    // A Home card: Home's poster window loads its poster; focus puts its row at the top.
    View card(Home.Card c, TextView rowTitle) {
        ImageView poster = pix.pic(10 * dp, 0);
        poster.setTag(POSTER + c.poster());
        posters.add(poster);
        return homeCard(c, cardView(c, poster), rowTitle);
    }

    // A Continue browsing tile: the backdrop (w780 decoded at half size, 390×219 px, about
    // 170 KB against a poster's 270), how far in as a bar along its bottom, the name, and the time left under it.
    View continueTile(Home.Card c, TextView rowTitle) {
        int w = dp(195), h = dp(110);
        String key = Timeline.card(c);
        int percent;
        try {
            percent = Integer.parseInt(cub.percent().getOrDefault(key, "0"));
        } catch (NumberFormatException e) {
            percent = 0;
        }
        Posters.Pic picture = pix.pic(12 * dp, percent);
        picture.setTag(c.backdrop().isEmpty() ? null : TILE + c.backdrop()); // none: the gray stand-in stays
        posters.add(picture);
        FrameLayout frame = new FrameLayout(this);
        frame.addView(picture, w, h);
        String fresh = cub.fresh().get(key);
        if (fresh != null) frame.addView(ux.chip(ux.text("New · " + fresh, 15, 0xff111111), 0xff21d07a), ux.badge(Gravity.TOP | Gravity.START));
        String left = Timeline.posterLeft(cub.left().get(key)), next = cub.next().get(key); // a series: "S3 E5 · up next"
        return homeCard(c, ux.tile(frame, w, h, 12 * dp, c.name(), next != null ? next : left != null ? left : c.year()),
            rowTitle);
    }

    // For you: while a card is focused its row says why it is there ("For you · because you loved Up"), the title
    // alone when none is known (or focus left the row).
    void because(View card, TextView rowTitle, String why) {
        View.OnFocusChangeListener was = card.getOnFocusChangeListener();
        card.setOnFocusChangeListener((v, focused) -> {
            rowTitle.setText(Home.forYouTitle(focused ? why : null));
            if (was != null) was.onFocusChange(v, focused);
        });
    }

    // Home's card: focus puts its row at the top; OK opens the film.
    View homeCard(Home.Card c, View card, TextView rowTitle) {
        card.setTag(c); // the same film found again when your rows are drawn again
        via.put(card, "home:" + rowTitle.getText()); // For you's: the row's own title (a card's why comes with focus)
        card.setOnFocusChangeListener((v, focused) -> {
            if (focused) scroll.scrollTo(0, rowTitle.getTop()); // focused row at the top with its title, like Lampa
            prefetch(c, focused);
        });
        card.setOnClickListener(v -> filmPage.openFilm(c, v, null));
        return card;
    }

    // A film page's Trailer: the worker's YouTube video in SmartTube when installed, else whatever opens YouTube links.
    void playTrailer(String video) {
        String address = Film.trailerUrl(video);
        if (address == null) return;
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(address));
        try {
            startActivity(new Intent(i).setPackage("org.smarttube.stable"));
        } catch (ActivityNotFoundException e) {
            try {
                startActivity(i);
            } catch (ActivityNotFoundException none) {
                Toast.makeText(this, "No app here plays YouTube videos (SmartTube does).", Toast.LENGTH_LONG).show();
            }
        }
    }

    View cardView(Home.Card c, ImageView poster) {
        return cardView(c, poster, null);
    }

    // The poster with the score badge, the name and year under it. Top left, the first there is: "New · S3 E5" when a
    // new episode is out, a voice result's "97%" (how sure it is the one), your grade (Lampa's tag: you watched it).
    // Top right: a started film's time left, a started series' episodes left. One badge a corner (a 150 dp poster: more hides the picture); a graded
    // film has no time left (the worker), so the two top ones rarely meet.
    View cardView(Home.Card c, ImageView poster, String sure) {
        FrameLayout frame = new FrameLayout(this);
        frame.addView(poster, cardW, cardH);
        badges(frame, c, sure);
        return ux.tile(frame, cardW, cardH, 10 * dp, c.name(), c.year());
    }

    // A poster's badges (all its frame holds but the picture), again when /mine changes them (showMine): each corner's
    // chip is changed where it sits, so a /mine that changes nothing on a card touches none of its views (taking them
    // all off and making them again laid the whole Home out again, for each of its 160 cards).
    void badges(FrameLayout frame, Home.Card c, String sure) {
        String key = Timeline.card(c);
        String fresh = cub.fresh().get(key);
        String[] grade = fresh == null && sure == null ? Cub.posterGrade(cub.grades().get(key)) : null;
        if (fresh != null) chip(frame, Gravity.TOP | Gravity.START, "New · " + fresh, 0xff111111, 0xff21d07a);
        else if (sure != null) chip(frame, Gravity.TOP | Gravity.START, sure, Color.WHITE, 0xcc000000);
        else if (grade != null) { // GRADES' own colors (CubTest checks each)
            chip(frame, Gravity.TOP | Gravity.START, grade[1], Color.parseColor(grade[2]), 0xcc000000);
        } else chip(frame, Gravity.TOP | Gravity.START, null, 0, 0);
        chip(frame, Gravity.TOP | Gravity.END, Timeline.posterLeft(cub.left().get(key)), Color.WHITE, 0xcc000000);
        int score = c.score();
        chip(frame, Gravity.BOTTOM | Gravity.END, score > 0 ? String.valueOf(score) : null, Home.scoreColor(score),
            0xcc000000);
    }

    // The chip in one corner of a frame: text null takes it off, else it is made or changed in place (its background's
    // color is its tag).
    void chip(FrameLayout frame, int gravity, String text, int color, int background) {
        TextView chip = null;
        for (int i = 1; i < frame.getChildCount() && chip == null; i++) {
            View v = frame.getChildAt(i);
            if (((FrameLayout.LayoutParams) v.getLayoutParams()).gravity == gravity) chip = (TextView) v;
        }
        if (text == null) {
            if (chip != null) frame.removeView(chip);
            return;
        }
        if (chip == null) {
            chip = ux.chip(ux.text(text, 15, color), background);
            chip.setTag(background);
            frame.addView(chip, ux.badge(gravity));
            return;
        }
        if (!chip.getText().toString().equals(text)) chip.setText(text);
        if (chip.getCurrentTextColor() != color) chip.setTextColor(color);
        if (!Integer.valueOf(background).equals(chip.getTag())) {
            chip.setTag(background);
            ((GradientDrawable) chip.getBackground()).setColor(background);
        }
    }

    // Focus resting on a card (Home's, Search's) for 0.5 s: its /card (~1.5 KB; cold 0.2-0.9 s, from the disk
    // 24-32 ms) goes to the disk cache (bytes only, no decode, no RAM), and after 1 s more of rest its backdrop
    // (~300 KB: TLS, then the cache's write; the preload thread's 2.3 s of 13 s CPU in the log, and most of those films
    // are never opened), so OK shows the whole page at once. The worker keeps /card at the edge a day: a film costs
    // one MDBList lookup a day (1,000 allowed).
    // ponytail: OK pressed mid-download fetches it twice; share the download if that shows up
    void prefetch(Home.Card c, boolean focused) {
        ui.removeCallbacks(prefetch);
        ui.removeCallbacks(prefetchBackdrop);
        if (!focused || Film.url(c).equals(prefetched)) return; // not again after Back
        prefetch = () -> {
            prefetched = Film.url(c);
            background.execute(() -> {
                try {
                    cache(Film.url(c));
                } catch (IOException e) {
                    // OK will try again
                }
            });
        };
        ui.postDelayed(prefetch, 500);
        if (c.backdrop().isEmpty()) return;
        prefetchBackdrop = () -> background.execute(() -> {
            try {
                cache(BACKDROP + c.backdrop());
                Log.i(TAG, "preloaded backdrop " + c.backdrop());
            } catch (IOException e) {
                // OK will try again
            }
        });
        ui.postDelayed(prefetchBackdrop, 1500);
    }

    // A page (a film, the settings) takes Home's place in the same window. Home's views stay, so Back is instant
    // and lands on from.
    void openPage(View from) {
        pix.trim(posters, false);
        page = new FrameLayout(this);
        page.setBackgroundColor(SURFACE);
        pageBackdrop = new ImageView(this);
        pageBackdrop.setScaleType(ImageView.ScaleType.CENTER_CROP);
        page.addView(pageBackdrop, -1, -1); // dimmed and faded once when it loads (showBackdrop), no overlay
        this.from = from;
        setContentView(page);
    }

    // Where a play came from (the play log's via; "" not known): the top film level's opener, else the Home card the
    // page (a source list from ≡) or the ≡ sheet was opened from.
    String cameFrom() {
        List<String> lower = new ArrayList<>();
        for (Level l : levels) lower.add(via.get(l.view()));
        return Timeline.cameFrom(page != null, via.get(pageTop), lower, via.get(from), quickVia);
    }

    // Whether this level is still on the page (on top or under it): loaders check it before drawing.
    boolean alive(View level) {
        return level == pageTop || levels.stream().anyMatch(l -> l.view() == level);
    }


    // Our DDD fork's report while it plays (return_progress: every 30 s, on pause, when it leaves the screen), saved
    // like its answer above. The answer comes only when DDD closes: the projector powers the stick by USB, and
    // switching it off mid-film lost the whole evening's position. Now 30 s at most.
    // Only the worker's point: Home's rows and marks catch up from /mine when the app is back.
    public static class Progress extends BroadcastReceiver {
        // Reports still being sent (endBehindPlayer waits for them; a receiver of this process, so static)
        static final AtomicInteger SENDING = new AtomicInteger();

        @Override
        public void onReceive(Context context, Intent data) {
            Timeline.Playing started = Timeline.Playing.fromJson(
                context.getSharedPreferences("playing", MODE_PRIVATE).getString("now", ""));
            // Only about the address playing: the worker signs it, so another app can't know it
            String at = data.getDataString();
            SharedPreferences now = context.getSharedPreferences("playing", MODE_PRIVATE);
            if (started == null || !started.reports(at, now.getString("url", ""))) return;
            Timeline.Playing p = started.at(at);
            KidsScreen.count(context, at, data.getLongExtra("position", 0)); // a Kids playback's time
            long[] t = p.saved(data.getLongExtra("position", 0), data.getLongExtra("duration", 0), false);
            if (t == null) return;
            if (now.getBoolean("kids", false)) { // its point stays on the TV
                KidsScreen.save(context, p, t);
                return;
            }
            server(context);
            byte[] json = p.body(t, null).getBytes(StandardCharsets.UTF_8);
            PendingResult done = goAsync(); // ~10 s for the request before Android counts it hung
            SENDING.incrementAndGet(); // endBehindPlayer waits for it
            new Thread(() -> {
                try {
                    HttpURLConnection c = open(Home.worker + "/timeline", 8000); // set: it answered the link; the
                    c.setConnectTimeout(5000);                                    // token: Net.open, read by server()
                    int code = send(c, json, "application/json").code();
                    if (code != 204) Log.w(TAG, "progress: HTTP " + code);
                } catch (IOException e) {
                    Log.w(TAG, "progress", e); // the next report, 30 s on, tries again
                } finally {
                    SENDING.decrementAndGet();
                    done.finish();
                }
            }).start();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        playback.result(request, result, data);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putBoolean("kids", kids);
        // Where the page is: the top film, and its source list when that is above it (levels: top first)
        if (pageTop != null && FilmPage.where(pageTop, out)) return;
        for (Level l : levels) if (FilmPage.where(l.view(), out)) return;
    }

    // A worker route only this device may call (X-Play-Token: tools/connect.sh put it in files/play_token): the
    // answer's status and body. Never cached.

    Answer ask(String path, byte[] json) throws IOException {
        return ask(path, json, "application/json");
    }

    Answer ask(String path, byte[] body, String type) throws IOException {
        return ask(path, body, type, null);
    }

    // The same with the CUB sign-in when one is given (/voice/find's themes read the account's candidates).
    Answer ask(String path, byte[] json, Cub.Account cub) throws IOException {
        return ask(path, json, "application/json", cub);
    }

    Answer ask(String path, byte[] body, String type, Cub.Account cub) throws IOException {
        token(); // read again after a refusal, or a missing one is told here (open() sends it)
        HttpURLConnection c = open(Home.worker + path, 30000); // TorBox can take a while
        Answer a = send(cub == null ? c : withCub(c, cub), body, type);
        if (a.code() == 401 || a.code() == 403) Net.token = null; // set up again: read the file next time
        return a;
    }

    // Whether the home server answers: one GET in the background (voice-claude.py answers any, 501) when a feature asks
    // and the last answer is old (Voice.homeOld: "down" sooner than "up"), one at a time. A computer that is off (the old
    // Mac, from 12-10) then costs no wait: voice waited 3 s, a film's notes 5, and DDD opened as its Ask
    // player, whose mic key went to an Ask that couldn't answer. On the UI thread too (what a sheet shows, how DDD
    // opens): the last answer; false until the first one.
    synchronized boolean homeLooksUp() {
        if (homeServer.isEmpty()) return false;
        if (homeCheck.isDone() && Voice.homeOld(homeAskedAt, homeAnswers, SystemClock.elapsedRealtime())) {
            FutureTask<Void> t = new FutureTask<>(this::askHomeUp, null);
            homeCheck = t;
            thread("home", t);
        }
        return homeAnswers;
    }

    private void askHomeUp() {
        boolean up = false;
        HttpURLConnection c = null;
        try {
            c = open("http://" + homeServer + "/", Voice.HOME_PROBE_MS);
            c.setConnectTimeout(Voice.HOME_PROBE_MS);
            c.setUseCaches(false);
            c.connect();
            up = true; // connected: it is there, however slow its answer
            c.getResponseCode(); // read so the server isn't left with a half-made request
        } catch (IOException e) {
            // not connected: down; connected and no answer in time: still up
        } finally {
            if (c != null) c.disconnect();
        }
        homeSeen(up);
    }

    private void homeSeen(boolean up) {
        if (up != homeAnswers || homeAskedAt == 0) Log.i(TAG, "home server " + (up ? "answers" : "isn't answering"));
        homeAnswers = up;
        homeAskedAt = SystemClock.elapsedRealtime();
    }

    // A signed POST to the home server (voice-claude.py), not on the UI thread. A check under way (homeLooksUp) is
    // waited for, Voice.HOME_WAIT_MS at most (it may take HOME_PROBE_MS); then one found off within HOME_DOWN_MS fails
    // at once (Voice.homeSkip); otherwise (not asked yet, thought up, a "down" gone old, or the check still going) tried
    // within Voice.homeConnectMs, the connection itself the answer.
    Answer askHome(String path, String json, int timeout) throws IOException {
        if (homeServer.isEmpty()) throw new ConnectException("No home server.");
        Future<?> check;
        synchronized (this) {
            check = homeCheck;
        }
        try {
            check.get(Voice.HOME_WAIT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            throw new java.io.InterruptedIOException("asking the home server");
        } catch (ExecutionException e) {
            // askHomeUp catches its own: not reached
        } catch (TimeoutException e) {
            // still checking: asked within homeConnectMs (the old answer it replaces is past homeSkip's)
        }
        if (Voice.homeSkip(homeAskedAt, homeAnswers, SystemClock.elapsedRealtime())) {
            throw new ConnectException("The home server isn't answering.");
        }
        HttpURLConnection c = open("http://" + homeServer + path, timeout);
        c.setConnectTimeout(Voice.homeConnectMs(homeAskedAt, homeAnswers));
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String[] auth = Voice.homeAuth(token(), body, System.currentTimeMillis());
        c.setRequestProperty("X-Home-Time", auth[0]);
        c.setRequestProperty("X-Home-Sig", auth[1]);
        Net.prepare(c, body, "application/json");
        try {
            c.connect(); // the body is written to the connection made here
        } catch (IOException e) {
            homeSeen(false);
            c.disconnect();
            throw e;
        }
        homeSeen(true);
        return Net.sendPrepared(c, body);
    }

    // Coming up: the next episodes of the series you follow, and My list's films not out
    // yet, four weeks ahead, by day (/mine's, drawn as it last came). OK opens one.
    void openComing(View from) {
        openPage(from);
        LinearLayout list = tabPage("Coming up");
        Ui.levelOf(list).setTag(COMING);
        fillComing(list);
    }

    // A level that is Coming up showing its no-/mine note: drawn again.
    void comingAgain(View level) {
        if (COMING.equals(level.getTag()) && level.findViewWithTag(NO_MINE) != null) {
            fillComing((LinearLayout) ((ScrollView) level).getChildAt(0));
        }
    }

    // Coming up under the tab bar; again when a /mine that hadn't come yet does (none kept on the stick, and the first
    // ask still under way or failed: not "nothing new").
    void fillComing(LinearLayout list) {
        list.removeViews(1, list.getChildCount() - 1); // the tab bar stays
        if (account() != null && mineShown.isEmpty()) {
            TextView note = ux.text("Loading…", 16, 0xff9a9a9a);
            note.setTag(NO_MINE); // loadMine draws the page again when it ends
            list.addView(note);
            if (mineAsking == 0) ux.retry(note, "Can't load Coming up. Press OK to try again.", this::loadMine);
            return;
        }
        String audio = audioNames();
        list.addView(ux.text(cub.coming().isEmpty() ? account() == null ? "Sign in to CUB in Settings: what's coming comes "
            + "from your history." : "Nothing new for the series you watch in the next four weeks." : "Next episodes of "
            + "the series you watch for the next four weeks, and films from My list. The days are when an episode airs"
            + (audio == null ? "; Out once a release of it is." : " in English; " + audio + " audio usually follows a few "
            + "days later, and Out means a release with it is there."), 16, 0xff9a9a9a));
        LocalDate today = LocalDate.now();
        LinearLayout day = null;
        String at = null, named = null;
        View first = null;
        for (Cub.Coming x : cub.coming()) {
            if (!x.date().equals(at)) { // a day: its name and date on the left, its rows on the right
                at = x.date();
                String[] d = Cub.comingDay(at, today);
                if (d[0].equals("Later") && d[0].equals(named)) d[0] = ""; // Later once, each date under it
                else named = d[0];
                LinearLayout group = new LinearLayout(this);
                LinearLayout when = new LinearLayout(this);
                when.setOrientation(LinearLayout.VERTICAL);
                when.setPadding(0, dp(10), 0, 0);
                TextView name = ux.text(d[0], 18, Color.WHITE);
                name.setTypeface(medium);
                when.addView(name);
                when.addView(ux.text(d[1], 15, 0xff9a9a9a));
                group.addView(when, dp(120), -2);
                day = new LinearLayout(this);
                day.setOrientation(LinearLayout.VERTICAL);
                LinearLayout.LayoutParams right = new LinearLayout.LayoutParams(0, -2, 1);
                right.setMarginStart(dp(20));
                group.addView(day, right);
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                lp.topMargin = dp(14);
                list.addView(group, lp);
            }
            SpannableStringBuilder end = new SpannableStringBuilder(switch (x.state()) {
                case "out" -> "Out";
                case "waiting" -> audio == null ? "Waiting for a release" : "Waiting for " + audio;
                case "airs" -> "Airs";
                default -> "Film";
            });
            end.setSpan(x.state().equals("out") ? new Ui.Tint(Home.GREEN, 0xff0a7d3e) : new Ui.Tint(0xff9a9a9a, 0xff4a4a4a), 0,
                end.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            LinearLayout r = ux.row(x.card().name(), x.what(), end, v -> filmPage.showFilm(x.card(), null, "coming"));
            if (x.state().equals("out") && x.season() > 0) cachedLabel(x, (TextView) r.getChildAt(1));
            r.setPadding(dp(18), dp(8), dp(18), dp(8));
            ((LinearLayout.LayoutParams) r.getLayoutParams()).bottomMargin = dp(4);
            day.addView(r);
            if (first == null) first = r;
        }
        if (first != null) list.post(first::requestFocus);
    }

    // An out episode's "Out" → "⚡ Cached" once TorBox has a release of it in your audio languages (the design's):
    // the same first sources page as ▶ Play's pick.
    void cachedLabel(Cub.Coming x, TextView label) {
        String langs = langs();
        load(null, "coming " + x.card().id(), () -> {
            Film film = Film.parse(new String(read(Film.url(x.card())), StandardCharsets.UTF_8));
            if (film.imdb().isEmpty()) return null;
            Sources.Page p = Sources.parse(new String(sourcesScreen.streams(film.imdb(), x.season(), x.episode(), langs, 0),
                StandardCharsets.UTF_8));
            if (Sources.best(p, playback.discs) == null) return null;
            SpannableStringBuilder cached = new SpannableStringBuilder(Sources.BOLT + " Cached");
            cached.setSpan(new Ui.Tint(Home.GREEN, 0xff0a7d3e), 0, cached.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            return cached;
        }, cached -> {
            if (cached != null) label.setText(cached);
        }, () -> { }); // stays "Out"
    }

    // Search: an alphabetical keyboard (EN or RU) on the left, the results on the right while typing; the worker
    // is asked 0.3 s after the last key, and one letter already finds well-known titles. Before typing, the last
    // searches. OK on a result opens it on top (that search is remembered); Back returns here.
    void openSearch(View from) {
        openPage(from);
        new SearchScreen(this).show();
    }

    // Claude Code on the home server: what the request means, as it answered; null when it didn't (off, too slow,
    // the plan's limit): the worker then reads the text itself.
    String token() throws IOException {
        server(this); // read again after a refusal
        String t = Net.token;
        if (t == null) throw new FileNotFoundException("No play token: run tools/connect.sh (README, Setup).");
        return t;
    }

    // ≡ on a Home poster (fewer presses to play, for no memory): the film's sheet, no page
    // opened, no backdrop. A film: ▶ Play (Play picks' release, Settings), its Sources; a series: its episodes from
    // the one to go on with. Then the page, My list, the grade (the bar under the row), the mark, and Settings. Its
    // /card and first sources mostly come from the disk (the poster's prefetch).
    void quick(Home.Card c, View card) {
        quickVia = via.get(card);
        boolean series = c.type().equals("tv");
        String key = Timeline.card(c);
        LinearLayout list = ux.sheet(c.name(), c.year(), null);
        TextView sub = (TextView) list.getChildAt(1);
        Film[] film = new Film[1];
        Sources.Source[] best = new Sources.Source[1];
        TextView playLine = null, sourcesLine = null;
        // a row that needs the film's details: until they come (or when they failed), the page, which asks itself
        java.util.function.UnaryOperator<View.OnClickListener> loaded = act -> v -> {
            if (film[0] != null) {
                act.onClick(v);
                return;
            }
            closeOverlay();
            filmPage.openFilm(c, card, null);
        };
        if (series) {
            String next = cub.next().get(key);
            list.addView(ux.sheetRow("▶  Episodes", next, null, loaded.apply(v -> {
                if (!film[0].watchable(true)) { // no season to open: Episodes shows the first
                    Toast.makeText(this, "No episodes out yet.", Toast.LENGTH_SHORT).show();
                    return;
                }
                closeOverlay();
                openPage(card);
                filmPage.loadMarks(film[0]);
                new Episodes(this, film[0], c, Cub.episode(next)).show();
            })));
        } else {
            LinearLayout play = ux.sheetRow("▶  Play", picks() ? "Finding a source…" : "The sources list", null, loaded.apply(v -> {
                closeOverlay();
                if (best[0] != null) {
                    playback.play(film[0], c, 0, 0, best[0].hash(), best[0].fileIdx(), best[0].title(), null);
                } else {
                    openPage(card);
                    sourcesScreen.showSources(film[0], c, 0, 0, null, false);
                }
            }));
            LinearLayout sources = ux.sheetRow("Sources", shownLangs(), null, loaded.apply(v -> {
                closeOverlay();
                openPage(card);
                sourcesScreen.showSources(film[0], c, 0, 0, null, false);
            }));
            list.addView(play);
            list.addView(sources);
            playLine = (TextView) play.getChildAt(1);
            sourcesLine = (TextView) sources.getChildAt(1);
        }
        list.addView(ux.sheetRow("Film page", null, null, v -> {
            closeOverlay();
            filmPage.openFilm(c, card, null);
        }));
        if (account() != null) {
            list.addView(ux.divider());
            list.addView(ux.sheetRow(cub.list().contains(key) ? "Remove from My list" : "Add to My list", null, null,
                v -> filmPage.toggleList(c)));
            String[] g = Cub.grade(cub.grades().get(key));
            SpannableStringBuilder star = new SpannableStringBuilder("★  Your grade");
            if (g != null) star.setSpan(new Ui.Tint(Color.parseColor(g[2]), 0xff111111), 0, 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            list.addView(ux.sheetRow(star, null, g == null ? "None" : g[1], v -> {
                filmPage.rateBar(c, card, false);
                overlayBack = () -> quick(c, card);
            }));
            String marked = Cub.markName(cub.marks().get(key));
            list.addView(ux.sheetRow("Mark", null, marked == null ? "None" : marked, v -> {
                filmPage.marksSheet(c, null);

                overlayBack = () -> quick(c, card);
            }));
        }
        list.addView(ux.divider());
        list.addView(ux.sheetRow("⚙  Settings", null, null, v -> {
            settingsScreen.showSettings();
            overlayBack = () -> quick(c, card);
        }));
        View panel = overlay;
        TextView playing = playLine, listing = sourcesLine;
        boolean picks = picks();
        async(() -> {
            try {
                Film f = Film.parse(new String(read(Film.url(c)), StandardCharsets.UTF_8));
                String ends = Film.endsAt(f.runtime(), LocalTime.now());
                ui.post(() -> {
                    if (overlay != panel) return;
                    film[0] = f;
                    sub.setText(series || f.runtime() == 0 ? f.line() : c.year() + " · " + Film.length(f.runtime()) + " · " + ends);
                });
                if (series || f.imdb().isEmpty()) return;
                Sources.Page p = Sources.parse(new String(sourcesScreen.streams(f.imdb(), 0, 0, langs(), 0),
                    StandardCharsets.UTF_8));
                Sources.Source s = Sources.best(p, playback.discs);
                ui.post(() -> {
                    if (overlay != panel) return;
                    if (picks) {
                        best[0] = s;
                        playing.setText(s != null ? Sources.playsText(s, langs()) : Sources.unchecked(p.streams())
                            ? "TorBox isn't answering: OK lists the sources" : "Nothing cached: OK lists the sources");
                    }
                    listing.setText(p.total() + " found · " + shownLangs());
                });
            } catch (Exception e) {
                Log.w(TAG, "quick " + c.id(), e);
                ui.post(() -> {
                    if (overlay != panel) return;
                    if (film[0] == null) { // OK on its rows opens the page
                        sub.setText("Can't load it now: OK opens the film page");
                        if (playing != null) playing.setText("The film page");
                    } else if (playing != null && best[0] == null) {
                        playing.setText("The sources list");
                    }
                });
            }
        });
    }

    // The CUB account signed in (files/cub), or null. Read once; signing in or out sets it. Kids mode has none: no rows,
    // marks, grades or history of the household's, read or written.
    Cub.Account account() {
        if (kids) return null;
        if (cubAccount == null) {
            try {
                cubAccount = Optional.ofNullable(Cub.Account.of(new String(Files.readAllBytes(cubFile().toPath()),
                    StandardCharsets.UTF_8)));
            } catch (IOException e) {
                cubAccount = Optional.empty(); // never signed in
            }
        }
        return cubAccount.orElse(null);
    }

    // The account signed in or switched to a profile: in files/cub (private to the app) and in memory.
    void saveAccount(Cub.Account a) throws IOException {
        Files.write(cubFile().toPath(), a.save().getBytes(StandardCharsets.UTF_8));
        cubAccount = Optional.of(a);
    }

    File cubFile() {
        return new File(getFilesDir(), "cub");
    }

    boolean software() {
        return settings().getBoolean("software", true); // the lighter one
    }

    // What is kept of the titles played ("last", "tracks"): Kids mode's apart.
    SharedPreferences kept(String file) {
        return getSharedPreferences(kids ? "kids_" + file : file, MODE_PRIVATE);
    }

    SharedPreferences settings() {
        return getSharedPreferences("settings", MODE_PRIVATE);
    }

    // Settings → Country (ISO code, "": off): Home's Netflix rows
    String country() {
        return settings().getString("country", "");
    }

    String homeUrl() {
        return kids ? Kids.home(Home.worker, kidsScreen.langs()) : Home.url(Home.worker, country());
    }

    String langs() {
        if (kids) return Sources.codes(kidsScreen.langs()).get(0); // what a film's page reads ahead: Play's first ask
        return settings().getString("langs", ""); // "": all languages
    }

    // The audio languages by name, "Russian or Ukrainian" (Coming up); null: any language, or English among them
    String audioNames() {
        List<String> codes = Sources.codes(langs());
        if (codes.isEmpty() || codes.contains("EN")) return null;
        return codes.stream().map(Settings::language).distinct().collect(java.util.stream.Collectors.joining(" or "));
    }

    // "RU, UA", "all languages"
    String shownLangs() {
        return langs().isEmpty() ? "all languages" : langs().replace(",", ", ");
    }

    // Settings → Play picks: Best cached (true, the default) or Ask each time.
    boolean picks() {
        return settings().getBoolean("picks", true);
    }

    void setLangs(String langs) {
        settings().edit().putString("langs", langs).apply();
        ui.removeCallbacks(langsChanged); // Coming up's "out" follows them: /mine again once the toggling stops
        ui.postDelayed(langsChanged, 2000);
    }

    final Runnable langsChanged = this::loadMine;

    // A new level on the film page: a title over a scrolling list, on the page's plain background.
    LinearLayout pushList(String title) {
        ScrollView sv = new ScrollView(this);
        sv.setSmoothScrollingEnabled(false);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(dp(60), dp(36), dp(60), dp(36));
        TextView head = ux.text(title, 24, Color.WHITE);
        head.setTypeface(medium);
        head.setPadding(0, 0, 0, dp(12));
        list.addView(head);
        sv.addView(list);
        pushLevel(sv, "", List.of(), false);
        list.post(() -> {
            if (list.getChildCount() > 1 && list.findFocus() == null) list.getChildAt(1).requestFocus();
        });
        return list;
    }

    // A new level on top of the page; the one shown goes under it with its focus. Only a film shows its backdrop:
    // under another level it is dropped (1.8 MB + its texture). Under a list (Watch) a film keeps the pictures on
    // the screen, so Back shows them at once; under another film it keeps none, so films stacked deep cost views,
    // not bitmaps. Back gets the rest from the disk cache.
    // load: false when a source list covers it at once (a restore): no backdrop downloaded and decoded for nothing.
    void pushLevel(View top, String backdrop, List<ImageView> pics, boolean load) {
        if (pageTop != null) {
            pix.trim(pictures, !pics.isEmpty()); // pictures: a film goes on top
            levels.push(new Level(pageTop, pageTop.findFocus(), pageBackdropPath, pictures));
            page.removeView(pageTop);
        }
        show(top, backdrop, pics);
        if (load) filmPage.showBackdrop(System.currentTimeMillis()); // from the network the first time
    }

    // Back to the level below, with its focus. backdrop: false when another list goes on top at once (no decode
    // for nothing).
    boolean popLevel(boolean backdrop) {
        if (levels.isEmpty()) return false;
        Level below = levels.pop();
        page.removeView(pageTop);
        show(below.view(), below.backdrop(), below.pictures());
        if (backdrop) filmPage.showBackdrop(System.currentTimeMillis()); // from the disk cache
        pix.collectSoon(); // the level left
        // its focus when it went under; else one set on it since (levels pushed in one go: Continue, a restore);
        // else its first row
        View focus = below.focus() != null ? below.focus() : below.view().findFocus();
        (focus != null ? focus : below.view()).requestFocus();
        settingsScreen.settingsAgain(); // back on the Settings tab from signing in
        return true;
    }

    // Back: the level below, else Home.
    void back() {
        if (popLevel(true)) return;
        closePage();
        setContentView(scroll);
        if (from != null) from.requestFocus();
        else loadHome(); // after a restore: Home now (~0.3 s from the disk cache), its first card focused
    }

    // A side sheet or the grade bar: an opaque panel over the screen shown, which stays as
    // it is under it: no level pushed, nothing dimmed, no backdrop dropped and decoded again on Back. The arrows
    // never leave it (trapped()) and the screen under it takes no focus meanwhile (a source list loading under
    // Settings would). One at a time: a new one replaces it. Back closes it; closed runs then.
    void showOverlay(ViewGroup panel, FrameLayout.LayoutParams lp, Runnable closed) {
        closeOverlay();
        overlayBack = null; // set by its opener after this
        FrameLayout root = findViewById(android.R.id.content);
        ViewGroup under = (ViewGroup) root.getChildAt(0);
        overlayFrom = root.findFocus();
        overlayWas = under.getDescendantFocusability();
        root.addView(panel, lp);
        overlay = panel;
        overlayClosed = closed;
        panel.post(() -> { // after the caller's rows
            if (overlay == panel && !panel.hasFocus()) panel.requestFocus();
        });
        under.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
    }

    // False when none is open.
    boolean closeOverlay() {
        if (overlay == null) return false;
        overlayBack = null; // closed by a pick: no way back
        FrameLayout root = findViewById(android.R.id.content);
        root.removeView(overlay);
        overlay = null;
        ViewGroup under = (ViewGroup) root.getChildAt(0);
        under.setDescendantFocusability(overlayWas);
        if (overlayFrom != null && overlayFrom.isAttachedToWindow()) overlayFrom.requestFocus();
        else under.requestFocus();
        overlayFrom = null;
        Runnable r = overlayClosed;
        overlayClosed = null;
        if (r != null) r.run();
        settingsScreen.settingsAgain(); // a sub-sheet of the Settings tab: a value may have changed
        return true;
    }

    // Story so far: the last three episodes watched with TMDB's overviews, and over them a recap of the series up to the
    // last one: the worker's /recap (a free Workers AI model from Wikipedia's episode summaries, nothing after it),
    // written once per episode and language and kept there.
    void storySoFar(Home.Card c, List<int[]> last) {
        int[] upto = last.get(last.size() - 1);
        LinearLayout list = ux.sheet("Story so far", "Up to S" + upto[0] + " E" + upto[1], null);
        LinearLayout recap = ux.sheetRow("Previously", "Writing it…", null, v -> {});
        TextView summary = (TextView) recap.getChildAt(1);
        summary.setMaxLines(60);
        list.addView(recap);
        list.addView(ux.section("Last time"));
        String lang = Sources.storyLang(langs());
        String key = c.id() + "/" + upto[0] + "/" + upto[1] + " " + lang;
        boolean asking = recapping.put(key, summary) == null; // else the one being written comes here
        // the seasons of the last three on the pool; the recap on its own thread at once (a kept one doesn't wait for
        // them), as play()'s: it may take a minute the first time, and one of the pool's three would sit there while
        // posters and pages queue behind it
        async(() -> {
            Set<Integer> numbers = new java.util.TreeSet<>();
            for (int[] e : last) numbers.add(e[0]);
            Map<Integer, List<Film.Episode>> seasons = new HashMap<>();
            for (int n : numbers) {
                try {
                    seasons.put(n, Film.season(new String(read(Film.seasonUrl(c, n, lang)), StandardCharsets.UTF_8)));
                } catch (IOException | JSONException e) {
                    Log.w(TAG, "story so far: season " + n, e);
                }
            }
            ui.post(() -> {
                if (!list.isAttachedToWindow()) return;
                for (int[] at : last) {
                    String label = "S" + at[0] + " E" + at[1];
                    Film.Episode e = seasons.getOrDefault(at[0], List.of()).stream().filter(x -> x.number() == at[1])
                        .findFirst().orElse(null);
                    // its season not read: TMDB didn't answer, not "no summary"
                    LinearLayout r = ux.sheetRow(e == null || e.name().isEmpty() ? label : label + " · " + e.name(),
                        e != null && !e.overview().isEmpty() ? e.overview() : seasons.containsKey(at[0]) ? "No summary on TMDB"
                            : "TMDB isn't answering: try again in a minute.", null, v -> {});
                    ((TextView) r.getChildAt(1)).setMaxLines(20);
                    list.addView(r);
                }
            });
        });
        if (asking) thread("story", () -> {
            String text = null;
            Exception failed = null;
            String language = Settings.language(lang); // ICU's data loads here, not on the UI thread
            try { // ~5-60 s the first time (a reasoning model, and the translation); 140 s at most on the worker
                text = new JSONObject(new String(read(Film.recapUrl(c, upto[0], upto[1], language), null,
                    150000), StandardCharsets.UTF_8)).getString("text");
            } catch (IOException | JSONException e) {
                Log.w(TAG, "story so far: no recap", e);
                failed = e;
            } finally {
                String shown = text != null ? text : Film.noRecap(failed);
                ui.post(() -> recapping.remove(key).setText(shown));
            }
        });
    }

    // The level shown; its pictures load as the layout pass after this calls updateWindow.
    void show(View top, String backdrop, List<ImageView> pics) {
        page.addView(top, -1, -1);
        pageTop = top;
        pageBackdropPath = backdrop;
        pageBackdrop.setImageDrawable(null);
        pictures = pics;
        shown++;
    }

    // The tabs on one glass pill, centered, the one shown lit: on Home, and on top of Search, Coming up and Settings
    // (tabs, not screens over Home). OK on another one switches to it.
    FrameLayout tabBar(String here) {
        LinearLayout tabs = new LinearLayout(this);
        int p4 = dp(4);
        tabs.setPadding(p4, p4, p4, p4);
        tabs.setBackground(ux.shape(pill, 0x14ffffff, 0x26ffffff));
        for (String name : kids ? List.of("Home", "Search") : List.of("Home", "Search", "Coming up", "Settings")) {
            TextView t = ux.tab(name, name.equals(here), v -> goTab(name, v));
            if (name.equals("Coming up")) t.setText(comingLabel(cub.comingOut()));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
            if (tabs.getChildCount() > 0) lp.setMarginStart(p4);
            tabs.addView(t, lp);
            if (here.equals("Home")) homeTabs.put(name, t);
            if (name.equals(here)) tabs.setTag(t); // focused when the page has nothing else to focus
        }
        // Left and Right stay in the bar (the tabs, then What's new at its right end), as a row's cards (line())
        FrameLayout bar = new FrameLayout(this) {
            @Override
            public View focusSearch(View focused, int direction) {
                View next = super.focusSearch(focused, direction);
                boolean sideways = direction == FOCUS_LEFT || direction == FOCUS_RIGHT;
                return sideways && (next == null || !Ui.inside(next, this)) ? focused : next;
            }
        };
        bar.addView(tabs, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER_HORIZONTAL));
        if (kids) {
            bar.addView(kidsScreen.pill(here), new FrameLayout.LayoutParams(-2, -2, Gravity.END | Gravity.CENTER_VERTICAL));
            return bar;
        }
        TextView bell = ux.tab("", false, null);
        bell.setOnClickListener(v -> bellSheet(bell));
        via.put(bell, "news"); // a film opened from What's new: its opener (FilmPage.openFilm)
        bell.setBackground(ux.glass(pill, 0x14ffffff, 0x26ffffff));
        bell(bell);
        bar.addView(bell, new FrameLayout.LayoutParams(-2, -2, Gravity.END | Gravity.CENTER_VERTICAL));
        return bar;
    }

    // What's new's pill: "New  3" with what came since you last looked,
    // "New" with nothing since; gone while there is nothing at all.
    void bell(TextView b) {
        if (b == null) return;
        long seen = settings().getLong("bell_seen", 0);
        long fresh = cub.news().stream().filter(n -> n.t() > seen).count();
        SpannableStringBuilder s = new SpannableStringBuilder("New");
        if (fresh > 0) {
            s.append("  ").append(String.valueOf(fresh));
            s.setSpan(new Ui.Tint(Home.GREEN, 0xff0a7d3e), 5, s.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        b.setText(s);
        b.setVisibility(cub.news().isEmpty() ? View.GONE : View.VISIBLE);
    }

    // What's new: episodes out in your audio languages and films the people you follow announced, newest first; the
    // ones since you last looked over a line, the others dimmed under it. Opening it is looking: the count goes. OK
    // opens the film or series (the list comes with /mine: nothing runs in the background).
    void bellSheet(TextView from) {
        long seen = settings().getLong("bell_seen", 0);
        long fresh = cub.news().stream().filter(n -> n.t() > seen).count();
        LinearLayout list = ux.sheet("What's new", fresh == 0 ? "Nothing since you last looked" : fresh + " since you last "
            + "looked", null);
        LocalDate today = LocalDate.now();
        ZoneId zone = ZoneId.systemDefault();
        boolean ruled = false;
        for (Cub.News n : cub.news()) {
            boolean old = n.t() <= seen;
            if (old && !ruled && fresh > 0) {
                list.addView(ux.divider());
                ruled = true;
            }
            SpannableStringBuilder end = new SpannableStringBuilder(Cub.ago(LocalDateTime.ofInstant(Instant.ofEpochMilli(n.t()),
                zone), today));
            end.setSpan(new Ui.Tint(0xff9a9a9a, 0xff4a4a4a), 0, end.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            LinearLayout r = ux.sheetRow(n.head(), n.line(), end, v -> {
                closeOverlay();
                if (page == null) filmPage.openFilm(n.card(), from, null);
                else filmPage.showFilm(n.card(), null, "news");
            });
            if (old) r.setAlpha(0.6f);
            list.addView(r);
        }
        settings().edit().putLong("bell_seen", System.currentTimeMillis()).apply();
        bell(from);
        if (from != bellTab) bell(bellTab);
    }

    static CharSequence comingLabel(long out) {
        SpannableStringBuilder coming = new SpannableStringBuilder("Coming up");
        if (out > 0) {
            coming.append("  ").append(String.valueOf(out));
            coming.setSpan(new Ui.Tint(Home.GREEN, 0xff0a7d3e), 11, coming.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        return coming;
    }

    // A tab: its page in place of the one shown (Back from it: Home, on that tab). Home's Home: down to the rows.
    void goTab(String name, View tab) {
        if (page == null && name.equals("Home")) {
            View down = tab.focusSearch(View.FOCUS_DOWN);
            if (down != null) down.requestFocus();
            return;
        }
        if (page != null) {
            boolean restored = from == null; // a page restored after process death: no Home under it yet
            closePage();
            setContentView(scroll);
            if (restored) loadHome();
        }
        TextView at = homeTabs.get(name);
        switch (name) {
            case "Search" -> openSearch(at);
            case "Coming up" -> openComing(at);
            case "Settings" -> settingsScreen.openSettings(at);
            default -> at.requestFocus();
        }
    }

    // A tab's page (Search draws its own): the tab bar, then what the tab shows, all scrolling. Nothing to focus in
    // it: the tab.
    LinearLayout tabPage(String here) {
        ScrollView sv = new ScrollView(this);
        sv.setSmoothScrollingEnabled(false);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(dp(60), dp(24), dp(60), dp(36)); // Home's bar's place
        FrameLayout bar = tabBar(here);
        bar.setPadding(0, 0, 0, dp(24));
        list.addView(bar);
        sv.addView(list);
        pushLevel(sv, "", List.of(), false);
        list.post(() -> {
            if (list.findFocus() == null) ((View) bar.getChildAt(0).getTag()).requestFocus();
        });
        return list;
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (Voice.isKey(keyCode)) { // held: Search listens until it is let go (onKeyUp)
            if (event.getRepeatCount() == 0 && kids) Toast.makeText(this, "No voice search in Kids mode", Toast.LENGTH_SHORT).show();
            else if (event.getRepeatCount() == 0) {
                voiceDown = true;
                homeLooksUp(); // an old answer asked again: a LAN server answers before the hearing ends
                SearchScreen s = voiceSearch.show(); // at once; it listens once the helper is connected, if still held
                if (s != null) mic.whenReady(this, () -> voiceSearch.listen(s, voiceDown));
            }
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_MENU) { // ≡ on the remote: the settings sheet, over whatever is shown
            // not held down, not over a sheet or the grade bar (Settings itself; the language picker's close
            // reloads the sources), not while a link comes (DDD would start over Settings and come back to it)
            if (event.getRepeatCount() == 0 && overlay == null && playback.busyIfAsking()) {
                return true;
            } else if (kids) {
                if (event.getRepeatCount() == 0 && overlay == null) kidsScreen.grownUp(); // never Settings or a sheet
            } else if (event.getRepeatCount() == 0 && overlay == null) {
                View on = page == null ? scroll.findFocus() : page.findFocus(); // ≡ on a Home poster: its own sheet
                    homeLooksUp(); // what the sheet offers (notes) and its Play read it: asked again if old
                if (page == null && on != null && on.getTag() instanceof Home.Card c) quick(c, on);
                else if (on != null && on.getTag() instanceof Cub.Played p) historyScreen.historySheet(p); // on a History row
                else settingsScreen.menu(); // the settings sheet, unless the tab is the screen
            }
            return true;
        }
        Runnable up = overlayBack;
        if (keyCode == KeyEvent.KEYCODE_BACK && closeOverlay()) {
            if (up != null) up.run();
            return true;
        }
        if (keyCode != KeyEvent.KEYCODE_BACK || page == null) return super.onKeyDown(keyCode, event);
        back();
        return true;
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (!Voice.isKey(keyCode)) return super.onKeyUp(keyCode, event);
        voiceDown = false;
        recording = false; // the recorder thread stops and hands over what was said
        return true;
    }

    // The page, its levels and its backdrop go with these; loaders still running see page != theirs and stop.
    void closePage() {
        page = null;
        restoring = false; // Back during a restore: its /card answer finds no page
        pageTop = null;
        pageBackdrop = null;
        levels.clear();
        if (preload != null) preload.cancel(true); // not started yet: no Torrentio and TorBox for nothing
        preload = null;
        pictures = List.of();
        shown++;
        pix.collectSoon(); // the page's bitmaps
    }

}
