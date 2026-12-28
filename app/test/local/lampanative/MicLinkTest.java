package local.lampanative;

import java.util.ArrayList;
import java.util.List;

class MicLinkTest {
    private final List<String> did = new ArrayList<>();
    private final MicLink<String> link = new MicLink<>();
    private boolean installed;

    private void press(String name) {
        link.press(() -> {
            did.add("bind");
            return installed;
        }, () -> did.add("unbind"), () -> did.add(name + (link.rec() != null ? " on " + link.rec() : link.bound() ? " waited" : " missing")));
    }

    // Settings → Update installed only the app: the press says missing; the helper put on, the next press binds again.
    void testMissingThenInstalled() {
        press("1");
        assert did.equals(List.of("bind", "1 missing")) : did;
        installed = true;
        press("2");
        assert did.equals(List.of("bind", "1 missing", "unbind", "bind")) : "bound again, the press waits: " + did;
        link.connected("rec");
        assert did.get(4).equals("2 on rec") : did;
        press("3");
        assert did.get(5).equals("3 on rec") && did.size() == 6 : "connected: at once, no second bind " + did;
    }

    // Reinstalled (onBindingDied) while a press waits: it runs, missing; the next press binds again and connects.
    void testDiedThenPressedAgain() {
        installed = true;
        press("1");
        link.failed();
        assert did.equals(List.of("bind", "1 missing")) : did;
        press("2");
        link.connected("new");
        assert did.equals(List.of("bind", "1 missing", "unbind", "bind", "2 on new")) : did;
    }

    // The revoke killed it: bound still, Android reconnects; a press meanwhile waits for that, no second bind.
    void testKilledThenReconnected() {
        installed = true;
        press("1");
        link.connected("a");
        link.disconnected();
        press("2");
        assert did.equals(List.of("bind", "1 on a")) : "waiting: " + did;
        link.connected("b");
        assert did.equals(List.of("bind", "1 on a", "2 on b")) : did;
    }

    // IDLE_MS on, a press still waiting (never connected: Android delaying the restart) runs, missing, then unbound.
    void testIdleRunsAWaitingPress() {
        installed = true;
        press("1");
        link.idle();
        assert did.equals(List.of("bind", "1 missing", "unbind")) : did;
    }

    // The screen stopped while a press waited: dropped, never run by a late connection.
    void testUnboundWhileAPressWaits() {
        installed = true;
        press("1");
        link.unbind();
        link.connected("late");
        assert did.equals(List.of("bind", "unbind")) : did;
        link.unbind();
        assert did.equals(List.of("bind", "unbind")) : "unbound once";
    }
}
