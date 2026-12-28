package local.lampanative;

import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The worker's /home response as rows of cards. No android.* here, so it is tested on the Mac (HomeTest). */
final class Home {
    // The worker's address, "https://name.account.workers.dev": files/server, set once from a computer (Main.server)
    static volatile String worker = "";
    static final int GREEN = 0xff2ecc71, ORANGE = 0xfff39c12, RED = 0xffe74c3c;

    record Card(int id, String type, String name, String year, String poster, int score, String backdrop) {
        // The open film kept across process death (onSaveInstanceState).
        String[] save() {
            return new String[] {String.valueOf(id), type, name, year, poster, String.valueOf(score), backdrop};
        }

        static Card of(String[] a) {
            return a == null ? null
                : new Card(Integer.parseInt(a[0]), a[1], a[2], a[3], a[4], Integer.parseInt(a[5]), a[6]);
        }
    }

    record Row(String title, List<Card> cards) {}

    private Home() {}

    // Settings → Country: the countries Netflix has a Top 10 for, "ISO Name" by name (the worker's NETFLIX_COUNTRIES,
    // native.test.js checks they are the same)
    static final String COUNTRIES = "AR Argentina|AU Australia|AT Austria|BS Bahamas|BH Bahrain|BD Bangladesh|BE Belgium|BO Bolivia|"
        + "BR Brazil|BG Bulgaria|CA Canada|CL Chile|CO Colombia|CR Costa Rica|HR Croatia|CY Cyprus|"
        + "CZ Czech Republic|DK Denmark|DO Dominican Republic|EC Ecuador|EG Egypt|SV El Salvador|EE Estonia|"
        + "FI Finland|FR France|DE Germany|GR Greece|GP Guadeloupe|GT Guatemala|HN Honduras|HK Hong Kong|"
        + "HU Hungary|IS Iceland|IN India|ID Indonesia|IE Ireland|IL Israel|IT Italy|JM Jamaica|JP Japan|"
        + "JO Jordan|KE Kenya|KW Kuwait|LV Latvia|LB Lebanon|LT Lithuania|LU Luxembourg|MY Malaysia|"
        + "MV Maldives|MT Malta|MQ Martinique|MU Mauritius|MX Mexico|MA Morocco|NL Netherlands|"
        + "NC New Caledonia|NZ New Zealand|NI Nicaragua|NG Nigeria|NO Norway|OM Oman|PK Pakistan|PA Panama|"
        + "PY Paraguay|PE Peru|PH Philippines|PL Poland|PT Portugal|QA Qatar|RE Réunion|RO Romania|RU Russia|"
        + "SA Saudi Arabia|RS Serbia|SG Singapore|SK Slovakia|SI Slovenia|ZA South Africa|KR South Korea|"
        + "ES Spain|LK Sri Lanka|SE Sweden|CH Switzerland|TW Taiwan|TH Thailand|TT Trinidad and Tobago|"
        + "TR Turkey|UA Ukraine|AE United Arab Emirates|GB United Kingdom|US United States|UY Uruguay|"
        + "VE Venezuela|VN Vietnam";

    // [code, name] in the list's order, Off ("") first
    static final List<String[]> COUNTRY_LIST = countryList();

    private static List<String[]> countryList() {
        List<String[]> out = new ArrayList<>();
        out.add(new String[] {"", "Off"});
        for (String c : COUNTRIES.split("\\|")) out.add(c.split(" ", 2));
        return List.copyOf(out);
    }

    static String countryName(String code) {
        for (String[] c : COUNTRY_LIST) if (c[0].equals(code)) return c[1];
        return "Off"; // a code no longer listed: the worker sends no rows for it either
    }

    // For you's row title while a card is focused: why it is there (/mine's "because": "loved Up"); null: the title alone.
    static String forYouTitle(String why) {
        return why == null || why.isEmpty() ? "For you" : "For you · because you " + why;
    }

    // Home's line above your rows when TorBox's plan ends within a week (/mine's "torbox_days"); null: none (-1).
    static String torboxLine(int days) {
        return days < 0 ? null : days == 0 ? "Your TorBox plan has ended: renew it at torbox.app to play"
            : "Your TorBox plan ends in " + days + (days == 1 ? " day" : " days") + ": renew it at torbox.app";
    }

    // Home's address: the Netflix rows of the country, when one is set
    static String url(String worker, String country) {
        return worker + "/home" + (country.isEmpty() ? "" : "?country=" + country);
    }

    // The first setup's values (Main.configure): the worker's https address with no path, and a play token.
    static boolean valid(String name, String value) {
        return name.equals("server") ? value.matches("https://[A-Za-z0-9.-]+(:[0-9]{1,5})?")
            : value.matches("[A-Za-z0-9_-]{16,128}");
    }

    // {"rows": [[title, [[id, type, name, year, poster_path, score, backdrop_path], ...]], ...]}; 0 and "" = none
    static List<Row> parse(String json) throws JSONException {
        return rows(new JSONObject(json));
    }

    // An answer's "rows": Home's, an actor's (Person).
    static List<Row> rows(JSONObject o) throws JSONException {
        JSONArray rows = o.getJSONArray("rows");
        List<Row> out = new ArrayList<>(rows.length());
        for (int r = 0; r < rows.length(); r++) {
            JSONArray row = rows.getJSONArray(r), items = row.getJSONArray(1);
            List<Card> cards = new ArrayList<>(items.length());
            for (int i = 0; i < items.length(); i++) cards.add(card(items.getJSONArray(i)));
            out.add(new Row(row.getString(0), cards));
        }
        return out;
    }

    // [id, type, name, year, poster_path, score, backdrop_path]: also a film page's collection (Film.parts).
    static Card card(JSONArray m) throws JSONException {
        return new Card(m.getInt(0), m.getString(1), m.getString(2), m.getString(3), m.getString(4), m.optInt(5),
            m.optString(6));
    }

    // Which of your rows' cards (the tags of the cards, null where one has none) Home focuses when /mine is drawn
    // again: the film that had focus (was: its card; it may have moved), else the first when nothing had focus, or
    // the card Home focused at start (atStart), or anything else of yours did (was: a tile's tag, History); -1 none.
    static int focusIndex(List<Card> cards, Object was, boolean atStart) {
        if (was instanceof Card w) {
            for (int i = 0; i < cards.size(); i++) {
                Card c = cards.get(i);
                if (c != null && c.id() == w.id() && c.type().equals(w.type())) return i;
            }
        }
        return !cards.isEmpty() && (was != null || atStart) ? 0 : -1;
    }

    // Whether a /mine answer is kept on the stick for the next start: only one that differs from what was shown and
    // was drawn after (showMine drops one that isn't valid, which must not replace a good one on disk).
    static boolean keepMine(String shownBefore, String body, String shownAfter) {
        return !body.equals(shownBefore) && body.equals(shownAfter);
    }

    // Lampa's score colors: green from 70, orange from 50, red below.
    static int scoreColor(int score) {
        return score >= 70 ? GREEN : score >= 50 ? ORANGE : RED;
    }
}
