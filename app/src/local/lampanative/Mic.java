package local.lampanative;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.IntConsumer;

/**
 * The remote's microphone while its button is held: what is said, recorded by Lampa Native Mic (local.lampanative.mic,
 * app/mic/), read on a thread of its own (Voice's WAV). Not recorded here: Fire OS (AudioRecordPermissionEnforcer,
 * fosservices.jar) revokes RECORD_AUDIO from every sideloaded app at each daily config sync, and Android kills the
 * process it revokes from (exit-info: PERMISSION CHANGE, sometimes on screen). This app doesn't ask for it, so the
 * revoke kills only the helper. Bound at a voice press until IDLE_MS after it or its hearing, or the screen stops (Main, AskActivity: onStop); Android starts it again after a kill. Not installed (Settings →
 * Update takes only lampa-native-*.apk): the press says which file to put on (MISSING). The bind and press logic:
 * MicLink (tested); here only Android's calls.
 */
final class Mic implements ServiceConnection {
    static final String APP = "local.lampanative.mic";
    // The helper's answers to a press (its Rec.java says the same)
    static final int ON = 0, NOT_ALLOWED = 1, NONE = 2;
    static final int MISSING = 3; // not the helper's answer: it isn't installed (bindService said no), or went away
    // Unbound this long after a press or the end of its hearing (more than Voice.MAX_MS: never under a recording): the
    // helper's process (Rec.onDestroy: it ends once unbound and not recording) is a second ART process in RAM while Home
    // is browsed; kept a minute, a press again soon (a retry, the
    // next question) finds it warm. The cost of letting it go: the next press's cold start (the process, then the
    // connection) before the microphone opens. ponytail: neither measured yet (dumpsys meminfo local.lampanative.mic
    // after a press; logcat from the press to "voice: listening") for docs/measurements.md.
    static final long IDLE_MS = 60_000;
    private final MicLink<IBinder> link = new MicLink<>(); // UI thread, as every method here but record
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable idle = link::idle;
    int why; // open()'s null: NOT_ALLOWED (its RECORD_AUDIO revoked, not granted yet), MISSING, or NONE (no microphone)

    void unbind() { // the screen stops
        ui.removeCallbacks(idle);
        link.unbind();
    }

    // A press's work, now or once the helper is connected: the first press binds it (Android connects a moment
    // later, the process starting if it isn't running). Not installed or connected: now, and open() says what there
    // is. Let go IDLE_MS on (idleSoon) whatever the press did (recorded, found no helper, was let go before the
    // connection): a recording (MAX_MS at most) sets it again as it ends. UI thread.
    void whenReady(Context c, Runnable press) {
        link.press(() -> c.bindService(new Intent().setClassName(APP, APP + ".Rec"), this,
                Context.BIND_AUTO_CREATE | Context.BIND_INCLUDE_CAPABILITIES), // ours on screen: it may use the microphone
            () -> c.unbindService(this), press);
        idleSoon();
    }

    // The helper let go IDLE_MS on, unless a press comes first. Any thread.
    private void idleSoon() {
        ui.removeCallbacks(idle);
        ui.postDelayed(idle, IDLE_MS);
    }

    // What a press says when open() gave none (why): the helper may not use the microphone, isn't there, or there is none.
    String message(Context c) {
        return why == NOT_ALLOWED ? "Lampa Native Mic may not use the microphone. Allow it in Fire TV's Settings → Applications"
            + " → Manage Installed Applications → Lampa Native Mic." : why == MISSING ? Voice.micMissing(Main.version(c)) : "No microphone";
    }

    @Override
    public void onServiceConnected(ComponentName name, IBinder b) {
        link.connected(b);
    }

    @Override
    public void onServiceDisconnected(ComponentName name) {
        link.disconnected();
    }

    @Override
    public void onBindingDied(ComponentName name) { // the helper reinstalled or gone: no connection comes
        link.failed();
    }

    @Override
    public void onNullBinding(ComponentName name) { // a helper that gives no binder (not ours): never connects
        link.failed();
    }

    // What is said, as 16 kHz mono 16-bit PCM until this end is closed (record() does); null: why says
    ParcelFileDescriptor open() {
        why = link.bound() ? NONE : MISSING;
        IBinder b = link.rec();
        if (b == null) return null;
        Parcel data = Parcel.obtain(), reply = Parcel.obtain();
        ParcelFileDescriptor[] pipe = null;
        try {
            pipe = ParcelFileDescriptor.createPipe();
            data.writeFileDescriptor(pipe[1].getFileDescriptor());
            b.transact(1, data, reply, 0);
            why = reply.readInt();
        } catch (IOException | android.os.RemoteException e) { // RemoteException: gone meanwhile
            Log.w(Main.TAG, "voice: Lampa Native Mic", e);
        } finally {
            data.recycle();
            reply.recycle();
            if (pipe != null) close(pipe[1]); // the helper has its own copy
        }
        if (why == ON) return pipe[0];
        if (pipe != null) close(pipe[0]);
        return null;
    }

    private static void close(ParcelFileDescriptor p) {
        try {
            p.close();
        } catch (IOException ignored) { // nothing to keep
        }
    }

    // Until held says no, Voice.MAX_MS at most; level: each new one (Voice.level); said gets it all, after the microphone
    // is let go (pcm closed: the helper stops), and the helper itself IDLE_MS later. Both on the reader's thread.
    void record(ParcelFileDescriptor pcm, BooleanSupplier held, IntConsumer level, Consumer<byte[]> said) {
        new Thread(() -> {
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            byte[] b = new byte[3200]; // 0.1 s at most a read
            long end = System.nanoTime() + Voice.MAX_MS * 1_000_000L;
            int shownLevel = -1;
            try (InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pcm)) {
                // not waiting for a piece: the remote stops streaming as the button is let go, and a read waiting for
                // one would never return (seen: stuck until the next press, which it then took too)
                while (held.getAsBoolean() && System.nanoTime() < end) {
                    // nothing more from a helper killed meanwhile (the revoke): the let-go ends it with what came
                    int n = in.available() > 0 ? in.read(b) : 0;
                    if (n <= 0) {
                        SystemClock.sleep(20);
                        continue;
                    }
                    all.write(b, 0, n);
                    int now = Voice.level(b, n);
                    if (now != shownLevel) {
                        shownLevel = now;
                        level.accept(now);
                    }
                }
            } catch (IOException | RuntimeException e) {
                Log.w(Main.TAG, "voice: recording", e);
            } finally {
                idleSoon();
                said.accept(all.toByteArray());
            }
        }, "voice").start();
    }
}
