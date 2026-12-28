package local.lampanative.mic;

import android.Manifest;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Binder;
import android.os.IBinder;
import android.os.Parcel;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.os.RemoteException;
import android.system.ErrnoException;
import android.system.Os;
import android.system.StructPollfd;
import android.util.Log;
import java.io.IOException;
import java.io.OutputStream;

/**
 * The microphone for Lampa Native, which binds this while a screen of its own is on and, for each press of the voice
 * button, hands over a pipe: what is said goes into it as 16 kHz mono 16-bit PCM until Lampa Native closes its end.
 * The answer (Lampa Native's Mic.java has the same): 0 recording, 1 RECORD_AUDIO not granted, 2 no microphone.
 */
public final class Rec extends Service {
    private static final String TAG = "LampaNativeMic";
    private static final int RATE = 16000, MAX_MS = 16000; // Lampa Native's Voice.RATE; its Voice.MAX_MS and a second
    private int recording; // threads still holding their AudioRecord
    private boolean destroyed;

    // Unbound (Lampa Native's screen stopped): the process ends once no thread holds the microphone, instead of
    // Android keeping it cached, a second ART process in RAM while DDD plays (design rules 4 and 7).
    @Override
    public synchronized void onDestroy() {
        super.onDestroy();
        destroyed = true;
        if (recording == 0) Process.killProcess(Process.myPid());
    }

    private synchronized void released() {
        if (--recording == 0 && destroyed) Process.killProcess(Process.myPid());
    }

    @Override
    public IBinder onBind(Intent intent) {
        return new Binder() {
            @Override
            protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
                if (code != 1) return super.onTransact(code, data, reply, flags);
                reply.writeInt(record(data.readFileDescriptor()));
                return true;
            }
        };
    }

    private int record(ParcelFileDescriptor out) {
        int no = checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED ? 1 : 0;
        AudioRecord r = null;
        if (no == 0) {
            int min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            r = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT, Math.max(min, RATE * 2));
            if (r.getState() != AudioRecord.STATE_INITIALIZED) no = 2; // another app has it, or none
        }
        if (no != 0) {
            if (r != null) r.release();
            try {
                out.close();
            } catch (IOException ignored) { // nothing to keep
            }
            return no;
        }
        AudioRecord rec = r;
        synchronized (this) {
            recording++;
        }
        new Thread(() -> {
            byte[] b = new byte[3200]; // 0.1 s at most a read
            long end = System.nanoTime() + MAX_MS * 1_000_000L;
            StructPollfd closed = new StructPollfd();
            closed.fd = out.getFileDescriptor(); // no events asked: POLLERR alone, once Lampa Native closes its end
            try (OutputStream o = new ParcelFileDescriptor.AutoCloseOutputStream(out)) {
                rec.startRecording();
                // not waiting for a full piece: the remote stops streaming as the button is let go, and a read
                // waiting for one would never return
                while (System.nanoTime() < end) {
                    int n = rec.read(b, 0, b.length, AudioRecord.READ_NON_BLOCKING);
                    if (n < 0) break;
                    if (n > 0) o.write(b, 0, n); // its end closed: EPIPE
                    else if (Os.poll(new StructPollfd[] {closed}, 20) > 0) break; // the 20 ms wait too
                }
            } catch (IOException | ErrnoException | RuntimeException e) { // EPIPE: let go, the usual end
                if (!String.valueOf(e.getMessage()).contains("EPIPE")) Log.w(TAG, "recording", e);
            } finally {
                rec.release(); // stops it too: the microphone free for the next press
                released();
            }
        }, "rec").start();
        return 0;
    }
}
