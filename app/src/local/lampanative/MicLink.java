package local.lampanative;

import java.util.function.BooleanSupplier;

/**
 * Mic's binding to the helper and a voice press, without Android (tested on the Mac: MicLinkTest): whether a press runs
 * now, waits for the connection, binds again after "missing" or "died", or is dropped by unbind. T: the helper's binder.
 * Every method on the UI thread.
 */
final class MicLink<T> {
    private boolean asked; // bind called since the last unbind
    private boolean bound; // bind said yes and the connection hasn't failed: a press waits for it
    private T rec; // the helper's, while connected
    private Runnable waiting; // a press while bound and not connected yet: run when it is, or fails
    private Runnable release; // unbinds what bind bound

    // A press's work, now or once the helper is connected: the first press binds (bind: Android's bindService, true if
    // it will connect; release: its unbindService, called by unbind() either way). Not installed or not connecting: now,
    // and open() says what there is.
    void press(BooleanSupplier bind, Runnable release, Runnable work) {
        if (asked && !bound) unbind(); // said no or died before: asked again (installed or updated meanwhile)
        if (!asked) {
            asked = true;
            this.release = release;
            bound = bind.getAsBoolean();
        }
        if (rec != null || !bound) work.run();
        else waiting = work;
    }

    void unbind() {
        if (asked) release.run();
        asked = false;
        bound = false;
        rec = null;
        waiting = null; // its screen is gone
        release = null;
    }

    // IDLE_MS after a press: a press still waiting (bound, never connected: Android delaying the helper's restart) runs
    // first, so open() says what's wrong instead of "Starting the microphone…" staying up; then unbind
    void idle() {
        if (waiting != null) failed();
        unbind();
    }

    void connected(T b) {
        if (!asked) return; // unbound meanwhile
        rec = b;
        ready();
    }

    // killed (the revoke): Android starts it again and connects; a press meanwhile waits
    void disconnected() {
        rec = null;
    }

    // reinstalled or gone (onBindingDied), or a binder that isn't ours (onNullBinding): no connection comes
    void failed() {
        rec = null;
        bound = false;
        ready(); // the waiting press runs: open() says MISSING
    }

    private void ready() {
        Runnable r = waiting;
        waiting = null;
        if (r != null) r.run();
    }

    T rec() {
        return rec;
    }

    boolean bound() {
        return bound;
    }
}
