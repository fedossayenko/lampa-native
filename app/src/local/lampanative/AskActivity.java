package local.lampanative;

import static local.lampanative.Net.*;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Ask about this moment: a panel over our DDD fork's paused player (its ask_intent extra: Playback.startPlayer). DDD stays
 * paused under it (translucent, in the same task: it gets onPause, not the onStop that stops it); Back closes it. A
 * question, held and spoken or one of the keys, goes to the home server (ask.py), whose Claude answers. Nothing of it
 * stays: not on the screen behind the player, nor in a process it alone started.
 */
public class AskActivity extends Activity {
    static int open; // how many are (an old one goes after the next came): Main.endBehindPlayer waits (UI thread)

    private static final Handler UI = new Handler(Looper.getMainLooper());

    private float dp;
    private Typeface medium;
    private String film, homeServer;
    private Timeline.Playing playing;
    private Ask.Moment moment;
    private TextView hint, foot;
    private LinearLayout said, keys;
    private ScrollView scroll;
    private int asks; // this question's number: an older one's answer is dropped
    private int heard; // this recording's: a newer one, or a question asked meanwhile, drops it
    private AtomicBoolean held = new AtomicBoolean(); // this recording's: the voice button still held (one each, so a
                                                      // press right after a let-go never steers the one ending)
    private boolean taken; // this press of it has recorded already (it repeats while held)
    private final Mic mic = new Mic(); // bound at a voice press until Mic.IDLE_MS after it, or onStop

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        open++;
        Main.server(this);
        homeServer = Main.homeServer(this);
        dp = getResources().getDisplayMetrics().density;
        medium = Typeface.create("sans-serif-medium", Typeface.NORMAL);
        Intent i = getIntent();
        film = i.getStringExtra("film"); // ours: an extra of the PendingIntent's own wins over DDD's
        SharedPreferences now = getSharedPreferences("playing", MODE_PRIVATE);
        playing = Timeline.Playing.fromJson(now.getString("now", ""));
        moment = new Ask.Moment(i.getDataString(), i.getLongExtra("position", 0), i.getLongExtra("duration", 0),
            i.getStringExtra("audio_language"), i.getStringExtra("subtitle_language"));
        // Nothing playing (a PendingIntent kept from an earlier film), or another film's
        if (film == null || playing == null || homeServer.isEmpty() || !playing.reports(moment.address(), now.getString("url", ""))) {
            finish();
            return;
        }
        draw();
    }

    // Away (Home, the screen off): gone, so coming back finds the player
    @Override
    protected void onStop() {
        held.set(false);
        mic.unbind();
        heard++; // what was being said isn't sent
        if (!isChangingConfigurations()) finish();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        held.set(false);
        asks++; // late answers are dropped
        heard++;
        open--;
        UI.postDelayed(AskActivity::endAlone, 1000);
        super.onDestroy();
    }

    // Main had ended its process behind the player (endBehindPlayer), or Android did: this one was started for the panel
    // alone and ends with it. Back from DDD restores Main as before.
    private static void endAlone() {
        if (open > 0 || Main.alive > 0) return;
        if (Timeline.waitsForReport(Main.Progress.SENDING.get(), Looper.myQueue().isIdle())) {
            UI.postDelayed(AskActivity::endAlone, 1000);
        } else Process.killProcess(Process.myPid());
    }

    private int dp(float v) {
        return (int) (v * dp);
    }

    private TextView text(String s, int sp, int color, int top) {
        TextView t = Ui.text(this, s, sp, color);
        t.setPadding(dp(12), dp(top), dp(12), 0);
        return t;
    }

    // The panel: as a side sheet, in a window no bigger (the film under the rest of the screen)
    private void draw() {
        LinearLayout panel = Ui.trapped(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(12), dp(24), dp(12), dp(12));
        panel.setBackground(Ui.shape(dp, 24 * dp, 0xff2a2d30, 0x26ffffff));
        TextView title = text("Ask about this moment", 24, Color.WHITE, 0);
        title.setTypeface(medium);
        panel.addView(title);
        hint = text("Hold the mic button and ask", 15, 0xff9a9a9a, 2);
        hint.setPadding(dp(12), dp(2), dp(12), dp(14));
        panel.addView(hint);
        said = new LinearLayout(this);
        said.setOrientation(LinearLayout.VERTICAL);
        scroll = new ScrollView(this) {
            @Override
            protected void onMeasure(int w, int h) { // a long answer scrolls, the keys under it stay on the panel
                super.onMeasure(w, View.MeasureSpec.makeMeasureSpec(dp(236), View.MeasureSpec.AT_MOST));
            }
        };
        scroll.setSmoothScrollingEnabled(false);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setFocusable(false);
        scroll.addView(said);
        panel.addView(scroll, -1, -2);
        keys = new LinearLayout(this);
        keys.setOrientation(LinearLayout.VERTICAL);
        keys.setPadding(0, dp(12), 0, 0);
        panel.addView(keys, -1, -2);
        panel.addView(new View(this), new LinearLayout.LayoutParams(-1, 0, 1));
        View rule = new View(this);
        rule.setBackgroundColor(0x1affffff);
        panel.addView(rule, -1, Math.max(1, (int) dp));
        foot = text("Claude on your Mac answers, with nothing after " + Ask.clock(Math.max(0, moment.position())) + ".", 15, 0xffdddddd, 12);
        foot.setPadding(dp(12), dp(12), dp(12), dp(4));
        panel.addView(foot);
        FrameLayout root = new FrameLayout(this);
        root.setPadding(dp(16), dp(16), dp(16), dp(16));
        root.addView(panel, -1, -1);
        setContentView(root);
        getWindow().setGravity(Gravity.END);
        getWindow().setLayout(dp(392 + 32), -1);
        showKeys(null);
    }

    private void showKeys(String asked) {
        keys.removeAllViews();
        for (String q : Ask.next(asked)) {
            keys.addView(Ui.sheetRow(this, dp, q, null, null, v -> ask(q, language())));
        }
        keys.getChildAt(0).requestFocus();
    }

    // The language the app's film talk is in (as Story so far's): a ready-made question says nothing of the viewer's
    private String language() {
        String lang = Sources.storyLang(getSharedPreferences("settings", MODE_PRIVATE).getString("langs", ""));
        return lang == null ? "English" : Settings.language(lang);
    }

    private void show(String question, String answer) {
        said.removeAllViews();
        said.addView(text("You asked", 15, 0xff9a9a9a, 0));
        TextView q = text(question, 22, Color.WHITE, 2);
        q.setTypeface(medium);
        said.addView(q);
        said.addView(text("Claude", 15, 0xff9a9a9a, 14));
        said.addView(text(answer, 18, Color.WHITE, 2));
        scroll.scrollTo(0, 0);
        // one longer than its place: Up from the keys, then Up and Down scroll it
        scroll.post(() -> scroll.setFocusable(said.getHeight() > scroll.getHeight()));
    }

    private void hear() {
        if (held.get()) return;
        ParcelFileDescriptor r = mic.open();
        if (r == null) {
            hint.setText(mic.message(this));
            return;
        }
        int at = ++heard;
        AtomicBoolean on = held = new AtomicBoolean(true);
        hint.setText(Voice.meter(0));
        mic.record(r, on::get, level -> UI.post(() -> {
            if (at == heard && on.get()) hint.setText(Voice.meter(level));
        }), pcm -> {
            on.set(false);
            UI.post(() -> heard(at, pcm));
        });
    }

    private void heard(int at, byte[] pcm) {
        if (at != heard) return;
        if (pcm.length < Voice.MIN_BYTES) {
            hint.setText("Hold the button while you speak");
            return;
        }
        hint.setText("Hearing…");
        Main.thread("ask hear", () -> {
            String text = null;
            try {
                Net.Answer a = send(Net.open(Home.worker + "/voice/hear", 30000), Voice.wav(pcm, pcm.length), "audio/wav");
                if (a.code() != 200) throw new IOException("voice/hear: " + a.code());
                text = Voice.heard(a.body());
            } catch (Exception e) {
                Log.w(Main.TAG, "ask: hear", e);
            }
            String t = text;
            UI.post(() -> {
                if (at != heard) return;
                if (t == null || t.isEmpty()) hint.setText(t == null ? "Couldn't hear it: try again" : "Nothing heard: hold the button while you speak");
                else ask(t, "");
            });
        });
    }

    private void ask(String question, String language) {
        int ask = ++asks;
        heard++;
        hint.setText("Hold the mic button and ask");
        foot.setText("Claude on your Mac is looking at this moment.");
        show(question, "Thinking…");
        showKeys(question);
        Main.thread("ask", () -> {
            Ask.Answer got = null;
            String failed = "Claude isn't answering (the home server).";
            try {
                byte[] body = Ask.body(film, playing, moment, question, language).getBytes(StandardCharsets.UTF_8);
                HttpURLConnection h = Net.open("http://" + homeServer + "/ask", 60000); // ~8 s; ask.py gives up at ~50
                h.setConnectTimeout(5000); // the home network: no answer in 5 s = not there
                String token = Net.token;
                if (token == null) throw new IOException("no play token");
                String[] auth = Voice.homeAuth(token, body, System.currentTimeMillis());
                h.setRequestProperty("X-Home-Time", auth[0]);
                h.setRequestProperty("X-Home-Sig", auth[1]);
                Net.Answer a = send(h, body, "application/json");
                if (a.code() == 200) got = Ask.answer(a.body());
                else Log.w(Main.TAG, "ask: the home server answered " + a.code());
                if (a.code() == 429) failed = "Claude is busy with another question: try again in a moment.";
            } catch (Exception e) {
                Log.w(Main.TAG, "ask", e);
            }
            Ask.Answer a = got;
            String said = failed;
            UI.post(() -> {
                if (ask != asks) return;
                show(question, a == null ? said : a.text());
                foot.setText(a == null ? "Nothing was answered." : a.foot());
            });
        });
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (!Voice.isKey(keyCode)) return super.onKeyDown(keyCode, event);
        // a repeat too: the button that opened the panel may still be held
        if (!taken) {
            taken = true;
            hint.setText("Starting the microphone…");
            mic.whenReady(this, () -> { // the helper connecting: heard once it is, if still held
                if (taken) hear();
                else hint.setText("Hold the button while you speak");
            });
        }
        return true;
    }

    @Override
    public boolean onKeyUp(int keyCode, KeyEvent event) {
        if (!Voice.isKey(keyCode)) return super.onKeyUp(keyCode, event);
        taken = false;
        held.set(false); // the recorder thread stops and hands over what was said
        return true;
    }
}
