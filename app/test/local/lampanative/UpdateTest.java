package local.lampanative;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;

class UpdateTest {
    static final String SHA = "e7fc4de3376763de8e9063822001b93d4e608792a38da7af2d7e3b832fa319de";
    static final String URL = "https://github.com/fedossayenko/lampa-native/releases/download/v0.2.1/lampa-native-v0.2.1.apk";
    static final String BODY = "The first.\n\n## Upgrading\n- **Worker first:** run `./setup.sh` again.\n\n## New\n"
        + "- **Home:** Netflix's own Top 10.\n- **For you explains its picks:** focus a card.\n"
        + "- **Search themes** (\"Tonight\") with grades.\n- **Where to watch** on the film page. More text.\n"
        + "- **Play log and \"Your 2026\"**: what you played.\n\n## Fixed\n- A crash.\n";

    // GitHub's releases/latest, cut to what we read: the notes, and the APK among the assets (after its .sha256 file).
    static String api(String tag, String body, String name, String digest, String url) {
        String d = digest == null ? "null" : "\"" + digest + "\"";
        return "{\"tag_name\":\"" + tag + "\",\"draft\":false,\"body\":" + (body == null ? "null" : org.json.JSONObject.quote(body))
            + ",\"assets\":[{\"name\":\"" + name + ".sha256\",\"size\":90,\"digest\":\"sha256:" + "0".repeat(64)
            + "\",\"browser_download_url\":\"" + url + ".sha256\"},{\"name\":\"" + name + "\",\"size\":168475,\"digest\":" + d
            + ",\"browser_download_url\":\"" + url + "\"}]}";
    }

    void testParse() {
        Update.Release r = Update.parse(api("v0.2.1", BODY, "lampa-native-v0.2.1.apk", "sha256:" + SHA, URL));
        assert r != null && r.tag().equals("v0.2.1") && r.size() == 168475 && r.url().equals(URL) && r.sha256().equals(SHA) : r;
        assert r.setup() && r.notes().startsWith("Home, For you") : r;
        Update.Release back = Update.Release.of(r.json());
        assert r.equals(back) : "kept as read: " + back;
        assert r.json().length() < 500 : "kept small: the settings file stays in memory";
        assert Update.Release.of("") == null && Update.Release.of("{}") == null;
        String late = Update.notes(BODY) + "\n" + "x".repeat(20000) + "\nrun ./setup.sh";
        assert Update.parse(api("v0.2.1", late, "lampa-native-v0.2.1.apk", "sha256:" + SHA, URL)).setup() : "however far down";
    }

    // A release carries the microphone's helper too (release.yml), listed before the app's (GitHub sorts by name): an
    // app updating itself never takes the helper for itself, an older one's lampa-native-.*\.apk included.
    void testHelperIsNotTheUpdate() throws Exception {
        String yml = Files.readString(Path.of(".github/workflows/release.yml"));
        assert yml.contains("cp app/build/lampa-native-mic.apk \"lampa-mic-$GITHUB_REF_NAME.apk\"") : "the helper published";
        assert !"lampa-mic-v0.2.1.apk".matches("lampa-native-.*\\.apk") : "outside the pattern of the apps out there";
        String mic = URL.replace("lampa-native-v0.2.1", "lampa-mic-v0.2.1");
        String helper = "{\"name\":\"lampa-mic-v0.2.1.apk\",\"size\":9000,\"digest\":\"sha256:" + "1".repeat(64)
            + "\",\"browser_download_url\":\"" + mic + "\"}";
        Update.Release r = Update.parse(api("v0.2.1", BODY, "lampa-native-v0.2.1.apk", "sha256:" + SHA, URL)
            .replace("\"assets\":[", "\"assets\":[" + helper + ","));
        assert r != null && r.url().equals(URL) && r.sha256().equals(SHA) : r;
        assert Update.parse(api("v0.2.1", BODY, "lampa-mic-v0.2.1.apk", "sha256:" + SHA, mic)) == null : "the helper alone";
    }

    void testApi() {
        assert Update.api("me/lampa-native").equals("https://api.github.com/repos/me/lampa-native/releases/latest");
    }

    // Anything unusable is no release at all: the row stays away and Settings says About.
    void testParseRefuses() {
        String ok = "lampa-native-v0.2.1.apk";
        assert Update.parse("") == null && Update.parse("{}") == null && Update.parse("[1]") == null;
        assert Update.parse(api("v0.2.1", BODY, ok, null, URL)) == null : "no digest, nothing to check it against";
        assert Update.parse(api("v0.2.1", BODY, ok, "sha1:abc", URL)) == null;
        assert Update.parse(api("v0.2.1", BODY, "notes.txt", "sha256:" + SHA, URL)) == null : "no APK";
        assert Update.parse(api("nightly", BODY, ok, "sha256:" + SHA, URL)) == null : "not a version";
        assert Update.parse(api("v0.2.1", BODY, ok, "sha256:" + SHA, "http://github.com/a.apk")) == null : "https only";
        assert Update.parse(api("v0.2.1", BODY, ok, "sha256:" + SHA, "https://evil.example/a.apk")) == null : "GitHub only";
        String big = api("v0.2.1", BODY, ok, "sha256:" + SHA, URL);
        assert Update.parse(big.replace("168475", "0")) == null && Update.parse(big.replace("168475", "" + Update.MAX_BYTES)) != null;
        assert Update.parse(big.replace("168475", "" + (Update.MAX_BYTES + 1))) == null : "too big";
        assert Update.parse(api("v0.2.1", null, ok, "sha256:" + SHA, URL)) != null : "no notes is fine";
        assert Update.parse(api("v0.2.1", null, ok, "sha256:" + SHA, URL)).notes().isEmpty();
    }

    void testGithubHosts() {
        assert Update.github("https://github.com/x/y.apk");
        assert Update.github("https://release-assets.githubusercontent.com/a?b=c");
        assert Update.github("https://objects.githubusercontent.com/a");
        assert !Update.github("http://github.com/x") && !Update.github("https://evilgithub.com/x");
        assert !Update.github("https://github.com.evil.example/x") && !Update.github("https://evil.example/github.com");
        assert !Update.github("https://user@evil.example:443@github.com/") : "a userinfo trick";
        assert !Update.github("https://api.github.com.evil.example/") && !Update.github("https://githubusercontent.com.evil/x");
        assert !Update.github("https://evil.example\\@github.com/") && !Update.github("//github.com/x");
        assert !Update.github("not a url") && !Update.github("");
    }

    // A tag, or git describe after one ("v0.2.0-5-gabc1234"): a build past a tag is not older than it.
    void testVersions() {
        assert Update.newer("v0.2.1", "v0.2.0") && Update.newer("v0.10.0", "v0.9.9") && Update.newer("v1.0", "v0.9.9");
        assert !Update.newer("v0.2.0", "v0.2.0") && !Update.newer("v0.2.0", "v0.2.1");
        assert !Update.newer("v0.2.0", "v0.2.0-5-gabc1234") : "five commits past 0.2.0 is not older than 0.2.0";
        assert Update.newer("v0.2.1", "v0.2.0-5-gabc1234");
        assert !Update.newer("v0.2.1", "dev") && !Update.newer("v0.2.1", "c1e6410") && !Update.newer("v0.2.1", "1234567")
            : "not a tag: nothing to compare";
        assert Update.newer("v0.2.0.1", "v0.2.0") && !Update.newer("v0.2", "v0.2.0") : "a missing part is 0";
        assert !Update.newer("v99999999999.0", "v0.2.0") : "a part too big for an int";
        assert Update.shown("v0.2.0").equals("0.2.0") && Update.shown("dev").equals("dev");
    }

    void testNotes() {
        assert Update.notes(BODY).equals("Home, For you explains its picks, Search themes, Where to watch and more") : Update.notes(BODY);
        assert Update.notes("## New\n- One\n- Two\n").equals("One, Two");
        assert Update.notes("## New\n* **A**: x\n* `b` [link](http://x) y\n").equals("A, b link y");
        assert Update.notes("## Fixed\n- A crash\n").isEmpty() && Update.notes("").isEmpty();
        assert Update.notes("## New\n\n## Fixed\n- A\n").isEmpty();
        assert Update.notes("## What's Changed\n* x by a\n\n## New Contributors\n* b made it\n").isEmpty() : "GitHub's own notes";
        assert Update.notes("## New\r\n- A: x\r\n  - under it\r\n- B\r\n").equals("A, B") : "a bullet under a bullet isn't one";
        String cut = Update.notes("## New\n- " + "word ".repeat(40) + "\n- B\n");
        assert cut.startsWith("word word") && cut.contains("word… and more") && cut.length() <= 90 : cut;
        assert Update.notes("## New\n- " + "x".repeat(200) + "\n").length() == 80;
    }

    void testTexts() {
        Update.Release r = Update.parse(api("v0.2.1", BODY, "lampa-native-v0.2.1.apk", "sha256:" + SHA, URL));
        assert Update.out(r).equals("0.2.1 is out");
        assert Update.headline(r, "v0.2.0").equals("0.2.1 is out. You have 0.2.0.");
        String[] d = Update.detail(r);
        assert d.length == 2 && d[0].equals("New: Home, For you explains its picks, Search themes, Where to watch and more.") : d[0];
        assert d[1].equals("165 KB from GitHub. OK downloads it and Fire TV asks to install. Your settings and history stay.") : d[1];
        Update.Release bare = Update.parse(api("v0.2.1", null, "lampa-native-v0.2.1.apk", "sha256:" + SHA, URL));
        assert Update.detail(bare).length == 1 && Update.detail(bare)[0].equals(d[1]);
        assert Update.size(5_700_000).equals("5.4 MB") : Update.size(5_700_000);
        assert Update.warn(r, false).startsWith("Your worker first") && Update.warn(r, false).contains("./setup.sh");
        assert Update.warn(bare, true).equals("The first time, Fire TV asks to let Lampa Native install apps.");
        assert Update.warn(r, true).split("\n").length == 2 && Update.warn(bare, false).isEmpty();
    }

    // PackageInstaller's STATUS_FAILURE (1), BLOCKED 2, ABORTED 3, INVALID 4, CONFLICT 5, STORAGE 6, INCOMPATIBLE 7.
    void testFailed() {
        assert Update.failed(3, "INSTALL_FAILED_ABORTED: User rejected permissions") == null : "refused: nothing to say";
        assert Update.failed(3, null) == null;
        assert Update.failed(3, "INSTALL_FAILED_VERIFICATION_FAILURE").contains("VERIFICATION");
        assert Update.failed(5, "INSTALL_FAILED_UPDATE_INCOMPATIBLE").equals(Update.HAND) : "another signature";
        assert Update.failed(6, "x").contains("space");
        assert Update.failed(7, "INSTALL_FAILED_OLDER_SDK").endsWith("INSTALL_FAILED_OLDER_SDK") : "not a signature problem";
        assert Update.failed(1, null).equals("Couldn't install the update.");
    }

    // Before the install: the package, the signature (a hand-built one can't be updated in place) and a higher code.
    void testRefusal() {
        Set<String> mine = Set.of("aa"), other = Set.of("bb");
        String p = "local.lampanative";
        assert Update.refusal(p, 200, mine, p, 100, mine) == null;
        assert Update.refusal("evil.app", 200, mine, p, 100, mine) != null;
        assert Update.refusal(p, 200, other, p, 100, mine).equals(Update.HAND);
        assert Update.refusal(p, 200, Set.of(), p, 100, mine) != null : "no signature read";
        assert Update.refusal(p, 100, mine, p, 100, mine) != null && Update.refusal(p, 99, mine, p, 100, mine) != null;
        assert Update.refusal(p, 200, Set.of("aa", "bb"), p, 100, mine) != null : "more signers than ours";
    }

    void testWhenToAsk() {
        long h = 3_600_000L;
        assert Update.due(1000, 0) : "never asked";
        assert !Update.due(2 * h, h) && Update.due(h + Update.EVERY_MS, h);
        assert Update.due(h, 2 * h) : "the clock went back";
    }

    void testHex() {
        assert Update.hex(new byte[] {0, 15, (byte) 255, 16}).equals("000fff10");
    }
}
