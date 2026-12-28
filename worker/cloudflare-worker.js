/**
 * Lampa Native's worker (Cloudflare Workers, free plan): one small JSON answer per screen from TMDB, MDBList,
 * CUB and TorBox, the keys kept here as secrets (README: Worker). Also the Lampa plugin's pass-through (?url=).
 * Deploy: ./setup.sh (again after a .sql change: it adds new tables and columns), else npx wrangler@4 deploy.
 * Tests: node --test 'native.test.js'.
 */
import VOICE from './voice-prompt.json' with { type: 'json' };

const TORBOX_HOST = 'api.torbox.app';
const METHODS = ['GET', 'POST', 'HEAD'];

// Every call out gives up after a time (Cloudflare's own wall limit is far longer): a hanging TMDB, CUB mirror or
// TorBox then fails like a refused one, which each caller already handles, instead of holding the screen.
const within = (ms = 8000) => ({ signal: AbortSignal.timeout(ms) });

// CORS goes on every answer, a 4xx or 5xx as much as a 200, so the Lampa plugin can read what went wrong; a
// preflight is answered with the headers it asked to send.
function corsHeaders(request) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': `${METHODS.join(', ')}, OPTIONS`,
    'Access-Control-Max-Age': '7200' }; // Chrome keeps a preflight 2 hours at most
  const asked = request.headers.get('Access-Control-Request-Headers');
  if (asked) cors['Access-Control-Allow-Headers'] = asked;
  return cors;
}

const corsError = (request, message, status) => new Response(message, { status, headers: corsHeaders(request) });

// The Lampa TorBox plugin's ?url=<address> (PASS_THROUGH=1): https only, to TorBox's API and the Jacred parsers
// jr.maxvol.pro (the plugin's) and jacred.xyz. Its X-Api-Key goes to TorBox alone, as the Bearer token; besides that only three plain
// headers go along (no cookies, nothing else of the browser's).
const PASS_TO = new Map([[TORBOX_HOST, true], ['jr.maxvol.pro', false], ['jacred.xyz', false]]); // host → gets the key
const PASS_KEEP = ['accept', 'content-type', 'range'];

// The torrent id a passed-through TorBox requestdl asks a link for (the Lampa plugin starting a play), else null.
function pluginPlay(request) {
  try {
    const to = new URL(new URL(request.url).searchParams.get('url'));
    const id = Number(to.searchParams.get('torrent_id'));
    return to.hostname === TORBOX_HOST && to.pathname.endsWith('/requestdl') && Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

async function passThrough(request) {
  let to = null;
  try {
    to = new URL(new URL(request.url).searchParams.get('url'));
  } catch { /* none, or not an address */ }
  if (to?.protocol !== 'https:' || !PASS_TO.has(to.hostname)) {
    return corsError(request, '?url= takes an https address of TorBox\'s API or a Jacred parser.', 400);
  }
  const headers = new Headers();
  for (const name of PASS_KEEP) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  if (PASS_TO.get(to.hostname) && request.headers.has('X-Api-Key')) {
    headers.set('Authorization', `Bearer ${request.headers.get('X-Api-Key')}`);
  }
  const body = ['GET', 'HEAD'].includes(request.method) ? null : request.body;
  const answer = await fetch(to.href, { method: request.method, headers, body }).catch((e) => e);
  if (answer instanceof Error) return corsError(request, `${to.hostname} didn't answer: ${answer.message}`, 502);
  const out = new Response(answer.body, answer); // its status and headers, plus CORS
  for (const [name, value] of Object.entries(corsHeaders(request))) out.headers.set(name, value);
  return out;
}

// The streams addon (a Stremio addon's address, Torrentio's or any: secret STREAM_ADDON, README) for one title. The TV
// gets the address too (/addon, when the addon refuses the worker): it must carry no key.
const addonStreams = (env, kind, id) => `${String(env.STREAM_ADDON).replace(/\/+$/, '')}/stream/${kind}/${id}.json`;

// The Lampa plugin's film scores from MDBList, the key stays here (secret MDBLIST_API_KEY).
// GET /mdblist/movie/<tmdb id> or /mdblist/show/<tmdb id> -> { "tomatoes": 96, "metacritic": 78, ... }
// POST /mdblist/movie or /mdblist/show with {"ids": [<tmdb id>, ...]} (up to 200) -> { "<id>": { ratings }, ... }
// X-RateLimit-Remaining is passed on so the plugin can stop poster lookups before the daily limit.
// Letterboxd `value` is 0-5 in a single answer but 0-10 in a batch answer; its `score` (0-100) is the same in both.
function ratingsOf(media) {
  const ratings = {};
  for (const r of media.ratings || []) {
    if (r.value != null) ratings[r.source] = r.source === 'letterboxd' && r.score != null ? r.score / 20 : r.value;
  }
  return ratings;
}

// The plugin can't hold our token, so these two are open and spend the key that /card's scores use (MDBList's 1,000
// a day). A title's scores are kept a day at this Cloudflare location (the Cache API), a batch by its ids, and no more
// than MDBLIST_BATCHES new batches a day go to MDBList from one location: a loop of ever new ids can't empty the quota
// the TV's film pages share (the rest get 429, scores missing, never a failed page).
const MDBLIST_BATCHES = 100;
// Counts today's uses of `name` at this location (the Cache API has no atomic add: close enough for a cap); true while under max.
async function underCap(name, max) {
  const key = new Request(`https://cap.invalid/${name}/${new Date().toISOString().slice(0, 10)}`);
  const used = Number(await caches.default.match(key).then((r) => (r ? r.text() : 0))) || 0;
  if (used >= max) return false;
  await caches.default.put(key, new Response(String(used + 1), { headers: { 'Cache-Control': 'max-age=86400' } }));
  return true;
}

async function mdblist(request, env, type, id, ctx) {
  const scores = (res, body) => new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'max-age=86400',
      'X-RateLimit-Remaining': res.headers.get('X-RateLimit-Remaining') || '',
      'Access-Control-Expose-Headers': 'X-RateLimit-Remaining',
      ...corsHeaders(request),
    },
  });
  if (id) {
    return edgeCached(request, ctx, async () => {
      const res = await fetch(`https://api.mdblist.com/tmdb/${type}/${id}?apikey=${env.MDBLIST_API_KEY}`, within());
      return res.ok ? scores(res, ratingsOf(await res.json())) : corsError(request, `MDBList ${res.status}`, res.status);
    });
  }
  let ids;
  try {
    ids = (await request.json()).ids;
  } catch {}
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((x) => /^\d+$/.test(String(x)))) {
    return corsError(request, 'Bad request: "ids" must be 1-200 TMDB ids.', 400);
  }
  const ask = async () => {
    const { res, body } = await mdbBatch(env, type, ids);
    return body ? scores(res, body) : corsError(request, `MDBList ${res.status}`, res.ok ? 502 : res.status);
  };
  if (typeof caches === 'undefined') return ask();
  const key = new Request(`https://cap.invalid/mdblist/${type}/${[...new Set(ids.map(Number))].sort((a, b) => a - b).join(',')}`);
  const hit = await caches.default.match(key);
  if (hit) return hit;
  if (!(await underCap('mdblist', MDBLIST_BATCHES))) return corsError(request, 'MDBList: no more batches today.', 429);
  const res = await ask();
  if (res.ok) ctx ? ctx.waitUntil(caches.default.put(key, res.clone())) : await caches.default.put(key, res.clone());
  return res;
}

// MDBList's scores of up to 200 TMDB ids of one type ('movie' | 'show'): {res, body: {"<id>": ratings}} (no body: failed).
async function mdbBatch(env, type, ids) {
  const res = await fetch(`https://api.mdblist.com/tmdb/${type}?apikey=${env.MDBLIST_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: ids.map(String) }),
    ...within(),
  });
  if (!res.ok) return { res };
  const json = await res.json().catch(() => null);
  if (!Array.isArray(json)) return { res }; // an error as a 200 ({"error": ...}) is a failure, not "no scores"
  const body = {};
  for (const m of json) if (m.ids && m.ids.tmdb) body[m.ids.tmdb] = ratingsOf(m);
  return { res, body };
}

// The Lampa plugin's film grades, shared by every Lampa signed in to the same CUB account + profile (D1 grades).
// The client sends its CUB sign-in (X-Cub-Token, X-Cub-Profile); we only ask CUB who it is, never store it.
// Only accounts listed in the CUB_ACCOUNTS secret may use it, so this worker isn't free storage for others.
const CUB_DOMAINS = ['cub.best', 'cub.black', 'cubnotrip.top'];
// CUB's API with the client's sign-in: the first mirror that answers JSON (its errors too: {error, code}), or null.
// form: a POST as Lampa sends it.
async function cubApi(request, path, form) {
  const token = request.headers.get('X-Cub-Token');
  const profile = request.headers.get('X-Cub-Profile') || '';
  if (!token || !/^\d*$/.test(profile)) return null;
  for (const domain of CUB_DOMAINS) {
    try {
      return await (await fetch(`https://${domain}/api/${path}`, form
        ? { method: 'POST', headers: { token, profile }, body: new URLSearchParams(form), ...within(4000) }
        : { headers: { token, profile }, ...within(4000) })).json();
    } catch {
      // mirror down, try the next
    }
  }
  return null;
}

async function cubUser(request, env) {
  const json = await cubApi(request, 'users/get');
  const id = json && json.user && json.user.id;
  if (!id) return null;
  if (!String(env.CUB_ACCOUNTS || '').split(',').map((x) => x.trim()).includes(String(id))) { // "1, 2" works as "1,2"
    console.log(`CUB account ${id} isn't in CUB_ACCOUNTS`); // setup: npx wrangler@4 tail shows whose to add
    return null;
  }
  return `${id}:${request.headers.get('X-Cub-Profile') || ''}`;
}

// POST /grades {"grades": {"movie_603": {g, t, card}, ...}} -> all grades of this account, merged:
// per film the newer `t` wins; g null = grade removed (kept so the removal reaches other devices).
// A grade the plugin may send: a film or series key, a time, nothing else checked (its card is Lampa's).
const gradeOk = ([k, v]) => /^(movie|tv)_\d+$/.test(k) && v && typeof v === 'object' && Number.isFinite(v.t);

// Writes grades (the older `t` of a film never replaces the newer one: one statement, whatever the order devices post in).
// D1 takes a bound value of 2 MB at most and the posts go to 5000 grades with their cards: GRADES_CHUNK a statement.
const GRADES_CHUNK = 500;
async function putGrades(env, who, entries) {
  for (let at = 0; at < entries.length; at += GRADES_CHUNK) {
    await env.DB.prepare(`INSERT INTO grades (who, card, t, v) SELECT ?1, value->>'k', value->>'t', value->>'v' FROM json_each(?2)
        WHERE true ON CONFLICT (who, card) DO UPDATE SET t = excluded.t, v = excluded.v WHERE excluded.t > grades.t`)
      .bind(who, JSON.stringify(entries.slice(at, at + GRADES_CHUNK).map(([k, v]) => ({ k, t: v.t, v: JSON.stringify(v) })))).run();
  }
}

// An account with no rows yet and a KV value (the grades' old home, binding GRADES) gets it copied in: the move to D1
// needs no step of its own. One cheap look at the table, and the KV only when it is empty.
async function moveKv(env, who) {
  if (!env.GRADES || await env.DB.prepare('SELECT 1 FROM grades WHERE who = ? LIMIT 1').bind(who).first()) return;
  const old = await env.GRADES.get(who, 'json').catch(() => null);
  await putGrades(env, who, old && typeof old === 'object' ? Object.entries(old).filter(gradeOk) : []);
}

// An account's grades: {"movie_603": {g, t, card}, ...}
async function gradesOf(env, who) {
  await moveKv(env, who);
  return rowsOf(env, who);
}

// The same, for a caller that ran moveKv itself
async function rowsOf(env, who) {
  const rows = (await env.DB.prepare('SELECT card, v FROM grades WHERE who = ?').bind(who).all()).results;
  return Object.fromEntries(rows.map((r) => [r.card, JSON.parse(r.v)]));
}

// Only the grade of each film, [{card, g}]: /mine needs no card, and the table's JSON is read by D1, not parsed here.
async function gradeValues(env, who) {
  await moveKv(env, who);
  return (await env.DB.prepare("SELECT card, v->>'$.g' AS g FROM grades WHERE who = ?").bind(who).all()).results;
}

const GRADES_BODY_MAX = 2e6; // a few thousand graded films with their cards
const GRADES_MAX = 5000;
async function grades(request, env) {
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  if (!env.DB) return corsError(request, 'No database.', 502);
  if (Number(request.headers.get('Content-Length')) > GRADES_BODY_MAX) return corsError(request, 'Too large.', 413);
  let mine;
  try {
    mine = (await request.json()).grades;
  } catch {}
  if (!mine || typeof mine !== 'object' || Array.isArray(mine)) return corsError(request, 'Bad request: "grades" object expected.', 400);
  const entries = Object.entries(mine).filter(gradeOk);
  if (entries.length > GRADES_MAX) return corsError(request, 'Too many grades.', 413);
  await moveKv(env, who); // an account still in KV moves first: the new rows must not hide the old ones
  await putGrades(env, who, entries);
  return new Response(JSON.stringify(await rowsOf(env, who)), { headers: { 'Content-Type': 'application/json', ...corsHeaders(request) } });
}

// lampa-native: the TV's home screen in one small response; the TMDB key
// stays here (secret TMDB_API_KEY: a 32-hex v3 key or a v4 read access token).
// GET /home -> {"rows": [[title, [[id, "movie"|"tv", name, year, poster_path, score, backdrop_path], ...]], ...]}
// Same rows as Lampa's TMDB home, all in English (TMDB en-US); score = TMDB × 10.
// Only what a card draws is sent, plus the backdrop so a film page loads it together with /card
// (TMDB's lists are ~10× bigger, see X-Raw-Bytes), and the stick's HTTP cache keeps it for an hour.
const HOME_ROWS = [
  ['In cinemas now', 'movie/now_playing'],
  ['Today in trend', 'trending/all/day'],
  ['Trending for the week', 'trending/all/week'],
  ['Coming to cinemas', 'movie/upcoming'],
  ['Popular films', 'movie/popular'],
  ['Popular TV shows', 'tv/popular'],
];

function tmdb(env, path, query = '', language = 'en-US') {
  const key = env.TMDB_API_KEY;
  const v3 = /^[0-9a-f]{32}$/.test(key);
  const url = `https://api.themoviedb.org/3/${path}?language=${language}${query}${v3 ? `&api_key=${key}` : ''}`;
  return fetch(url, v3 ? within() : { headers: { Authorization: `Bearer ${key}` }, ...within() });
}

// A Home card: [id, type, name, year, poster_path, score, backdrop_path]. Never null: the stick's org.json turns it
// into the text "null". score 0 (none shown) under VOTES_MIN votes: a few fans' 9.0 isn't a score; a card that doesn't
// say its votes (a CUB card from before) keeps its score.
const VOTES_MIN = 50;
const scored = (m) => (m.vote_count ?? VOTES_MIN) >= VOTES_MIN;
function cardOf(m, type) {
  return [m.id, type, m.title || m.name || '', (m.release_date || m.first_air_date || '').slice(0, 4),
    m.poster_path, scored(m) ? Math.round((m.vote_average || 0) * 10) : 0, m.backdrop_path || ''];
}

// A GET answer kept at this Cloudflare location for its max-age (Cache API): asked again, nothing is fetched. The
// stick asks for a film's /card ahead, while focus rests on its card: a film costs one MDBList lookup a day.
async function edgeCached(request, ctx, make) {
  if (typeof caches === 'undefined') return make(); // node tests without it
  // The key is the address with only the parameters an answer depends on, in order: an extra ?x=<random> would
  // otherwise miss the cache every time and spend a TMDB call (or more) each.
  const url = new URL(request.url);
  const kept = [...url.searchParams].filter(([k]) => CACHE_PARAMS.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1));
  const key = new Request(`${url.origin}${url.pathname}?${new URLSearchParams(kept)}`);
  const hit = await caches.default.match(key);
  if (hit) return hit;
  const res = await make();
  if (res.ok) {
    const put = caches.default.put(key, res.clone());
    if (ctx) ctx.waitUntil(put);
    else await put;
  }
  return res;
}
const CACHE_PARAMS = ['v', 'lang', 'type', 'years', 'country', 'score', 'sort', 'page'];

// lampa-native's search predictions (titles.sql): ~1000 well-known films and series, refreshed daily by two crons
// because the free plan allows 50 calls a run: English names with the original titles, then the Russian names.
const TITLE_CRONS = { '7 3 * * *': 'en-US', '37 3 * * *': 'ru-RU' };
const TITLE_LISTS = [ // [path, query, pages]: 45 calls
  ['discover/movie', '&sort_by=vote_count.desc', 20], ['discover/tv', '&sort_by=vote_count.desc', 10],
  ['movie/popular', '', 5], ['tv/popular', '', 5],
  ['discover/movie', '&sort_by=vote_count.desc&with_original_language=ru', 3],
  ['discover/tv', '&sort_by=vote_count.desc&with_original_language=ru', 2],
];

// Search words: lower case, ё as е, letters and digits only, a space on each side: LIKE '% word%' = a word's start.
const words = (s) => ` ${String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

async function refreshTitles(env, language) {
  const calls = TITLE_LISTS.flatMap(([path, query, pages]) =>
    Array.from({ length: pages }, (_, i) => [path, `${query}&page=${i + 1}`]));
  const found = new Map();
  const failed = []; // one page less until tomorrow; thrown after the writes (failedJob)
  await Promise.all(calls.map(async ([path, query]) => {
    try {
      const res = await tmdb(env, path, query, language);
      if (!res.ok) {
        failed.push(`${path} TMDB ${res.status}`);
        return;
      }
      const type = path.includes('tv') ? 'tv' : 'movie';
      for (const m of (await res.json()).results || []) if (m.poster_path) found.set(`${type}:${m.id}`, { type, m });
    } catch (e) {
      failed.push(`${path}: ${e?.message ?? e}`);
    }
  }));
  const rows = [...found.values()];
  if (language === 'ru-RU') { // Russian names for the titles the English run stored; it adds none
    await env.DB.prepare(`UPDATE titles SET ru = j.value->>'ru' FROM json_each(?) AS j
      WHERE titles.type = j.value->>'type' AND titles.id = j.value->>'id'`)
      .bind(JSON.stringify(rows.map(({ type, m }) => ({ type, id: m.id, ru: words(m.title || m.name) })))).run();
    return failedJob(failed);
  }
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO titles (type, id, card, votes, seen, en)
      SELECT value->>'type', value->>'id', value->>'card', value->>'votes', ?2, value->>'en' FROM json_each(?1) WHERE true
      ON CONFLICT (type, id) DO UPDATE SET card = excluded.card, votes = excluded.votes, seen = excluded.seen,
        en = excluded.en`)
    .bind(JSON.stringify(rows.map(({ type, m }) => ({ type, id: m.id, card: JSON.stringify(cardOf(m, type)),
      votes: m.vote_count || 0, en: words(`${m.title || m.name} ${m.original_title || m.original_name || ''}`) }))), now)
    .run();
  await env.DB.prepare('DELETE FROM titles WHERE seen < ?').bind(now - 30 * 86400e3).run(); // off every list a month
  if (language === 'en-US') await purgeOld(env, now); // once a day, not with the Russian run too
  failedJob(failed);
}

// What nothing reads any more, once a day (with the English index): each of these tables only grew. Days kept: skip
// times a series' episode got (asked again after a week anyway), "out in your language" answers (a new episode's, asked
// for a month), a followed film's news (the app shows 30 days), recommendations of a film no longer graded, MaxVol's
// lists (a day's), jobs of the intro detector that nothing has taken for a month (it asks the queue every 10 minutes), Kids
// mode's titles off its lists two months.
const PURGE = [['segments', 60], ['fresh', 30], ['news', 90], ['recs', 60], ['maxvol', 30], ['intro_jobs', 30], ['top10_titles', 90], ['kids_titles', 60], ['digital', 30]];
async function purgeOld(env, now) {
  for (const [table, days] of PURGE) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE t < ?`).bind(now - days * 86400e3).run().catch((e) => console.log('purge', table, String(e)));
  }
}

// GET /search?q=<text> -> lampa-native's search, as Home cards: well-known titles with a word starting so (the
// index above, most voted first: one letter is enough), then from three letters TMDB's own search, each title once.
// A Cyrillic query finds the Russian names. An hour in caches (TMDB may have failed); nothing found isn't kept.
async function search(request, env) {
  const q = (new URL(request.url).searchParams.get('q') || '').trim().slice(0, 100);
  const w = words(q).trim();
  const [known, found] = !w ? [[], []] : await Promise.all([
    env.DB ? env.DB.prepare(`SELECT card FROM titles WHERE en || ru LIKE ? ORDER BY votes DESC LIMIT ?`)
      .bind(`% ${w}%`, w.length >= 3 ? 10 : 20).all().then((r) => r.results.map((x) => JSON.parse(x.card)))
      .catch(() => []) : [],
    w.length < 3 ? [] : tmdb(env, 'search/multi', `&include_adult=false&query=${encodeURIComponent(q)}`)
      .then((res) => (res.ok ? res.json() : {})).then((o) => (o.results || [])
        .filter((m) => (m.media_type === 'movie' || m.media_type === 'tv') && m.poster_path)
        .map((m) => cardOf(m, m.media_type))).catch(() => []),
  ]);
  const seen = new Set();
  const results = [...known, ...found].filter((c) => !seen.has(`${c[1]}:${c[0]}`) && seen.add(`${c[1]}:${c[0]}`))
    .slice(0, 20);
  return new Response(JSON.stringify({ results }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': results.length ? 'max-age=3600' : 'no-store', ...corsHeaders(request) },
  });
}

// Netflix's own Top 10 of a country (Settings → Country): its weekly list of series and of films, published each
// Tuesday at netflix.com/tudum/top10 as one file of every country and week (~33 MB, no ranges). Sorted by country
// name, newest week first (checked 2026-11-24: 94 countries, in JavaScript's string order), so the reader looks
// only at each chunk's first country name and decodes the few KB around the country's start. Netflix sends it at
// ~1 MB/s: Bulgaria's start is 3 s in, Vietnam's past a minute.
// ponytail: measured on Cloudflare 2026-11-24, a read costs 47 ms of CPU (Bulgaria) to 98 ms (the United States),
// over the free plan's 10 ms, and Cloudflare let each one finish; it runs once in 6 hours a country, a failed one
// keeps the rows it had. If Cloudflare starts refusing: read the file on the home server and post the rows.
// The countries Netflix lists, by ISO code as in the file.
const NETFLIX_TSV = 'https://www.netflix.com/tudum/top10/data/all-weeks-countries.tsv';
const NETFLIX_COUNTRIES = {
  AR: 'Argentina', AU: 'Australia', AT: 'Austria', BS: 'Bahamas', BH: 'Bahrain', BD: 'Bangladesh', BE: 'Belgium',
  BO: 'Bolivia', BR: 'Brazil', BG: 'Bulgaria', CA: 'Canada', CL: 'Chile', CO: 'Colombia', CR: 'Costa Rica',
  HR: 'Croatia', CY: 'Cyprus', CZ: 'Czech Republic', DK: 'Denmark', DO: 'Dominican Republic', EC: 'Ecuador',
  EG: 'Egypt', SV: 'El Salvador', EE: 'Estonia', FI: 'Finland', FR: 'France', DE: 'Germany', GR: 'Greece',
  GP: 'Guadeloupe', GT: 'Guatemala', HN: 'Honduras', HK: 'Hong Kong', HU: 'Hungary', IS: 'Iceland', IN: 'India',
  ID: 'Indonesia', IE: 'Ireland', IL: 'Israel', IT: 'Italy', JM: 'Jamaica', JP: 'Japan', JO: 'Jordan', KE: 'Kenya',
  KW: 'Kuwait', LV: 'Latvia', LB: 'Lebanon', LT: 'Lithuania', LU: 'Luxembourg', MY: 'Malaysia', MV: 'Maldives',
  MT: 'Malta', MQ: 'Martinique', MU: 'Mauritius', MX: 'Mexico', MA: 'Morocco', NL: 'Netherlands', NC: 'New Caledonia',
  NZ: 'New Zealand', NI: 'Nicaragua', NG: 'Nigeria', NO: 'Norway', OM: 'Oman', PK: 'Pakistan', PA: 'Panama',
  PY: 'Paraguay', PE: 'Peru', PH: 'Philippines', PL: 'Poland', PT: 'Portugal', QA: 'Qatar', RO: 'Romania',
  RU: 'Russia', RE: 'Réunion', SA: 'Saudi Arabia', RS: 'Serbia', SG: 'Singapore', SK: 'Slovakia', SI: 'Slovenia',
  ZA: 'South Africa', KR: 'South Korea', ES: 'Spain', LK: 'Sri Lanka', SE: 'Sweden', CH: 'Switzerland', TW: 'Taiwan',
  TH: 'Thailand', TT: 'Trinidad and Tobago', TR: 'Turkey', UA: 'Ukraine', AE: 'United Arab Emirates',
  GB: 'United Kingdom', US: 'United States', UY: 'Uruguay', VE: 'Venezuela', VN: 'Vietnam',
};

// The country's newest week: [{week, category: 'TV'|'Films', rank, title}], best first; [] when it isn't there.
const READ_AT_LEAST = 256 * 1024;
async function netflixWeek(name) {
  const res = await fetch(NETFLIX_TSV, within(300000)); // the whole read: Vietnam's start is over a minute in
  if (!res.ok) throw new Error(`Netflix ${res.status}`);
  // Big reads (256 KB): the CPU goes into each read, not each byte (measured: small chunks cost ~11 ms a MB)
  // workerd's readAtLeast; elsewhere (node tests) the plain reader: node 26 never settles read(view, {min}) on a
  // stream that gives small chunks
  const big = typeof ReadableStreamBYOBReader !== 'undefined' && 'readAtLeast' in ReadableStreamBYOBReader.prototype;
  const reader = res.body.getReader(big ? { mode: 'byob' } : undefined);
  const read = () => (big ? reader.readAtLeast(READ_AT_LEAST, new Uint8Array(READ_AT_LEAST)) : reader.read());
  const dec = new TextDecoder();
  const firstName = (chunk) => { // the first whole line's country; null: none in this chunk
    const nl = chunk.indexOf(10);
    const tab = nl < 0 ? -1 : chunk.indexOf(9, nl + 1);
    return tab < 0 || tab - nl > 80 ? null : dec.decode(chunk.subarray(nl + 1, tab));
  };
  let before = []; // the chunks since the last one that starts in an earlier country: the start may be in them
  let keep = null;
  let after = 0;
  for (let done = false; !done;) {
    let value;
    ({ done, value } = await read());
    if (!value?.length) continue;
    if (keep) {
      keep.push(value);
      if ((after += value.length) >= 16384) break; // a week's 20 lines are ~1.5 KB
      continue;
    }
    const at = firstName(value);
    if (at !== null && at < name) before = [value];
    else if (at === null) before.push(value);
    else {
      keep = [...before, value];
      if ((after = value.length) >= 16384) break; // the country's newest week is in hand already
    }
  }
  reader.cancel().catch(() => {});
  let text = '';
  for (const c of keep || before) text += dec.decode(c, { stream: true }); // the last country: its rows are in before
  const from = text.indexOf(`\n${name}\t`);
  const rows = (from < 0 ? '' : text.slice(from, from + 8192)).split('\n').map((l) => l.split('\t')) // ~20 lines
    .filter((f) => f[0] === name && f.length >= 7);
  return rows.filter((f) => f[2] === rows[0][2]) // rows[0]: the newest week (a cut first line has no country name)
    .map(([, , week, category, rank, title]) => ({ week, category, rank: Number(rank), title }))
    .sort((a, b) => a.rank - b.rank);
}

// The list's titles as Home cards ([type, title] → card or null), found on TMDB by name and kept (top10_titles):
// one D1 read for all, one write for the new ones (D1's 50 queries a call). One TMDB has none of is asked again a
// day later (a new release may not be on TMDB yet).
// ponytail: the name alone (the file has no year or id): an exact name, the most popular one, else TMDB's first;
// a remake with the same name can win (Netflix's ids would need its own API).
async function top10Cards(env, wanted, now) {
  const keys = wanted.map(([type, title]) => `${type}:${title}`);
  const had = new Map((await env.DB.prepare('SELECT key, card, t FROM top10_titles WHERE key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(keys)).all()).results.filter((r) => r.card !== 'null' || now - r.t < 86400e3).map((r) => [r.key, JSON.parse(r.card)]));
  const found = await Promise.all(wanted.map(async ([type, title], i) => {
    if (had.has(keys[i])) return null;
    const res = await tmdb(env, `search/${type}`, `&include_adult=false&query=${encodeURIComponent(title)}`).catch(() => null);
    if (!res?.ok) return null; // asked again next time
    const all = ((await res.json()).results || []).filter((m) => m.poster_path);
    const same = (m) => [m.title, m.name, m.original_title, m.original_name].some((n) => n && n.toLowerCase() === title.toLowerCase());
    const m = all.filter(same).sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0] || all[0];
    const card = m ? cardOf(m, type) : null;
    had.set(keys[i], card);
    return { key: keys[i], card: JSON.stringify(card), t: now };
  }));
  const fresh = found.filter(Boolean);
  if (fresh.length) {
    await env.DB.prepare(`INSERT INTO top10_titles (key, card, t) SELECT value->>'key', value->>'card', value->>'t' FROM json_each(?)
      WHERE true ON CONFLICT (key) DO UPDATE SET card = excluded.card, t = excluded.t`).bind(JSON.stringify(fresh)).run();
  }
  return keys.map((k) => had.get(k) || null);
}

// Reads a country's list again (GET /top10/refresh, the worker's own call: its own 10 ms of CPU and 50 subrequests):
// the one asked (?country=, Home's first ask) or the stalest of those Home asked for in the last 30 days, read more
// than 6 hours ago (the hourly cron). Each title once (Lupin's parts are one series), up to 20 TMDB searches.
const TOP10_EVERY = 6 * 3600e3;
async function refreshTop10(env, asked) {
  const now = Date.now();
  // a newer week is out from its Tuesday: the stored week's Sunday + 9 days (then every 6 hours until it is there)
  const due = (r) => !r.week || now >= Date.parse(r.week) + 9 * 86400e3;
  const iso = asked || (await env.DB.prepare('SELECT country, week FROM top10 WHERE asked > ? AND t < ? ORDER BY t')
    .bind(now - 30 * 86400e3, now - TOP10_EVERY).all()).results.find(due)?.country;
  if (!Object.hasOwn(NETFLIX_COUNTRIES, iso || '')) return null;
  const name = NETFLIX_COUNTRIES[iso];
  const week = await netflixWeek(name).catch(async (e) => { // tried again in 6 hours, not at the next hourly run
    await env.DB.prepare('UPDATE top10 SET t = ? WHERE country = ?').bind(now, iso).run();
    throw e;
  });
  const rows = [];
  const kinds = [['TV', 'tv', 'series'], ['Films', 'movie', 'films']];
  const wanted = kinds.flatMap(([category, type]) =>
    [...new Set(week.filter((x) => x.category === category).map((x) => x.title))].map((t) => [type, t]));
  const got = await top10Cards(env, wanted, now);
  for (const [, type, label] of kinds) {
    const cards = got.filter((c, i) => c && wanted[i][0] === type);
    const seen = new Set();
    const once = cards.filter((c) => !seen.has(c[0]) && seen.add(c[0]));
    if (once.length) rows.push([`Top 10 ${label} on Netflix in ${name}`, once]);
  }
  await env.DB.prepare(`INSERT INTO top10 (country, week, rows, asked, t) VALUES (?1, ?2, ?3, ?4, ?4)
    ON CONFLICT (country) DO UPDATE SET week = excluded.week, rows = excluded.rows, t = excluded.t`)
    // not in the file (renamed, dropped): today as its week, so it is kept and read again in 9 days like any other
    .bind(iso, week[0]?.week || new Date(now).toISOString().slice(0, 10), JSON.stringify(rows), now).run();
  return { country: iso, week: week[0]?.week || '', rows };
}

// Home's Netflix rows for ?country= (none without one, or for a country Netflix doesn't list), null while a
// country was never read yet: Home is then not kept (no-store: the stick would serve a stale copy for a day), so
// the next start asks again. A first ask (the Home Settings → Country restarts into) starts the read in the
// worker's own call and waits for it up to FIRST_WAIT (Bulgaria ~4 s), once a country; no other Home waits for
// Netflix. waitUntil lasts 30 s past the answer: enough for a country in the first ~25 MB of the file
// (Bulgaria ~4 s); a later one (United Kingdom, United States, Vietnam) is read by the hourly cron, which has no
// such limit. Its rows then show at the next start.
// ponytail: the file is the documented one; netflix.com/tudum/top10/<country> (films) and .../<country>/tv are 2 MB
// each, any country in ~1 s and a few days fresher, but only as HTML (logo alt texts, rank icons): the way out if
// the late countries' hour or the CPU above matter.
const FIRST_WAIT = 8000;
async function top10Rows(env, ctx, iso) {
  if (!env.DB || !Object.hasOwn(NETFLIX_COUNTRIES, iso)) return [];
  const now = Date.now();
  let had;
  try {
    had = await env.DB.prepare('SELECT rows, week, asked, t FROM top10 WHERE country = ?').bind(iso).first();
  } catch {
    return []; // D1 failing: no rows, and no read started on every Home meanwhile
  }
  if (!had) {
    await env.DB.prepare(`INSERT INTO top10 (country, week, rows, asked, t) VALUES (?, '', '[]', ?, 0)
      ON CONFLICT (country) DO NOTHING`).bind(iso, now).run().catch(() => {});
    if (!env.SELF || !ctx) return null;
    const read = env.SELF.fetch(`https://self/top10/refresh?country=${iso}`, { headers: { 'X-Play-Token': env.PLAY_TOKEN } })
      .then((res) => (res.ok ? res.json() : null)).then((o) => o?.rows || null)
      .catch((e) => (console.log('top10', String(e)), null));
    ctx.waitUntil(read);
    return upTo(read, FIRST_WAIT, null);
  }
  if (now - had.asked > 86400e3) { // once a day is enough for "still wanted"
    await env.DB.prepare('UPDATE top10 SET asked = ? WHERE country = ?').bind(now, iso).run().catch(() => {});
  }
  if (had.week) return JSON.parse(had.rows); // read: kept as any Home, even with no rows
  return had.t ? [] : null; // a read failed (tried again later): Home kept as ever; none tried yet: not kept
}

// Home's rows of the other services in the country (Settings → Country): what is popular on each this week, from
// JustWatch (its streaming charts: offer clicks, watchlist adds, seen marks), one request for all of them (3 s at
// most), each title a TMDB id: its card from the titles index or TMDB (englishCards, 20 asked at most). The rows are
// kept 12 hours at this Cloudflare location; while some cards are still to come (cut by the budget, or TMDB failed)
// they are built again a minute later (each entry is stored 36 hours with its own freshness inside), until SERVICES_TRIES builds in a row found nothing new (one bad id, or TMDB
// refusing, must not keep Home uncached for good); an hour of none after JustWatch failed. A miss builds them behind the answer and Home waits SERVICES_WAIT at
// most. A service the country lacks comes back empty. {rows, done}: done = Home may be kept.
// ponytail: apis.justwatch.com/graphql is the site's own API, not a published one (JustWatch's official Streaming
// Charts API needs a form); a change there leaves these rows out, nothing else.
// [alias, name, JustWatch's codes]: a service can have one code per region (checked 2026-11-24: Prime Video is
// amp in US/DE/GB, prv in BG/PL/RO; the others one code everywhere)
const SERVICES = [['dnp', 'Disney+', ['dnp']], ['mxx', 'HBO Max', ['mxx']], ['prv', 'Prime Video', ['prv', 'amp']],
  ['atp', 'Apple TV', ['atp']], ['sst', 'SkyShowtime', ['sst']]];
const SERVICES_QUERY = `query($c: Country!) { ${SERVICES.map(([p, , codes]) => `${p}: popularTitles(country: $c, first: 12,
  sortBy: POPULAR, filter: {packages: ${JSON.stringify(codes)}}) { edges { node { objectType content(country: $c, language: "en") {
  externalIds { tmdbId } } } } }`).join(' ')} }`;
const SERVICES_WAIT = 3000;
const SERVICES_TRIES = 3;
async function serviceRows(env, ctx, iso) {
  if (!Object.hasOwn(NETFLIX_COUNTRIES, iso)) return { rows: [], done: true };
  const key = new Request(`https://justwatch.cache/v2/popular/${iso}`); // v2: {rows, done, ...} (v1 kept bare ids)
  const cache = typeof caches === 'undefined' ? null : caches.default; // none in node tests: built each time
  const hit = await cache?.match(key).then((r) => r?.json()).catch(() => null);
  const now = Date.now();
  const had = Array.isArray(hit?.rows) ? hit.rows : []; // what a failed or slow rebuild falls back to
  // fresh till: done rows 12 hours, unfinished a minute (retry); an entry is kept 36 hours, so its rows are still
  // there when it is built again; anything else (an older shape): built again
  if (Array.isArray(hit?.rows) && now < (hit.done ? hit.fresh || 0 : hit.retry || 0)) return { ...hit, from: 'cache' };
  const kept = (got) => (cache ? cache.put(key, new Response(JSON.stringify(got),
    { headers: { 'Cache-Control': `max-age=${36 * 3600}` } })) : null);
  // one build at a time here: the Homes that come while it runs take what is there (two at the same instant can
  // still both build: the Cache API has no lock)
  // done rows past their 12 hours stay done meanwhile (Home kept): they are whole, only old
  const meanwhile = { rows: had, done: hit?.done === true, from: 'cache' };
  if (cache) {
    await kept({ ...meanwhile, retry: now + 60e3, fresh: now + 60e3, tries: hit?.tries || 0, missing: hit?.missing })
      .catch(() => {});
  }
  const build = (async () => {
    let lists;
    try {
      const res = await fetch('https://apis.justwatch.com/graphql', { method: 'POST', ...within(3000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: SERVICES_QUERY, variables: { c: iso } }) });
      const got = res.ok ? await res.json() : null;
      if (!got?.data) throw new Error(`JustWatch ${res.status} ${got?.errors?.[0]?.message || ''}`);
      lists = SERVICES.map(([p]) => (got.data[p]?.edges || []).map((e) => [e.node.objectType === 'SHOW' ? 'tv' : 'movie',
        Number(e.node.content?.externalIds?.tmdbId)]).filter(([, id]) => id > 0));
    } catch (e) {
      console.log('justwatch', String(e));
      // slow, refused or a country it doesn't know: not asked again each Home for an hour; rows it had stay
      const none = { rows: had, done: true, fresh: now + 3600e3 };
      await kept(none);
      return { ...none, from: had.length ? 'cache' : 'built' };
    }
    // 20: a cold Home's subrequests are 6 TMDB rows + JustWatch + 20 cards + Netflix's first read + 3 cache = 31,
    // + the day's first best rows (6 TMDB + 2 MDBList + 2 cache) = 41 of the free plan's 50 (waitUntil's work counts
    // too): raise it, or SERVICES' first, only with that in mind
    const budget = { left: 20, cut: 0, failed: 0 };
    const cards = await englishCards(env, lists.flat(), [], budget);
    // missing: cards still to come (cut by the budget or failed). tries: builds in a row that left no fewer missing
    // (TMDB refusing 20+ each time, or D1 not keeping what was found, must not keep Home uncached). done: none
    // missing, or SERVICES_TRIES such builds; a title TMDB lacks (404, no poster) just stays out
    const missing = budget.cut + budget.failed;
    const tries = missing < (hit?.missing ?? Infinity) ? 0 : (hit?.tries || 0) + 1;
    const done = !missing || tries >= SERVICES_TRIES;
    let at = 0;
    const rows = SERVICES.map(([, label], i) => {
      const row = cards.slice(at, at += lists[i].length).filter(Boolean);
      return row.length ? [`Popular on ${label} in ${NETFLIX_COUNTRIES[iso]}`, row] : null;
    }).filter(Boolean);
    const out = done ? { rows, done, fresh: now + 12 * 3600e3 } : { rows, done, retry: now + 60e3, tries, missing };
    await kept(out)?.catch((e) => console.log('services kept', String(e))); // built is built: Home has them now
    return out;
  })().catch(async (e) => { // outside JustWatch's call (D1, the cache): a try that failed, counted as one
    console.log('services', String(e));
    const tries = (hit?.tries || 0) + 1;
    const out = tries >= SERVICES_TRIES ? { rows: had, done: true, fresh: now + 3600e3 }
      : { rows: had, done: false, retry: now + 60e3, tries, missing: hit?.missing };
    await kept(out)?.catch(() => {});
    return { ...out, from: had.length ? 'cache' : 'built' };
  });
  if (!cache || !ctx) return build;
  ctx.waitUntil(build);
  // what Home had meanwhile (a slow rebuild must not drop the rows shown a minute ago)
  return upTo(build, Number(env.SERVICES_WAIT) || SERVICES_WAIT, meanwhile);
}

// What p gives within ms, else fallback (p goes on: its caller keeps it with waitUntil).
async function upTo(p, ms, fallback) {
  let timer;
  try { // cleared when p rejects too: an armed timer would keep the isolate (and node --test) waiting ms
    return await Promise.race([p, new Promise((ok) => { timer = setTimeout(() => ok(fallback), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// Home's best-reviewed rows: [title, type, TMDB discover query]. Candidates are TMDB's (2 pages: the 40 most voted or
// popular), ranked by the film page's verdict (verdictOf, MDBList: RT, Metacritic, IMDb...), "Good" (70) and up, which
// is also the score their cards show; only titles the critics reviewed, each film in one row. Films only once out to stream or rent (release types 4 digital, 5 physical: a
// cinema-only or festival film has nothing to play yet). In January and February the year's row is last year's.
const BEST_MIN = 70;
const BEST_MAX = 12; // a ranked row: its tail is the least useful, and each card is views Home keeps
const BEST_FEWEST = 5;
function bestQueries(now) {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const today = day(now);
  const at = new Date(now);
  const year = at.getUTCFullYear() - (at.getUTCMonth() < 2 ? 1 : 0);
  const home = `&with_release_type=4|5&release_date.lte=${today}`;
  return [
    [`Best of ${year}`, 'movie', `${home}&primary_release_date.gte=${year}-01-01&primary_release_date.lte=${year}-12-31`
      + '&vote_count.gte=100&sort_by=vote_count.desc'],
    // out to stream or rent (type 4 alone: a later disc isn't new) in the last 60 days, and new (a classic's isn't)
    ['Best new at home', 'movie', `&with_release_type=4&release_date.lte=${today}&release_date.gte=${day(now - 60 * 864e5)}`
      + `&primary_release_date.gte=${day(now - 365 * 864e5)}&vote_count.gte=20&sort_by=popularity.desc`],
    ['Best new series', 'tv', `&first_air_date.gte=${day(now - 365 * 864e5)}&first_air_date.lte=${today}`
      + '&vote_count.gte=30&sort_by=popularity.desc'],
  ];
}

// The rows, built once a day at this location (6 TMDB calls, 2 MDBList batches); [] without MDBList. A failure
// (MDBList's quota used up, TMDB down) is kept as no rows for an hour: Home isn't held up by it again meanwhile.
async function bestRows(env) {
  if (!env.MDBLIST_API_KEY) return [];
  const now = Date.now();
  const cache = typeof caches === 'undefined' ? null : caches.default;
  const key = new Request(`https://best.cache/v5/${new Date(now).toISOString().slice(0, 10)}`);
  const hit = await cache?.match(key);
  if (hit) return hit.json();
  let rows;
  let age = 86400;
  try {
    rows = await buildBest(env, now);
  } catch (e) {
    console.log('best', String(e)); // wrangler tail
    rows = [];
    age = 3600;
  }
  await cache?.put(key, new Response(JSON.stringify(rows), { headers: { 'Cache-Control': `max-age=${age}` } }))
    .catch((e) => console.log('best kept', String(e))); // built is built: Home has them now
  return rows;
}

async function buildBest(env, now) {
  const queries = bestQueries(now);
  const found = await Promise.all(queries.map(async ([, type, query]) => {
    const pages = await Promise.all([1, 2].map(async (page) => {
      const res = await tmdb(env, `discover/${type}`, `${query}&include_adult=false&page=${page}`);
      if (!res.ok) throw new Error(`discover/${type} TMDB ${res.status}`);
      return (await res.json()).results || [];
    }));
    return [...new Map(pages.flat().filter((m) => m.poster_path).map((m) => [m.id, m])).values()];
  }));
  // at most 80 films (2 rows × 2 pages × 20) and 40 series: one batch each
  const ratings = Object.fromEntries(await Promise.all(['movie', 'tv'].map(async (type) => {
    const ids = [...new Set(found.filter((_, i) => queries[i][1] === type).flat().map((m) => m.id))];
    if (!ids.length) return [type, {}];
    const { res, body } = await mdbBatch(env, type === 'tv' ? 'show' : 'movie', ids);
    if (!body) throw new Error(`MDBList ${res.status}`);
    return [type, body];
  })));
  // critics' scores required (a film: RT or Metacritic; a series: Metacritic, as RT's series scores can be 5 reviews'):
  // without them a fandom's votes alone fill the series' row (2026-12: K-dramas with "RT 100%", no Metacritic)
  const shown = new Set(); // a film once: the new-at-home row leaves out the year's best above it (when that row is kept)
  const rows = [];
  queries.forEach(([title, type], i) => {
    const cards = found[i]
      .map((m) => [m, ratings[type][m.id] || {}])
      .filter(([m, r]) => (r.metacritic > 0 || (type === 'movie' && r.tomatoes > 0)) && !shown.has(`${type}${m.id}`))
      .map(([m, r]) => [m, verdictOf(r)])
      .filter(([, v]) => v >= BEST_MIN)
      .sort((a, b) => b[1] - a[1])
      .slice(0, BEST_MAX);
    if (cards.length < BEST_FEWEST) return;
    for (const [m] of cards) shown.add(`${type}${m.id}`);
    rows.push([title, cards.map(([m, v]) => cardOf(m, type).with(5, v))]);
  });
  return rows;
}
const BEST_WAIT = 4000; // Home waits this long for a day's first build (it goes on, kept for the next Home)

async function home(request, env, ctx) {
  let rawBytes = 0;
  const country = new URL(request.url).searchParams.get('country') || '';
  const building = bestRows(env).catch((e) => (console.log('best', String(e)), null)); // a cache failure
  ctx?.waitUntil(building); // goes on past BEST_WAIT and a 502 below, and is kept
  const extra = Promise.all([ // beside TMDB's rows; each failing alone (never unhandled: a 502 below doesn't wait)
    top10Rows(env, ctx, country).catch((e) => (console.log('top10', String(e)), null)), // null: Home not kept
    serviceRows(env, ctx, country).catch((e) => (console.log('services', String(e)), { rows: [], done: false })),
    upTo(building, Number(env.BEST_WAIT) || BEST_WAIT, null)]); // null: still building, Home not kept
  const rows = await Promise.all(HOME_ROWS.map(async ([title, path]) => {
    try {
      const res = await tmdb(env, path);
      if (!res.ok) return null;
      const text = await res.text();
      rawBytes += new TextEncoder().encode(text).length;
      const items = [];
      for (const m of JSON.parse(text).results || []) {
        const type = m.media_type || path.split('/')[0]; // trending mixes in people: skipped below
        if ((type === 'movie' || type === 'tv') && m.poster_path) items.push(cardOf(m, type));
      }
      return [title, items];
    } catch {
      return null; // one failed row shouldn't blank the whole screen
    }
  }));
  const ok = rows.filter(Boolean);
  if (!ok.length) return corsError(request, 'TMDB unavailable.', 502);
  const [netflix, services, best] = await extra;
  // before TMDB's: what the country watches on Netflix and the others, then the best-reviewed
  ok.unshift(...(netflix || []), ...services.rows, ...(best || []));
  return new Response(JSON.stringify({ rows: ok }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': netflix && services.done && best ? 'max-age=3600' : 'no-store', // rows still coming: not kept (the stick serves a day-stale copy)
      'X-Raw-Bytes': String(rawBytes),
      'X-Services': services.from || 'built', // the services' rows from this location's cache or built now (measured: the Cache API works on workers.dev)
      ...corsHeaders(request),
    },
  });
}

// GET /card/movie/<tmdb id> or /card/tv/<tmdb id> -> lampa-native's film page, ready to draw (native.test.js):
// {name, original, line, overview, scores: [[label, text, 0-100]], seasons: [[label, text, 0-100]], imdb,
//  episodes: [[season, count]], people, cast: [[name, character, profile_path]], collection, parts: [Home card], next,
//  trailer, runtime, where, family, cert, similar: [Home card]}
// family: a family or children's title, the page asks for its parents' note (GET /notes); cert: its rating (certOf).
// cast: the first 12 with a photo. parts: the other films of its collection (TMDB, one more call), oldest first;
// a film not out yet without a poster is left out. next: the ids of the parts out after it and by today, by release
// date (the app's Next after How was it?: a year alone can't order Matrix Reloaded and Revolutions). trailer: its YouTube video ("" none). runtime: a film's minutes
// (0 unknown, a series): the page's "ends at 23:41". similar: More like this, TMDB's recommendations of it (the same
// call: appended), out already, with a poster, 50+ votes; at most 14.
// The verdict comes first in scores: the same weighted average as ratings-patch.js (keep the two in step).
const NORM = { tomatoes: 1, metacritic: 1, rogerebert: 25, imdb: 10, letterboxd: 20, kp: 10, trakt: 1, tmdb: 1, metacriticuser: 10 };
const WEIGHTS = { tomatoes: 4, metacritic: 3, imdb: 3, kp: 2, rogerebert: 1, trakt: 1, tmdb: 1, metacriticuser: 1, letterboxd: 0.5 };
// The verdict's number (0-100) from MDBList's ratings, null under 3 of them: a weighted average of each made 0-100.
function verdictOf(r) {
  const got = Object.keys(WEIGHTS).filter((k) => r[k] > 0);
  if (got.length < 3) return null;
  const sum = (f) => got.reduce((s, k) => s + f(k), 0);
  return Math.round(sum((k) => r[k] * NORM[k] * WEIGHTS[k]) / sum((k) => WEIGHTS[k]));
}
const VERDICTS = [[80, 'Excellent'], [70, 'Good'], [60, 'Decent'], [50, 'Mixed'], [0, 'Poor']];
const SHOW = [['imdb', 'IMDb', (v) => v.toFixed(1)], ['tomatoes', 'RT', (v) => v + '%'], ['metacritic', 'MC', String],
  ['letterboxd', 'LB', (v) => v.toFixed(1)]];

// Where to watch it in the country (?country=BG, the stick's Settings → Country), the page's line ready to draw:
// "On Netflix · Disney+" ("" none). TMDB's watch/providers is JustWatch's data (credited in Settings → About).
// Subscription and free services only (renting or buying it is what the sources are for), JustWatch's order, each
// service once: its ad tier, plan or resale on another store is the same service ("Netflix Standard with Ads",
// "Apple TV Amazon Channel", "Paramount Plus Essential", "Paramount+": US, GB, DE, measured 2026-11-28), at most 4.
const SERVICE_NAMES = { 'Amazon Prime Video': 'Prime Video', 'Disney Plus': 'Disney+', 'Apple TV Plus': 'Apple TV',
  'Paramount Plus': 'Paramount+' };
const TIER = / (standard |basic )?with ads$| with showtime$| (amazon|apple tv|roku premium) channel$|(?<=peacock) premium( plus)?$| essential$| kids$| free$/i;
const countryOf = (request) => {
  const c = new URL(request.url).searchParams.get('country') || '';
  return /^[A-Z]{2}$/.test(c) ? c : '';
};
// The rating on a family or children's title's parents' line ("PG", "TV-Y7"; "" none): the US one, else Britain's; a
// film's cinema one before its later releases'.
const FAMILY = [10751, 10762]; // TMDB's genres Family and (series) Kids
function certOf(m, type) {
  const of = (country) => {
    const list = (type === 'tv' ? m.content_ratings : m.release_dates)?.results || [];
    const c = list.find((x) => x.iso_3166_1 === country);
    const all = type === 'tv' ? [c?.rating] : [...(c?.release_dates || [])].sort((a, b) => Math.abs(a.type - 3)
      - Math.abs(b.type - 3)).map((x) => x.certification);
    return all.find((x) => x && x !== 'NR') || '';
  };
  return of('US') || of('GB');
}
function whereToWatch(p) {
  const names = new Map(); // a service's key ("paramount plus") -> its name, the first in JustWatch's order
  for (const s of [...(p?.flatrate || []), ...(p?.free || []), ...(p?.ads || [])]
    .sort((a, b) => (a.display_priority ?? 99) - (b.display_priority ?? 99))) {
    const base = String(s.provider_name || '').trim().replace(TIER, '');
    const name = SERVICE_NAMES[base] || base;
    const key = name.toLowerCase().replace(/\+/g, ' plus');
    if (name && !names.has(key)) names.set(key, name);
  }
  return names.size ? `On ${[...names.values()].slice(0, 4).join(' · ')}` : '';
}

async function filmCard(request, env, type, id) {
  const country = countryOf(request);
  const mdbType = type === 'tv' ? 'show' : 'movie';
  // release_dates: every country's, as watch/providers (a big film's ~30 KB parses in ~0.1 ms on a Mac)
  const [res, r] = await Promise.all([
    // watch/providers: every country's (no filter in an append): only asked with a country
    tmdb(env, `${type}/${id}`, '&append_to_response=credits,external_ids,videos,recommendations,'
      + (type === 'tv' ? 'content_ratings' : 'release_dates')
      + (country ? ',watch/providers' : '')),
    fetch(`https://api.mdblist.com/tmdb/${mdbType}/${id}?apikey=${env.MDBLIST_API_KEY}`, within())
      .then((x) => (x.ok ? x.json() : {})).then(ratingsOf).catch(() => ({})), // no scores beats no page
  ]);
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, res.status === 404 ? 404 : 502);
  const m = await res.json();

  const scores = [];
  const v = verdictOf(r);
  if (v != null) scores.push([VERDICTS.find(([min]) => v >= min)[1], String(v), v]);
  if (m.vote_average > 0 && scored(m)) scores.push(['TMDB', m.vote_average.toFixed(1), Math.round(m.vote_average * 10)]);
  for (const [k, label, f] of SHOW) if (r[k] > 0) scores.push([label, f(r[k]), Math.round(r[k] * NORM[k])]);

  const runtime = m.runtime > 0 ? `${m.runtime >= 60 ? Math.floor(m.runtime / 60) + 'h ' : ''}${m.runtime % 60}m` : '';
  const seasonCount = m.number_of_seasons > 0 ? `${m.number_of_seasons} season${m.number_of_seasons > 1 ? 's' : ''}` : '';
  const names = (list) => (list || []).map((p) => p.name).join(', ');
  const makers = type === 'tv' ? ['Created by', names(m.created_by)]
    : ['Director', names((m.credits?.crew || []).filter((p) => p.job === 'Director'))];
  const cast = names((m.credits?.cast || []).slice(0, 6));
  const name = m.title || m.name || '';
  const family = (m.genres || []).some((g) => FAMILY.includes(g.id));
  const original = m.original_title || m.original_name || '';
  const set = m.belongs_to_collection;
  const collection = set ? await tmdb(env, `collection/${set.id}`).then((x) => (x.ok ? x.json() : {})).catch(() => ({})) : {};
  const others = (collection.parts || []).filter((p) => p.poster_path && p.id !== Number(id))
    .sort((a, b) => (a.release_date || '9').localeCompare(b.release_date || '9'));
  const parts = others.map((p) => cardOf(p, 'movie'));
  const today = new Date().toISOString().slice(0, 10);
  const next = m.release_date ? others.filter((p) => p.release_date > m.release_date && p.release_date <= today)
    .map((p) => p.id) : [];

  // Its trailer (on each film's page, not a row of them; OK plays it in SmartTube): TMDB's YouTube
  // videos, an official Trailer first, then any Trailer, then a Teaser; the newest of the kind (a series' newest
  // season's). "" none.
  const kind = (v) => (v.type === 'Trailer' ? (v.official ? 0 : 1) : v.type === 'Teaser' ? 2 : 9);
  const trailer = (m.videos?.results || []).filter((v) => v.site === 'YouTube' && v.key && kind(v) < 9)
    .sort((a, b) => kind(a) - kind(b) || Date.parse(b.published_at) - Date.parse(a.published_at))[0]?.key || '';

  // the director first (follow a person, a director too), then the cast (a director who also
  // acts once, as the director)
  const directors = type === 'movie' ? (m.credits?.crew || []).filter((p) => p.job === 'Director') : [];
  const photos = [...directors.map((p) => ({ ...p, character: 'Director' })),
    ...(m.credits?.cast || []).filter((p) => !directors.some((d) => d.id === p.id))].filter((p) => p.profile_path)
    .slice(0, 12).map((p) => [p.name || '', p.character || '', p.profile_path, p.id || 0]); // id: OK opens /person
  return new Response(JSON.stringify({
    name,
    original: original === name ? '' : original,
    line: [(m.release_date || m.first_air_date || '').slice(0, 4), runtime, seasonCount, names(m.genres)]
      .filter(Boolean).join(' · '),
    overview: m.overview || '',
    scores,
    seasons: (m.seasons || []).filter((s) => s.season_number > 0 && s.vote_average > 0)
      .map((s) => [`S${s.season_number}`, s.vote_average.toFixed(1), Math.round(s.vote_average * 10)]),
    imdb: m.imdb_id || m.external_ids?.imdb_id || '', // for /streams; TV details carry it only in external_ids
    episodes: type === 'tv' ? (m.seasons || []).filter((s) => s.season_number > 0 && s.episode_count > 0)
      .map((s) => [s.season_number, s.episode_count]) : [],
    // the cast's names only when no one has a photo: else the photos row names them
    people: [makers[1] && `${makers[0]} ${makers[1]}`, !photos.length && cast && `Cast ${cast}`].filter(Boolean)
      .join(' · '),
    cast: photos,
    collection: parts.length ? collection.name || '' : '',
    parts,
    next,
    trailer,
    runtime: type === 'movie' && m.runtime > 0 ? m.runtime : 0,
    where: whereToWatch(m['watch/providers']?.results?.[country]),
    family,
    cert: family ? certOf(m, type) : '',
    similar: (m.recommendations?.results || []).filter((p) => p.poster_path && (p.vote_count || 0) >= VOTES_MIN
      && (p.release_date || p.first_air_date || '9') <= new Date().toISOString().slice(0, 10))
      .slice(0, 14).map((p) => cardOf(p, p.media_type || type)),
  }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'max-age=86400', // a day: MDBList allows 1,000 lookups a day
      ...corsHeaders(request),
    },
  });
}

// GET /person/<tmdb id> -> lampa-native's actor page (OK on a cast photo; its name and photo come from the cast):
// {line, about, rows: [[title, [Home card]]]}. Rows: Best rated, then the films and the series, newest first; a row with nothing
// is left out. Rows, not a sort switch: both orders on one page, the remote only goes down. Best rated is IMDb's
// weighted rating: votes pull a score toward 6.5 until there are a few hundred, so a 9.5 from 12 votes doesn't top
// a 7.0 from 4,000. Left out everywhere: not out yet (nothing to watch; they led Scarlett Johansson's films five
// deep), playing themselves or archive footage, talk, news and reality shows, a series they are in once (a guest:
// The Simpsons topped Pierce Brosnan's best), no poster, a title twice (two characters). One TMDB call.
const NOT_A_ROLE = /^(self|himself|herself|themselves)\b|archive footage/i;
const TALK = [10763, 10764, 10767]; // TMDB's News, Reality, Talk

// GET /season/<tv id>/<n> -> lampa-native's episode rows: {episodes: [[episode, name,
// runtime minutes, overview, still_path, air date, TMDB's vote_average x 10 (0: none)]]}, TMDB's en-US, kept a day at
// the edge. ?lang=RU (Story so far in the audio language): that language's name and overview for each episode TMDB has
// the overview translated for, else en-US.
async function seasonPage(request, env, id, n) {
  const code = new URL(request.url).searchParams.get('lang') || '';
  const lang = /^[A-Z]{2}$/.test(code) && code !== 'EN' ? new Intl.Locale(`und-${code}`).maximize().language : 'en';
  // the language's call failing must not take the en-US answer with it
  const [res, own] = await Promise.all([tmdb(env, `tv/${id}/season/${n}`), lang === 'en' ? null
    : tmdb(env, `tv/${id}/season/${n}`, '', lang).then((r) => (r.ok ? r.json() : null)).catch(() => null)]);
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, res.status === 404 ? 404 : 502);
  const told = new Map((own?.episodes || []).filter((e) => e.overview).map((e) => [e.episode_number, e]));
  // air_date: lampa-native's "Airs Tuesday, 10 Nov" on an episode not out yet (TMDB names it "Episode 4" till then)
  const episodes = ((await res.json()).episodes || []).map((e) => {
    const t = told.get(e.episode_number) || e;
    return [e.episode_number, t.name || e.name || '', e.runtime || 0, t.overview || '', e.still_path || '', e.air_date || '',
      Math.round((e.vote_average || 0) * 10)];
  });
  // en-US only because the language's call failed: kept 5 minutes, not a day
  const age = lang !== 'en' && !own ? 300 : 86400;
  return new Response(JSON.stringify({ episodes }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `max-age=${age}`, ...corsHeaders(request) },
  });
}

// A person's credits (TMDB's person/<id> with combined_credits): their roles, and for one known for directing (TMDB's
// known_for_department: Denis Villeneuve) what they directed first; not themselves or archive footage, no talk shows,
// not a series they are in once. Each title once (directed, when both).
function creditsOf(p) {
  const directed = p.known_for_department === 'Directing' ? (p.combined_credits?.crew || []).filter((m) => m.job === 'Director') : [];
  return [...new Map([...directed, ...(p.combined_credits?.cast || []).filter((m) => !NOT_A_ROLE.test(m.character || ''))]
    .filter((m) => !(m.genre_ids || []).some((g) => TALK.includes(g)) && !(m.media_type === 'tv' && m.episode_count < 2))
    .reverse().map((m) => [m.media_type + m.id, { ...m, directs: m.job === 'Director' }])).values()].reverse();
}
const creditDate = (m) => m.release_date || m.first_air_date || '';
// Their films dated after today, soonest first, [date, card, how]: directed ("directs"), or a lead role (TMDB's cast
// order 0-3, "stars"): what Coming up shows for a person you follow. Undated ones (actors' lists are full of projects
// that never come) wait for a date.
function upcomingOf(p, today) {
  return creditsOf(p).filter((m) => m.media_type === 'movie' && creditDate(m) > today && (m.directs || m.order <= 3))
    .sort((a, b) => creditDate(a).localeCompare(creditDate(b)))
    .map((m) => [creditDate(m), cardOf({ ...m, poster_path: m.poster_path || '' }, 'movie'), m.directs ? 'directs' : 'stars']);
}

async function personPage(request, env, id) {
  const res = await tmdb(env, `person/${id}`, '&append_to_response=combined_credits');
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, res.status === 404 ? 404 : 502);
  const p = await res.json();
  const today = new Date().toISOString().slice(0, 10);
  const all = creditsOf(p).filter((m) => m.poster_path);
  const roles = all.filter((m) => creditDate(m) && creditDate(m) <= today);
  const date = (m) => creditDate(m) || '9999';
  const newest = (type) => roles.filter((m) => m.media_type === type)
    .sort((a, b) => date(b).localeCompare(date(a))).map((m) => cardOf(m, type));
  const weighted = (m) => (m.vote_count * m.vote_average + 500 * 6.5) / (m.vote_count + 500);
  const best = roles.filter((m) => m.vote_count > 0).sort((a, b) => weighted(b) - weighted(a)).slice(0, 20)
    .map((m) => cardOf(m, m.media_type));
  // Coming ("Coming, then best rated"): dated after today, soonest first
  const coming = all.filter((m) => creditDate(m) > today).sort((a, b) => creditDate(a).localeCompare(creditDate(b)))
    .map((m) => cardOf(m, m.media_type));
  const born = p.birthday || '';
  const age = born && Number(today.slice(0, 4)) - Number(born.slice(0, 4)) - (today.slice(5) < born.slice(5) ? 1 : 0);
  const life = p.deathday ? `${born.slice(0, 4)}–${p.deathday.slice(0, 4)}` : born && `Born ${born.slice(0, 4)} (${age})`;
  return new Response(JSON.stringify({
    line: [p.known_for_department === 'Directing' && 'Director', life, p.place_of_birth].filter(Boolean).join(' · '),
    about: p.biography || '',
    rows: [['Coming', coming], ['Best rated', best], ['Films', newest('movie')], ['Series', newest('tv')]]
      .filter(([, cards]) => cards.length),
  }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=86400', ...corsHeaders(request) },
  });
}

// POST /mine/follow/<person id> or /mine/unfollow/<person id> (the CUB sign-in) -> 204. Following asks TMDB at once, so their coming films show in Coming up now; the hourly cron asks
// again a day later (refreshFollows).
async function follow(request, env, on, person) {
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  if (!env.DB) return corsError(request, 'No database.', 502);
  if (!on) {
    await env.DB.prepare('DELETE FROM follows WHERE who = ? AND person = ?').bind(who, Number(person)).run();
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  const res = await tmdb(env, `person/${person}`, '&append_to_response=combined_credits');
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, res.status === 404 ? 404 : 502);
  const p = await res.json();
  const coming = upcomingOf(p, new Date().toISOString().slice(0, 10));
  // followed already (another device): kept as it is, what was seen too
  await env.DB.prepare(`INSERT INTO follows (who, person, name, coming, known, t) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT (who, person) DO NOTHING`)
    .bind(who, Number(person), p.name || '', JSON.stringify(coming), JSON.stringify(coming.map(([, c]) => c[0])), Date.now())
    .run();
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// The hourly cron: each person followed asked of TMDB again once a day, FOLLOWS_FETCH a run (subrequests: For you takes
// 25 of the 50; not in the 04 UTC run, New in 4K's).
const FOLLOWS_FETCH = 10;
// "2026-12-18" → "18 Dec 2026" (fixed names: ICU's en-GB says "Sept" in some versions)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (d) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
async function refreshFollows(env, now) {
  // the longest waiting first; each asked is stamped, so one TMDB keeps failing (gone, merged) waits a day too
  const due = (await env.DB.prepare('SELECT person FROM follows WHERE t < ? GROUP BY person ORDER BY MIN(t) LIMIT ?')
    .bind(now - 86400e3, FOLLOWS_FETCH).all()).results.map((r) => r.person);
  if (!due.length) return;
  await env.DB.prepare('UPDATE follows SET t = ?1 WHERE person IN (SELECT value FROM json_each(?2))')
    .bind(now, JSON.stringify(due)).run();
  const today = new Date(now).toISOString().slice(0, 10);
  const failed = []; // a person gone from TMDB (404) isn't a failure of the job
  const got = new Map((await Promise.all(due.map((id) => tmdb(env, `person/${id}`, '&append_to_response=combined_credits')
    .then((res) => (res.ok ? res.json() : (res.status !== 404 && failed.push(`person ${id} TMDB ${res.status}`), null)))
    .then((p) => p && [id, p]).catch((e) => (failed.push(`person ${id}: ${e?.message ?? e}`), null))))).filter(Boolean));
  // by the id asked (TMDB may answer a merged person's own); 4 D1 queries in all (the free plan: 50 a run)
  const rows = (await env.DB.prepare('SELECT who, person, known FROM follows WHERE person IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify([...got.keys()])).all()).results;
  const told = [], updates = [];
  for (const r of rows) {
    const p = got.get(r.person);
    const coming = upcomingOf(p, today);
    // a film dated that wasn't seen before is news (What's new) for each account following them, once; known keeps
    // the ones before too (a film whose date goes and comes back isn't news twice)
    const known = new Set(JSON.parse(r.known || '[]'));
    for (const [date, c] of coming.filter(([, x]) => !known.has(x[0]))) {
      told.push({ who: r.who, key: `film:${c[0]}`, t: now, card: JSON.stringify(c), head: p.name || '',
        line: `New film: ${c[2]} · ${shortDate(date)}` });
      known.add(c[0]);
    }
    updates.push({ who: r.who, person: r.person, name: p.name || '', coming: JSON.stringify(coming), known: JSON.stringify([...known]) });
  }
  if (told.length) {
    await env.DB.prepare(`INSERT INTO news (who, key, t, card, head, line) SELECT value->>'who', value->>'key', value->>'t',
        value->>'card', value->>'head', value->>'line' FROM json_each(?) WHERE true ON CONFLICT (who, key) DO NOTHING`)
      .bind(JSON.stringify(told)).run();
  }
  if (updates.length) {
    await env.DB.prepare(`UPDATE follows SET name = u.value->>'name', coming = u.value->>'coming', known = u.value->>'known'
        FROM json_each(?) u WHERE follows.who = u.value->>'who' AND follows.person = u.value->>'person'`)
      .bind(JSON.stringify(updates)).run();
  }
  failedJob(failed);
}

// The genres /discover/<slug> takes: [TMDB's film genre id, its series genre id or a keyword]. TMDB keeps films' and
// series' genres apart (a series has Sci-Fi & Fantasy, no Horror): series of a genre they lack come by TMDB's keyword
// (horror: Supernatural, Stranger Things; thriller: You, Mindhunter), without anime (keywords bring Death Note to
// horror, Ranma to romance; Animation has its page). (The app's genre page once had a /genre/<slug> of its own, 30
// TMDB calls: /discover with its filters replaced it, and nothing called it.)
const GENRE_PAGES = {
  action: [28, 10759], adventure: [12, 10759], animation: [16, 16], comedy: [35, 35], crime: [80, 80],
  documentary: [99, 99], drama: [18, 18], family: [10751, 10751], fantasy: [14, 10765],
  history: [36, 'with_keywords=15126'], horror: [27, 'with_keywords=315058'], kids: [0, 10762],
  music: [10402, 'with_keywords=283297'], mystery: [9648, 9648], romance: [10749, 'with_keywords=9840'],
  'science-fiction': [878, 10765], thriller: [53, 'with_keywords=316362'], war: [10752, 10768], western: [37, 37],
};

// GET /discover/<genre slug>?type=movie|tv&years=<decade: 2010, or "older": before 1980>&country=<ISO code>&score=<60-90>
// &sort=best|popular|new&page=<n> -> {cards: [Home card], pages}: a genre with filters, TMDB's
// discover, 20 a page. Best rated: a floor of 300 votes (a decade or a country holds fewer well-known titles), popular: 50, new: the newest out first (10). Nothing not out yet, no talk shows; series of a genre
// TMDB lacks by keyword (GENRE_PAGES). A day in the edge cache.
const SORTS = { best: ['vote_average.desc', 300], popular: ['popularity.desc', 50], new: ['DATE.desc', 10] };
async function discover(request, env, slug) {
  const q = new URL(request.url).searchParams;
  const type = q.get('type') === 'tv' ? 'tv' : 'movie';
  const id = GENRE_PAGES[slug]?.[type === 'movie' ? 0 : 1];
  if (!id) return corsError(request, 'No such genre.', 404);
  const date = type === 'movie' ? 'primary_release_date' : 'first_air_date';
  const today = new Date().toISOString().slice(0, 10);
  const years = q.get('years') || '';
  const decade = /^(19[89]0|20[0-2]0)$/.test(years) ? Number(years) : 0;
  const lte = years === 'older' ? '1979-12-31' : decade ? [`${decade + 9}-12-31`, today].sort()[0] : today;
  const [sort, votes] = SORTS[Object.hasOwn(SORTS, q.get('sort')) ? q.get('sort') : 'best'];
  let query = `&include_adult=false&${typeof id === 'number' ? `with_genres=${id}` : id}&without_genres=`
    + `${(typeof id === 'number' ? TALK : [...TALK, 16]).join('|')}&${date}.lte=${lte}&sort_by=${sort.replace('DATE', date)}`
    + `&vote_count.gte=${votes}&page=${Math.min(500, Math.max(1, Number(q.get('page')) || 1))}`;
  if (decade) query += `&${date}.gte=${decade}-01-01`;
  if (/^[A-Z]{2}$/.test(q.get('country') || '')) query += `&with_origin_country=${q.get('country')}`;
  if (/^[5-9]0$/.test(q.get('score') || '')) query += `&vote_average.gte=${Number(q.get('score')) / 10}`;
  const res = await tmdb(env, `discover/${type}`, query);
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, 502); // not cached: the next ask tries again
  const o = await res.json();
  return new Response(JSON.stringify({ cards: (o.results || []).filter((m) => m.poster_path).map((m) => cardOf(m, type)),
    pages: Math.min(500, o.total_pages || 0) }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=86400', ...corsHeaders(request) },
  });
}

// GET /torbox (the stick's X-Play-Token) -> {plan: "Pro", torrents: 37}: the TorBox account the worker plays from,
// for the app's Settings. TorBox down → 502.
const PLANS = ['Free', 'Essential', 'Pro', 'Standard'];
async function torboxAccount(request, env) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  try {
    const [me, list] = await Promise.all([torboxApi(env, '../user/me'), torboxApi(env, 'mylist?bypass_cache=true')]);
    if (!me.data) throw new Error('no account');
    await keepPlan(env, me.data);
    return new Response(JSON.stringify({ plan: PLANS[me.data.plan] || String(me.data.plan), torrents: (list.data || []).length }), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
    });
  } catch {
    return corsError(request, 'TorBox unavailable.', 502);
  }
}

// POST /torbox/drop/<info hash> (the stick's token): the torrent with that hash leaves the TorBox account, for a tool
// that added one it no longer needs (a release it picked and then passed over). -> {deleted: true|false} (false: not
// in the account); TorBox refusing or down -> 502.
async function torboxDrop(request, env, hash) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  try {
    const t = (await accountTorrents(env)).find((x) => String(x.hash).toLowerCase() === hash);
    if (t) {
      const r = await torboxApi(env, 'controltorrent', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ torrent_id: t.id, operation: 'delete' }) });
      if (r?.success !== true) throw new Error('refused');
    }
    await env.DB?.prepare('DELETE FROM added WHERE hash = ?').bind(hash).run(); // the night has nothing left to do
    return new Response(JSON.stringify({ deleted: Boolean(t) }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) } });
  } catch {
    return corsError(request, 'TorBox unavailable.', 502);
  }
}

// GET /notes/movie/<tmdb id>/<facts|ending|parents>?lang=RU -> the note home-server/film_notes.py wrote from the film's
// Wikipedia article (notes.sql), 404 when there is none yet (the app asks the home server then); POST: the home server
// keeps one. For the stick and the home server (X-Play-Token).
const NOTE_NONE_KEEP = 30 * 86400e3; // an article may come, or grow
const NOTE_MAX = 8192; // characters
async function notes(request, env, type, id, kind) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env.DB) return corsError(request, 'No database.', 503);
  const lang = new URL(request.url).searchParams.get('lang') || 'EN';
  if (!/^[A-Z]{2}$/.test(lang)) return corsError(request, 'Bad language.', 400);
  if (request.method === 'GET') {
    const row = await env.DB.prepare('SELECT value, t FROM notes WHERE type = ? AND id = ? AND kind = ? AND lang = ?')
      .bind(type, Number(id), kind, lang).first();
    if (!row || (row.t < Date.now() - NOTE_NONE_KEEP && JSON.parse(row.value).none)) return corsError(request, 'No note.', 404);
    return new Response(row.value, { headers: { 'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', ...corsHeaders(request) } });
  }
  const value = await request.json().catch(() => null);
  const text = JSON.stringify(value);
  // what the app reads of it (Note.parse): the facts' or items' texts; the ending's parts
  const said = { facts: value?.facts, parents: value?.items,
    ending: value?.shows && [value.shows, value.makers, value.fans].filter((x) => x !== undefined) }[kind];
  const whole = Array.isArray(said) && said.length > 0 && said.every((x) => typeof x?.text === 'string');
  if (typeof value?.article !== 'string' || !(whole || value.none === true) || text.length > NOTE_MAX) {
    return corsError(request, 'Bad note.', 400);
  }
  await env.DB.prepare(`INSERT INTO notes (type, id, kind, lang, value, t) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (type, id, kind, lang) DO UPDATE SET value = excluded.value, t = excluded.t`)
    .bind(type, Number(id), kind, lang, text, Date.now()).run();
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// GET /recap/<tv id>/<season>/<episode>?lang=Russian -> {text}: Story so far's "Previously", the series up to that
// episode (the last one watched), written by a free Workers AI model (RECAPS) and kept in D1 (recaps.sql) per episode
// and language. What it reads: English Wikipedia's episode summaries of that season and the one before (TMDB's
// Wikidata id → the enwiki article → the season's page, else the series' or its list of episodes), TMDB's overview for
// an episode it has none of; only episodes up to that one, so it can't tell what comes after. An answer with a word
// written in capitals that the summaries don't have (a made-up name, or one from what the model knows of later seasons)
// is refused: 502, nothing kept, asked again next time; one written while a Wikipedia or TMDB read failed is sent, not
// kept (Wikipedia's lines of the season watched dropped when TMDB's read of it failed: their numbers can't be checked),
// and none is written (502) when that leaves nothing of the season being watched. None either (404) when the
// summaries have nothing of that season yet (its E1 on the night it airs), and 503 (Retry-After: 00:00 UTC) when Workers
// AI's daily free allowance is used up (none of today's calls could answer); one written while the last episode watched
// has no summary is sent, not kept. An answer cut off (finish_reason length) or shorter than RECAP_MIN (a refusal:
// "I'm sorry, but I can't help with that.") is none. A kept one expires after RECAP_KEEP_MS, so a wrong one is written
// again.
// For the stick (X-Play-Token).
// gpt-oss-120b (in the account's catalog 2026-12-28): free in Workers AI's daily allowance (~300 neurons a recap of 10k).
const RECAPS = '@cf/openai/gpt-oss-120b';
const RECAP_MS = 45000; // each model call (a reasoning model: 3-44 s seen)
const RECAP_ALL = 140000; // the whole route (reads and three model calls at most): the stick waits 150 s
const RECAP_SOURCE_MAX = 30000; // characters of summaries, the oldest dropped first
const RECAP_KEEP_MS = 30 * 86400000; // a kept recap is written again after 30 days
const RECAP_SPENT = new Error('Workers AI daily allowance used up');
// ~150 words: 300+ characters; Chinese, Japanese, Korean ~200 (voice-claude.py's old floor). Shorter: a refusal, a stub
const recapMin = (lang) => (/^(Chinese|Japanese|Korean|Cantonese)\b/.test(lang) ? 120 : 300);
const WIKI = { headers: { 'User-Agent': 'lampa-native (https://github.com/fedossayenko/lampa-native)' } }; // Wikimedia refuses none
const RECAP_PROMPT = [
  'You write a short "Previously on" recap for a viewer who is about to go on with a TV series.',
  'Use ONLY the episode summaries given. They end at the last episode the viewer watched: never tell, hint at or guess anything after it.',
  'Never add a name, place or fact that is not in the summaries.',
  'About 150 words of plain prose, no headings or lists: the main threads, the last episodes in the most detail, and where things stand at the end.',
  'Answer with the recap only.',
].join('\n');
const recapTranslate = (lang) => `Translate this TV series recap into ${lang}. Keep its meaning exactly and add nothing; `
  + `write the names as they are usually written in ${lang}. Answer with the translation only.`;

async function recap(request, env, id, season, episode) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env.DB || !env.AI) return corsError(request, 'No database or model.', 500); // 503: the allowance used up
  const lang = new URL(request.url).searchParams.get('lang') || 'English';
  if (!/^\p{L}[\p{L} -]{1,29}$/u.test(lang)) return corsError(request, 'Bad language.', 400); // "Norwegian Bokmål"
  const answer = (text) => voiceAnswer(request, { text });
  const keptIn = async (l) => (await env.DB.prepare('SELECT text FROM recaps WHERE id = ? AND season = ? AND episode = ? AND lang = ?'
    + ' AND t > ?').bind(id, season, episode, l, Date.now() - RECAP_KEEP_MS).first())?.text;
  // the expired ones go when a new one is kept
  // (one D1 call); a failed write (a D1 error, its daily limit) is logged and the text still sent
  const keep = async (l, text) => {
    try {
      await env.DB.batch([env.DB.prepare('DELETE FROM recaps WHERE t <= ?').bind(Date.now() - RECAP_KEEP_MS),
        env.DB.prepare('INSERT OR REPLACE INTO recaps (id, season, episode, lang, text, t) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(id, season, episode, l, text, Date.now())]);
    } catch (err) {
      console.log('recap not kept', id, season, episode, l, String(err));
    }
  };
  const kept = await keptIn(lang);
  if (kept) return answer(kept);
  try {
    const until = Date.now() + RECAP_ALL;
    // the English one, kept as soon as it passes: another language, or a translation that failed, costs a translation only
    let en = lang === 'English' ? null : await keptIn('English');
    let whole = true; // a recap written while a read failed is sent but not kept, nor its translation
    if (!en) {
      const made = await recapEnglish(env, id, season, episode, until);
      if (made.error) return corsError(request, made.error, made.status);
      ({ text: en, whole } = made);
      if (whole) await keep('English', en);
    }
    const text = lang === 'English' ? en : await recapRun(env, recapTranslate(lang), en, until);
    if (text.length < recapMin(lang)) {
      console.log('recap translation refused', id, season, episode, lang, text.slice(0, 200) || 'no answer');
      return corsError(request, 'No recap.', 502);
    }
    if (lang !== 'English' && whole) await keep(lang, text);
    return answer(text);
  } catch (err) {
    if (err !== RECAP_SPENT) throw err;
    // the model's daily allowance used up (seen 2026-12-28: a day of tests spent it, every recap not kept failed as "No
    // recap."): said so, and when it comes back (00:00 UTC)
    console.log('recap: Workers AI allowance used up today', id, season, episode, lang);
    const res = corsError(request, 'Recaps are used up for today.', 503);
    res.headers.set('Retry-After', String(Math.ceil((86400000 - (Date.now() % 86400000)) / 1000)));
    return res;
  }
}

// The English recap (recap's), checked against its source: {text, whole}, whole when every read it needed came (so it
// may be kept); {status, error} when there is none. until: Date.now()'s
// time everything must end by.
async function recapEnglish(env, id, season, episode, until) {
  const left = (most) => Math.max(1, Math.min(most, until - Date.now()));
  const seasons = season > 1 ? [season - 1, season] : [season];
  const json = (r) => (r.ok ? r.json() : null);
  const [show, ...tmdbSeasons] = await Promise.all([tmdb(env, `tv/${id}`, '&append_to_response=external_ids'),
    ...seasons.map((k) => tmdb(env, `tv/${id}/season/${k}`))].map((p) => p.then(json).catch(() => null)));
  if (!show) return { status: 502, error: 'TMDB unavailable.' };
  const wikiRead = await wikiSeasons(show.external_ids?.wikidata_id, seasons, left, show.number_of_seasons);
  const wiki = wikiRead.got;
  // a season TMDB didn't give (an error, a timeout) is a failed read too: its summaries may be what is missing
  const failed = wikiRead.failed || tmdbSeasons.some((s) => !s);
  const lines = [];
  let lastTold = false; // the last episode watched has a summary
  seasons.forEach((k, i) => {
    const told = new Map((tmdbSeasons[i]?.episodes || []).map((e) => [e.episode_number, e]));
    let own = wiki.get(k) || new Map();
    // Wikipedia numbering the season otherwise (a double episode TMDB splits): its E2 may be TMDB's E3, a spoiler
    if (told.size && own.size && Math.max(...told.keys()) !== Math.max(...own.keys())) {
      console.log('recap numbering', id, k, Math.max(...told.keys()), Math.max(...own.keys()));
      own = new Map();
    }
    // the season watched without TMDB's (a failed read): Wikipedia's numbers can't be checked, so none of it (its E2
    // may be TMDB's E3); nothing left of that season → 502
    if (k === season && !tmdbSeasons[i]) own = new Map();
    const last = k === season ? episode : Math.max(0, ...told.keys(), ...own.keys());
    for (let e = 1; e <= last; e++) {
      const wiki = own.get(e), tm = told.get(e);
      const theirs = wiki?.summary && !otherTitles(wiki.title, tm?.name) ? wiki.summary : '';
      const summary = theirs || tm?.overview || '';
      const name = tm?.name || wiki?.title || '';
      if (summary) lines.push(`Season ${k}, episode ${e}${name ? ` "${name}"` : ''}: ${summary}`);
      if (summary && k === season && e === episode) lastTold = true;
    }
  });
  // nothing of the season being watched: a recap of the season before would be the wrong one (a read failed: 502, else
  // nothing is told of it yet, 404)
  if (!lines.some((l) => l.startsWith(`Season ${season},`))) {
    return failed ? { status: 502, error: 'Sources unavailable.' } : { status: 404, error: 'Nothing to tell it from.' };
  }
  while (lines.length > 1 && lines.join('\n').length > RECAP_SOURCE_MAX) lines.shift();
  const source = `${show.name} (${(show.first_air_date || '').slice(0, 4)}), up to season ${season}, episode ${episode}.\n\n`
    + lines.join('\n');
  // one more go when it used words the summaries don't have (seen: "Miss Huang" for their "Ms. Huang"), told which
  let en = await recapRun(env, RECAP_PROMPT, source, until);
  let made = en ? unsourced(en, source) : [];
  if (made.length) {
    console.log('recap again', id, season, episode, made.join(' '));
    en = await recapRun(env, `${RECAP_PROMPT}\nThese words are not in the summaries, leave them out: ${made.join(', ')}.`, source, until);
    made = en ? unsourced(en, source) : [];
  }
  if (en.length < recapMin('English') || made.length) {
    console.log('recap refused', id, season, episode, made.join(' ') || en.slice(0, 200) || 'no answer');
    return { status: 502, error: 'No recap.' };
  }
  // written without a source that failed to come, or without the last episode's summary: sent, but not kept (asked
  // again next time)
  return { text: en, whole: !failed && lastTold };
}

// RECAPS' answer as text, '' on a failure or past RECAP_MS; throws RECAP_SPENT when Workers AI's daily allowance is used
// up (none of the calls after it could answer). Low reasoning (reasoning_effort: Workers AI's chat format
// takes that one; {reasoning: {effort}} was ignored): measured 2026-12-28, a translation 9 s → 5 s, as good.
async function recapRun(env, system, user, until) {
  const ms = Math.min(RECAP_MS, until - Date.now());
  if (ms <= 0) return '';
  const { o, said, spent } = await readsRun(env, [{ role: 'system', content: system }, { role: 'user', content: user }], 4000,
    ms, { model: RECAPS, reasoning_effort: 'low' });
  if (spent) throw RECAP_SPENT;
  if (o?.choices?.[0]?.finish_reason === 'length') return ''; // cut off: half a recap
  return typeof said === 'string' ? said.trim() : '';
}

// Whether an episode's Wikipedia title and TMDB's name are clearly two episodes (Wikipedia's numbers shifted): neither
// holds the other and they share no word of 3+ letters ("Chapter", "Part" and "Episode" aside). A missing one, or
// TMDB's "Episode 3" placeholder, tells nothing.
function otherTitles(a, b) {
  const words = (s) => (s || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const [x, y] = [words(a), words(b)];
  if (!x.length || !y.length || /^episode \d+$/.test(y.join(' '))) return false;
  const [s, t] = [x.join(' '), y.join(' ')];
  if (s.includes(t) || t.includes(s)) return false;
  const plain = (w) => w.length >= 3 && !['chapter', 'part', 'episode', 'the', 'and'].includes(w);
  return !x.filter(plain).some((w) => y.includes(w));
}

// The words of text written with a capital that the source doesn't have: a name the model made up, or brought from
// what it knows of the series (maybe from after the last episode watched). "Zed kills Bo." is refused; what isn't a
// new name is let through (seen refused live, Loki S2 E3: "Lokis", "God of Mischief", "Keeper"):
// - a word of the source in any case ("Void" for their "void"), its plural or possessive ("Lokis", "Loki's", "Keeper"
//   for "Time-Keepers");
// - a title (RECAP_TITLES), and the word after a capitalised one and "of", "in" or "from" ("God of Mischief", "King
//   in the North"; not "his brother in Asgard", "the doctor from Boston");
// - an acronym (3-6 letters) of a run of capitalised source words ("TVA" for "Time Variance Authority", "BLT" for
//   "Bureau of Lost Time"; not "FBI" for "finds brutal intruders"), and words written with capitals whose initials
//   are an acronym (3-6 letters) of the source ("Time Variance Authority" for "TVA"; not "Emily Rose" for "ER", nor
//   "Thor, Vision and Alfred" for "TVA": punctuation ends a run, "and" joins in the source's runs, never the answer's).
// A sentence's first word is capitalised anyway: a common opener (RECAP_OPENERS: "Along", "Tensions", "Rescued")
// passes too, and one of 6+ letters that starts as a word the source writes in lower case ("Determined" for
// "determines"); "Emily" with no Emily in the source is refused. Sentences end at . ! ? … or : and any closing quote
// or bracket, not at the dot of "Dr." or "Mr."; after "St." (a street, or a sentence's end) an opener passes too.
const RECAP_OPENERS = new Set(('a after again all alone along also although amid an and angry anyway as at back '
  + 'because before betrayed both broken but by convinced desperate despite determined during each earlier elsewhere '
  + 'even eventually every everyone everything faced feeling finally following for from furious grieving haunted '
  + 'having he her here his hoping how however i if in injured instead it its just last later left like many '
  + 'meanwhile more most much my next no not nothing now once one only other our out over previously realizing '
  + 'reeling rescued seeking shaken she shocked since so some soon still suddenly tension tensions that the their '
  + 'them then there these they things this those though throughout to together torn trapped trouble ultimately '
  + 'unable under unaware until upon we what when where whether which while who whose why with within without '
  + 'worse wounded yet you').split(' '));
const RECAP_TITLES = new Set(('agent aunt baron boss brother captain chancellor chief colonel commander commissioner '
  + 'councillor count countess dame detective director doctor dr duchess duke emperor empress father general god '
  + 'goddess governor grandfather grandma grandmother grandpa judge king lady lieutenant lord madam major master mayor '
  + 'minister miss mother mr mrs ms officer pope president prince princess professor queen saint senator sergeant '
  + 'sheriff sir sister uncle').split(' '));
const RECAP_JOINS = new Set(['of', 'the', 'and', 'for', 'de']); // inside a name: "Battle of New York"
// a word and the singulars it may have: "lokis" -> loki, "stories" -> story, "valkyries" -> valkyrie, "witches" ->
// witch, "keepers" -> keeper; "boss" stays
const singulars = (w) => {
  if (w.length <= 3 || !/[^s]s$/.test(w)) return [w];
  const out = [w, w.slice(0, -1)];
  if (/(?:[sxzo]|ch|sh)es$/.test(w)) out.push(w.slice(0, -2)); // witches, bosses, heroes; not Jones -> "jon"
  if (/ies$/.test(w) && w.length > 4) out.push(`${w.slice(0, -3)}y`);
  return out;
};
const capital = (w) => /^\p{Lu}/u.test(w || '');
// the initials of runs of words written with capitals and of each part of them (joins inside skipped): "The Time
// Variance Authority" -> TTVA, TVA, VA… Punctuation ends a run ("Thor, Vision"), and "and" joins only when and is
// set (in the source, not in an answer).
function recapInitials(sentence, and = true) {
  const out = [];
  let run = [];
  const end = () => {
    for (let a = 0; a < run.length; a++) {
      for (let b = a + 2; b <= Math.min(run.length, a + 6); b++) {
        const at = run.slice(a, b);
        out.push({ at, initials: at.map((x) => sentence[x][0]).join('').toUpperCase() });
      }
    }
    run = [];
  };
  sentence.forEach((w, i) => {
    if (capital(w) && !/^\p{Lu}{2,}$/u.test(w)) run.push(i);
    else if (!(run.length && RECAP_JOINS.has(w) && (w !== 'and' || and))) end();
  });
  end();
  return out;
}
// whether s[i] follows a capitalised title and "of", "in" or "from" (and "the"): "God of Mischief", "King in the North";
// not a title opening the sentence, capitalised anyway ("Father from Boston waits")
const titled = (s, i) => {
  const at = s[i - 1] === 'the' ? i - 2 : i - 1;
  return at >= 2 && ['of', 'in', 'from'].includes(s[at]) && capital(s[at - 1]) && RECAP_TITLES.has(s[at - 1].toLowerCase());
};
function unsourced(text, source) {
  const split = (t) => t.split(/(?<!(?:^|[^\p{L}])(?:Dr|Mr|Mrs|Ms|St|Prof))[.!?…:]+["”’')\]]*\s+|\n+/u)
    .map((x) => {
      const t = x.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}'’-]/gu) || []; // words, and punctuation that ends a run
      while (t.length && !/[\p{L}\p{N}]/u.test(t[0])) t.shift();
      return t;
    });
  const words = source.match(/[\p{L}\p{N}]+/gu) || [];
  const known = new Set(words.flatMap((w) => singulars(w.toLowerCase())));
  const stems = new Set(words.filter((w) => w.length >= 5 && !capital(w)).map((w) => w.slice(0, 5)));
  const acronyms = new Set(words.filter((w) => /^\p{Lu}{3,6}$/u.test(w)));
  let phrases; // built on the first all-capitals word that needs it: most answers have none
  const sourced = (w) => singulars(w.toLowerCase()).some((x) => known.has(x) || RECAP_TITLES.has(x))
    || (/^\p{Lu}{3,6}$/u.test(w)
      && (phrases ??= new Set(split(source).flatMap((s) => recapInitials(s)).map((r) => r.initials))).has(w));
  const opener = (w) => RECAP_OPENERS.has(w.toLowerCase()) || (w.length >= 6 && stems.has(w.slice(0, 5).toLowerCase()));
  return split(text).flatMap((s) => {
    // an opener's capital is the sentence's, not a name's: no initial of a spelt acronym ("Then Victor Adams" isn't TVA)
    const spelt = new Set(recapInitials(s, false).filter((r) => acronyms.has(r.initials)
      && !(r.at[0] === 0 && RECAP_OPENERS.has(s[0].toLowerCase()))).flatMap((r) => r.at));
    return s.filter((w, i) => {
      const first = i === 0 || (s[i - 1] === '.' && s[i - 2] === 'St');
      return w.length > 1 && capital(w) && !(first && opener(w)) && !sourced(w) && !spelt.has(i) && !titled(s, i);
    });
  });
}

// The seasons' episodes from the English Wikipedia: {got: Map(season -> Map(episode -> {title, summary})), failed}, a
// season it has none for left out; failed when a read failed (what the others gave is still in got). Three
// subrequests at most (Wikidata, the seasons' pages, the series' page and its list); a page's wikitext is 50-200 KB,
// parsed here in ~1 ms (measured on The Office's, Foundation's, Slow Horses'), whole pages only asked when the seasons'
// own have nothing. left(ms): what is left of the route's time, at most ms. count: TMDB's number of seasons.
// Fail closed: a page's summaries are taken for season k only when k is certain: the page has "Season k" / "Series k"
// headings (its section, any level), or else it was reached from one season's title asked ("Show season 2", even
// through a redirect to "Show: Subtitle"; not through one to a section) and from no other season's, or else the show
// has one season. Anything else ("Season One", "Part 2", a multi-season page with no headings, a number repeated in a
// section) gives none for it, and TMDB's overviews stand in.
// Namesakes: the pages are taken in the order of the titles asked (the article's own first), and one reached only
// through a title without the article's "(American TV series)" ("The Office series 2", the British one, or "List of
// Show episodes") only when its lead links to the article.
async function wikiSeasons(qid, seasons, left, count) {
  const got = new Map();
  // JSON from url, null on a failure (a timeout, an error status, a bad body): then failed, and what was read kept
  let failed = false;
  // an API error comes as HTTP 200 with {error: {code}} (maxlag, internal_api_error_*): a failed read too
  const read = (url) => fetch(url, { ...WIKI, ...within(left(8000)) }).then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((j) => (j?.error ? Promise.reject(j.error.code || 'error') : j))
    .catch((e) => { console.log('wiki', url.slice(0, 80), String(e)); failed = true; return null; });
  if (!/^Q\d+$/.test(qid || '')) return { got, failed };
  const wd = await read(`https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=sitelinks`
    + `&sitefilter=enwiki&ids=${qid}`);
  const title = wd?.entities?.[qid]?.sitelinks?.enwiki?.title;
  if (!title) return { got, failed };
  const base = title.replace(/ \([^)]*\)$/, ''); // "Foundation (TV series)": "Foundation season 2"
  // the seasons' own pages (one may lead to the series' page, at its section), then the series' page and its list
  const linked = new RegExp(`\\[\\[\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ _]')}\\s*[|\\]]`);
  const ofSeason = new Map(seasons.flatMap((k) => [`${title} season ${k}`, `${base} season ${k}`, `${base} series ${k}`]
    .map((t) => [t, k])));
  for (const titles of [[...ofSeason.keys()], [title, `List of ${title} episodes`, `List of ${base} episodes`]]) {
    if (seasons.every((k) => got.has(k))) break;
    const asked = [...new Set(titles)];
    const res = await read('https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&redirects=1'
      + `&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(asked.join('|'))}`);
    if (!res) break;
    const query = res.query || {};
    // where each title asked leads (normalized, then redirected), and so each page's first title asked
    const to = new Map([...(query.normalized || []), ...(query.redirects || [])].map((r) => [r.from, r]));
    // -> [page, whether a redirect on the way went to a section of it]
    const lead = (t) => {
      let section = false;
      for (let i = 0; i < 5 && to.has(t); i++) { section ||= Boolean(to.get(t).tofragment); t = to.get(t).to; }
      return [t, section];
    };
    const rank = new Map(), own = new Set(), claims = new Map(); // page -> the seasons whose titles led to it whole
    asked.forEach((t, i) => {
      const [p, section] = lead(t);
      if (!rank.has(p)) rank.set(p, i);
      if (t.includes(title)) own.add(p);
      if (ofSeason.has(t) && !section) claims.set(p, new Set([...(claims.get(p) || []), ofSeason.get(t)]));
    });
    const pages = (query.pages || []).filter((p) => rank.has(p.title)).sort((a, b) => rank.get(a.title) - rank.get(b.title));
    for (const page of pages) {
      const text = page.revisions?.[0]?.slots?.main?.content;
      if (!text || !(base === title || own.has(page.title) || page.title.includes(title)
        || linked.test(text.split(/\n==/)[0]))) continue;
      const heads = seasonHeads(text), claimed = [...(claims.get(page.title) || [])];
      for (const k of seasons) {
        const whole = !heads.length && (claimed.length ? claimed.length === 1 && claimed[0] === k : count === 1 && k === 1);
        if (got.has(k) || !(heads.length || whole)) continue;
        const found = wikiEpisodes(whole ? [text] : heads.filter((h) => h.n === k).map((h) => text.slice(h.at, h.end)));
        if (found.size) got.set(k, found);
      }
    }
  }
  return { got, failed };
}

// A page's "Season n" / "Series n" headings, any level: [{n, level, at (where its line ends), end (the next heading
// of its level or above)}].
function seasonHeads(text) {
  const all = [...text.matchAll(/^(=+)([^=\n].*)$/gm)].map((h) => ({ level: h[1].length, line: h[2], index: h.index,
    at: h.index + h[0].length }));
  return all.flatMap((h, i) => {
    const n = Number(h.line.match(/^\s*(?:Season|Series)\s+(\d+)\b/)?.[1]);
    if (!n) return [];
    const next = all.slice(i + 1).find((o) => o.level <= h.level);
    return [{ n, at: h.at, end: next ? next.index : text.length }];
  });
}

// The {{Episode list}} templates (and /sublist's) of a season in a page's wikitext: in parts, a season's (the whole
// page, or its "Season n" / "Series n" sections), the first that has summaries (Reception's "Season 1" has none). A
// number read twice in it (the numbers restart: parts, seasons under other headings): none, fail closed.
// -> Map(episode number -> {title, summary}), plain text; numbered entries with no summary too (summary ''), so its
// highest number is the season's count as Wikipedia has it.
function wikiEpisodes(parts) {
  for (const part of parts) {
    const found = new Map(), seen = new Set();
    for (let at = part.indexOf('{{Episode list'); at >= 0; at = part.indexOf('{{Episode list', at + 2)) {
      const p = templateParams(part, at);
      const number = episodeNumber(p, 'EpisodeNumber2') || episodeNumber(p, 'EpisodeNumber');
      if (number && seen.has(number)) return new Map();
      seen.add(number);
      const summary = plain(p.ShortSummary || '');
      const title = p.Title ?? Object.keys(p).filter((k) => /^Title_\d+$/.test(k)).map((k) => p[k]).join(' / ');
      if (number) found.set(number, { title: plain(title || ''), summary });
    }
    if ([...found.values()].some((x) => x.summary)) return found;
  }
  return new Map();
}

// An {{Episode list}}'s number in name (and name_1, name_2…: NumParts'): the last one of them all, so a double
// episode ("1–2", "1{{hr}}2") is told once all of it is watched; 0 when none can be read (the entry is left out, and
// TMDB's overview stands in).
function episodeNumber(p, name) {
  const all = Object.keys(p).filter((k) => k === name || new RegExp(`^${name}_\\d+$`).test(k))
    .flatMap((k) => plain(p[k]).match(/\d+/g) || []).map(Number);
  return all.length ? Math.max(...all) : 0;
}

// A template's named parameters from its "{{" at: top-level "|name = value" pairs, nested {{ }} and [[ ]] kept whole.
function templateParams(s, at) {
  const p = {};
  let depth = 0, from = -1;
  for (let i = at; i < s.length; i++) {
    const two = s.substr(i, 2);
    if (two === '{{' || two === '[[') { depth++; i++; continue; }
    if (two === '}}' || two === ']]') {
      depth--;
      i++;
      if (depth === 0) { pair(p, s.slice(from, i - 1)); break; }
      continue;
    }
    if (depth === 1 && s[i] === '|') {
      if (from >= 0) pair(p, s.slice(from, i));
      from = i + 1;
    }
  }
  return p;
}
function pair(p, kv) {
  const eq = kv.indexOf('=');
  if (eq > 0) p[kv.slice(0, eq).trim()] = kv.slice(eq + 1).trim();
}

// Wikitext as plain text: no comments, references, templates or markup; a link's shown words.
function plain(w) {
  let s = w.replace(/<!--[\s\S]*?-->/g, '').replace(/<ref[^>]*\/>/g, '').replace(/<ref[\s\S]*?<\/ref>/g, '');
  for (let was = ''; was !== s;) { was = s; s = s.replace(/\{\{[^{}]*\}\}/g, ' '); } // a space: "Ms.{{nbsp}}Casey"
  return s.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/'{2,}/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').replace(/ ([.,;:!?])/g, '$1').trim();
}

// GET /find/<IMDb id> -> {card: Home card | null}: the film or series with that IMDb id (TMDB's find), for
// importing IMDb's ratings export (imdb-import.py) into the grades. A day in the edge cache.
async function findImdb(request, env, imdb) {
  const res = await tmdb(env, `find/${imdb}`, '&external_source=imdb_id');
  if (!res.ok) return corsError(request, `TMDB ${res.status}`, 502);
  const o = await res.json();
  const m = (o.movie_results || [])[0] || (o.tv_results || [])[0];
  const card = m ? cardOf(m, (o.movie_results || [])[0] ? 'movie' : 'tv') : null;
  return new Response(JSON.stringify({ card }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=86400', ...corsHeaders(request) },
  });
}

// GET /segments/movie/<tmdb id>/<imdb id> or /segments/tv/<tmdb id>/<imdb id>?e=1:9,1:10 (6 at most) -> what DDD can
// skip, in our DDD fork's "segments" format: {"1:9": "intro:0-58867;credits:3395489-"} (ms; no end: to the end of the
// video; a film's under "0:0"; none: left out). From IntroDB (introdb.app, by IMDb id) and TheIntroDB (theintrodb.org,
// by TMDB id): community timings, often one person's. Where they differ, the intro (recap) that ends first and the
// credits that start last: a wrong one leaves a few seconds of intro, never cuts the story. Kept in D1 (segments.sql)
// a week, a day when neither has any (they fill in); not when one was down. TheIntroDB without a key allows 5000
// asks a day per address, and Cloudflare's are shared (429): THEINTRODB_API_KEY (wrangler secret) lifts that. For the
// stick (X-Play-Token).
const SEGMENTS_MAX = 6;
const SEGMENTS_KEEP = 7 * 86400e3;
const SEGMENTS_NONE_KEEP = 86400e3;

// IntroDB's {intro, recap, outro: {start_ms, end_ms}} and TheIntroDB's {intro, recap, credits: [{start_ms, end_ms}]}
// (start null: from 0; end null: to the end) -> "intro:0-58867;credits:3395489-" ('' when none)
function mergeSegments(introdb, theintrodb) {
  const out = [];
  for (const kind of ['intro', 'recap', 'credits']) {
    const a = introdb?.[kind === 'credits' ? 'outro' : kind];
    const all = [...(a && typeof a === 'object' ? [a] : []), ...(Array.isArray(theintrodb?.[kind]) ? theintrodb[kind] : [])]
      .map((x) => [Math.round(Number(x.start_ms) || 0), x.end_ms == null ? null : Math.round(Number(x.end_ms))])
      .filter(([s, e]) => (kind === 'credits' ? s > 0 && (e === null || e > s) : e !== null && e > s));
    if (!all.length) continue;
    const [s, e] = all.reduce((m, x) => (kind === 'credits' ? (x[0] > m[0] ? x : m) : (x[1] < m[1] ? x : m)));
    out.push(`${kind}:${s}-${e ?? ''}`);
  }
  return out.join(';');
}

// One film's or episode's from both: {value, ok} (ok: both answered, 404 included: worth keeping)
async function fetchSegments(env, tmdb, imdb, season, episode) {
  const ask = (url, headers = {}) => fetch(url, { headers, signal: AbortSignal.timeout(4000) })
    .then((r) => (r.ok ? r.json() : r.status === 404 ? {} : (console.log('segments', r.status, url), null)))
    .catch((e) => (console.log('segments', String(e), url), null));
  const ep = `&season=${season}&episode=${episode}`;
  const [a, b] = await Promise.all([
    ask(`https://api.introdb.app/segments?imdb_id=${imdb}${season ? ep : '&is_movie=true'}`),
    ask(`https://api.theintrodb.org/v4/media?tmdb_id=${tmdb}${season ? ep : ''}`,
      env.THEINTRODB_API_KEY ? { Authorization: `Bearer ${env.THEINTRODB_API_KEY}` } : {}),
  ]);
  return { value: mergeSegments(a, b), ok: a !== null && b !== null };
}

async function segments(request, env, type, tmdb, imdb) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const eps = type === 'movie' ? [[0, 0]] : (new URL(request.url).searchParams.get('e') || '').split(',')
    .map((x) => x.match(/^(\d{1,2}):(\d{1,3})$/)).filter(Boolean).map((m) => [Number(m[1]), Number(m[2])])
    .slice(0, SEGMENTS_MAX);
  const key = ([s, e]) => `${type}/${tmdb}/${s}/${e}`;
  const now = Date.now();
  const kept = new Map();
  if (env.DB && eps.length) {
    try {
      const rows = (await env.DB.prepare('SELECT key, value, t FROM segments WHERE key IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(eps.map(key))).all()).results;
      for (const r of rows) if (r.t > now - (r.value ? SEGMENTS_KEEP : SEGMENTS_NONE_KEEP)) kept.set(r.key, r.value);
    } catch { /* no cache beats no answer */ }
  }
  const got = await Promise.all(eps.filter((x) => !kept.has(key(x)))
    .map(async (x) => ({ k: key(x), ...(await fetchSegments(env, tmdb, imdb, x[0], x[1])) })));
  const fresh = got.filter((g) => g.ok);
  if (env.DB && fresh.length) {
    await env.DB.prepare(`INSERT INTO segments (key, value, t) SELECT j.value->>'k', j.value->>'v', ?
      FROM json_each(?) AS j WHERE true ON CONFLICT (key) DO UPDATE SET value = excluded.value, t = excluded.t`)
      .bind(now, JSON.stringify(fresh.map((g) => ({ k: g.k, v: g.value })))).run().catch(() => {});
  }
  for (const g of got) kept.set(g.k, g.value);
  const own = type === 'tv' ? await ownIntros(request, env, eps, now) : new Map();
  const body = {};
  for (const x of eps) {
    const value = withOwnIntro(kept.get(key(x)) || '', own.get(`${x[0]}:${x[1]}`));
    if (value) body[`${x[0]}:${x[1]}`] = value;
  }
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
}

// Our own intro times (D1 intros), found by home-server/intro-detect.py in the very release played: the stretch
// of identical sound two episodes share in their first 4 minutes, their opening titles. Community timings are often
// a guess (Foundation: "0-84 s" in every episode, while S1 E9's titles run 31.8-113.9 s after a recap). Asked with
// the release (?h=<hash>&f=<file>&n=<name>&o=<original series name>, lampa-native sends them); episodes with none
// yet queue a job (D1 intro_jobs) for the detector: the one played and the 5 after it.
async function ownIntros(request, env, eps, now) {
  const q = new URL(request.url).searchParams;
  const hash = q.get('h') || '';
  const own = new Map();
  if (!env.DB || !/^[0-9a-f]{40}$/.test(hash) || !eps.length) return own;
  try {
    const rows = (await env.DB.prepare('SELECT key, start_ms, end_ms, recap_ms FROM intros WHERE key IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(eps.map(([s, e]) => `${hash}/${s}/${e}`))).all()).results;
    for (const r of rows) own.set(r.key.split('/').slice(1).join(':'), [r.start_ms, r.end_ms, r.recap_ms]);
    if (eps.some(([s, e]) => !own.has(`${s}:${e}`)) && q.get('n')) {
      const [s, e] = eps[0];
      await env.DB.prepare(`INSERT INTO intro_jobs (key, file, name, series, t) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET t = excluded.t`)
        .bind(`${hash}/${s}/${e}`, Number(q.get('f') ?? -1), q.get('n'), q.get('o') || '', now).run();
    }
  } catch { /* the community's times then */ }
  return own;
}

// "intro:0-84000;credits:3390000-" with our own intro [31800, 113900] -> "intro:31800-113900;credits:3390000-": theirs
// (and a recap overlapping ours) dropped. With our recap ([31800, 113900, 31800]: "Previously on…" in the release's
// subtitles, from 0 to the intro) -> "recap:0-31800;intro:31800-113900;credits:3390000-", theirs dropped.
function withOwnIntro(value, intro) {
  if (!intro?.[1]) return value; // [0, 0]: the detector found none (a finale's own opening), theirs then
  const [start, end, recap] = intro;
  const rest = value.split(';').filter((p) => p && !p.startsWith('intro:') && !(p.startsWith('recap:') && (recap
    || Number(p.slice(6).split('-')[0]) < end && Number(p.slice(6).split('-')[1]) > start)));
  return [...recap ? [`recap:0-${recap}`] : [], `intro:${start}-${end}`, ...rest].join(';');
}

// GET /ratings/<series' IMDb id> -> {d: [[season, [rating x 10 of episode 1, 2, ...; 0: none]]]}; 404: no row (the app then
// shows TMDB's). POST /ratings {series: [{imdb, d}]} -> 204: home-server/imdb-ratings.py, 100 a call at most; only a row
// that changed is written. The play token on both.
const RATINGS_SHAPE = /^\[(?:\[\d{1,4},\[(?:\d{1,2}|100)(?:,(?:\d{1,2}|100))*\]\],?)+\]$/;
const RATINGS_BODY_MAX = 300000; // the script sends 100 KB and the series that crosses it: ~14 KB at most
async function ratings(request, env, imdb) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env.DB) return corsError(request, 'No database.', 503);
  if (request.method === 'GET') {
    const row = await env.DB.prepare('SELECT data FROM ratings WHERE imdb = ?').bind(imdb).first();
    if (!row) return corsError(request, 'No ratings.', 404);
    return new Response(`{"d":${row.data}}`, {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400', ...corsHeaders(request) },
    });
  }
  if (Number(request.headers.get('Content-Length')) > RATINGS_BODY_MAX) return corsError(request, 'Too large.', 413);
  const text = await request.text();
  if (text.length > RATINGS_BODY_MAX) return corsError(request, 'Too large.', 413);
  let list = null;
  try {
    list = JSON.parse(text)?.series;
  } catch {
    // not JSON: 400
  }
  if (!Array.isArray(list) || list.length > 100) return corsError(request, 'Bad series.', 400);
  const rows = list.filter((x) => /^tt\d{1,10}$/.test(x?.imdb) && Array.isArray(x.d))
    .map((x) => ({ i: x.imdb, d: JSON.stringify(x.d) })).filter((x) => RATINGS_SHAPE.test(x.d));
  if (rows.length) {
    await env.DB.prepare(`INSERT INTO ratings (imdb, data, t) SELECT j.value->>'i', j.value->>'d', ? FROM json_each(?) AS j
      WHERE true ON CONFLICT (imdb) DO UPDATE SET data = excluded.data, t = excluded.t WHERE ratings.data IS NOT excluded.data`)
      .bind(Date.now(), JSON.stringify(rows)).run();
  }
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// GET /segments/jobs -> {jobs: [{key: "<hash>/<season>/<episode>", file, name, series, have: ["1:9", …]}]}, the
// oldest 5; POST /segments/own {intros: [{hash, season, episode, start, end, recap?}] (ms; 0-0 when none found, so the
// episode isn't queued again; recap: a recap's end, from 0, at most the intro's start), done: [<job key>]} -> 204.
// The detector's (X-Play-Token).
async function introJobs(request, env) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const json = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) };
  if (request.method === 'GET') {
    const jobs = (await env.DB.prepare('SELECT key, file, name, series FROM intro_jobs ORDER BY t LIMIT 5').all()).results;
    // each taken goes to the back of the queue: one the detector can't finish (its torrent gone, a timeout) is asked
    // again after the others, never first for ever (five such would starve every new one)
    if (jobs.length) {
      await env.DB.prepare('UPDATE intro_jobs SET t = ?1 WHERE key IN (SELECT value FROM json_each(?2))')
        .bind(Date.now(), JSON.stringify(jobs.map((j) => j.key))).run();
    }
    for (const j of jobs) {
      j.have = (await env.DB.prepare("SELECT key FROM intros WHERE key LIKE ?").bind(`${j.key.split('/')[0]}/%`).all())
        .results.map((r) => r.key.split('/').slice(1).join(':'));
    }
    return new Response(JSON.stringify({ jobs }), { headers: json });
  }
  const body = await request.json().catch(() => ({}));
  const intros = (Array.isArray(body.intros) ? body.intros : []).filter((x) => x && /^[0-9a-f]{40}$/.test(x.hash)
    && [x.season, x.episode, x.start, x.end].every(Number.isInteger) && x.start >= 0 && (x.end > x.start || x.end === 0));
  if (intros.length) {
    await env.DB.prepare(`INSERT INTO intros (key, start_ms, end_ms, recap_ms, t) SELECT j.value->>'k', j.value->>'s',
      j.value->>'e', j.value->>'r', ? FROM json_each(?) AS j WHERE true ON CONFLICT (key) DO UPDATE SET
      start_ms = excluded.start_ms, end_ms = excluded.end_ms, recap_ms = excluded.recap_ms, t = excluded.t`)
      .bind(Date.now(), JSON.stringify(intros.map((x) => ({ k: `${x.hash}/${x.season}/${x.episode}`, s: x.start, e: x.end,
        r: Number.isInteger(x.recap) && x.recap > 0 && x.recap <= x.start ? x.recap : null })))).run();
  }
  const done = (Array.isArray(body.done) ? body.done : []).filter((k) => typeof k === 'string');
  if (done.length) {
    await env.DB.prepare('DELETE FROM intro_jobs WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(done)).run();
  }
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// GET /streams/movie/<imdb id> or /streams/series/<imdb id>/<season>/<episode>[?lang=RU,UA][&from=6] -> lampa-native's
// sources: {streams: [[hash, fileIdx, title, badges, size, seeders, tracker, languages, cached, audio, maxvol]], next, total,
// languages: [[code, releases]][, best]}. Torrentio's list (Cloudflare caches it: 3-8 ms from here), each torrent once,
// only the asked audio languages (none = all), biggest first, whole discs last; the first MAX of total. The first FIRST
// rows come first (5 fit on the stick's screen, measured; +1 half seen); the app asks from=FIRST for the rest. from=0 checks
// TorBox's cache for all the rows in one call (kept a minute at the edge for from=FIRST: checkedOnTorBox): best (when
// none of the first FIRST is a cached one that plays) is the biggest cached one that plays among the rest, a row as theirs:
// ▶ Play's pick sees it. Kids' Play (&heard=<lang>[&prefer=<hash>][&not=<hash>/<fileIdx>,…], from=0 only) reads no more
// pages unless /play refused one: its best comes always, chosen as Kids.pick would among the rest not refused (&not).
// cached: 1 yes, 0 no, -1 unknown (no TORBOX_API_KEY secret, or TorBox down). audio: its tracks when read before
// (GET /audio), else null. maxvol: its tracks as MaxVol has them (maxvolAudio) when its own aren't read, else null (the
// app shows the file's when it has them).
// POST, the same path: Torrentio's answer in the body, from the stick. Torrentio answers here 429 at times
// (Cloudflare's IPs are shared and rate-limited) while the stick's home IP gets it: the app then asks Torrentio
// itself and posts that here (≤ 4 MB; the stick's X-Play-Token only: a list spends TorBox checks on any hashes).
const FIRST = 6;
const MAX = 100;
// One badge per group, the first that matches: resolution, Dolby Vision, HDR, REMUX, codec, audio.
const BADGES = [
  [['4K', /\b(2160p|4k|uhd)\b/i], ['1080p', /\b1080p\b/i], ['720p', /\b720p\b/i]],
  [['DV', /\b(dv|dovi|dolby[ .]?vision)\b/i]],
  [['HDR10+', /hdr10(\+|plus)/i], ['HDR', /\bhdr(10)?\b/i]],
  [['REMUX', /remux/i]],
  [['HEVC', /\b(hevc|[xh]\.?265)\b/i], ['AV1', /\bav1\b/i]],
  [['Atmos', /atmos/i]],
  [['TrueHD', /truehd/i]],
  [['DTS', /\bdts/i]],
  [['DD+', /\b(ddp|dd\+|e-?ac-?3)/i], ['DD', /\b(ac-?3|dd[ .]?[257]\.[01])\b/i]],
];
const UNIT = { K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
// Whole Blu-ray discs (BDMV folders of .m2ts) don't play in DDD (UnrecognizedInputFormat, The Dark Knight's 67.9 GB
// "UHD Blu-ray disc"): listed last, badged "Disc". Torrentio gives no file list, so the name tells: said outright, or a
// scene name of an untouched disc ("2160p.BluRay.HEVC.DTS-HD.MA.5.1-TASTED": a disc's codec, not a remux, not encoded),
// which needs 15 GB+ (a "BluRay.HEVC.10bit" encode is a few GB). A single video file (Torrentio's file name) is never one.
// ponytail: names only; TorBox's file list (checkcached list_files) would be exact for cached torrents, if names miss.
// Release tags, not title words ("Road.Trip", "The.Grip", "Charlotte's.Web", "Webster"): shared by both checks.
const RIP = /(\bb|blu-?ray|dcp|web|bd|br|dvd|hd|tv|cam|ts|sat|dvb|vhs|ppv|dl|ld)[ ._-]?rip\b/i; // UHDRip, BRip, BluRayRip
const WEB = /\bweb[ ._-]?dl\b|\b\d{3,4}p[ ._-]web\b|\bweb[ ._-]\d{3,4}p\b/i;
const DISC = /blu-?ray[ ._-]?disc|full[ ._-]?blu-?ray|complete[ ._-]+(uhd[ ._-]+)?blu-?ray|\bbdmv\b|\bbd(25|50|66|100)\b|\.iso\b/i;
// A disc's own stream files: Blu-ray's .m2ts (AVCHD's .mts), a DVD's .vob, an image. Media3 doesn't read BDAV's
// 192-byte packets (DDD's own words: "Blu-ray .m2ts", PlayerFragment), so The Duchess's "BDRemux" (a lone 00001.m2ts,
// 2026-12-23: no duration, four tries) didn't play. Not .ts: a plain MPEG-TS plays (Media3's TsExtractor).
const DISC_FILE = /\.(m2ts|mts|vob|iso)$/i;
const isDisc = (text, bytes, filename) => DISC_FILE.test(filename || '') || !/\.(mkv|mp4|avi|webm|mov)$/i.test(filename || '') && (DISC.test(text)
  || (bytes >= 15e9 && /\bblu-?ray\b/i.test(text) && /\b(avc|hevc|vc-?1|mpeg-?2)\b/i.test(text)
    && !/remux|x26[45]/i.test(text) && !WEB.test(text) && !RIP.test(text)));
// Cinema masters don't play on the stick either: a DCP (JPEG 2000) or a ProRes .mov (Zootopia 2's 182.3 GB "DCP,
// ProRes4444, 2K": ~225 Mbps, no decoder, DDD ends at once). One file, so isDisc lets it by: last, badged "Cinema".
// An .mkv/.mp4 is never one. ProRes or JPEG 2000 named is one. "DCP" alone is mostly where an encode came from
// ("2160p.DCP.SDR.H264-AOC", "1080p.DCP.Ukr Eng" at 7 GB: they play): a master only with no codec or rip named and
// 30 GB+ or of no known size (a feature's DCP is 100-200 GB; a short 2K one ~40). "DCI 4K" only on a .mov/.mxf. zamunda.life's rows and some Torrentio
// ones have no file name: the name alone decides.
const CINEMA = /prores|jpe?g[ ._-]?2000|\bj2k\b/i;
const ENCODED = /\b([hx][ .]?26[45]|hevc|avc|av1|xvid)\b/i;
const sizeBytes = (s) => { const m = String(s).match(/([\d.]+)\s*([KMGT])B/); return m ? parseFloat(m[1]) * UNIT[m[2]] : 0; };
const isCinema = (text, bytes, filename = '') => !/\.(mkv|mp4|avi|webm)$/i.test(filename)
  && (CINEMA.test(text) || (/\bdcp\b/i.test(text) && (bytes >= 30e9 || !bytes) && !ENCODED.test(text) && !WEB.test(text) && !RIP.test(text)
    && !/\b\d{3,4}p\b/i.test(text)) // a master says 2K/4K, an encode 1080p/2160p
    || (/\.(mov|mxf)$/i.test(filename) && /\bdci\b/i.test(text)));
// 3D releases: both eyes in one frame (over-under, side by side), which a 2D screen shows squashed and doubled (The House
// of Magic, 2026-12-13: two of them dropped in seconds). A stereo layout named: alone when nothing else is called so
// (HSBS, HOU, Half-SBS, halfOU, BD3D, стереопара, 3D-Video, anaglyph); the ambiguous ones only with a 3D/3Д within
// STEREO_NEAR characters, as "Side by Side" (a 2012 documentary), "Over Under", SBS (Korea's and Australia's channels) and
// OU (French "or", "TOUT OU RIEN") are names too. "3D" alone is also a title's ("Step Up 3D", "Кот Гром … в 3Д" has a 2D
// release too). Short tags only in capitals.
const STEREO = /\bhalf[ ._-]?(ou|sbs)\b|\bfull[ ._-]?(ou|sbs)\b|стереопар|\b3d[ ._-]video\b|\bbd3d\b|anaglyph|анаглиф/i;
const STEREO_TAG = /\bH(SBS|OU)\b/;
const STEREO_MAYBE = [/side[ ._-]?by[ ._-]?side|over[ ._-]?under/gi, /\b(SBS|OU)\b/g];
const STEREO_NEAR = 40;
const THREE_D = /(?<![a-z0-9])3[dд](?![a-zа-я0-9])/i;
const is3D = (text) => STEREO.test(text) || STEREO_TAG.test(text) || STEREO_MAYBE.some((re) => [...text.matchAll(re)]
  .some((m) => THREE_D.test(text.slice(Math.max(0, m.index - STEREO_NEAR), m.index + m[0].length + STEREO_NEAR))));
// Bootlegs: filmed in a cinema, or from a print or a screener before the release. They play, but nobody wants one picked
// for them (▶ Play, autoplay, Kids mode: its first pick was a TELECINE .avi): badged "Bootleg", the app passes
// over it. Both names are read (a "Film 2026 TELESYNC" torrent may hold "Film.2026.mkv"); the short tags only in capitals
// and as words ("Cam", "Ts" are in titles); a video extension is cut from the file's name only (an MPEG-TS .ts plays),
// never from the torrent's ("Film.2026.1080p.TS" is one).
const BOOTLEG = /tele-?(cine|sync)|cam-?rip|\bhd-?(cam|ts|tc|scr)\b|screener|\b(dvd|bd)-?scr\b/i;
const BOOTLEG_TAG = /\b(CAM|TS|TC|SCR)\b/;
const isBootleg = (name, filename) => [name, String(filename || '').replace(/\.(mkv|mp4|avi|webm|mov|ts|m2ts)$/i, '')]
  .some((t) => BOOTLEG.test(t) || BOOTLEG_TAG.test(t));
const unplayable = (text, bytes, filename) => isCinema(text, bytes, filename) || isDisc(text, bytes, filename) || is3D(text);

// Torrentio marks audio languages with country flags (🇬🇧 for English); no flags = an English release.
function languagesOf(line) {
  const codes = new Set();
  for (const [, a, b] of line.matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)) {
    const code = String.fromCharCode(a.codePointAt(0) - 0x1f1a5, b.codePointAt(0) - 0x1f1a5);
    codes.add(code === 'GB' ? 'EN' : code);
  }
  return codes.size ? [...codes] : ['EN'];
}

// from=0's answer kept a minute at this location (key: the list's), so from=FIRST, asked right after it, checks nothing
// again when its rows were all among those checked.
async function checkedOnTorBox(env, ctx, key, hashes, from) {
  const edge = typeof caches !== 'undefined'; // node tests without it
  if (from && edge) {
    const kept = await caches.default.match(key).then((r) => r && r.json()).catch(() => null);
    if (kept && hashes.every((h) => kept.checked.includes(h))) return new Set(kept.cached);
  }
  const cached = await cachedOnTorBox(env, hashes);
  if (!from && cached && edge) {
    const put = caches.default.put(key, new Response(JSON.stringify({ checked: hashes, cached: [...cached] }),
      { headers: { 'Cache-Control': 'max-age=60' } })).catch(() => {});
    if (ctx) ctx.waitUntil(put);
    else await put;
  }
  return cached;
}

async function cachedOnTorBox(env, hashes) {
  if (!env.TORBOX_API_KEY || !hashes.length) return null;
  try {
    const res = await torboxFetch(env, `https://${TORBOX_HOST}/v1/api/torrents/checkcached?hash=${hashes.join(',')}` +
      '&format=list&list_files=false', within()); // the key in a header, not in the URL
    if (!res.ok) return null;
    return new Set(((await res.json()).data || []).map((t) => String(t.hash).toLowerCase()));
  } catch {
    return null;
  }
}

// zamunda.life: a search over the magnets of the Bulgarian trackers (Zamunda, ArenaBG, Zelka; zamunda.net itself was
// seized in 2026), which has Bulgarian-dubbed releases none of Torrentio's trackers carry (Moana 2, Zootopia 2, Wild
// Robot: 0 in Torrentio and MaxVol, 4-20 there; 2026-11-11). A film's releases flagged with Bulgarian audio, as
// Torrentio's streams (so sources() reads them like its own, as OURS: their 🇧🇬 is trusted), plus 🇬🇧 for a
// DUAL/MULTI/English one. The site doesn't say how many seed a release: opentrackr's count (seedersOf), and only the
// ones TorBox has cached or someone seeds (an unseeded one would never start). An episode's: the series' packs that
// hold it (holds), Play takes it from the pack. [] when the site or TMDB fails or all takes over ZAMUNDA_WAIT (the list doesn't wait
// longer for it); TorBox's check or the tracker failing leaves the releases the other one vouches for.
const ZAMUNDA = 'https://zamunda.life/api/torrents';
const ZAMUNDA_WAIT = 4000;
const OURS = new WeakSet(); // zamundaStreams' streams: the only ones whose 🇧🇬 means Bulgarian audio
const ZAMUNDA_TRACKERS = new Map([['z', 'Zamunda'], ['arenabg', 'ArenaBG'], ['zelka', 'Zelka']]);
// lower case, accents dropped (Amélie = Amelie), and anything but letters and digits one space
// (Ocean's = Oceans, & = and: how release names spell them)
const latinWords = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
  .trim();
// the site's text in a row: one line, none of the signs sources() reads the row by, not too long
const oneLine = (s) => String(s ?? '').replace(/[\r\n👤💾⚙️\u{1F1E6}-\u{1F1FF}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

// The film itself, not just the search's words ("Wonder 2017" also finds Wonder Woman (2017), "Moana" Moana 2): the
// release's name starts with the title and the year ("Moana.2016.1080p…"), or the description's English half is the
// title ("Inside Out 2 / Отвътре навън 2 (2024)" for "Inside_Out_2_2_2024") with the year in brackets: equal, not
// ending in it ("100% Coco / 100% Коко (2017)" is another film than Coco (2017)).
function sameFilm(t, title, year) {
  const name = latinWords(title);
  if (latinWords(t.title).startsWith(`${name} ${year}`)) return true;
  const [english, ...rest] = String(t.description ?? '').split(' / ');
  return rest.length > 0 && [name, `${name} ${year}`].includes(latinWords(english)) && rest.join(' / ').includes(`(${year})`);
}

// opentrackr (the tracker the site's magnets carry; plain http on 1337, which a Worker can reach): how many seed
// each release, all in one scrape. Its answer is bencoded: {files: {<20-byte hash>: {complete, incomplete, ...}}}.
// A Map hash -> seeders, empty when it fails (then only cached releases are shown).
const OPENTRACKR = 'http://tracker.opentrackr.org:1337';
const ZAMUNDA_MAX = 30; // one scrape's address and one cache check stay short

async function seedersOf(hashes) {
  if (!hashes.length) return new Map();
  try {
    const res = await fetch(`${OPENTRACKR}/scrape?${hashes.map((h) => `info_hash=${h.replace(/../g, '%$&')}`).join('&')}`,
      { ...within(1500), cf: { cacheTtl: 600 } }); // short: after TMDB and the site, inside ZAMUNDA_WAIT
    const files = res.ok ? bdecode(new Uint8Array(await res.arrayBuffer()))[0]?.get?.('files') : null;
    const raw = (h) => String.fromCharCode(...h.match(/../g).map((x) => parseInt(x, 16))); // the key's 20 bytes
    return new Map(hashes.map((h) => [h, Number(files?.get?.(raw(h))?.get?.('complete')) || 0]));
  } catch (e) {
    console.log('opentrackr', String(e)); // wrangler tail
    return new Map();
  }
}

// Bencode (a tracker's answer) from b[i]: [value, next index], next -1 when malformed (everything above it stops
// too: never a restart from the start, never deeper than 8); dicts as Maps (a key can't reach a prototype), byte
// strings as one char per byte.
function bdecode(b, i = 0, depth = 0) {
  if (i < 0 || i >= b.length || depth > 8) return [null, -1];
  if (b[i] === 0x69) { // i<digits>e
    const end = b.indexOf(0x65, i);
    return end < 0 ? [null, -1] : [Number(ascii(b, i + 1, end)), end + 1];
  }
  if (b[i] === 0x6c || b[i] === 0x64) { // l...e, d...e
    const out = b[i] === 0x64 ? new Map() : [];
    let at = i + 1;
    while (at < b.length && b[at] !== 0x65) {
      const [k, next] = bdecode(b, at, depth + 1);
      const [v, after] = Array.isArray(out) ? [k, next] : bdecode(b, next, depth + 1);
      if (after < 0) return [null, -1];
      if (Array.isArray(out)) out.push(v);
      else out.set(k, v);
      at = after;
    }
    return at < b.length ? [out, at + 1] : [null, -1];
  }
  const colon = b.indexOf(0x3a, i); // <length>:<bytes>
  const n = Number(ascii(b, i, colon));
  if (colon < 0 || !Number.isInteger(n) || n < 0 || colon + 1 + n > b.length) return [null, -1];
  return [ascii(b, colon + 1, colon + 1 + n), colon + 1 + n];
}

// The site's answer to q, twice: with its own Bulgarian-audio filter (more of Zamunda's: SpongeBob 6, not 0 among
// the first 20) and without (Zelka's and ArenaBG's, which that filter leaves out). Its first 20 each, edge-cached.
// A series' release, not just the search's words: its name (or its description's English half) starts with the
// title, then a season, an episode, a year, "Series" or "Complete" ("Bluey-Series-1080p", "The.Tom.and.Jerry.Show.S02",
// "Miraculous Tales of Ladybug and Cat Noir 2015 Season 04"), not another word ("Tom and Jerry Tales" for Tom and Jerry),
// and a year only when it is the series' (±1).
function sameSeries(t, title, year) {
  const name = latinWords(title);
  const starts = (text) => {
    const w = latinWords(text);
    if (w === name) return true;
    const next = w.startsWith(`${name} `) ? w.slice(name.length + 1) : '';
    const was = next.match(/^(\d{4})\b/); // a year: the series', not another of that name (Doctor Who 1963, 2005)
    return was ? Math.abs(Number(was[1]) - Number(year)) <= 1 : /^(s\d|season|series|complete|ep?\d|\d)/.test(next);
  };
  return starts(t.title) || starts(String(t.description ?? '').split(' / ')[0]);
}

// Whether a release holds an episode, by its name: that episode alone (S02E02), a season (S02, Season 4, Сезон 2) or
// seasons (S01-S03, s01-04), with an episode range when it says one (s01 ep08-20); with no season in it, a whole
// series ("Series", "Complete").
function holds(t, season, episode) {
  const name = String(t.title || '');
  const span = name.match(/S(\d{1,2})[ ._-]?EP?(\d{1,3})-(?:EP?)?(\d{1,3})(?!\d)/i); // S01E01-E10: each of them
  if (span) return Number(span[1]) === season && episode >= Number(span[2]) && episode <= Number(span[3]);
  const one = episodeOf(name);
  if (one) return one[0] === season && one[1] === episode;
  const text = `${name} ${t.description ?? ''}`;
  const range = text.match(/(?:\bs|\bseasons?[ ._]?)(\d{1,2})\s*-\s*(?:s|season[ ._]?)?(\d{1,2})\b/i); // S01-S03, Season 1-3
  if (range) return season >= Number(range[1]) && season <= Number(range[2]);
  const seasons = [...text.matchAll(/(?:\bs|\bseason[ ._]?|сезон[ ._]?)(\d{1,2})(?![\d]|[ ._-]?e\d)/giu)].map((m) => Number(m[1]));
  if (!seasons.length) return /\b(series|complete)\b|сериал/iu.test(text);
  if (!seasons.includes(season)) return false;
  const eps = name.match(/\bep?[ ._]?(\d{1,3})\s*-\s*(\d{1,3})\b/i);
  return !eps || episode >= Number(eps[1]) && episode <= Number(eps[2]);
}

// The end of a pack row's name: the episode Play takes from the pack (linkIn reads it back).
const episodeTag = (season, episode) => ` · S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;

async function zamundaAsk(q, bg) {
  const res = await fetch(`${ZAMUNDA}?${new URLSearchParams({ q, bg_audio: bg, bg_movies: false, bg_arena: false,
    zelka: false, offset: 0 })}`, { ...within(ZAMUNDA_WAIT), cf: { cacheTtl: 3600 } });
  if (!res.ok) throw new Error(`zamunda ${res.status}`);
  const found = await res.json();
  return Array.isArray(found) ? found : [];
}
async function zamundaSearch(q) {
  // each on its own: one that fails (a timeout, an HTML page) leaves the other's
  return (await Promise.allSettled([zamundaAsk(q, true), zamundaAsk(q, false)])).flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
}
// The releases found that the site marks as Bulgarian audio and that match, each hash once: [{t, hash}].
function bulgarianOnes(found, match) {
  const seen = new Set();
  return found.flatMap((t) => {
    const hash = (String(t?.link).match(/btih:([0-9a-f]{40})/i) || [])[1]?.toLowerCase();
    if (!hash || seen.has(hash) || Number(t.is_bgaudio) !== 1) return [];
    seen.add(hash);
    return match(t) ? [{ t, hash }] : [];
  }).slice(0, ZAMUNDA_MAX);
}

// season > 0: an episode's (S01E05): the series' releases that hold it, a row each named "<release> · S01E05" so Play
// takes that file from the pack (linkIn).
async function zamundaStreams(env, imdb, season = 0, episode = 0) {
  try {
    // Bulgarian trackers name releases in English: TMDB's English title (Miraculous: Tales of Ladybug & Cat Noir,
    // not its French original), its original one when TMDB has none in Latin letters
    const found0 = await latinTitle(env, imdb);
    const title = latinWords(found0.english) ? found0.english : found0.title;
    const { year } = found0;
    if (!title || !year) return [];
    // in plain words: a ':' or ',' in q is the site's 500 ("Puss in Boots: The Last Wish", "Monsters, Inc."); a
    // series' packs carry no year (The.Tom.and.Jerry.Show.S01…)
    const found = await zamundaSearch(season ? latinWords(title) : `${latinWords(title)} ${year}`);
    const matched = bulgarianOnes(found, (t) => (season ? sameSeries(t, title, year) && holds(t, season, episode)
      : sameFilm(t, title, year)));
    const hashes = matched.map(({ hash }) => hash);
    const [cached, seeders] = await Promise.all([cachedOnTorBox(env, hashes), seedersOf(hashes)]);
    return matched.filter(({ hash }) => cached?.has(hash) || seeders.get(hash) > 0).map(({ t, hash }) => {
      const size = (String(t.size).match(/^\s*([\d.]+)\s*([KMGT]B)\s*$/) || []).slice(1).join(' ');
      const st = { infoHash: hash, title: `${oneLine(t.title)}\n👤 ${seeders.get(hash) || 0} 💾 ${size} ⚙️ ${
        ZAMUNDA_TRACKERS.get(t.source) || 'Zamunda'}\n🇧🇬${
        /\b(dual|multi)\b|\bdualaudio|\beng(lish)?\b/i.test(t.title) ? ' / 🇬🇧' : ''}` };
      if (season) st.behaviorHints = { filename: `${oneLine(t.title)}${episodeTag(season, episode)}` };
      OURS.add(st);
      return st;
    });
  } catch (e) {
    console.log('zamunda', imdb, String(e)); // wrangler tail
    return [];
  }
}

// A row's languages from its flags. Torrentio's 🇧🇬 is the release name's language list, which on a multi-language
// release is its subtitles: none of them had Bulgarian audio (6 read, 0 of MaxVol's ~1,800; 2026-11-11), so only
// zamunda.life's (OURS) counts.
const flagged = (codes, st) => (OURS.has(st) ? codes : codes.filter((c) => c !== 'BG'));

// A zamunda.life release whose name says it has Bulgarian audio (BGAUDiO, BG.Audio, DUAL, MULTi, БГ Аудио) keeps BG
// whatever its file's tags say: a Bulgarian TV dub is often tagged with a default (Bluey's "BG.Audio" pack: one AAC
// track tagged English). One whose name doesn't say it is told by its read audio (Zootopia 2 RAW: English only).
const BG_NAMED = /bg[ ._-]?(?:audi?o|dub)|бг[ ._-]?(?:аудио|озвуч|дублаж)/iu; // not bare BG (subtitles, a group), DUAL or MULTi (any two tracks)

// What a row's audio says it is in, when its tracks are known (read from the file, or MaxVol's) and each has a
// language: those, not the flags (a flag can be the subtitles, or zamunda.life's mark on a release without the
// track: Zootopia 2 RAW, Frozen II YOL0W). Else the flags, with any language heard.
function heardLanguages(tracks, flags) {
  const heard = (Array.isArray(tracks) ? tracks : []).map((t) => t?.[0]);
  if (!heard.length) return flags;
  const known = [...new Set(heard.filter(Boolean))];
  return heard.every(Boolean) ? known : [...new Set([...flags, ...known])];
}

async function sources(request, env, ctx, kind, imdb, season, episode) {
  // the TV's only: each answer spends TorBox's cache checks and the addon's patience
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  // alongside the addon; a slow TMDB, site or TorBox costs the list at most ZAMUNDA_WAIT (then no BG rows)
  const bulgarian = Promise.race([zamundaStreams(env, imdb, Number(season) || 0, Number(episode) || 0),
    new Promise((done) => setTimeout(() => done([]), ZAMUNDA_WAIT))]);
  let list;
  if (request.method === 'POST') {
    if (Number(request.headers.get('Content-Length')) > 4e6) return corsError(request, 'Too big.', 413);
    const text = await request.text();
    if (text.length > 4e6) return corsError(request, 'Too big.', 413);
    try {
      list = JSON.parse(text).streams;
    } catch {
      // not JSON: refused below
    }
    if (!Array.isArray(list)) return corsError(request, 'Not the addon\'s answer.', 400);
  } else {
    if (!env.STREAM_ADDON) return corsError(request, 'No streams addon set: npx wrangler@4 secret put STREAM_ADDON.', 503);
    try {
      const id = kind === 'series' ? `${imdb}:${season}:${episode}` : imdb;
      const res = await fetch(addonStreams(env, kind, id), within(10000));
      if (!res.ok) throw new Error(String(res.status));
      list = (await res.json()).streams || [];
    } catch (e) {
      console.log('addon', kind, String(e)); // wrangler tail: its status (429: rate-limited) or the parse error
      await health(env, 'addon', e);
      return corsError(request, 'The streams addon is unavailable.', 502); // the app then asks it itself (/addon)
    }
  }
  const seen = new Set();
  const all = [];
  // zamunda.life's first: a release Torrentio lists too keeps its 🇧🇬 (Torrentio's copy of it would lose it)
  for (const st of [...await bulgarian, ...list]) {
    if (!st || typeof st !== 'object') continue; // the addon's answer, or the stick's post of it: not trusted
    const hash = String(st.infoHash || '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash) || seen.has(hash)) continue;
    seen.add(hash);
    // title: "<torrent name>\n[<file in it>\n]👤 <seeders> 💾 <size> ⚙️ <tracker>[\n<language flags>]"
    const lines = String(st.title || '').split('\n');
    const at = lines.findIndex((l) => l.includes('👤'));
    const stats = at >= 0 ? lines[at] : '';
    const size = (stats.match(/💾\s*([\d.]+\s*[KMGT]B)/) || [])[1] || '';
    const filename = st.behaviorHints?.filename;
    const text = `${st.name || ''} ${lines[0]} ${filename || ''}`;
    const bytes = sizeBytes(size);
    const release = `${lines[0]} ${filename || ''}`; // not st.name: Torrentio's label ("1440p" for a 2K master)
    const cinema = isCinema(release, bytes, filename);
    const whole = !cinema && isDisc(release, bytes, filename);
    const stereo = !cinema && !whole && is3D(release);
    const disc = cinema || whole || stereo; // sorted last: none of them plays here
    const badges = [cinema ? 'Cinema' : whole ? 'Disc' : stereo ? '3D' : null, isBootleg(lines[0], filename) ? 'Bootleg' : null, ...BADGES.map((group) => group.find(([, re]) => re.test(text))?.[0])]
      .filter(Boolean);
    all.push({
      bytes,
      disc,
      named: OURS.has(st) && BG_NAMED.test(lines[0]), // says Bulgarian audio itself: kept so whatever its tags say
      row: [hash, st.fileIdx ?? -1, filename || lines[0], badges, size, Number((stats.match(/👤\s*(\d+)/) || [])[1]) || 0,
        ((stats.match(/⚙️\s*(.+)/) || [])[1] || '').trim(), flagged(languagesOf((at >= 0 && lines[at + 1]) || ''), st)],
    });
  }
  // the audio known of them (read from the file, or MaxVol's): D1's answer (a few ms) when it has one; a first ask of
  // MaxVol that day (~0.7-2 s) isn't waited for past 300 ms, it goes on (waitUntil) and the next list carries it
  const mv = env.DB ? maxvolOf(env, imdb).catch(() => ({})) : Promise.resolve({});
  if (ctx) ctx.waitUntil(mv);
  const [audioOf, maxvol, discs] = await Promise.all([audioKnown(env, all.map(({ row }) => row[0])),
    Promise.race([mv, new Promise((done) => setTimeout(() => done({}), 300))]), discsKnown(env, all.map(({ row }) => row[0]))]);
  // a disc only Play could tell (its name didn't): last and badged from then on
  for (const r of all) {
    if (r.disc || !discs.has(r.row[0])) continue;
    r.disc = true;
    r.row[3] = ['Disc', ...r.row[3]];
  }
  // read first; a file that couldn't be read ([]) leaves MaxVol's
  for (const { row, named } of all) {
    row[7] = heardLanguages(audioOf.get(row[0])?.length ? audioOf.get(row[0]) : maxvol[row[0]], row[7]);
    if (named && !row[7].includes('BG')) row[7] = ['BG', ...row[7]];
  }
  const languages = new Map();
  for (const { row } of all) for (const code of row[7]) languages.set(code, (languages.get(code) || 0) + 1);
  const params = new URL(request.url).searchParams;
  const wanted = new Set((params.get('lang') || '').split(',').filter(Boolean));
  const matched = all.filter(({ row }) => !wanted.size || row[7].some((code) => wanted.has(code)));
  const shown = matched.sort((a, b) => a.disc - b.disc || b.bytes - a.bytes).slice(0, MAX); // stable: equal sizes keep Torrentio's order
  const from = Number(params.get('from')) || 0;
  const batch = shown.slice(from, from ? MAX : FIRST).map(({ row }) => row);
  const hashes = shown.slice(from).map(({ row }) => row[0]); // from=0: all of them, for best
  const cached = await checkedOnTorBox(env, ctx, cacheKey(new URL(request.url).origin,
    `torbox/${kind}/${imdb}/${season || 0}/${episode || 0}?lang=${params.get('lang') || ''}`), hashes, from);
  const heard = (hash) => [audioOf.get(hash) ?? null, audioOf.get(hash)?.length ? null : maxvol[hash] ?? null];
  for (const row of batch) row.push(cached ? Number(cached.has(row[0])) : -1, ...heard(row[0]));
  const plays = ({ row, disc }) => !disc && !row[3].includes('Bootleg') && cached?.has(row[0]);
  // &not=<hash>/<fileIdx>,… (repeated or a comma list): what /play refused this run (Kids' Play), never its best
  const not = new Set(params.getAll('not').flatMap((v) => v.split(',')));
  const rest = from ? [] : shown.slice(FIRST).filter((r) => plays(r) && !not.has(`${r.row[0]}/${r.row[1]}`)); // biggest first
  // Kids' Play (&heard=<lang>, &prefer=<the release last played>) reads only this page, so its best comes whether or not
  // a row here plays: the one last played, else the biggest heard in lang, else one whose tracks aren't known, else the
  // biggest (Kids.pick's order; the tracks as the app reads them: the file's, else MaxVol's)
  const lang = params.get('heard');
  const tracksOf = ({ row }) => {
    const [read, mv] = heard(row[0]);
    return (read?.length ? read : mv || []).map((t) => t?.[0]).filter(Boolean);
  };
  const found = lang ? rest.find(({ row }) => row[0] === params.get('prefer')) || rest.find((r) => tracksOf(r).includes(lang))
      || rest.find((r) => !tracksOf(r).length) || rest[0]
    : !shown.slice(0, FIRST).some(plays) && rest[0];
  const best = found && [...found.row, 1, ...heard(found.row[0])];
  return new Response(JSON.stringify({
    streams: batch,
    next: !from && shown.length > FIRST ? FIRST : 0,
    total: matched.length,
    languages: [...languages].sort((a, b) => b[1] - a[1]),
    ...(best && { best }),
  }), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      // what TorBox has cached changes slowly (a title whose download Play started: the app asks past its cache).
      // TorBox not answering (-1): not kept, the next ask checks again
      'Cache-Control': cached || !hashes.length || !env.TORBOX_API_KEY ? 'max-age=600' : 'no-store',
      ...corsHeaders(request),
    },
  });
}

// GET /play/<info hash>?file=<Torrentio's fileIdx>&name=<its file name>&tl=<Lampa timeline hash> with header
// X-Play-Token -> {url, time, percent} for DDD (time: the resume point in seconds from /timeline, 0 = none), or
// 202 {progress} while TorBox is still downloading it. Adds the torrent to the TorBox account (one already there
// is found in the list), picks the file Torrentio meant (by name, else its index, else the biggest video) and asks
// for its link. Only for the stick: the route spends the account, so it needs the secret PLAY_TOKEN, which the app
// keeps in its private storage (tools/connect.sh). Links expire: never cached.
// &series=<original name> (an episode): also {playlist: [[season, episode, key, file name, link], ...]} from it on,
// and url is the first one's link (episodesFrom).
const TORBOX_API = 'https://api.torbox.app/v1/api/torrents/';
const VIDEO = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv)$/i;

function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); // no early exit: constant time
  return diff === 0;
}

// The request carries the stick's play token (the app's Net.open adds it to every worker address).
const isStick = (request, env) => sameSecret(request.headers.get('X-Play-Token'), env.PLAY_TOKEN);

// The account's torrents; throws unless TorBox answered with the list (a 401 or 429 is not an empty account).
async function accountTorrents(env) {
  const list = await torboxApi(env, 'mylist?bypass_cache=true');
  if (!Array.isArray(list?.data)) throw new Error('TorBox list');
  return list.data;
}

// Every call to TorBox's API: one it refused (401, 429: too many) or that failed is counted in health (health.sql)
async function torboxFetch(env, url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${env.TORBOX_API_KEY}` } });
  } catch (e) {
    await health(env, 'torbox', e);
    throw e;
  }
  if (!res.ok) await health(env, 'torbox', `${res.status} ${new URL(url).pathname.split('/').pop()}`);
  return res;
}

async function torboxApi(env, path, init = {}) {
  const res = await torboxFetch(env, TORBOX_API + path, { ...within(10000), ...init });
  if (!res.ok && res.status >= 500) throw new Error(`TorBox ${res.status}`);
  return res.json();
}

async function resumePoint(env, tl) {
  if (!tl || !env.DB) return { time: 0, percent: 0 };
  try {
    const t = await env.DB.prepare('SELECT time, percent FROM timeline WHERE hash = ?').bind(tl).first();
    return { time: t?.time ?? 0, percent: t?.percent ?? 0 };
  } catch {
    return { time: 0, percent: 0 }; // no resume point beats no film
  }
}

// TorBox's link to a release's file: adds the torrent to the account (one already there is found in the list; mine:
// its id, known: not added) and picks the file Torrentio meant (by name, else its index, else the biggest video; a
// zamunda.life pack row's " · S01E05": that episode's file, or none).
// {id, files, file, link}, {id, progress} while TorBox still downloads it, or {error, status}. Throws when TorBox is
// down.
async function torboxLink(env, hash, fileIdx, name, mine) {
  let id = mine;
  let answer;
  if (id === undefined) {
    const form = new FormData();
    // with opentrackr: the peers of a zamunda.life release are there (its own tracker is gone), not always in the DHT
    form.append('magnet', `magnet:?xt=urn:btih:${hash}&tr=${encodeURIComponent(`${OPENTRACKR}/announce`)}`);
    answer = await torboxApi(env, 'createtorrent', { method: 'POST', body: form });
    id = answer?.data?.torrent_id ?? answer?.data?.id;
  }
  if (id === undefined) { // already in the account (or refused): look for it there
    const all = await torboxApi(env, 'mylist?bypass_cache=true');
    id = (all?.data || []).find((t) => String(t.hash).toLowerCase() === hash)?.id;
  }
  if (id === undefined) return { error: answer?.detail || answer?.error || 'TorBox refused it.', status: 502 };
  try {
    return await linkIn(env, id, fileIdx, name);
  } catch (e) {
    if (mine === undefined) return { id, error: 'TorBox unavailable.', status: 503 }; // our add: still recorded
    throw e;
  }
}

// A sample clip (".../Sample/movie-grp.mkv", "sample.mkv"): never the film; on the whole path, a Sample/ folder too
const isSample = (f) => /\bsample\b/i.test(String(f.name || ''));
const DISC_STREAM = 'It\'s a Blu-ray or DVD disc\'s stream: the TV can\'t play it. Pick another release.';

async function linkIn(env, id, fileIdx, name) {
  const t = (await torboxApi(env, `mylist?id=${id}&bypass_cache=true`))?.data;
  if (!t) return { id, error: 'TorBox lost it.', status: 502 }; // id: an add of ours still leaves at night
  if (!t.download_present) return { id, progress: Math.round((t.progress || 0) * 100) };
  const files = t.files || [];
  const videos = files.filter((f) => VIDEO.test(f.name) && !isSample(f));
  // a pack row of zamunda.life's names its episode (" · S01E05"): that file, or a release's only video
  const tag = String(name).match(/ · S(\d+)E(\d+)$/);
  // its episode, or a file of two that holds it (Avatar's Bulgarian pack: "S03E09-E10": from the 9th)
  const holdsIt = (f) => {
    const leaf = String(f.short_name || f.name).split('/').pop();
    const [s, e] = episodeOf(leaf) || [];
    const last = Number((leaf.match(/S\d{1,2}[ ._-]?EP?\d{1,3}-(?:EP?)?(\d{1,3})(?!\d)/i) || [])[1]) || e; // E09-E10, E07-08
    return s === Number(tag[1]) && e <= Number(tag[2]) && Number(tag[2]) <= last;
  };
  const file = (name && files.find((f) => f.short_name === name || String(f.name).split('/').pop() === name))
    || files.find((f) => f.id === fileIdx && VIDEO.test(f.name))
    || (tag ? videos.find(holdsIt)
      || (videos.length === 1 ? videos[0] : null)
      : videos.sort((a, b) => b.size - a.size)[0]);
  // a disc's stream picked, or no video but a disc's files (a DVD's .vob, an .iso, AVCHD's .mts: not in VIDEO): 422, with
  // the files (play keeps the hash when none of them plays), no link asked
  const disc = file ? DISC_FILE.test(String(file.name)) : !tag && files.some((f) => DISC_FILE.test(String(f.name)));
  if (disc) return { id, files, file, disc, error: DISC_STREAM, status: 422 };
  if (!file) return { id, error: tag ? `No S${tag[1]}E${tag[2]} in this release.` : 'No video in it.', status: 404 };
  // requestdl takes the key as a parameter (it is built for browser redirects); server to server only
  const dl = await torboxApi(env, `requestdl?token=${encodeURIComponent(env.TORBOX_API_KEY)}&torrent_id=${id}&file_id=${file.id}`);
  if (typeof dl?.data !== 'string') return { id, error: dl?.detail || 'No link.', status: 502 };
  return { id, files, file, link: dl.data, release: String(t.name || '') };
}

// The play log (plays.sql): a row for each film or episode Play started, with what the app says it is (&card=tv_1399
// &title=<its name>&s=1&e=5, an older app sends none: the first report brings the card), where it was played from
// (&via=home:<row>, search, history, film:more…) and, the first play since the app started, how long after (&opened=<s>);
// not a probe's.
const PLAY_TITLE_MAX = 200;
const PLAY_VIA_MAX = 100;
function playRow(q, hash, got, start) {
  const tl = q.get('tl') || '';
  if (!/^\d{1,10}$/.test(tl) || q.has('probe')) return null;
  const card = /^(movie|tv)_\d{1,10}$/.test(q.get('card') || '') ? q.get('card') : null;
  const n = (k) => (/^\d{1,4}$/.test(q.get(k) || '') && Number(q.get(k)) > 0 ? Number(q.get(k)) : null);
  return [Date.now(), tl, card, (q.get('title') || '').slice(0, PLAY_TITLE_MAX) || null, n('s'), n('e'), hash,
    got.release.slice(0, 300) || null, String(got.file.short_name || got.file.name || '').split('/').pop().slice(0, 300) || null,
    start, (q.get('via') || '').slice(0, PLAY_VIA_MAX) || null, /^\d{1,7}$/.test(q.get('opened') || '') ? Number(q.get('opened')) : null];
}

async function play(request, env, ctx, hash) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const q = new URL(request.url).searchParams;
  // &kids (Kids mode): no resume point of the household's, no play log row, no Lampa keys in the playlist: the stick
  // keeps its own points
  const kids = q.has('kids');
  const resume = kids ? { time: 0, percent: 0 } : resumePoint(env, q.get('tl')); // alongside TorBox's three calls
  // played: a torrent a probe added stays in the account (dropProbeAdds)
  const played = env.DB?.prepare('INSERT OR REPLACE INTO plays (hash, t) VALUES (?, ?)').bind(hash, Date.now()).run()
    .catch(() => {});
  try {
    const got = await torboxLink(env, hash, Number(q.get('file') ?? -1), q.get('name') || '');
    await played;
    // A disc's stream (a "BDRemux" that is a lone 00001.m2ts: its name never said, Torrentio gives no file name; a DVD's
    // .vob): told now, not after DDD fails on it. Kept, so its list shows it as a Disc from then on, only when nothing
    // in the torrent plays: a pack with .mkv titles beside an .m2ts one (or extra) keeps its rows; a sample doesn't
    // count (linkIn never picks one either)
    if (got.disc && !got.files.some((x) => VIDEO.test(String(x.name)) && !DISC_FILE.test(String(x.name)) && !isSample(x))) {
      await env.DB?.prepare('INSERT OR REPLACE INTO discs (hash, t) VALUES (?, ?)').bind(hash, Date.now()).run().catch(() => {});
    }
    if (got.error) {
      await health(env, 'play', got.error);
      return corsError(request, got.error, got.status);
    }
    if (got.progress !== undefined) {
      return new Response(JSON.stringify({ progress: got.progress }), {
        status: 202, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) },
      });
    }
    // its audio for the source chips, with the link in hand: no TorBox add spent on it
    // (in a call of its own when it can: up to 24 range reads and the frame walks on top of Play's work could pass the
    // free plan's 10 ms of CPU and fail Play itself)
    if (env.DB && ctx) {
      ctx.waitUntil(env.SELF ? env.SELF.fetch(`https://self/audio/${hash}?file=${got.file.id}&name=${encodeURIComponent(
        got.file.short_name || '')}`, { headers: { 'X-Play-Token': env.PLAY_TOKEN } }).catch(() => {})
        : rememberAudio(env, hash, got.link, true));
    }
    const point = await resume;
    // DDD's start: the point as Timeline.startMs reads it, or the app's own (&from=<s>: Resume at … near the end)
    const from = /^\d{1,6}$/.test(q.get('from') || '') ? Number(q.get('from')) : null;
    const row = env.DB && !kids && playRow(q, hash, got, from ?? (point.time > 10 && point.percent < 90 ? point.time : 0));
    const logged = row ? env.DB.prepare(`INSERT INTO play_log (t, tl, card, title, season, episode, hash, release, file, start,
      via, opened) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...row).run().catch(() => {}) : null; // no log beats no film
    const playlist = q.has('series')
      ? await episodesFrom(request, env, ctx, got.id, got.files, got.file, q.get('series'), got.link, q.has('probe'), kids) : [];
    await logged;
    // stream: the film's torrent and file, for Ask about this moment (ask.py signs its own /stream address of them)
    return new Response(JSON.stringify(playlist.length
      ? { url: playlist[0][4], ...point, playlist }
      : { url: got.link, ...point, ...(q.has('ask') ? { stream: `${got.id}/${got.file.id}` } : {}) }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) },
    });
  } catch (e) {
    await health(env, 'play', e);
    return corsError(request, 'TorBox unavailable.', 502);
  }
}

// GET /audio/<info hash>?file=<Torrentio's fileIdx>&name=<its file name> with header X-Play-Token -> {tracks: [[lang,
// codec, channels, atmos, name], ...]} (audioTracks): a cached release's audio, for the chips on its source row. Read
// once and kept (the audio table; Play reads the one played for free). Reading one nobody played spends a TorBox add,
// so at most PROBES_MINUTE a minute and PROBES_HOUR an hour (TorBox allows ~10 a minute and ~50 an hour, and Play
// needs its own): 429 {later: true} past that.
const PROBES_MINUTE = 4;
const PROBES_HOUR = 20;
// and at most what the night's runs take out of the account again (3 runs x DROPS), so adds never pile up there
const PROBES_DAY = () => 3 * (DROPS - 1);

async function audio(request, env, hash) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env.DB) return corsError(request, 'No database.', 503);
  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
  const now = Date.now();
  const known = await audioRow(env, hash);
  if (settled(known)) {
    return known.tracks !== 'null' ? json({ tracks: JSON.parse(known.tracks) })
      : corsError(request, 'Its audio couldn\'t be read today.', 502);
  }
  const q = new URL(request.url).searchParams;
  let got;
  let mine;
  try {
    // in the account already (played before): read as it is, no add (none of the budget), and left there
    mine = (await accountTorrents(env)).find((t) => String(t.hash).toLowerCase() === hash)?.id;
    if (mine === undefined) {
      const spent = await env.DB.prepare('SELECT SUM(t > ?) minute, SUM(t > ?) hour, COUNT(*) day FROM probes WHERE t > ?')
        .bind(now - 60_000, now - 3_600_000, now - 86_400_000).first();
      if ((spent?.minute || 0) >= PROBES_MINUTE || (spent?.hour || 0) >= PROBES_HOUR
        || (spent?.day || 0) >= PROBES_DAY()) return json({ later: true }, 429);
      await env.DB.prepare('DELETE FROM probes WHERE t <= ?').bind(now - 86_400_000).run();
    }
    got = await torboxLink(env, hash, Number(q.get('file') ?? -1), q.get('name') || '', mine);
  } catch {
    return corsError(request, 'TorBox unavailable.', 502);
  }
  // our add: out of the account again at night unless played by then (dropProbeAdds), not now: the user may be
  // pressing OK on this very row
  if (mine === undefined && got.id !== undefined) { // an add happened: it spends the budget
    await env.DB.prepare('INSERT INTO probes (t) VALUES (?)').bind(now).run();
    await env.DB.prepare('INSERT OR REPLACE INTO added (hash, id, t) VALUES (?, ?, ?)').bind(hash, got.id, now).run();
  }
  const tracks = got.link ? await rememberAudio(env, hash, got.link) : null;
  if (got.error && got.status !== 503) { // no video in it (a disc), lost, no link: unreadable, settled for a day
    await env.DB.prepare("INSERT OR REPLACE INTO audio (hash, tracks, t) VALUES (?, 'null', ?)").bind(hash, now).run();
  }
  if (!got.link) return corsError(request, got.error || 'Not on TorBox yet.', 502);
  return tracks ? json({ tracks }) : corsError(request, 'Couldn\'t read its audio.', 502);
}

const RETRY_UNREADABLE = 86_400_000; // a file whose audio couldn't be read: asked again a day later
const audioRow = (env, hash) => env.DB.prepare('SELECT tracks, t FROM audio WHERE hash = ?').bind(hash).first();
// read (tracks), or unreadable less than RETRY_UNREADABLE ago: not read again
const settled = (k) => Boolean(k) && (k.tracks !== 'null' || Date.now() - k.t < RETRY_UNREADABLE);

// The torrents probes added (audio), taken out of the account in the night's quiet hours (the hourly cron at 01-03
// UTC, DROPS a run beside For you's 25 and follows' FOLLOWS_FETCH of the 50 subrequests) unless played since: then
// they're the user's. A delete TorBox refused (or down) stays for the next run. ponytail: check, then delete; a Play
// of that very torrent in between (at 4 am) could lose its link.
const DROPS = 50 - 25 - FOLLOWS_FETCH - 2;
async function dropProbeAdds(env, now) {
  await env.DB.prepare('DELETE FROM added WHERE EXISTS (SELECT 1 FROM plays p WHERE p.hash = added.hash AND '
    + 'p.t >= added.t)').run(); // played since: the user's now
  await env.DB.prepare('DELETE FROM plays WHERE t < ?').bind(now - 7 * 86_400_000).run();
  const { results } = await env.DB.prepare(`SELECT hash, id FROM added WHERE t < ? ORDER BY t LIMIT ${DROPS - 1}`)
    .bind(now - 3_600_000).all();
  if (!results.length) return;
  // one subrequest for the account's list: a row whose torrent already left it (deleted by hand, /torbox/drop, expired)
  // is done, so it never blocks the queue (DROPS - 1 deletes beside it)
  const have = new Set((await accountTorrents(env)).map((t) => t.id));
  const failed = [];
  const done = await Promise.all(results.map(({ id }) => !have.has(id) || torboxApi(env, 'controltorrent', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ torrent_id: id, operation: 'delete' }),
  }).then((a) => a?.success === true || (failed.push(`delete ${id}: ${a?.detail || 'refused'}`), false),
    (e) => (failed.push(`delete ${id}: ${e?.message ?? e}`), false))));
  for (const [i, { hash }] of results.entries()) {
    if (done[i]) await env.DB.prepare('DELETE FROM added WHERE hash = ?').bind(hash).run();
  }
  failedJob(failed);
}

// MaxVol (jr.maxvol.pro, a Jacred of Russian trackers: what Lampa's torbox plugin searches) lists TorrServer's ffprobe
// of most releases it has, so their audio tracks without reading anything: ~90% of Torrentio's Rutor/Rutracker rows,
// none of the others (Wakanda Forever 17/19 and 0/50, Dune: Part Two 41/44 and 0/97; 2026-11-09). No Atmos in it (a
// track named so only). A film's hash -> tracks (as audioTracks'), kept a day in D1 (an hour when it had none or
// failed). Its search wants a title: TMDB's find by the IMDb id, the original one when it's in Latin letters.
const MAXVOL = 'https://jr.maxvol.pro/api/v2.0/indexers/all/results';
const FF_CODECS = { truehd: 'TrueHD', eac3: 'DD+', ac3: 'DD', aac: 'AAC', flac: 'FLAC', opus: 'Opus', mp3: 'MP3',
  vorbis: 'Vorbis' };
const ffCodec = (st) => (st.codec_name === 'dts' ? (/HD/.test(st.profile || '') ? 'DTS-HD' : 'DTS')
  : /^pcm/.test(st.codec_name) ? 'PCM' : FF_CODECS[st.codec_name] || String(st.codec_name || '').toUpperCase());

async function maxvolOf(env, imdb) {
  const kept = await env.DB.prepare('SELECT tracks, t FROM maxvol WHERE imdb = ?').bind(imdb).first();
  if (kept && Date.now() - kept.t < (kept.tracks.length > 2 ? 86_400_000 : 3_600_000)) return JSON.parse(kept.tracks);
  // asked in a call of its own (SELF, GET /maxvol): MaxVol's parse (1.5-5 ms, measured on a Mac) on top of the list's
  // could pass the free plan's 10 ms and kill the list itself, before D1 keeps it (so on every opening)
  if (!env.SELF) return maxvolAudio(env, imdb); // no binding (node tests)
  try {
    const res = await env.SELF.fetch(`https://self/maxvol/${imdb}`, { headers: { 'X-Play-Token': env.PLAY_TOKEN } });
    if (!res.ok) throw new Error(`maxvol ${res.status}`);
    return await res.json();
  } catch { // that call failed (killed past its CPU, a bad binding): {} kept an hour, not asked on every opening
    await env.DB.prepare('INSERT OR REPLACE INTO maxvol (imdb, tracks, t) VALUES (?, ?, ?)').bind(imdb, '{}', Date.now())
      .run();
    return {};
  }
}

// A title's name as trackers spell it (the original one when it's in Latin letters, else TMDB's English one) and its
// year, from TMDB's find by the IMDb id; {} when TMDB doesn't know the id. Throws when TMDB is down.
async function latinTitle(env, imdb) {
  const o = await (await tmdb(env, `find/${imdb}`, '&external_source=imdb_id')).json();
  const m = (o.movie_results || [])[0] || (o.tv_results || [])[0];
  if (!m) return {};
  const original = m.original_title || m.original_name || '';
  return { title: /^[\x20-\x7e]+$/.test(original) ? original : m.title || m.name, english: m.title || m.name || '',
    year: (m.release_date || m.first_air_date || '').slice(0, 4) };
}

// GET /maxvol/<IMDb id> (the play token; the worker's own call, maxvolOf): MaxVol asked, its map kept and answered.
async function maxvolAudio(env, imdb) {
  const map = {};
  try {
    const { title, year } = await latinTitle(env, imdb);
    if (title) {
      const res = await fetch(`${MAXVOL}?${new URLSearchParams({ Query: `${title} ${year}`.trim(), title_original: title,
        year, Category: '2000,5000' })}`, within(10000));
      for (const r of res.ok ? (await res.json()).Results || [] : []) {
        const hash = (String(r.MagnetUri).match(/btih:([0-9a-f]{40})/i) || [])[1];
        if (!hash || !Array.isArray(r.ffprobe)) continue;
        map[hash.toLowerCase()] = r.ffprobe.filter((st) => st?.codec_type === 'audio').map((st) => {
          const name = String(st.tags?.title || '').slice(0, 40);
          // newer ffprobe says it in the profile ("Dolby TrueHD + Dolby Atmos"), older only a track title might
          const atmos = /atmos/i.test(`${name} ${st.profile || ''}`);
          return [langCode(st.tags?.language), ffCodec(st), Number(st.channels) || 0, Number(atmos), name];
        });
      }
    }
  } catch (e) {
    console.log('maxvol', imdb, String(e)); // wrangler tail
  }
  await env.DB.prepare('INSERT OR REPLACE INTO maxvol (imdb, tracks, t) VALUES (?, ?, ?)')
    .bind(imdb, JSON.stringify(map), Date.now()).run();
  return map;
}

// Reads a release's audio and keeps it: its tracks ([] = not MKV/MP4), or null when the file couldn't be read (kept
// as 'null': asked again after RETRY_UNREADABLE). Play's (once): not when read before. Never throws (Play's waitUntil).
async function rememberAudio(env, hash, link, once = false) {
  try {
    if (once && settled(await audioRow(env, hash))) return null;
    let tracks = null;
    try {
      tracks = (await audioTracks(link)) || [];
    } catch (e) {
      console.log('audio', hash, String(e)); // wrangler tail
    }
    await env.DB.prepare('INSERT OR REPLACE INTO audio (hash, tracks, t) VALUES (?, ?, ?)')
      .bind(hash, JSON.stringify(tracks), Date.now()).run();
    return tracks;
  } catch (e) {
    console.log('audio', hash, String(e));
    return null;
  }
}

// The rows Play found to be a disc's stream (play): their hashes (none without the table).
async function discsKnown(env, hashes) {
  if (!env.DB || !hashes.length) return new Set();
  try {
    const { results } = await env.DB.prepare('SELECT hash FROM discs WHERE hash IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(hashes)).all();
    return new Set(results.map((r) => r.hash));
  } catch {
    return new Set(); // no table yet (audio.sql not applied)
  }
}

// The audio of the rows asked: hash -> tracks for the ones read before (none without the table).
async function audioKnown(env, hashes) {
  if (!env.DB || !hashes.length) return new Map();
  try {
    // one JSON value, not a ? each: a whole list (up to MAX) is past D1's 100 bound values
    const { results } = await env.DB.prepare('SELECT hash, tracks, t FROM audio WHERE hash IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(hashes)).all();
    // unreadable: [] (as not MKV/MP4: the stick doesn't ask) until it's asked again
    return new Map(results.filter(settled).map((r) => [r.hash, JSON.parse(r.tracks) ?? []]));
  } catch {
    return new Map(); // no table yet (audio.sql not applied): the rows come without
  }
}

// A video file's audio tracks from its first bytes, over a few Range requests (the free plan: 50 subrequests and
// 10 ms of CPU a request, so never a whole index): [[lang, codec, channels, atmos 0/1, name], ...] in the file's order.
// lang: the app's codes (Torrentio's flags: RU, UA, EN…; '' unknown); codec: TrueHD, DTS-HD, DTS, DD+, DD, AAC, FLAC,
// Opus, PCM…; atmos: TrueHD's 16-channel presentation or E-AC-3's JOC objects, read from the track's first frame as
// Media3's Ac3Util does (else a track named "Atmos"). null: neither MKV nor MP4 (AVI, TS: not read).
const LANGS = {
  ru: 'RU', rus: 'RU', uk: 'UA', ukr: 'UA', en: 'EN', eng: 'EN', be: 'BY', bel: 'BY', kk: 'KZ', kaz: 'KZ',
  de: 'DE', ger: 'DE', deu: 'DE', fr: 'FR', fre: 'FR', fra: 'FR', es: 'ES', spa: 'ES', it: 'IT', ita: 'IT',
  ja: 'JP', jpn: 'JP', ko: 'KR', kor: 'KR', zh: 'CN', chi: 'CN', zho: 'CN', pl: 'PL', pol: 'PL', pt: 'PT',
  por: 'PT', tr: 'TR', tur: 'TR', hi: 'IN', hin: 'IN', bg: 'BG', bul: 'BG', cs: 'CZ', cze: 'CZ', ces: 'CZ',
  nl: 'NL', dut: 'NL', nld: 'NL', sv: 'SE', swe: 'SE', da: 'DK', dan: 'DK', nb: 'NO', no: 'NO', nor: 'NO',
  ar: 'SA', ara: 'SA', he: 'IL', heb: 'IL', sr: 'RS', srp: 'RS', el: 'GR', gre: 'GR', ell: 'GR',
}; // as Torrentio's flags (a country: SE, DK, SA…); a code not here: its first two letters (bul read BU before)
const langCode = (l) => {
  const k = String(l || '').toLowerCase().split('-')[0];
  return !k || k === 'und' ? '' : LANGS[k] || k.slice(0, 2).toUpperCase();
};
const uint = (b, s, e) => {
  let v = 0;
  for (let i = s; i < e; i++) v = v * 256 + b[i];
  return v;
};
const ascii = (b, s, e) => String.fromCharCode(...b.subarray(s, e));
const utf8 = (b, s, e) => new TextDecoder().decode(b.subarray(s, e)).replace(/\0+$/, '').trim();
const findBytes = (b, pattern) => {
  outer: for (let i = 0; i + pattern.length <= b.length; i++) {
    for (let j = 0; j < pattern.length; j++) if (b[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
};

async function audioTracks(link) {
  let reads = 0;
  const read = async (from, n) => {
    if (++reads > 24) throw new Error('too many reads');
    const res = await fetch(link, { headers: { Range: `bytes=${from}-${from + n - 1}` }, ...within() });
    if (res.status !== 206) { // 200 would be the whole film
      await res.body?.cancel();
      throw new Error(`range: HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  };
  const head = await read(0, 256 * 1024);
  if (uint(head, 0, 4) === 0x1a45dfa3) return mkvAudio(head, read);
  if (ascii(head, 4, 8) === 'ftyp') return mp4Audio(head, read);
  return null;
}

// Matroska. An EBML number at p: {v, n}; an id keeps its length marker (0x1A45DFA3), a size doesn't, and a size of
// all ones (unknown: a live Segment or Cluster) is Infinity. null: not all of it in b.
function vint(b, p, id = false) {
  if (p >= b.length) return null;
  let n = 1;
  while (n <= 8 && !(b[p] & (0x100 >> n))) n++;
  if (n > 8 || p + n > b.length) return null;
  let v = id ? b[p] : b[p] & (0xff >> n);
  let ones = v === 0xff >> n;
  for (let i = 1; i < n; i++) {
    v = v * 256 + b[p + i];
    ones = ones && b[p + i] === 0xff;
  }
  return { v: !id && ones ? Infinity : v, n };
}

// An element at p: {id, at, data, end} (positions in b), null when its head isn't all in b.
function ebml(b, p) {
  const id = vint(b, p, true);
  const size = id && vint(b, p + id.n);
  if (!size) return null;
  const data = p + id.n + size.n;
  return { id: id.v, at: p, data, end: data + size.v };
}

// The elements in b[s, e) (e may lie past b: as far as b goes).
function* ebmlKids(b, s, e) {
  while (s < Math.min(e, b.length)) {
    const x = ebml(b, s);
    if (!x) return;
    yield x;
    if (x.end === Infinity) return;
    s = x.end;
  }
}

const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const MKV_CODECS = [[/^A_TRUEHD/, 'TrueHD'], [/^A_DTS\/(LOSSLESS|EXPRESS)/, 'DTS-HD'], [/^A_DTS/, 'DTS'],
  [/^A_EAC3/, 'DD+'], [/^A_AC3/, 'DD'], [/^A_AAC/, 'AAC'], [/^A_FLAC/, 'FLAC'], [/^A_OPUS/, 'Opus'], [/^A_PCM/, 'PCM'],
  [/^A_MPEG/, 'MP3'], [/^A_VORBIS/, 'Vorbis']];

async function mkvAudio(head, read) {
  const top = ebml(head, 0);
  const seg = top && ebml(head, top.end);
  if (!seg || seg.id !== SEGMENT) return [];
  // Tracks and the first Cluster: by the SeekHead, else as met; after: where the next element we didn't see starts
  let tracksAt = -1;
  let clusterAt = -1;
  let after = seg.data;
  for (const x of ebmlKids(head, seg.data, seg.end)) {
    if (x.id === 0x114d9b74) {
      for (const seek of ebmlKids(head, x.data, x.end)) {
        let id = 0;
        let pos = -1;
        for (const f of ebmlKids(head, seek.data, seek.end)) {
          if (f.id === 0x53ab) id = uint(head, f.data, f.end);
          if (f.id === 0x53ac) pos = seg.data + uint(head, f.data, f.end);
        }
        if (id === TRACKS) tracksAt = pos;
        if (id === CLUSTER && clusterAt < 0) clusterAt = pos;
      }
    }
    if (x.id === TRACKS) tracksAt = x.at;
    if (x.id === CLUSTER) {
      clusterAt = x.at;
      break;
    }
    after = x.end;
  }
  if (tracksAt < 0) return [];
  let b = head;
  let t = ebml(b, tracksAt);
  if (!t || t.end > b.length) {
    b = await read(tracksAt, 256 * 1024);
    t = ebml(b, 0);
    if (!t) return [];
  }
  const tracks = [];
  for (const e of ebmlKids(b, t.data, t.end)) {
    if (e.id !== 0xae) continue;
    const tr = { lang: 'eng', name: '', ch: 1, codec: '' }; // Matroska's defaults: English, one channel
    let bcp = '';
    for (const f of ebmlKids(b, e.data, e.end)) {
      if (f.id === 0xd7) tr.num = uint(b, f.data, f.end);
      else if (f.id === 0x83) tr.type = uint(b, f.data, f.end);
      else if (f.id === 0x86) tr.codec = utf8(b, f.data, f.end);
      else if (f.id === 0x22b59c) tr.lang = utf8(b, f.data, f.end);
      else if (f.id === 0x22b59d) bcp = utf8(b, f.data, f.end);
      else if (f.id === 0x536e) tr.name = utf8(b, f.data, f.end);
      else if (f.id === 0xe1) for (const a of ebmlKids(b, f.data, f.end)) if (a.id === 0x9f) tr.ch = uint(b, a.data, a.end);
    }
    if (bcp) tr.lang = bcp;
    if (tr.type === 2) tracks.push(tr);
  }
  const want = new Map(tracks.filter((x) => /^A_(TRUEHD|EAC3|DTS)/.test(x.codec)).map((x) => [x.num, x]));
  if (want.size) { // best effort: a failed range read here keeps the tracks, Atmos / DTS-HD then from the name
    try {
      if (clusterAt < 0) clusterAt = await hopTo(read, after, CLUSTER);
      if (clusterAt >= 0) await firstFrames(read, clusterAt, want);
    } catch { /* the frames' reads only */ }
  }
  return tracks.map((x) => {
    let codec = (MKV_CODECS.find(([re]) => re.test(x.codec)) || [, x.codec.replace(/^A_/, '')])[1];
    if (codec === 'DTS' && x.hd) codec = 'DTS-HD';
    return [langCode(x.lang), codec, x.ch, Number(x.atmos ?? /atmos/i.test(x.name)), x.name];
  });
}

// From a top-level element at `at`, element by element (16 bytes read each) to the first with this id: its place, -1.
async function hopTo(read, at, id) {
  for (let hops = 0; hops < 8 && Number.isFinite(at); hops++) {
    const x = ebml(await read(at, 16), 0);
    if (!x) return -1;
    if (x.id === id) return at;
    at += x.end;
  }
  return -1;
}

// The first block of each wanted track, from the first Cluster on: 256 KB at a time, stepping over the video's big
// blocks without reading them (a 4K key frame is a few MB). Sets atmos / hd on the tracks.
async function firstFrames(read, at, want) {
  const WINDOW = 256 * 1024;
  let b = await read(at, WINDOW);
  let base = at;
  const cluster = ebml(b, 0);
  if (!cluster || cluster.id !== CLUSTER) return;
  let p = base + cluster.data;
  const left = new Set(want.keys());
  for (let reads = 1; left.size && reads < 8;) {
    if (p - base + 64 > b.length && b.length === WINDOW) { // near its end, and not the file's (a short read)
      b = await read(p, WINDOW);
      base = p;
      reads++;
    }
    const x = ebml(b, p - base);
    if (!x) return;
    if (x.id === CLUSTER) { // the next one: into it
      p = base + x.data;
      continue;
    }
    // Timestamp, SimpleBlock, BlockGroup, PrevSize, Position, and CRC-32 / Void (ffmpeg writes a CRC-32 first in
    // every cluster): stepped over; anything else is past the clusters
    if (x.end === Infinity || ![0xe7, 0xa3, 0xa0, 0xab, 0xa7, 0xbf, 0xec].includes(x.id)) return;
    const block = x.id === 0xa0 ? [...ebmlKids(b, x.data, x.end)].find((k) => k.id === 0xa1) : x;
    const track = block && vint(b, block.data);
    if (track && left.has(track.v)) {
      left.delete(track.v);
      const s = block.data + track.n + 3; // the track, a 2-byte time, flags
      let frame = b.subarray(s, Math.min(block.end, b.length));
      if (block.end > b.length && frame.length < 4096) {
        frame = await read(base + s, Math.min(block.end - s, 16 * 1024));
        reads++;
      }
      firstFrame(want.get(track.v), frame);
    }
    p = base + x.end;
  }
}

function firstFrame(tr, b) {
  if (tr.codec.startsWith('A_TRUEHD')) { // major sync, its signature 0xB752, then substream_info: bit 7 = 16 channels
    const p = findBytes(b, [0xf8, 0x72, 0x6f, 0xba]);
    if (p >= 0 && p + 18 <= b.length && b[p + 8] === 0xb7 && b[p + 9] === 0x52) tr.atmos = (b[p + 17] & 0x80) !== 0;
  } else if (tr.codec.startsWith('A_EAC3')) {
    const p = findBytes(b, [0x0b, 0x77]);
    if (p >= 0) tr.atmos = eac3Joc(b.subarray(p));
  } else if (findBytes(b, [0x64, 0x58, 0x20, 0x25]) >= 0) { // DTS: an extension substream after the core
    tr.hd = true;
  }
}

// An E-AC-3 syncframe's addbsi says JOC (Atmos): Media3's Ac3Util.parseAc3SyncframeInfo, bit for bit, to that field.
// undefined: too short to tell.
function eac3Joc(b) {
  let pos = 0;
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) {
      if (pos >> 3 >= b.length) throw new Error('short');
      v = v * 2 + ((b[pos >> 3] >> (7 - (pos & 7))) & 1);
    }
    return v;
  };
  const skip = (n) => { pos += n; };
  const bit = () => bits(1) === 1;
  try {
    pos = 40;
    if (bits(5) <= 10) return false; // bsid: AC-3
    pos = 16; // syncword
    const strmtyp = bits(2);
    skip(3 + 11); // substreamid, frmsiz
    const fscod = bits(2);
    let numblkscod = 3;
    let blocks = 6;
    if (fscod === 3) skip(2);
    else {
      numblkscod = bits(2);
      blocks = [1, 2, 3, 6][numblkscod];
    }
    const acmod = bits(3);
    const lfeon = bit();
    skip(5 + 5); // bsid, dialnorm
    if (bit()) skip(8); // compr
    if (acmod === 0) {
      skip(5);
      if (bit()) skip(8);
    }
    if (strmtyp === 1 && bit()) skip(16); // chanmap
    if (bit()) { // mixmdate
      if (acmod > 2) skip(2);
      if ((acmod & 1) && acmod > 2) skip(6);
      if (acmod & 4) skip(6);
      if (lfeon && bit()) skip(5);
      if (strmtyp === 0) {
        if (bit()) skip(6);
        if (acmod === 0 && bit()) skip(6);
        if (bit()) skip(6);
        const mixdef = bits(2);
        if (mixdef === 1) skip(5);
        else if (mixdef === 2) skip(12);
        else if (mixdef === 3) {
          const mixdeflen = bits(5);
          if (bit()) { // mixdata2e
            skip(5);
            for (let i = 0; i < 7; i++) if (bit()) skip(4);
            if (bit()) { // addche
              if (bit()) skip(4);
              if (bit()) skip(4);
            }
          }
          if (bit()) { // mixdata3e
            skip(5);
            if (bit()) {
              skip(7);
              if (bit()) skip(8);
            }
          }
          skip(8 * (mixdeflen + 2));
          pos = Math.ceil(pos / 8) * 8;
        }
        if (acmod < 2) {
          if (bit()) skip(14);
          if (acmod === 0 && bit()) skip(14);
        }
        if (bit()) { // frmmixcfginfoe
          if (numblkscod === 0) skip(5);
          else for (let i = 0; i < blocks; i++) if (bit()) skip(5);
        }
      }
    }
    if (bit()) { // infomdate
      skip(5);
      if (acmod === 2) skip(4);
      if (acmod >= 6) skip(2);
      if (bit()) skip(8);
      if (acmod === 0 && bit()) skip(8);
      if (fscod < 3) skip(1);
    }
    if (strmtyp === 0 && numblkscod !== 3) skip(1); // convsync
    if (strmtyp === 2 && (numblkscod === 3 || bit())) skip(6); // blkid
    return bit() && bits(6) === 1 && bits(8) === 1; // addbsie, addbsil, addbsi
  } catch {
    return undefined;
  }
}

// MP4: the top-level boxes to moov, then each trak's head where it starts (64 KB: its stsd comes before the sample
// tables, which are the MBs of a moov).
const MP4_CODECS = {
  'ac-3': 'DD', 'ec-3': 'DD+', mlpa: 'TrueHD', dtsc: 'DTS', dtsh: 'DTS-HD', dtsl: 'DTS-HD', dtse: 'DTS-HD',
  dtsx: 'DTS-HD', mp4a: 'AAC', Opus: 'Opus', fLaC: 'FLAC', 'ac-4': 'AC-4', ipcm: 'PCM', lpcm: 'PCM', '.mp3': 'MP3',
};
const ACMOD_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5];

function mp4Box(b, s) {
  if (s < 0 || s + 8 > b.length) return null;
  let size = uint(b, s, s + 4);
  let hl = 8;
  if (size === 1) {
    if (s + 16 > b.length) return null;
    size = uint(b, s + 8, s + 16);
    hl = 16;
  } else if (size === 0) size = Infinity; // to the end of the file
  return size < hl ? null : { type: ascii(b, s + 4, s + 8), at: s, data: s + hl, end: s + size };
}

function* mp4Kids(b, s, e) {
  while (s < Math.min(e, b.length)) {
    const x = mp4Box(b, s);
    if (!x) return;
    yield x;
    s = x.end;
  }
}

const mp4Find = (b, s, e, path) => {
  for (const x of mp4Kids(b, s, e)) {
    if (x.type === path[0]) return path.length === 1 ? x : mp4Find(b, x.data, Math.min(x.end, e), path.slice(1));
  }
  return null;
};

async function mp4Audio(head, read) {
  let b = head;
  let base = 0;
  const box = async (at) => { // the box at `at`, with the 64 KB from it in b when it isn't
    if (at + 16 > base + b.length || at < base) {
      b = await read(at, 64 * 1024);
      base = at;
    }
    return mp4Box(b, at - base);
  };
  let at = 0;
  let moov = null;
  for (let hops = 0; hops < 8 && Number.isFinite(at); hops++) {
    const x = await box(at);
    if (!x) return [];
    if (x.type === 'moov') {
      moov = { data: at + x.data - x.at, end: at + x.end - x.at };
      break;
    }
    at += x.end - x.at;
  }
  if (!moov) return [];
  const tracks = [];
  for (let p = moov.data; p + 8 <= moov.end;) {
    let x = await box(p);
    if (!x) break;
    if (x.type === 'trak' && p - base + 32 * 1024 > b.length && p + 32 * 1024 < moov.end) {
      b = await read(p, 64 * 1024);
      base = p;
      x = mp4Box(b, 0);
    }
    const track = x.type === 'trak' && mp4Track(b, x.data, Math.min(x.end, b.length));
    if (track) tracks.push(track);
    p += x.end - x.at;
  }
  return tracks;
}

// AAC's channels from esds: ES_Descriptor (3) → DecoderConfigDescriptor (4) → DecoderSpecificInfo (5), the
// AudioSpecificConfig's channelConfiguration (7 = 7.1). 0: not said (a program config element).
function aacChannels(d) {
  let p = 4; // version, flags
  const descriptor = () => { // its tag and where its body starts and ends
    const tag = d[p++];
    let size = 0;
    for (let i = 0; i < 4; i++) {
      const x = d[p++];
      size = size * 128 + (x & 0x7f);
      if (!(x & 0x80)) break;
    }
    return { tag, body: p, end: p + size };
  };
  let x = descriptor();
  if (x.tag !== 3) return 0;
  const flags = d[p + 2];
  p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x40 ? 1 + d[p + 3] : 0) + (flags & 0x20 ? 2 : 0);
  x = descriptor();
  if (x.tag !== 4) return 0;
  p += 13;
  x = descriptor();
  if (x.tag !== 5 || x.end > d.length) return 0;
  let bit = p * 8;
  const bits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++, bit++) v = v * 2 + ((d[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  if (bits(5) === 31) bits(6); // object type
  if (bits(4) === 15) bits(24); // sampling frequency
  const config = bits(4);
  return config === 7 ? 8 : config <= 6 ? config : 0;
}

function mp4Track(b, s, e) {
  const hdlr = mp4Find(b, s, e, ['mdia', 'hdlr']);
  if (!hdlr || ascii(b, hdlr.data + 8, hdlr.data + 12) !== 'soun') return null;
  const mdhd = mp4Find(b, s, e, ['mdia', 'mdhd']);
  let lang = '';
  if (mdhd) {
    const at = mdhd.data + (b[mdhd.data] === 1 ? 32 : 20);
    const l = uint(b, at, at + 2);
    lang = String.fromCharCode(((l >> 10) & 31) + 96, ((l >> 5) & 31) + 96, (l & 31) + 96);
  }
  const stsd = mp4Find(b, s, e, ['mdia', 'minf', 'stbl', 'stsd']);
  const entry = stsd && mp4Box(b, stsd.data + 8);
  if (!entry) return null;
  let ch = uint(b, entry.data + 16, entry.data + 18);
  let atmos = 0;
  for (const c of mp4Kids(b, entry.data + 28, Math.min(entry.end, e))) {
    const d = b.subarray(c.data, Math.min(c.end, b.length));
    if (c.type === 'dac3' && d.length >= 2) ch = ACMOD_CHANNELS[(d[1] >> 3) & 7] + ((d[1] >> 2) & 1);
    if (c.type === 'esds') ch = aacChannels(d) || ch; // the sample entry says 2 even for 5.1
    if (c.type === 'dec3' && d.length >= 5) { // the first independent substream, its dependent's channels, JOC
      const dependent = (d[4] >> 1) & 15;
      const chanLoc = dependent ? ((d[4] & 1) << 8) | d[5] : 0;
      let extra = 0;
      for (let bit = 0; bit < 9; bit++) if (chanLoc & (1 << bit)) extra += [0, 1, 4, 5, 6].includes(bit) ? 2 : 1;
      ch = ACMOD_CHANNELS[(d[3] >> 1) & 7] + (d[3] & 1) + extra;
      const after = 2 + (dependent ? 4 : 3);
      atmos = Number(d.length > after && (d[after] & 1) === 1);
    }
  }
  const name = utf8(b, hdlr.data + 24, Math.min(hdlr.end, e));
  return [langCode(lang), MP4_CODECS[entry.type] || entry.type, ch, atmos || Number(/atmos/i.test(name)), name];
}

function episodeOf(name) {
  // then "s01 ep18" (Gravity Falls' Bulgarian pack; "s01 ep01-07" is a range of them, not ep01) and "S3 - 20" (Avatar's:
  // a season, a spaced dash, the episode; not "S01 - 720p")
  const m = String(name).match(/S(\d{1,2})[ ._-]?E(\d{1,3})(?!\d)/i) || String(name).match(/(?:^|[^\d])(\d{1,2})x(\d{2,3})(?!\d)/i)
    || String(name).match(/S(\d{1,2})[ ._-]?EP(\d{1,3})(?!\d|\s*-\s*\d)/i) || String(name).match(/\bS(\d{1,2}) - (\d{1,3})(?![\w-])/i);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// Lampa's timeline key of an episode (as the app's Timeline.key): season, ':' after season 10, episode, original name.
const episodeKey = ([s, e], original) => lampaHash(`${s}${s > 10 ? ':' : ''}${e}${original}`);

// A series played from a torrent with more episodes (a season's, a series'): the episode asked for and the ones after
// it in the torrent, in order, for DDD's playlist: DDD goes on to the next by itself. Each as
// [season, episode, Lampa's key, file name, link]: the link is this worker's /stream address of that file, the same
// every time (DDD keeps its own resume point per address), which gets TorBox's link when DDD asks for it (TorBox's
// links don't live for a whole night of episodes). 30 at most; none when the file names say no episode.
// quiet (Kids mode): the same from the episode asked for, with no key either (the stick keeps its own points).
// probe (intro-detect.py): all the torrent's episodes, with links that mark nothing watched (no Lampa key, no
// previous episode).
async function episodesFrom(request, env, ctx, torrent, files, file, original, link, probe = false, quiet = false) {
  if (!episodeOf(file.short_name || file.name)) return [];
  const all = files.filter((f) => VIDEO.test(f.name) && !isSample(f))
    .map((f) => ({ f, at: episodeOf(f.short_name || f.name) })).filter((x) => x.at)
    .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || b.f.size - a.f.size)
    .filter((x, i, a) => !i || x.at[0] !== a[i - 1].at[0] || x.at[1] !== a[i - 1].at[1]); // two of one: the bigger
  const from = all.findIndex((x) => x.f.id === file.id);
  if (from < 0) return [];
  const origin = new URL(request.url).origin;
  await keepLink(ctx, origin, torrent, file.id, link); // DDD's first ask for it costs no TorBox call
  const begin = probe ? 0 : from;
  // a disc file (a raw .m2ts: no duration, DDD may not play it) ends the playlist before it, as Play never picks one
  const disc = all.findIndex((x, i) => i > begin && DISC_FILE.test(String(x.f.name)));
  return Promise.all(all.slice(begin, Math.min(begin + 30, disc < 0 ? Infinity : disc)).map(async (x, i) => {
    const key = probe || quiet ? '' : episodeKey(x.at, original);
    const prev = !probe && !quiet && from + i > 0 ? episodeKey(all[from + i - 1].at, original) : '';
    const sig = await signed(env, `${torrent}/${x.f.id}/${key}/${prev}`);
    return [x.at[0], x.at[1], key, x.f.short_name || String(x.f.name).split('/').pop(),
      `${origin}/stream/${torrent}/${x.f.id}?tl=${key}&prev=${prev}&sig=${sig}`];
  }));
}

// HMAC-SHA-256 of a /stream address with PLAY_TOKEN, 32 hex: only addresses /play made are answered.
async function signed(env, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PLAY_TOKEN), { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  return [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// TorBox's link of a file kept at this Cloudflare location for half an hour (seeks ask /stream again), and a mark
// that the episode was streamed, for 3 hours (the next one's first ask then marks it watched).
const LINK_S = 1800;
const SEEN_S = 3 * 3600;
const cacheKey = (origin, what) => new Request(`${origin}/__cache/${what}`);
async function keepLink(ctx, origin, torrent, fileId, link, key) {
  if (typeof caches === 'undefined') return;
  const puts = [caches.default.put(cacheKey(origin, `link/${torrent}/${fileId}`),
    new Response(link, { headers: { 'Cache-Control': `max-age=${LINK_S}` } }))];
  if (key) puts.push(caches.default.put(cacheKey(origin, `seen/${key}`), new Response('1', { headers: { 'Cache-Control': `max-age=${SEEN_S}` } })));
  const all = Promise.all(puts);
  if (ctx) ctx.waitUntil(all);
  else await all;
}
const cached = async (origin, what) => (typeof caches === 'undefined' ? null
  : caches.default.match(cacheKey(origin, what)).then((r) => (r ? r.text() : null)));

// GET /stream/<TorBox torrent id>/<file id>?tl=<Lampa key>&prev=<the previous episode's key>&sig=… (from /play) ->
// 302 to TorBox's link. The episode's first ask (no Range, or from byte 0) while the previous one was streamed in
// the last 3 hours means DDD went on from it (it asks for the next file only once the current one is all loaded,
// its last minutes) or the user went on by hand: the previous one is marked watched, so Continue goes on even when
// DDD never answers the app (the TV turned off, the app killed).
// ponytail: stopping episode 5 half way and starting 6 by hand within 3 hours marks 5 watched too
async function stream(request, env, ctx, torrent, fileId) {
  const q = new URL(request.url).searchParams;
  const tl = q.get('tl') || '';
  const prev = q.get('prev') || '';
  if (!/^\d{0,10}$/.test(tl) || !/^\d{0,10}$/.test(prev) // no tl: intro-detect.py's probe
    || !sameSecret(q.get('sig') || '', await signed(env, `${torrent}/${fileId}/${tl}/${prev}`))) {
    return corsError(request, 'Forbidden.', 403);
  }
  const origin = new URL(request.url).origin;
  let link = await cached(origin, `link/${torrent}/${fileId}`);
  const first = !/^bytes=[1-9]/.test(request.headers.get('Range') || '');
  if (!link || first) {
    if (!link) {
      try {
        const dl = await torboxApi(env, `requestdl?token=${encodeURIComponent(env.TORBOX_API_KEY)}&torrent_id=${torrent}&file_id=${fileId}`);
        if (typeof dl?.data !== 'string') return corsError(request, dl?.detail || 'No link.', 502);
        link = dl.data;
      } catch {
        return corsError(request, 'TorBox unavailable.', 502);
      }
    }
    await keepLink(ctx, origin, torrent, fileId, link, tl);
  }
  if (first && prev && env.DB && await cached(origin, `seen/${prev}`)) {
    await env.DB.prepare(`INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?1, 0, 0, 100, ?2)
      ON CONFLICT (hash) DO UPDATE SET time = timeline.duration, percent = 100, updated = excluded.updated
      WHERE timeline.percent < 90`).bind(prev, Date.now()).run().catch(() => {}); // no mark beats no film
  }
  return new Response(null, { status: 302, headers: { Location: link, 'Cache-Control': 'no-store' } });
}

// GET /timeline[?hash=<hash>,…] -> {timelines: {hash: {time, duration, percent, updated[, card, season, episode]}}}
// POST /timeline {timelines: [{hash, time, duration, percent[, updated, card, season, episode]}]} -> 204
// Resume points shared by lampa-native and Lampa (the torbox-en plugin pulls them into Lampa's timeline and pushes
// its own), in D1 (timeline.sql), keyed by Lampa's hash of the title (+ season and episode); times in
// seconds. Per point the newer one wins (updated, ms; stamped here when missing, as from the stick). For the
// stick (X-Play-Token) and the CUB accounts in CUB_ACCOUNTS (checked with CUB, as /grades): one household's.
async function timelineAllowed(request, env) {
  return isStick(request, env) || Boolean(await cubUser(request, env));
}

async function timeline(request, env) {
  if (!(await timelineAllowed(request, env))) return corsError(request, 'Forbidden.', 403);
  const json = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(request) };
  if (request.method === 'GET') {
    const only = new URL(request.url).searchParams.get('hash'); // a series' episodes: lampa-native's marks
    const { results } = await (only
      ? env.DB.prepare('SELECT * FROM timeline WHERE hash IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(only.split(',').slice(0, 2000)))
      : env.DB.prepare('SELECT * FROM timeline')).all();
    const timelines = {};
    for (const { hash, card, season, episode, ...t } of results) {
      timelines[hash] = card ? { ...t, card, ...(season ? { season, episode } : {}) } : t;
    }
    return new Response(JSON.stringify({ timelines }), { headers: json });
  }
  const list = (await request.json().catch(() => ({}))).timelines;
  const stick = isStick(request, env);
  // the stick's {hash, log: true, end…}: a play that never had a point (DDD failed to start it, no duration): how it
  // ended goes into the play log, and no resume point is saved (a 0 would win as the newest)
  const logOnly = (t) => stick && t?.log === true;
  const ok = (t) => /^\d{1,10}$/.test(String(t?.hash)) && (logOnly(t)
    || ['time', 'duration', 'percent'].every((k) => Number.isFinite(t[k])) && (t.updated === undefined || Number.isFinite(t.updated)));
  if (!Array.isArray(list) || list.length > 2000 || !list.every(ok)) return corsError(request, 'Bad timeline.', 400);
  const now = Date.now();
  const int = (v) => (Number.isInteger(v) && v > 0 ? v : null);
  const point = (t) => ({
    hash: String(t.hash), time: Math.round(t.time), duration: Math.round(t.duration), percent: Math.round(t.percent),
    updated: Math.round(t.updated ?? now), card: /^(movie|tv)_\d+$/.test(t.card) ? t.card : null,
    season: int(t.season), episode: int(t.episode),
  });
  const rows = list.filter((t) => !logOnly(t)).map(point);
  // One query for any number of points (D1's free plan allows 50 queries per request): the rows as one JSON; none (only
  // log-only answers): no query
  if (rows.length) await env.DB.prepare(`INSERT INTO timeline (hash, time, duration, percent, updated, card, season, episode)
    SELECT value->>'hash', value->>'time', value->>'duration', value->>'percent', value->>'updated', value->>'card',
      value->>'season', value->>'episode' FROM json_each(?) WHERE true
    ON CONFLICT (hash) DO UPDATE SET time = excluded.time, duration = excluded.duration, percent = excluded.percent,
      updated = excluded.updated, card = COALESCE(excluded.card, card), season = COALESCE(excluded.season, season),
      episode = COALESCE(excluded.episode, episode)
    WHERE excluded.updated > timeline.updated`).bind(JSON.stringify(rows)).run();
  // The stick's reports move its plays on (the play log): Lampa's points are only resume points
  if (stick) {
    for (const t of list.slice(0, PLAY_LOG_POINTS)) {
      const r = logOnly(t) ? { ...point(t), time: null, duration: null, percent: null, updated: null } : point(t);
      await logReport(env, r, playEnd(t), now).catch(() => {});
    }
  }
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// How a play ended, from the stick's answer (null each: not said): DDD's end_by ("completion", "user", "limit", "error"),
// the audio track it played (DDD's audio_track: "Dub|ru|audio/ac3|6"), the languages asked (audio_lang "ru,uk"), the
// subtitles (subtitle_track, "off"), the speed, and DDD's error (its PlaybackException's code name).
const playEnd = (t) => {
  const text = (v, max) => (typeof v === 'string' && v && v.length <= max && !/[\u0000-\u001f]/.test(v) ? v : null);
  return [/^[a-z_]{1,16}$/.test(t.end || '') ? t.end : null, text(t.audio, 200), /^[a-z,-]{1,40}$/.test(t.lang || '') ? t.lang : null,
    text(t.sub, 200), Number.isFinite(t.speed) && t.speed > 0 && t.speed <= 16 ? t.speed : null,
    /^[A-Za-z0-9_ ]{1,80}$/.test(t.error || '') ? t.error : null];
};
const PLAY_END = 'end_by = COALESCE(?, end_by), audio = COALESCE(?, audio), lang = COALESCE(?, lang), sub = COALESCE(?, sub), '
  + 'speed = COALESCE(?, speed), error = COALESCE(?, error)';

// A report of DDD's (a point of the stick's) on the play it belongs to: the newest row of that key started within
// PLAY_LOG_WINDOW. None and a card: a playlist's next episode (DDD went on by itself), a row of its own with the
// release of the card's newest play (Play only started the first), and that play's end_by "next" (it had no answer:
// DDD went on, not "none came"). end: playEnd's, with its answer when it closed. r's time, duration, percent, updated
// null: no point (a log-only answer: a start that failed), the row's stay. Only a row that is still its card's newest
// play: a later episode played yesterday too gets a row of its own, not yesterday's.
const PLAY_LOG_WINDOW = 12 * 3600e3;
const PLAY_LOG_POINTS = 5; // the stick sends one a report
async function logReport(env, r, end, now) {
  const since = now - PLAY_LOG_WINDOW;
  const update = () => env.DB.prepare(`UPDATE play_log SET time = COALESCE(?, time), duration = COALESCE(?, duration),
      percent = COALESCE(?, percent), updated = COALESCE(?, updated),
      card = COALESCE(card, ?), season = COALESCE(season, ?), episode = COALESCE(episode, ?), ${PLAY_END}
    WHERE id = (SELECT id FROM play_log WHERE tl = ? AND t > ? ORDER BY t DESC, id DESC LIMIT 1)
      AND (card IS NULL OR id = (SELECT p.id FROM play_log p WHERE p.card = play_log.card AND p.t > ?
        ORDER BY p.t DESC, p.id DESC LIMIT 1))`)
    .bind(r.time, r.duration, r.percent, r.updated, r.card, r.season, r.episode, ...end, r.hash, since, since).run();
  if ((await update()).meta?.changes !== 0 || !r.card) return; // a report a play: one statement
  if (r.season) {
    await env.DB.prepare(`UPDATE play_log SET end_by = 'next'
      WHERE id = (SELECT id FROM play_log WHERE card = ? AND t > ? AND tl <> ? ORDER BY t DESC, id DESC LIMIT 1)
        AND end_by IS NULL`)
      .bind(r.card, since, r.hash).run();
  }
  await env.DB.prepare(`INSERT INTO play_log (t, tl, card, title, season, episode, hash, release, start)
    SELECT ?, ?, card, title, ?, ?, hash, release, 0 FROM play_log WHERE card = ? AND t > ? ORDER BY t DESC, id DESC LIMIT 1`)
    .bind(now, r.hash, r.season, r.episode, r.card, since).run();
  await update();
}

// GET /plays?n=50 (the stick's token) -> {plays: [{t, tl, card, title, season, episode, hash, release, file, start, time,
// duration, percent, updated, end_by, audio, lang, sub, speed, error, via, opened}, ...], health: [{name, ok, failed,
// error, errors, note}, ...]}: the play log, newest first (n: 1-500), for reading why plays stop early and which row leads
// to one, and the health table (health.sql).
// Not the app's (its fields may be null).
async function playsPage(request, env) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env.DB) return corsError(request, 'No database.', 503);
  const n = Math.max(1, Math.min(500, Number(new URL(request.url).searchParams.get('n')) || 50));
  const [{ results }, rows] = await Promise.all([env.DB.prepare('SELECT * FROM play_log ORDER BY t DESC, id DESC LIMIT ?').bind(n).all(),
    env.DB.prepare('SELECT * FROM health ORDER BY name').all().catch(() => ({ results: [] }))]); // no table: a missed setup.sh
  return new Response(JSON.stringify({ plays: results, health: rows.results }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Lampa's Utils.hash: Java's String.hashCode as a positive decimal. Its timeline keys a film by its original title.
function lampaHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return String(Math.abs(h));
}

// Home cards in English for CUB's cards (CUB keeps Lampa's card as it was shown: Russian names and posters from CUB's
// own lists): the search index's (titles), else TMDB's en-US, which then go into the index. [type, id] pairs in;
// a card for each, in order (TMDB failed or more than `fetchMax` missing: the card CUB kept).
// fetchMax: a number, or {left}: a budget shared with other calls, spent as TMDB is asked (the cron's 50 subrequests).
async function englishCards(env, wanted, fallback, fetchMax = 20) {
  if (!wanted.length) return [];
  const pairs = JSON.stringify(wanted.map(([type, id]) => ({ type, id })));
  const known = new Map(env.DB ? (await env.DB.prepare(`SELECT t.type, t.id, t.card FROM titles t
      JOIN json_each(?) j ON t.type = j.value->>'type' AND t.id = j.value->>'id'`).bind(pairs).all()
    .then((r) => r.results).catch(() => [])).map((r) => [`${r.type}:${r.id}`, JSON.parse(r.card)]) : []);
  // each pair once (a title on two services is one call); a budget object ({left}) also learns how many were cut
  // by it (cut) and how many TMDB failed (failed: not a 404 or a title without a poster, which are final)
  const all = [...new Map(wanted.filter(([type, id]) => !known.has(`${type}:${id}`)).map((w) => [w.join(':'), w])).values()];
  const missing = all.slice(0, fetchMax.left ?? fetchMax);
  let failed = 0;
  const fetched = (await Promise.all(missing.map(([type, id]) => tmdb(env, `${type}/${id}`)
    .then((res) => (res.ok ? res.json() : (res.status !== 404 && failed++, null)))
    .then((m) => (m && m.poster_path ? { type, m } : null))
    .catch(() => (failed++, null))))).filter(Boolean);
  if (fetchMax.left !== undefined) {
    fetchMax.left -= missing.length;
    fetchMax.cut = (fetchMax.cut || 0) + all.length - missing.length; // || 0: For you's budget has neither
    fetchMax.failed = (fetchMax.failed || 0) + failed;
  }
  for (const { type, m } of fetched) known.set(`${type}:${m.id}`, cardOf(m, type));
  if (fetched.length && env.DB) {
    await env.DB.prepare(`INSERT INTO titles (type, id, card, votes, seen, en)
        SELECT value->>'type', value->>'id', value->>'card', value->>'votes', ?2, value->>'en' FROM json_each(?1) WHERE true
        ON CONFLICT (type, id) DO NOTHING`)
      .bind(JSON.stringify(fetched.map(({ type, m }) => ({ type, id: m.id, card: JSON.stringify(cardOf(m, type)),
        votes: m.vote_count || 0, en: words(`${m.title || m.name} ${m.original_title || m.original_name || ''}`) }))),
      Date.now()).run().catch(() => {}); // next time from TMDB again
  }
  return wanted.map(([type, id], i) => known.get(`${type}:${id}`) || fallback[i]);
}

// Series' last aired episode ("season:episode"), original name (Lampa's keys) and English card, from TMDB, kept in
// D1 (shows.sql; showStale): a series leaves Continue browsing once that episode is watched
// and comes back when a new one airs; also its IMDb id, seasons and air dates, for new episodes. At most SHOW_FETCH
// asked of TMDB a request (the free plan's 50 subrequests); the others on the next asks. ids in, id → {original,
// last, card, imdb, seasons, aired} out (shows.sql).
const SHOW_FETCH = 12;
// Asked of TMDB again on the next episode's air date (hourly that day; a week at most), a month after it ended or
// was canceled, every 3 days while it waits for a date: a new season may come years later.
function showStale(r, now) {
  if (!r || r.seasons == null || r.status == null) return true; // or kept before these were
  const age = now - r.t;
  if (r.status === 'Ended' || r.status === 'Canceled') return age > 30 * 86400e3;
  if (r.next_air) return (now >= Date.parse(r.next_air) && age > 3600e3) || age > 7 * 86400e3;
  return age > 3 * 86400e3;
}
async function shows(env, ids) {
  const now = Date.now();
  const have = new Map(env.DB && ids.length ? (await env.DB.prepare(
    'SELECT * FROM shows WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids)).all().then((r) => r.results).catch(() => [])).map((r) => [r.id, r]) : []);
  const stale = ids.filter((id) => showStale(have.get(id), now)).slice(0, SHOW_FETCH);
  const got = (await Promise.all(stale.map((id) => tmdb(env, `tv/${id}`, '&append_to_response=external_ids')
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)))).filter((m) => m && m.id && m.poster_path);
  const rows = got.map((m) => {
    const l = m.last_episode_to_air;
    return { id: m.id, original: m.original_name || m.name || '', last: l ? `${l.season_number}:${l.episode_number}` : '',
      card: JSON.stringify(cardOf(m, 'tv')), t: now, imdb: m.external_ids?.imdb_id || null, aired: l?.air_date || null,
      status: m.status || null, next_air: m.next_episode_to_air?.air_date || null,
      seasons: JSON.stringify((m.seasons || []).filter((x) => x.season_number > 0)
        .map((x) => [x.season_number, x.episode_count || 0, x.air_date || null])) };
  });
  for (const r of rows) have.set(r.id, r);
  if (rows.length && env.DB) {
    await env.DB.prepare(`INSERT INTO shows (id, original, last, card, t, imdb, seasons, aired, status, next_air)
        SELECT value->>'id', value->>'original', value->>'last', value->>'card', value->>'t', value->>'imdb',
          value->>'seasons', value->>'aired', value->>'status', value->>'next_air' FROM json_each(?) WHERE true
        ON CONFLICT (id) DO UPDATE SET original = excluded.original, last = excluded.last, card = excluded.card,
          t = excluded.t, imdb = excluded.imdb, seasons = excluded.seasons, aired = excluded.aired,
          status = excluded.status, next_air = excluded.next_air`)
      .bind(JSON.stringify(rows)).run().catch(() => {}); // asked again next time
  }
  return have;
}

// Your place in a series: the furthest episode watched to 90 % (w: [season, episode, when], null: none) and how many
// aired after it (left: its poster's "26 ep left"). s: shows(); done: the timeline's points past
// 70 % by hash.
function place(s, done) {
  const seasons = JSON.parse(s.seasons || '[]');
  const [ls, le] = s.last.split(':').map(Number);
  let w = null;
  let left = 0;
  for (const [n, count] of seasons) {
    for (let e = 1; e <= count && (n < ls || (n === ls && e <= le)); e++) {
      const p = done.get(episodeKey([n, e], s.original));
      if (p && p.percent >= 90) {
        w = [n, e, p.updated];
        left = 0;
      } else left++;
    }
  }
  return { seasons, ls, le, w, left };
}

// New episodes: the episode after your furthest watched one aired in the last NEW_DAYS, after you
// watched that one: [season, episode], else null. s: shows(); at: its place().
// ponytail: an air date is known for a season's first episode and the last aired one only (TMDB's series answer),
// so with two or more aired since (a week missed) there is no label until you catch up; upgrade: TMDB's
// tv/<id>/season/<n> for the episode's own date.
const NEW_DAYS = 30;
// The episode after [season, episode]: the next season's first after a season's last.
const after = (seasons, [n, e]) => (e < (seasons.find(([x]) => x === n)?.[1] || 0) ? [n, e + 1] : [n + 1, 1]);
function nextNew(s, at, now) {
  const { seasons, ls, le, w } = at;
  if (!w) return null;
  const next = after(seasons, w);
  if (next[0] > ls || (next[0] === ls && next[1] > le)) return null; // not aired yet
  const aired = Date.parse(next[1] === 1 ? seasons.find(([n]) => n === next[0])?.[2]
    : next[0] === ls && next[1] === le ? s.aired : null);
  return aired > w[2] && now - aired <= NEW_DAYS * 86400e3 ? next : null;
}

// The audio languages the stick asks Coming up about (its own setting: the app can be in English with
// Russian audio): /mine?lang=RU,UA, Torrentio's flag codes; "" any language; none given (an older app) RU,UA.
function askedLangs(request) {
  const q = new URL(request.url).searchParams.get('lang');
  return (q === null ? 'RU,UA' : q).split(',').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
}

// "Russian or Ukrainian": a flag's likely language in English (UA → Ukrainian, as the app's Audio languages sheet)
function langNames(codes) {
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const one = (c) => {
    if (c === 'EN') return 'English';
    try {
      return names.of(new Intl.Locale(`und-${c}`).maximize().language);
    } catch {
      return c;
    }
  };
  return [...new Set(codes.map(one))].join(' or ');
}

// Which of those new episodes are out in the asked audio languages (a dub comes days after the air date; none asked:
// any release): Torrentio's flags, asked at most every FRESH_EVERY per episode until it is (fresh.sql, keyed per
// language set; RU,UA's keys are the ones from before the setting), up to FRESH_MAX a request; its failures are
// asked again next time. [{key, imdb, next}] in, the keys out → when a release in those languages was first seen (ms).
const FRESH_EVERY = 3 * 3600e3;
const FRESH_MAX = 5;
async function freshOut(env, list, langs = ['RU', 'UA']) {
  if (!env.DB || !list.length) return new Map();
  const now = Date.now();
  const tag = langs.join(',') === 'RU,UA' ? '' : `|${langs.join(',')}`;
  const rows = new Map((await env.DB.prepare('SELECT key, out, t FROM fresh WHERE key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(list.map((x) => x.key + tag))).all().then((r) => r.results).catch(() => [])).map((r) => [r.key, r]));
  const row = (x) => rows.get(x.key + tag);
  const wanted = (st) => !langs.length || languagesOf(String(st.title)).some((c) => langs.includes(c));
  const due = env.STREAM_ADDON ? list.filter((x) => !row(x)?.out && now - (row(x)?.t || 0) >= FRESH_EVERY)
    .slice(0, FRESH_MAX) : [];
  const asked = (await Promise.all(due.map(({ key, imdb, next }) => fetch(
    addonStreams(env, 'series', `${imdb}:${next[0]}:${next[1]}`), { signal: AbortSignal.timeout(5000) })
    .then((res) => (res.ok ? res.json() : null))
    .then((j) => j && { key: key + tag, out: (j.streams || []).some(wanted) ? now : null, t: now })
    .catch(() => null)))).filter(Boolean);
  if (asked.length) {
    await env.DB.prepare(`INSERT INTO fresh (key, out, t) SELECT value->>'key', value->>'out', value->>'t'
      FROM json_each(?) WHERE true ON CONFLICT (key) DO UPDATE SET out = excluded.out, t = excluded.t`)
      .bind(JSON.stringify(asked)).run().catch(() => {}); // asked again next time
  }
  for (const a of asked) rows.set(a.key, a);
  return new Map(list.filter((x) => row(x)?.out).map((x) => [x.key, Number(row(x).out)]));
}

// New in 4K: CUB's own list of the latest 4K releases (Lampa's "In high quality" row). Its 4K
// means a 4K release with Russian audio: 13 of its newest 15 films had one on Torrentio, none of its WEB-DL ones
// (Fall 2: 14 English 4K releases). Read once a day; each title's first day in it is kept (uhd.sql), so the row is
// what turned 4K lately. Well-known ones only (100+ votes or IMDb 7+); English cards from the search index or TMDB.
const UHD_LISTS = [['movie', 3], ['tv', 2]]; // [CUB's category, pages of 20]
async function refreshUhd(env, now) {
  const got = [];
  const failed = []; // CUB down: the cards still asked for the ones without; thrown after (failedJob)
  for (const [cat, pages] of UHD_LISTS) {
    for (let p = 1; p <= pages; p++) {
      const json = await fetch(`https://tmdb.cub.best/?cat=${cat}&sort=latest&uhd=true&page=${p}`, within())
        .then((res) => (res.ok ? res.json() : (failed.push(`CUB ${cat} page ${p}: ${res.status}`), null)))
        .catch((e) => (failed.push(`CUB ${cat} page ${p}: ${e?.message ?? e}`), null));
      (json?.results || []).forEach((c, i) => {
        if (c?.id && (Number(c.vote_count) >= 100 || Number(c.imdb_rating) >= 7)) got.push({ type: cat, id: Number(c.id), pos: (p - 1) * 20 + i });
      });
    }
  }
  const rows = (await env.DB.prepare('SELECT type, id, card IS NULL AS bare FROM uhd').all()).results;
  const have = new Set(rows.map((r) => `${r.type}:${r.id}`));
  const want = [...got.filter((x) => !have.has(`${x.type}:${x.id}`)), ...rows.filter((r) => r.bare)]; // no English card yet
  if (!want.length) return failedJob(failed);
  const cards = await englishCards(env, want.map((x) => [x.type, Number(x.id)]), want.map(() => null), 30);
  await env.DB.prepare(`INSERT INTO uhd (type, id, t, pos, card) SELECT value->>'type', value->>'id', ?, value->>'pos',
      value->>'card' FROM json_each(?) WHERE true ON CONFLICT (type, id) DO UPDATE SET card = COALESCE(uhd.card, excluded.card)`)
    .bind(now, JSON.stringify(want.map((x, i) => ({ type: x.type, id: Number(x.id), pos: x.pos ?? 0,
      card: cards[i] ? JSON.stringify(cards[i]) : null })))).run();
  failedJob(failed);
}

// For you (grades-patch.js's, made here: TMDB's recommendations of 240+ graded films are more than the 50
// subrequests a request allows): TMDB recommendations of each Loved (×2), Good (×1) and Bad (×-1) film, kept a week
// (foryou.sql: recs), RECS_FETCH an hour; ranked per account into its top 60 cards (foryou), what /mine shows minus
// what was played since. Higher in a list counts more; 200+ votes and TMDB 6.5+ only; animation only from animated
// films (TMDB adds cartoon spin-offs). Lampa's "We recommend to see" (from the history) is left out: the cron can't
// read CUB.
// Since 2026-12-28 (research-2026-12-28, "Suggestions"): kids' titles (kidsTitle: their grades, and the ones the play log
// shows finished, KIDS_PLAYED) seed the household's kids' For you (foryou "kids", Kids mode's Home: /kids/home), never
// the grown-ups' ("loved Zathura" sat beside The Silence of the Lambs); a title given up on (playLessons) counts as
// Bad; only what is out on digital (digitalState); one genre at most a third of the row (spread).
const RECS_KEEP = 7 * 86400e3;
const RECS_FETCH = 25;
const NAMELESS = 15;
const WEIGHT = { 2: 2, 1: 1, '-1': -1 };
const KIDS_WHO = 'kids'; // foryou's row of the kids' taste: the household's (Kids mode has no account), not a CUB account's
const KIDS_GENRES = [16, 10751, 10762]; // TMDB's Animation, Family and (series) Kids
const KIDS_PICKS = 100; // kept as [id, type]: /kids/home shows those its own rules (rating, dub) let through
const KIDS_PLAYED = 70; // a kids' title played this far (not graded) seeds their For you as Good
const DROP_UNDER = 40; // a title stopped under this percent…
const DROP_TRIES = 2; // …in this many sittings, never further, was given up on
const DROP_APART = 6 * 3600e3; // plays further apart than this are another sitting (three releases tried one evening: one)
const DIGITAL_DAYS = 120;
const DIGITAL_AGAIN = 3 * 86400e3;
const DIGITAL_FETCH = 6;
const GENRE_SHARE = 1 / 3;

// Every US rating a title has is a kids' one (KIDS_RATINGS), and it has one: TMDB's details with release_dates (a film)
// or content_ratings (a series) appended. Kids mode's own check (refreshKidsTitle) and the kids' taste (kidsTitle).
function kidsRated(d, type) {
  const us = ((type === 'tv' ? d.content_ratings : d.release_dates)?.results || []).filter((x) => x.iso_3166_1 === 'US');
  const ratings = (type === 'tv' ? us.map((x) => x.rating) : us.flatMap((x) => (x.release_dates || []).map((r) => r.certification)))
    .filter((r) => r && r !== 'NR');
  return ratings.length > 0 && ratings.every((r) => KIDS_RATINGS.has(r));
}

// A kids' title, whose grade or play says what the kids like, not the grown-ups: animation, family or kids, every US
// rating G or PG (TV-Y..TV-PG). Checked on the real grades 2026-12-28: Zathura, Puss in Boots, Kung Fu Panda, Alvin,
// Stuart Little, DuckTales are; Knives Out, Inception (PG-13), Harry Potter, Back to the Future (no family genre) aren't.
function kidsTitle(d, type) {
  return (d.genres || []).some((g) => KIDS_GENRES.includes(g.id)) && kidsRated(d, type);
}

// What the play log (plays.sql: the household's stick, no account) teaches: each title's furthest percent, when it was
// last played, and the titles given up on: stopped under DROP_UNDER % in DROP_TRIES sittings, never further.
async function playLessons(env) {
  const rows = (await env.DB.prepare('SELECT card, t, percent FROM play_log WHERE card IS NOT NULL ORDER BY t').all()).results;
  const furthest = new Map(), sittings = new Map(), reported = new Map(); // sittings: each one's furthest %
  for (const r of rows) {
    // a play with no report yet (percent null: /play makes the row before DDD starts; a failed start, a lost report)
    // says nothing about the film: not a stop, nor a sitting; sittings are told apart by the reported plays only, so a
    // failed start doesn't hide the stop minutes after it
    if (r.percent == null) continue;
    furthest.set(r.card, Math.max(furthest.get(r.card) ?? 0, Number(r.percent)));
    const these = sittings.get(r.card) || [];
    if (!(r.t - reported.get(r.card) < DROP_APART)) these.push(0);
    these[these.length - 1] = Math.max(these.at(-1), Number(r.percent));
    sittings.set(r.card, these);
    reported.set(r.card, r.t);
  }
  // given up on: DROP_TRIES sittings under DROP_UNDER %, and the last got no further than the one before (15 % one
  // evening and 35 % the next is a film watched in short sittings, not one dropped)
  const dropped = new Set([...sittings].filter(([k, n]) => n.length >= DROP_TRIES && furthest.get(k) < DROP_UNDER
    && n.at(-1) <= n.at(-2)).map(([k]) => k));
  return { furthest, dropped };
}

// Whether a recommendation can be watched now: a series once it aired; a film out in cinemas over DIGITAL_DAYS ago
// (studios' windows to digital are 17-90 days since 2020, so one that old and not out is rare), a newer one when TMDB's
// release_dates name a digital, physical or TV release (known: the digital table, asked by askDigital); none released
// yet or no date: not ("Dune: Part Three" and "Practical Magic 2" were in For you on 2026-12-28). 'out', 'not', or
// 'ask' (not asked lately). A list kept before dates (undefined): out, as before; its seed is asked again within the day.
// day: digitalDay's, made once a run (thousands of dates are compared as strings).
function digitalState(type, id, date, day) {
  if (date === undefined) return 'out';
  if (!date || date > day.today) return 'not';
  if (type === 'tv' || date < day.cutoff) return 'out';
  const k = day.known.get(Number(id));
  if (k?.out === 1) return 'out';
  return k && day.now - k.t < DIGITAL_AGAIN ? 'not' : 'ask';
}

// The digital table read, with the run's today and DIGITAL_DAYS ago as dates.
async function digitalDay(env, now) {
  const known = new Map((await env.DB.prepare('SELECT id, out, t FROM digital').all()).results.map((r) => [r.id, r]));
  const date = (ms) => new Date(ms).toISOString().slice(0, 10);
  return { known, now, today: date(now), cutoff: date(now - DIGITAL_DAYS * 86400e3) };
}

// Kids mode's titles rated for kids, as "movie_603" keys (the kids' taste: kidsTitle's other half).
async function kidsKeys(env) {
  return new Set((await env.DB.prepare('SELECT type, id FROM kids_titles WHERE ok = 1').all()).results.map((x) => `${x.type}_${x.id}`));
}

// Films' release_dates, a call each (the caller's budget): kept in the digital table; what failed is asked next run.
async function askDigital(env, ids, now) {
  const got = (await Promise.all(ids.map((id) => tmdb(env, `movie/${id}/release_dates`)
    .then((res) => (res.ok ? res.json() : null))
    .then((j) => j && { id, t: now, out: (j.results || []).some((c) => (c.release_dates || [])
      .some((r) => [4, 5, 6].includes(r.type) && Date.parse(r.release_date) <= now)) ? 1 : 0 })
    .catch(() => null)))).filter(Boolean);
  if (got.length) {
    await env.DB.prepare(`INSERT INTO digital (id, out, t) SELECT value->>'id', value->>'out', value->>'t' FROM json_each(?) WHERE true
      ON CONFLICT (id) DO UPDATE SET out = excluded.out, t = excluded.t`).bind(JSON.stringify(got)).run();
  }
  return got;
}

// What For you takes at all: 200+ votes and TMDB 6.5+ (a recommendation entry: [type, id, votes, rating, …]).
const ranked = (x) => x[2] >= 200 && x[3] >= 65;

// TMDB's recommendations of the seeds (key -> weight) ranked: higher in a list counts more, ranked() only,
// skip(key, entry, seed) leaves out the rest. lists: key -> its parsed list (parsed once a run: the 10 ms of CPU).
// -> {top: keys best first, why: key -> [part, seed, verb], genre}
function rankRecs(seeds, lists, skip) {
  const score = new Map(), tie = new Map(), why = new Map(), genre = new Map();
  for (const [k, w] of seeds) {
    if (!lists.has(k)) continue;
    lists.get(k).forEach((x, at) => {
      const [type, id, , rating, , first] = x;
      const key = `${type}_${id}`;
      if (!ranked(x) || skip(key, x, k)) return;
      const part = w * (1 - at / 40);
      score.set(key, (score.get(key) || 0) + part);
      tie.set(key, rating);
      genre.set(key, first || 0);
      if (part > 0 && !(why.get(key)?.[0] >= part)) why.set(key, [part, k, w === 2 ? 'loved' : 'liked']);
    });
  }
  const top = [...score].filter(([, x]) => x > 0).sort((a, b) => b[1] - a[1] || tie.get(b[0]) - tie.get(a[0])).map(([k]) => k);
  return { top, why, genre };
}

// One genre (TMDB's first) at most GENRE_SHARE of the picks so far (2 while there are few): the others wait at the end,
// in order, so any first part of the row (/mine shows FORYOU_HOME of the 60) is mixed. Seen 2026-12-28: thrillers on thrillers.
function spread(keys, genreOf) {
  const kept = [], later = [], count = new Map();
  for (const k of keys) {
    const g = genreOf(k) || 0;
    const n = count.get(g) || 0;
    if (g && n >= Math.max(2, Math.floor(GENRE_SHARE * (kept.length + 1)))) later.push(k);
    else {
      kept.push(k);
      count.set(g, n + 1);
    }
  }
  return [...kept, ...later];
}

async function refreshForYou(env) {
  const now = Date.now();
  // every account with grades; the ones still only in KV (the old home, binding GRADES) move to D1 as gradesOf reads them
  const whos = [...new Set([...(await env.DB.prepare('SELECT DISTINCT who FROM grades').all()).results.map((r) => r.who),
    ...(env.GRADES ? (await env.GRADES.list()).keys.map((k) => k.name) : [])])];
  const graded = await Promise.all(whos.map((w) => gradesOf(env, w)));
  const seedsOf = (g) => Object.keys(g || {}).filter((k) => /^(movie|tv)_\d+$/.test(k) && WEIGHT[g[k]?.g]);
  const gradedAnywhere = (k) => graded.some((g) => g?.[k]?.g != null);
  const [lessons, kidsOk, day] = await Promise.all([playLessons(env), kidsKeys(env), digitalDay(env, now)]);
  // the play log's seeds, not graded: the ones given up on (Bad) and the finished ones (Good, if they are kids' titles:
  // a grown-up's film played through says less than a grade; asked all the same, as whether it is a kids' one needs TMDB)
  const played = [...new Set([...lessons.dropped, ...[...lessons.furthest].filter(([, p]) => p >= KIDS_PLAYED).map(([k]) => k)])]
    .filter((k) => /^(movie|tv)_\d+$/.test(k) && !gradedAnywhere(k));
  const seeds = [...new Set([...graded.flatMap(seedsOf), ...played])];
  const have = new Map((await env.DB.prepare('SELECT key, list, t, name, kids FROM recs WHERE key IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(seeds)).all()).results.map((r) => [r.key, r]));
  // a row from before names (2026-11-28) or kids (2026-12-28) is asked again too, after the new and the week-old and at
  // most NAMELESS a run, so the backfill (430+ rows) leaves room for a new grade and for cards (name '': TMDB has none,
  // kept the week)
  const stale = [], nameless = [];
  for (const k of seeds) {
    const r = have.get(k);
    if (!r || now - r.t > RECS_KEEP) stale.push(k);
    else if (r.name == null || r.kids == null) nameless.push(k);
  }
  const due = [...stale, ...nameless.slice(0, NAMELESS)].slice(0, RECS_FETCH);
  const failed = []; // TMDB failing: kept as they were, asked next hour; thrown after the writes (failedJob)
  const got = (await Promise.all(due.map((k) => {
    const [type, id] = k.split('_');
    // the film's details with its recommendations and its ratings appended: one subrequest, its English name (Lampa's
    // card in the grade is in CUB's language) and whether it is a kids' title
    return tmdb(env, `${type}/${id}`, `&append_to_response=recommendations,${type === 'tv' ? 'content_ratings' : 'release_dates'}`)
      // gone from TMDB: kept as it was, nameless, for the week (else asked again every hour)
      .then((res) => (res.ok ? res.json() : res.status === 404 ? { gone: true } : (failed.push(`${k} TMDB ${res.status}`), null)))
      .then((j) => j?.gone ? { key: k, t: now, name: '', list: have.get(k)?.list || '[]', kids: have.get(k)?.kids ?? 0 } : j && {
        key: k, t: now, name: j.title || j.name || '', kids: kidsTitle(j, type) ? 1 : 0,
        list: JSON.stringify((j.recommendations?.results || []).filter((m) => m.id).map((m) => [type, m.id, m.vote_count || 0,
          Math.round((m.vote_average || 0) * 10), (m.genre_ids || []).includes(16) ? 1 : 0, (m.genre_ids || [])[0] || 0,
          m.release_date || m.first_air_date || ''])),
      }).catch((e) => (failed.push(`${k}: ${e?.message ?? e}`), null));
  }))).filter(Boolean);
  if (got.length) {
    await env.DB.prepare(`INSERT INTO recs (key, list, t, name, kids) SELECT value->>'key', value->>'list', value->>'t', value->>'name',
        value->>'kids' FROM json_each(?) WHERE true
      ON CONFLICT (key) DO UPDATE SET list = excluded.list, t = excluded.t, name = excluded.name, kids = excluded.kids`)
      .bind(JSON.stringify(got)).run();
  }
  for (const r of got) have.set(r.key, r);
  const isKids = (k) => kidsOk.has(k) || have.get(k)?.kids === 1;
  const lists = new Map(seeds.filter((k) => have.has(k)).map((k) => [k, JSON.parse(have.get(k).list)]));
  // The run's 50 subrequests (free plan): the recommendations asked above, then the recent films' release dates, then the
  // cards the rankings still lack, all within RECS_FETCH, so follows (10) and the night's drops (13) fit beside it however
  // many accounts there are.
  const cards = { left: RECS_FETCH - due.length };
  const asks = new Set();
  for (const list of lists.values()) {
    for (const x of list) if (ranked(x) && digitalState(x[0], x[1], x[6], day) === 'ask') asks.add(x[1]); // never taken: never asked
  }
  const asking = [...asks].slice(0, Math.max(0, Math.min(DIGITAL_FETCH, cards.left)));
  cards.left -= asking.length;
  for (const r of await askDigital(env, asking, now)) day.known.set(r.id, r);
  const notOut = (x) => digitalState(x[0], x[1], x[6], day) !== 'out';
  const kidsSeeds = new Map(); // the household's: a title graded in two accounts counts once, at its best grade
  for (const [i, who] of whos.entries()) {
    const g = graded[i] || {};
    const adult = new Map();
    for (const k of seedsOf(g)) {
      if (isKids(k)) kidsSeeds.set(k, Math.max(kidsSeeds.get(k) ?? -1, WEIGHT[g[k].g]));
      else adult.set(k, WEIGHT[g[k].g]);
    }
    for (const k of played) if (lessons.dropped.has(k) && !isKids(k)) adult.set(k, -1);
    const { top, why, genre } = rankRecs(adult, lists, (key, x, seed) => (x[4] && !(g[seed]?.card?.genre_ids || []).includes(16))
      || g[key]?.g != null || lessons.dropped.has(key) || notOut(x));
    const best = spread(top, (k) => genre.get(k)).slice(0, 60).map((k) => k.split('_'));
    const picked = (await englishCards(env, best.map(([type, id]) => [type, Number(id)]), best.map(() => null), cards)).filter(Boolean);
    const because = Object.fromEntries(best.map(([type, id]) => {
      const [, seed, verb] = why.get(`${type}_${id}`) || [];
      const name = seed && have.get(seed)?.name; // TMDB's English
      return [`${type}_${id}`, name && `${verb} ${name}`];
    }).filter(([, b]) => b));
    await env.DB.prepare(`INSERT INTO foryou (who, cards, t, why) VALUES (?, ?, ?, ?)
      ON CONFLICT (who) DO UPDATE SET cards = excluded.cards, t = excluded.t, why = excluded.why`)
      .bind(who, JSON.stringify(picked), now, JSON.stringify(because)).run();
  }
  // the kids' For you: their grades (above) and plays; cartoons welcome; [id, type] only, /kids/home has the cards
  for (const k of played) if (isKids(k)) kidsSeeds.set(k, lessons.dropped.has(k) ? -1 : 1);
  if (whos.length) {
    const { top } = rankRecs(kidsSeeds, lists, (key, x) => gradedAnywhere(key) || lessons.dropped.has(key) || notOut(x));
    await env.DB.prepare(`INSERT INTO foryou (who, cards, t, why) VALUES (?, ?, ?, '{}')
      ON CONFLICT (who) DO UPDATE SET cards = excluded.cards, t = excluded.t`)
      .bind(KIDS_WHO, JSON.stringify(top.slice(0, KIDS_PICKS).map((k) => [Number(k.split('_')[1]), k.split('_')[0]])), now).run();
  }
  failedJob(failed);
}

// The curator (research-2026-12-28, "Suggestions"): Home rows chosen for one account from candidates the worker already
// has, never free-form (a free model "recommended" graded titles 8 times of 8 on 2026-12-28; asked to choose from a
// given list it can't). The hourly cron's GET /curate/refresh (the worker's own call: its own 50 subrequests) makes per
// account (curated.sql in foryou.sql), once a night (CURATE_HOUR) or each hour until its rows are made:
// - the pool: For you's 60, New in 4K's newest UHD_POOL, and up to GEMS_MAX less-known recommendations of the Loved and
//   Liked (under GEM_VOTES votes, TMDB 7+, out on digital); never what was graded, marked, played to 90 % or given up on
//   (the play log), nor a kids' title (theirs is Kids mode's). /mine leaves out what CUB's history has played since.
// - Because you loved X (BECAUSE_ROWS), from the newest Loved grown-up films with ROW_MIN usable recommendations each.
// - the LLM's CURATED_ROWS rows with a reason each for a title
//   ("Because you loved Knives Out", "Hidden gems"), checked by curatedRows: candidates only, each once, FRANCHISE_MAX a
//   franchise, GEM_SHARE under GEM_VOTES votes.
// Search's Tonight themes choose from the same pool when the home server doesn't answer (themeFromPool).
// Subrequests: CURATE_FETCH TMDB cards (all accounts), one LLM call an account a night, ~8 D1 queries an account.
const CURATE_FETCH = 30;
const CURATE_HOUR = 2; // UTC: the night's quiet hour (Kids' titles aren't refreshed then)
const CURATE_EVERY = 20 * 3600e3;
const CURATED_ROWS = 2; // with BECAUSE_ROWS: 48 cards at most more on Home (review 2: Posters' near-screen
// walk and showMine's rebuild grow with the cards; Home was 160)
const CURATED_CARDS = 12; // a row: Home's memory is its views (posters only near the screen), so the new rows stay short
const ROW_MIN = 4;
const POOL_MAX = 150;
const UHD_POOL = 40;
const GEMS_MAX = 50;
const GEM_VOTES = 5000;
const GEM_SHARE = 0.3;
const FRANCHISE_MAX = 2;
const BECAUSE_ROWS = 2; // from the newest Loved with ROW_MIN usable recommendations (2 since Watch again went, 2026-12-28)
const FORYOU_HOME = 30; // For you's cards on Home (20 until 2026-12-28)
const CLAUDE_MODEL = 'claude-haiku-5-5';
const CLAUDE_MS = 25000;

// A franchise, near enough without asking TMDB for collections: the title before a colon or dash, without a number at
// the end, its first two words ("Harry Potter and the…", "Toy Story 3", "Avatar: The Way of Water" → avatar).
function franchise(name) {
  return String(name || '').toLowerCase().split(/:| - | – /)[0].replace(/\s+(part|chapter|vol\.?|volume)\s+\w+$/, '')
    .replace(/\s+(\d+|[ivx]+)$/, '').replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().split(/\s+/)
    .filter((w) => !['the', 'a', 'an'].includes(w)).slice(0, 2).join(' ');
}

// A model's answer of rows ({rows: [{title, ids}]}) made safe: only candidates' ids (pool: [[key, card, votes]]), each
// title once, FRANCHISE_MAX of a franchise in all rows, CURATED_CARDS a row, rows of ROW_MIN or more; then, while under
// GEM_SHARE of the picks have under GEM_VOTES votes, the last well-known picks give way to the pool's unused gems.
// -> [[title, [Home card]]]
// Home's own rows' titles, which the app may act on ("For you", "Continue browsing"…), and the nightly "Because you
// loved X" (its X changes after the night's rows were made): never a curated row's title, nor one title twice.
const HOME_TITLES = ['Continue browsing', 'For you', 'New in 4K', 'My list', 'Finish later', 'Rate what you watched'];
const titleKey = (t) => String(t).trim().toLowerCase();
const ownTitle = (t) => HOME_TITLES.some((h) => titleKey(h) === titleKey(t)) || titleKey(t).startsWith('because you loved');
function curatedRows(said, pool) {
  const byKey = new Map(pool.map((p) => [p[0], p]));
  const titles = new Set();
  const used = new Set(), franchises = new Map();
  const fits = (p, more = new Map()) => (franchises.get(franchise(p[1][2])) || 0) + (more.get(franchise(p[1][2])) || 0) < FRANCHISE_MAX;
  const take = (p) => {
    used.add(p[0]);
    franchises.set(franchise(p[1][2]), (franchises.get(franchise(p[1][2])) || 0) + 1);
    return p;
  };
  const out = [];
  for (const r of (Array.isArray(said?.rows) ? said.rows : []).slice(0, 2 * CURATED_ROWS)) { // a refused row: the next
    if (out.length === CURATED_ROWS) break;
    // a refused title takes nothing: no franchise counted for it
    if (typeof r?.title !== 'string' || !r.title.trim() || ownTitle(r.title) || titles.has(titleKey(r.title))) continue;
    const title = r.title.trim().slice(0, 60);
    // the row's picks with its own franchise count, taken only once it reaches ROW_MIN: a short row takes nothing
    const picks = [], own = new Map();
    for (const id of Array.isArray(r?.ids) ? r.ids : []) {
      const p = byKey.get(String(id));
      if (!p || used.has(p[0]) || picks.includes(p) || !fits(p, own) || picks.length >= CURATED_CARDS) continue;
      own.set(franchise(p[1][2]), (own.get(franchise(p[1][2])) || 0) + 1);
      picks.push(p);
    }
    if (picks.length < ROW_MIN) continue;
    out.push([title, picks.map(take)]);
    titles.add(titleKey(title));
  }
  const gem = (p) => p[2] > 0 && p[2] < GEM_VOTES;
  const want = Math.ceil(GEM_SHARE * out.reduce((n, [, ps]) => n + ps.length, 0));
  let gems = out.reduce((n, [, ps]) => n + ps.filter(gem).length, 0);
  const spare = pool.filter((p) => gem(p) && !used.has(p[0]));
  for (let r = out.length - 1; r >= 0; r--) {
    const ps = out[r][1];
    for (let i = ps.length - 1; i >= 0 && gems < want; i--) {
      if (gem(ps[i])) continue;
      while (spare.length && !fits(spare[0])) spare.shift();
      if (!spare.length) break;
      ps[i] = take(spare.shift());
      gems++;
    }
  }
  return out.map(([title, ps]) => [title, ps.map((p) => p[1])]);
}

// The pool as the model reads it: "m603 | The Matrix (1999) | 26000 votes".
const poolLines = (pool) => pool.map(([key, c, votes]) => `${key} | ${c[2]}${c[3] ? ` (${c[3]})` : ''} | ${votes ? `${votes} votes${votes < GEM_VOTES ? ' (gem)' : ''}` : 'votes unknown'}`)
  .join('\n');

// What the model knows of the viewer: the newest Loved, Liked and Disliked (original titles with the year), as
// /voice/taste; keep(key) chooses which (the grown-ups' only).
function tasteLines(g, keep) {
  const name = (c = {}) => {
    const n = c.original_title || c.original_name || c.title || c.name;
    const y = String(c.release_date || c.first_air_date || '').slice(0, 4);
    return n && (y ? `${n} (${y})` : n);
  };
  const list = (test, n) => Object.entries(g).filter(([k, v]) => keep(k) && Number.isInteger(v?.g) && test(v.g))
    .sort(([, a], [, b]) => (b.t || 0) - (a.t || 0)).slice(0, n).map(([, v]) => name(v.card)).filter(Boolean).join('; ');
  return [['Loved', list((x) => x === 2, 40)], ['Liked', list((x) => x === 1, 20)], ['Disliked', list((x) => x <= 0, 15)]]
    .filter(([, l]) => l).map(([t, l]) => `${t}: ${l}`).join('\n');
}

const CURATE_PROMPT = [
  'You choose films and series for the home screen of one household that watches on a TV.',
  'Choose ONLY from the candidates listed, by their id (like m603 or t1399). Never name or invent another title.',
  `Make ${CURATED_ROWS} rows of about ${CURATED_CARDS} titles each, no title twice.`,
  'Give each row a short title (under 40 characters) that says why these fit this viewer, e.g. "Clever mysteries", "Hidden gems", "Something new for you". Not "Because you loved …": the home screen has those rows already.',
  `At least ${Math.round(GEM_SHARE * 100)}% of all picks must be marked (gem). At most ${FRANCHISE_MAX} titles of one franchise or collection in all rows.`,
  'Answer with JSON only: {"rows": [{"title": "...", "ids": ["m603", "t1399"]}]}',
].join('\n');

const THEME_PROMPT = [
  'You choose films and series for one household\'s request (a mood or a theme for tonight) from a list of candidates.',
  'Choose ONLY from the candidates listed, by their id (like m603 or t1399). Never name or invent another title.',
  `Up to ${CURATED_CARDS}, the best fit first; leave out the ones that don't fit the request.`,
  'Answer with JSON only: {"ids": ["m603", "t1399"]}',
].join('\n');

// Workers AI's READS (voice search's model and askModel's fallback), or another model with its options (recaps'): {o, said} with said its
// answer as text or parsed ({response}, or, seen 2026-11-28 from the same model, OpenAI's {choices: [{message: {content}}]});
// said '' on a failure or past ms.
// spent: Workers AI refused for the account's daily free allowance (AiError 4006, "used up your daily free allocation of
// 10,000 neurons"): every call fails until 00:00 UTC, so asking again is no use.
async function readsRun(env, messages, maxTokens, ms, { model = READS, ...more } = {}) {
  let error = '';
  const o = await upTo(env.AI.run(model, { messages, max_tokens: maxTokens, ...more }), ms, null)
    .catch((e) => ((error = String(e)), console.log('model', error), null));
  return { o, said: o?.response ?? o?.choices?.[0]?.message?.content ?? '', spent: /\b4006: /.test(error) };
}

// The time each model may take: the night's curator has minutes; a Tonight theme has the stick's 30 s for the CUB check,
// both models and voice's own reading after them (voiceFind: THEME_SPENT), so a hung Anthropic leaves time for the rest.
const CURATE_MS = { claude: CLAUDE_MS, ai: 30000 };
const THEME_MS = { claude: 8000, ai: 8000 };
const THEME_ALL = 26000; // a theme's own models and the free-form reading after them, at most (the stick waits 30 s)
const THEME_LAST = 3000; // less than this left: "not understood" rather than a reading that can't finish

// An LLM's answer as text: Anthropic's Messages API when the worker has ANTHROPIC_API_KEY (CLAUDE_MODEL; low effort:
// choosing from a list), else (or when it fails or is past ms.claude) Workers AI's READS, at most ms.ai. -> {text, by} or null.
// ms.until (optional): a time both must end by.
async function askModel(env, system, user, maxTokens, ms) {
  const upto = (most) => (ms.until ? Math.min(most, ms.until - Date.now()) : most);
  if (env.ANTHROPIC_API_KEY && upto(ms.claude) > 0) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }],
          output_config: { effort: 'low' } }),
        ...within(upto(ms.claude)),
      });
      const j = res.ok ? await res.json() : null;
      if (!j) console.log('claude', res.status);
      else if (j.stop_reason === 'refusal') console.log('claude refused');
      else return { text: (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''), by: 'claude' };
    } catch (e) {
      console.log('claude', String(e));
    }
  }
  if (!env.AI || upto(ms.ai) <= 0) return null;
  const { said } = await readsRun(env, [{ role: 'system', content: system }, { role: 'user', content: user }], maxTokens, upto(ms.ai));
  return said === '' ? null : { text: typeof said === 'object' ? JSON.stringify(said) : String(said), by: 'workers-ai' };
}

// An account's grades with only what the curator reads (the grade, when, the card's names, dates and genres), picked
// out by D1: the whole Lampa cards (465 with their overviews) aren't parsed every hour. {"movie_603": {g, t, card}}
async function gradeFields(env, who) {
  await moveKv(env, who);
  const card = ['original_title', 'title', 'original_name', 'name', 'release_date', 'first_air_date'];
  const rows = (await env.DB.prepare(`SELECT card AS k, v->>'$.g' AS g, v->>'$.t' AS t, ${card.map((f) => `v->>'$.card.${f}' AS ${f}`).join(', ')},
    v->'$.card.genre_ids' AS genres FROM grades WHERE who = ?`).bind(who).all()).results;
  return Object.fromEntries(rows.map((r) => [r.k, { g: r.g, t: r.t,
    card: { ...Object.fromEntries(card.filter((f) => r[f] != null).map((f) => [f, r[f]])), genre_ids: JSON.parse(r.genres || '[]') } }]));
}

async function refreshCurated(env, now) {
  const accounts = (await env.DB.prepare(`SELECT f.who, f.cards, c.rows, c.picked, c.by FROM foryou f
    LEFT JOIN curated c ON c.who = f.who WHERE f.who != ?`).bind(KIDS_WHO).all()).results;
  if (!accounts.length) return;
  const [lessons, kidsOk, day, uhd, marks] = await Promise.all([playLessons(env), kidsKeys(env), digitalDay(env, now),
    env.DB.prepare('SELECT type, id, card FROM uhd WHERE card IS NOT NULL ORDER BY t DESC, pos LIMIT 100').all().then((r) => r.results),
    env.DB.prepare('SELECT who, card, mark FROM marks').all().then((r) => r.results)]);
  const budget = { left: CURATE_FETCH };
  const night = new Date(now).getUTCHours() === CURATE_HOUR;
  const none = []; // the accounts the model gave no rows: thrown after the loop, so job() records the failure
  for (const a of accounts) {
    // the whole rebuild (pool, Because you loved, the model) once a night, or until its rows are made: the
    // other hours' runs would spend the 10 ms of CPU and TMDB's cards on the same answer
    if (!night && a.picked) continue;
    const g = await gradeFields(env, a.who);
    const seeds = Object.keys(g).filter((k) => /^(movie|tv)_\d+$/.test(k) && WEIGHT[g[k]?.g] > 0);
    const have = new Map((await env.DB.prepare('SELECT key, list, name, kids FROM recs WHERE key IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(seeds)).all()).results.map((r) => [r.key, r]));
    const isKids = (k) => kidsOk.has(k) || have.get(k)?.kids === 1;
    const adult = seeds.filter((k) => have.has(k) && !isKids(k));
    const lists = new Map(adult.map((k) => [k, JSON.parse(have.get(k).list)])); // parsed once: the run's 10 ms of CPU
    const marked = new Set(marks.filter((m) => m.who === a.who).map((m) => m.card));
    const away = (k) => g[k]?.g != null || marked.has(k) || lessons.dropped.has(k) || (lessons.furthest.get(k) ?? 0) >= 90 || kidsOk.has(k);
    const votes = new Map();
    for (const k of adult) for (const [type, id, v] of lists.get(k)) votes.set(`${type}_${id}`, v);
    const pool = [], inPool = new Set();
    const add = (type, id, card, v) => {
      const k = `${type}_${id}`;
      if (!card || away(k) || inPool.has(k)) return false;
      inPool.add(k);
      pool.push([`${type[0]}${id}`, card, v ?? votes.get(k) ?? 0]);
      return true;
    };
    for (const c of JSON.parse(a.cards || '[]')) add(c[1], c[0], c);
    let fresh = 0;
    for (const r of uhd) if (fresh < UHD_POOL && add(r.type, r.id, JSON.parse(r.card))) fresh++;
    const gems = new Map();
    for (const k of adult) {
      lists.get(k).forEach(([type, id, v, rating, , , date], at) => {
        const key = `${type}_${id}`;
        if (v < 200 || v >= GEM_VOTES || rating < 70 || away(key) || digitalState(type, id, date, day) !== 'out') return;
        gems.set(key, (gems.get(key) || 0) + WEIGHT[g[k].g] * (1 - at / 40));
      });
    }
    const gemKeys = [...gems].sort((x, y) => y[1] - x[1]).slice(0, GEMS_MAX).map(([k]) => k.split('_'));
    // Because you loved X: its cards with the gems'.
    // The newest Loved first; one with under ROW_MIN usable recommendations gives way to the next. (More rows: /mine
    // shows each card once.)
    const because = [];
    for (const k of adult.filter((x) => g[x].g === 2 && have.get(x).name).sort((x, y) => (g[y].t || 0) - (g[x].t || 0))) {
      if (because.length === BECAUSE_ROWS) break;
      const these = lists.get(k).filter((x) => {
        const [type, id, , , cartoon, , date] = x;
        return ranked(x) && !away(`${type}_${id}`)
          && !(cartoon && !(g[k].card?.genre_ids || []).includes(16)) && digitalState(type, id, date, day) === 'out';
      }).slice(0, CURATED_CARDS);
      if (these.length < ROW_MIN) continue;
      because.push([have.get(k).name, these.map(([type, id]) => [type, Number(id)])]);
    }
    const wanted = [...gemKeys.map(([type, id]) => [type, Number(id)]), ...because.flatMap(([, l]) => l)];
    const found = await englishCards(env, wanted, wanted.map(() => null), budget);
    const cardOfKey = new Map(wanted.map(([type, id], i) => [`${type}_${id}`, found[i]]));
    gemKeys.forEach(([type, id]) => add(type, Number(id), cardOfKey.get(`${type}_${id}`)));
    pool.splice(POOL_MAX);
    const cardsOf = (list) => list.map(([type, id]) => cardOfKey.get(`${type}_${id}`)).filter(Boolean);
    const extra = because.map(([name, l]) => [`Because you loved ${name}`, cardsOf(l)]).filter(([, l]) => l.length >= ROW_MIN);
    let { rows, picked, by } = a;
    if ((night || !picked) && !(now - picked < CURATE_EVERY) && pool.length >= ROW_MIN * CURATED_ROWS) {
      const said = await askModel(env, CURATE_PROMPT, `${tasteLines(g, (k) => !isKids(k))}\n\nCandidates:\n${poolLines(pool)}`, 4000, CURATE_MS);
      const made = said && curatedRows(jsonIn(said.text), pool);
      if (made?.length) [rows, picked, by] = [JSON.stringify(made), now, said.by];
      else none.push(`${a.who} (${said ? `${said.by}: ${said.text?.length ?? 0} chars` : 'no answer'})`); // asked again next hour while none were made
    }
    await env.DB.prepare(`INSERT INTO curated (who, rows, extra, pool, t, picked, by) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (who) DO UPDATE SET rows = excluded.rows, extra = excluded.extra, pool = excluded.pool, t = excluded.t,
        picked = excluded.picked, by = excluded.by`)
      .bind(a.who, rows ?? null, JSON.stringify(extra), JSON.stringify(pool), now, picked ?? null, by ?? null).run();
  }
  if (none.length) throw new Error(`no rows for ${none.length}: ${none[0]}`);
}

// Kids' candidates for Tonight's "With the kids": their For you first, then Kids mode's most popular titles, all with a dub.
async function kidsPool(env) {
  const [mine, titles] = await Promise.all([env.DB.prepare('SELECT cards FROM foryou WHERE who = ?').bind(KIDS_WHO).first(),
    env.DB.prepare('SELECT type, id, card FROM kids_titles WHERE ok = 1 AND (bg = 1 OR ru = 1) ORDER BY pop DESC LIMIT 300').all()
      .then((r) => r.results)]);
  const byKey = new Map(titles.map((r) => [`${r.type}_${r.id}`, r]));
  const order = [...JSON.parse(mine?.cards || '[]').map(([id, type]) => `${type}_${id}`), ...byKey.keys()];
  return [...new Set(order)].filter((k) => byKey.has(k)).slice(0, POOL_MAX)
    .map((k) => [`${k[0]}${k.split('_')[1]}`, JSON.parse(byKey.get(k).card), 0]);
}

// Tonight's themes when the home server didn't answer (/voice/find's theme, no understanding): the account's pool (or
// the kids') and the model picks from it, so a graded title can't come back however the model reads "never" (the free
// model returned 8 graded titles of 8 on 2026-12-28). On my services stays free-form: its candidates are the services'
// rows in the taste. null: no pool or no picks (the free-form way then).
// null: free-form. The holiday theme too: a pool chosen by taste holds few Christmas films, discover finds them.
const THEME_POOLS = { 'With the kids': 'kids', 'On my services': null, 'New Year and Christmas films': null };
async function themeFromPool(request, env, theme, text, taste, started) {
  if (!env.DB || THEME_POOLS[theme] === null) return null;
  const who = await cubUser(request, env);
  let pool = THEME_POOLS[theme] === 'kids' ? await kidsPool(env)
    : who ? JSON.parse((await env.DB.prepare('SELECT pool FROM curated WHERE who = ?').bind(who).first())?.pool || '[]') : [];
  const not = new Set(text.split('. Not: ').slice(1).join('').split('; ').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const gone = new Set(who ? (await env.DB.prepare(`SELECT card FROM grades WHERE who = ?1 AND v->>'$.g' IS NOT NULL
    UNION SELECT card FROM marks WHERE who = ?1`).bind(who).all()).results.map((r) => r.card) : []);
  pool = pool.filter(([, c]) => !gone.has(`${c[1]}_${c[0]}`) && !not.has(String(c[2]).toLowerCase()));
  if (pool.length < ROW_MIN) return null;
  const said = await askModel(env, THEME_PROMPT, `${withTaste(text, taste)}\n\nCandidates:\n${poolLines(pool)}`, 2000,
    { ...THEME_MS, until: started + THEME_ALL - THEME_LAST }); // after a slow CUB, less: the stick waits 30 s
  const ids = jsonIn(said?.text || '')?.ids;
  const byKey = new Map(pool.map((p) => [p[0], p]));
  const seen = new Set();
  const results = (Array.isArray(ids) ? ids : []).map(String).filter((k) => byKey.has(k) && !seen.has(k) && seen.add(k))
    .slice(0, CURATED_CARDS).map((k) => [...byKey.get(k)[1], -1]);
  // fewer than a row's worth: the free-form way (TMDB discover adds to it) is the better answer
  return results.length >= ROW_MIN ? voiceAnswer(request, { intent: 'recommend', by: said.by, open: false, results }) : null;
}

// Kids mode (kids.sql). What it may show is worked out ahead, never at Home time (a rating and a dub asked per title
// would pass the 50 subrequests): the hourly cron's GET /kids/refresh (the worker's own call: its own 50 subrequests and
// 10 ms) lists pages of TMDB's discover, the lists in turn from the hour's slot, and asks the rating and the dubs of the
// titles waiting longest, each in a call of its own again (the streams addon's list is up to ~300 KB to parse), at most
// 5 subrequests in each of those. A run lists 1 page and asks KIDS_CHECKS titles; while the table is new (under 2 rows'
// worth) or holds a row's worth never asked (after a deploy, a list added) it lists and asks KIDS_FILL: the ~460 titles
// listed in 6 runs and asked in ~20 (a day, the night's hours off) instead of ~4 days. Asked KIDS_CHECKS at a time:
// zamunda.life, the tracker and the addon never get more than 6 titles at once, as in a run of 1. Subrequests here, at
// most: 4 TMDB pages + 24 calls of its own + 7 D1 queries = 35 of the 50 (39: a batch's failed titles get their stamps back) (Cloudflare counts D1 apart, but it's counted).
// The bound is the 32 Worker invocations a request (the cron's, its whole tree) may make: the cron, /top10/refresh,
// /kids/refresh and its 24, /curate/refresh = 28 (calls past 32 throw; native.test.js counts them, 30 at most). D1 writes a run: the pages' new or week-old titles (80 at
// most), then 1 a batch of 6 and 1 a title asked. Not at 01-04 UTC (dropProbeAdds and New in 4K fill those runs).
const KIDS_LISTS = [ // [type, query, pages]: films by TMDB's own certification (the lists' other ratings fall at the check)
  ['movie', '&certification_country=US&certification.lte=PG&with_genres=16%7C10751&vote_count.gte=100&sort_by=popularity.desc', 7],
  ['movie', '&certification_country=US&certification.lte=PG&with_genres=16%7C10751&sort_by=vote_count.desc', 8],
  ['tv', '&with_genres=16%7C10762%7C10751&vote_count.gte=30&sort_by=popularity.desc', 4],
  ['tv', '&with_genres=16%7C10762%7C10751&sort_by=vote_count.desc', 4]];
const KIDS_PAGES = KIDS_LISTS.flatMap(([type, query, pages]) =>
  Array.from({ length: pages }, (_, i) => [type, `${query}&page=${i + 1}`])); // 23, in turn
const KIDS_RATINGS = new Set(['G', 'PG', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG']); // US; unrated (none, NR): not shown
const KIDS_CHECKS = 6;
const KIDS_FILL = [4, 24]; // pages, titles: a run while the table fills
const KIDS_AGAIN = 14 * 86400e3;
const KIDS_SEEN = 7 * 86400e3;
const KIDS_LANGS = { BG: ['bg', 'Bulgarian'], RU: ['ru', 'Russian'] };
const KIDS_ROW = 20;
const KIDS_FOR_YOU_MIN = 4; // fewer: no For you row

async function refreshKids(env, now) {
  const { n, fresh } = await env.DB.prepare('SELECT COUNT(*) n, TOTAL(checked = 0) fresh FROM kids_titles').first();
  const [pages, checks] = n < 2 * KIDS_ROW || fresh >= KIDS_ROW ? KIDS_FILL : [1, KIDS_CHECKS];
  const failed = []; // thrown at the end (failedJob)
  const listed = (await Promise.all(Array.from({ length: pages }, async (_, i) => { // the hour's pages, the next hour's next
    const [type, query] = KIDS_PAGES[(Math.floor(now / 3600e3) * pages + i) % KIDS_PAGES.length];
    const res = await tmdb(env, `discover/${type}`, `${query}&include_adult=false`);
    if (!res.ok) failed.push(`discover/${type} TMDB ${res.status}`);
    return res.ok ? ((await res.json()).results || []).filter((m) => m.id && m.poster_path).map((m) => ({
      type, id: m.id, card: JSON.stringify(cardOf(m, type)), pop: m.popularity || 0,
      words: words(`${m.title || m.name} ${m.original_title || m.original_name || ''}`) })) : [];
  }))).flat();
  if (listed.length) {
    await env.DB.prepare(`INSERT INTO kids_titles (type, id, card, words, pop, t)
      SELECT value->>'type', value->>'id', value->>'card', value->>'words', value->>'pop', ?2 FROM json_each(?1) WHERE true
      ON CONFLICT (type, id) DO UPDATE SET card = excluded.card, words = excluded.words, pop = excluded.pop, t = excluded.t
        WHERE kids_titles.t < ?3`).bind(JSON.stringify(listed), now, now - KIDS_SEEN).run();
  }
  const due = (await env.DB.prepare('SELECT type, id FROM kids_titles WHERE checked < ? ORDER BY checked, pop DESC LIMIT ?')
    .bind(now - KIDS_AGAIN, checks).all()).results;
  const stamp = (rows, at) => env.DB.prepare(`UPDATE kids_titles SET checked = ?1 WHERE (type, id) IN
      (SELECT value->>0, value->>1 FROM json_each(?2))`).bind(at, JSON.stringify(rows.map((r) => [r.type, r.id]))).run();
  for (let i = 0; i < due.length; i += KIDS_CHECKS) {
    const batch = due.slice(i, i + KIDS_CHECKS);
    // stamped before they are asked, a batch at a time, so a run cut short leaves the rest never asked (due next run),
    // not hidden two weeks
    await stamp(batch, now);
    // one that failed (TMDB down, its key revoked, too much CPU) is due again in a day: an outage costs a day, not two
    // weeks, and titles that always fail wait behind the ones never asked instead of taking every run
    const back = (await Promise.all(batch.map((r) => (env.SELF ? ownCall(env, `/kids/refresh/${r.type}/${r.id}`)
      : refreshKidsTitle(env, r.type, r.id)).then(() => [], (e) => (failed.push(`${r.type} ${r.id}: ${e?.message ?? e}`), [r]))))).flat();
    if (back.length) await stamp(back, now - KIDS_AGAIN + 86400e3);
  }
  failedJob(failed);
}

// One title's rating and dubs into its row: TMDB's details (its Bulgarian name too, for search) with every US rating it
// has (each must be a kids' one), then zamunda.life's Bulgarian-audio releases of it and the streams addon's Russian ones
// (a series' first episode's), cached or seeded as sources() lists them. What couldn't be asked keeps what was known
// (null: not asked: not shown); a rating that isn't a kids' one any more closes it.
async function refreshKidsTitle(env, type, id) {
  const row = await env.DB.prepare('SELECT card FROM kids_titles WHERE type = ? AND id = ?').bind(type, id).first();
  if (!row) return;
  const [, , name, year] = JSON.parse(row.card);
  const res = await tmdb(env, `${type}/${id}`, `&append_to_response=external_ids,${type === 'tv' ? 'content_ratings' : 'release_dates'}`, 'bg-BG');
  if (res.status === 404) { // gone from TMDB: not shown (an answer, not a failure: refreshKids keeps the stamp)
    await env.DB.prepare('UPDATE kids_titles SET ok = 0 WHERE type = ? AND id = ?').bind(type, id).run();
    return;
  }
  if (!res.ok) throw new Error(`TMDB ${res.status}`);
  const d = await res.json();
  const ok = Number(kidsRated(d, type));
  const [bg, ru] = ok ? await Promise.all([
    kidsBulgarian(env, type, name, year).catch((e) => (console.log('kids bg', id, String(e)), null)),
    kidsRussian(env, type, d.external_ids?.imdb_id || d.imdb_id).catch((e) => (console.log('kids ru', id, String(e)), null))]) : [null, null];
  await env.DB.prepare('UPDATE kids_titles SET ok = ?, bg = COALESCE(?, bg), ru = COALESCE(?, ru), named = ? WHERE type = ? AND id = ?')
    .bind(ok, bg, ru, words(d.title || d.name), type, id).run();
}

// 1 a dubbed release is there, 0 none, null can't tell (TorBox or the tracker didn't answer about the ones found). A bootleg
// isn't one (Kids' ▶ Play passes over it); a row marked 1 by one before is put right when it's asked again (KIDS_AGAIN).
async function kidsBulgarian(env, type, name, year) {
  const title = latinWords(name);
  if (!title) return 0;
  const hashes = bulgarianOnes(await zamundaAsk(type === 'tv' ? title : `${title} ${year}`, true),
    (t) => (type === 'tv' ? sameSeries(t, name, year) : sameFilm(t, name, year))
      && !unplayable(oneLine(t.title), sizeBytes(t.size)) && !isBootleg(oneLine(t.title))).map(({ hash }) => hash); // only what the stick picks
  if (!hashes.length) return 0;
  const [inBox, seeders] = await Promise.all([cachedOnTorBox(env, hashes), seedersOf(hashes)]);
  if (hashes.some((h) => inBox?.has(h) || seeders.get(h) > 0)) return 1;
  return inBox && seeders.size ? 0 : null;
}

async function kidsRussian(env, type, imdb) {
  if (!imdb || !env.STREAM_ADDON) return null;
  const res = await fetch(addonStreams(env, type === 'tv' ? 'series' : 'movie', type === 'tv' ? `${imdb}:1:1` : imdb), within(10000));
  if (!res.ok) throw new Error(`addon ${res.status}`);
  return Number(((await res.json()).streams || []).some((st) => {
    const lines = String(st?.title || '').split('\n');
    const at = lines.findIndex((l) => l.includes('👤'));
    const filename = st?.behaviorHints?.filename;
    return at >= 0 && Number((lines[at].match(/👤\s*(\d+)/) || [])[1]) > 0 && languagesOf(lines[at + 1] || '').includes('RU')
      && !unplayable(`${lines[0]} ${filename || ''}`, sizeBytes(lines[at]), filename) // not Torrentio's label
      && !isBootleg(lines[0], filename); // the stick never picks one
  }));
}

// The dub languages a request wants, in order (?langs=BG,RU; that when none is known).
function kidsLangs(request) {
  const asked = new URL(request.url).searchParams.get('langs') || '';
  const langs = [...new Set(asked.split(','))].filter((l) => Object.hasOwn(KIDS_LANGS, l));
  return langs.length ? langs : ['BG', 'RU'];
}
const kidsHas = (r, l) => r[KIDS_LANGS[l][0]] === 1;
const kidsJson = (request, body, cache = 'no-store') => new Response(JSON.stringify(body), {
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cache, ...corsHeaders(request) },
});

// GET /kids/home?langs= (the stick's) -> {rows: [[title, [Home card]]]} as /home: films, then series with a dub in the
// first language, then the next one's that the first doesn't have. An hour in the stick's cache, as Home's (each title
// is checked again when it opens); not kept while there is nothing yet.
async function kidsHome(request, env) {
  const [{ results }, picks] = await Promise.all([env.DB.prepare(`SELECT type, id, card, bg, ru FROM kids_titles
    WHERE ok = 1 AND (bg = 1 OR ru = 1) ORDER BY pop DESC LIMIT 600`).all(),
  env.DB.prepare('SELECT cards FROM foryou WHERE who = ?').bind(KIDS_WHO).first()]);
  const langs = kidsLangs(request);
  // For you: the kids' taste (refreshForYou: their grades and plays in the grown-up mode), held to the same rules as
  // the rows below: rated for kids and a dub in one of the languages; the rows below don't repeat them
  const byKey = new Map(results.map((r) => [`${r.type}_${r.id}`, r]));
  const mine = JSON.parse(picks?.cards || '[]').map(([id, type]) => byKey.get(`${type}_${id}`))
    .filter((r) => r && langs.some((l) => kidsHas(r, l))).slice(0, KIDS_ROW);
  const own = mine.length >= KIDS_FOR_YOU_MIN;
  const had = new Set(own ? mine : []);
  const rows = langs.flatMap((l) => {
    const these = results.filter((r) => kidsHas(r, l) && !had.has(r));
    these.forEach((r) => had.add(r));
    return [[`In ${KIDS_LANGS[l][1]}`, 'movie'], [`Series in ${KIDS_LANGS[l][1]}`, 'tv']].map(([title, type]) =>
      [title, these.filter((r) => r.type === type).slice(0, KIDS_ROW).map((r) => JSON.parse(r.card))]);
  }).filter(([, cards]) => cards.length);
  if (own) rows.unshift(['For you', mine.map((r) => JSON.parse(r.card))]);
  return kidsJson(request, { rows }, rows.length ? 'max-age=3600' : 'no-store');
}

// GET /kids/check/<movie|tv>/<id>?langs= (the stick's) -> {ok: true} or {ok: false, why: unknown|rating|audio}: asked of
// every title opened in Kids mode, whichever way it was reached. Not listed, or not asked yet: no.
async function kidsCheck(request, env, type, id) {
  const r = await env.DB.prepare('SELECT ok, bg, ru FROM kids_titles WHERE type = ? AND id = ?').bind(type, Number(id)).first();
  const why = r?.ok == null ? 'unknown' : !r.ok ? 'rating' : kidsLangs(request).some((l) => kidsHas(r, l)) ? null : 'audio';
  return kidsJson(request, why ? { ok: false, why } : { ok: true });
}

// GET /kids/search?q=&langs= (the stick's) -> {results: [Home card]} as /search, from the same titles only: English,
// original and Bulgarian names, and the search index's Russian ones.
async function kidsSearch(request, env) {
  const w = words(new URL(request.url).searchParams.get('q')?.slice(0, 100)).trim();
  if (!w) return kidsJson(request, { results: [] });
  const langs = kidsLangs(request);
  const { results } = await env.DB.prepare(`SELECT k.card, k.bg, k.ru FROM kids_titles k
    LEFT JOIN titles t ON t.type = k.type AND t.id = k.id
    WHERE k.ok = 1 AND (k.bg = 1 OR k.ru = 1) AND k.words || COALESCE(k.named, '') || COALESCE(t.ru, '') LIKE ?
    ORDER BY k.pop DESC LIMIT 60`).bind(`% ${w}%`).all();
  return kidsJson(request, { results: results.filter((r) => langs.some((l) => kidsHas(r, l))).slice(0, KIDS_ROW)
    .map((r) => JSON.parse(r.card)) });
}

// The hourly cron: New in 4K at 04 UTC (and while it has nothing), For you the other hours (each its own 50
// subrequests).
const HOURLY_CRON = '23 * * * *';

// health.sql: a name's last good run (error undefined), or a failure counted with its text. Never throws: health
// that can't be written (D1 down, no table) is a log line, not a failed play.
async function health(env, name, error) {
  if (!env.DB) return;
  const now = Date.now();
  try {
    await (error === undefined
      ? env.DB.prepare('INSERT INTO health (name, ok) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET ok = excluded.ok').bind(name, now)
      : env.DB.prepare(`INSERT INTO health (name, failed, error, errors) VALUES (?, ?, ?, 1)
          ON CONFLICT (name) DO UPDATE SET failed = excluded.failed, error = excluded.error, errors = health.errors + 1`)
        .bind(name, now, String(error?.message ?? error).slice(0, 300))).run();
  } catch (e) {
    console.log('health', name, String(e));
  }
}

// A scheduled job's outcome into health; a failure stays its own (the cron's other jobs run on).
// A job that went on past its failures (a TMDB page, a delete TorBox refused) throws them once its writes are done,
// the count and the first, so job() records it instead of a good run (health.sql: ok is the last good one).
function failedJob(failed) {
  if (failed.length) throw new Error(`${failed.length} failed: ${failed[0]}`);
}
const job = (env, name, run) => run.then(() => health(env, name), (e) => {
  console.log(name, String(e)); // wrangler tail
  return health(env, name, e);
});

// The hourly cron's calls of the worker's own: an answer that isn't 2xx (its own failure's text, ownFailure; Cloudflare's
// "exceeded CPU") throws, so job() counts it.
async function ownCall(env, path) {
  const res = await env.SELF.fetch(`https://self${path}`, { headers: { 'X-Play-Token': env.PLAY_TOKEN } });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
}
const ownFailure = (e) => new Response(String(e?.message ?? e), { status: 500 });

// TorBox's plan, read each night (and when Settings reads /torbox): when it ends, for /mine's line on Home.
// premium_expires_at: TorBox's user/me (its SDKs' GetUserDataOkResponse), an ISO time; none on a free plan.
const PLAN_WARN_DAYS = 7;
async function keepPlan(env, me) {
  await env.DB?.prepare('INSERT INTO health (name, note) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET note = excluded.note')
    .bind('plan', me.premium_expires_at ?? null).run().catch((e) => console.log('plan', String(e)));
}
async function torboxPlan(env) {
  const me = await torboxApi(env, '../user/me');
  if (!me?.data) throw new Error(`TorBox user/me: ${me?.detail || 'no account'}`);
  await keepPlan(env, me.data);
}

// Lampa's marks (favorite.js; one at a time): Looking, Viewed, Scheduled, To be continued, Thrown. The app's Finish
// later is Scheduled, Not interested is Thrown, Watched it is Viewed: all three leave Continue browsing. CUB keeps
// marks for Premium accounts only (error 555 "Нет премиум доступа"), so the app's go to D1 (marks.sql), per account
// and profile like the grades; a Premium account's own CUB marks count too.
const MARKS = ['look', 'viewed', 'scheduled', 'continued', 'thrown'];
const FILM_STARTED_S = 180; // a film in Continue browsing: watched 3 min (5 until 2026-11-01: sooner, user)
const AWAY = new Set(['viewed', 'scheduled', 'thrown']);

// A CUB bookmark's card: {type, card} (Lampa's card as JSON text in it), null for one without a TMDB id.
function bookmarkCard(b) {
  try {
    const card = typeof b.data === 'string' ? JSON.parse(b.data) : b.data;
    return card && card.id && (!card.source || /^(tmdb|cub)$/i.test(card.source)) ? { type: b.card_type, card } : null; // others: no TMDB id
  } catch {
    return null;
  }
}

// Extensions: a private worker (or any service) bound in wrangler.toml as EXT_<NAME> (a [[services]] binding) is
// reached at /ext/<name>/<path> as /<name>/<path>, for the stick only (X-Play-Token). The worker adds the secret
// EXT_<NAME>_TOKEN as X-Ext-Token when set; nothing else of the request goes along but the method, the path and a body
// of at most 16 KB. The answers: the extension's status (a 401 or 403 of its own becomes 502, so the stick keeps its
// token) and JSON, never cached. GET /mine also asks EXT_LEARN's /learn/progress for "learned" (a film's comfort band;
// present, even {}, only while the extension answers: the stick shows Learn only then).
const EXT_BODY_MAX = 16384;
const EXT_MS = 15000; // a pass-through call waits this long at most
const EXT_MINE_MS = 1500; // /mine waits this long for an extension at most

async function extFetch(env, name, path, init = {}, ms = EXT_MS) {
  const binding = env[`EXT_${name.toUpperCase()}`];
  if (!binding || typeof binding.fetch !== 'function') return null;
  const headers = { 'Content-Type': 'application/json' };
  const token = env[`EXT_${name.toUpperCase()}_TOKEN`];
  if (token) headers['X-Ext-Token'] = token;
  return binding.fetch(`https://ext/${name}${path}`, { ...init, headers, signal: AbortSignal.timeout(ms) });
}

async function extension(request, env, name, rest) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (!env[`EXT_${name.toUpperCase()}`]) return corsError(request, 'Not found.', 404);
  if (Number(request.headers.get('Content-Length')) > EXT_BODY_MAX) return corsError(request, 'Too large.', 413);
  const body = request.method === 'POST' ? await request.text() : undefined;
  if (body !== undefined && new TextEncoder().encode(body).length > EXT_BODY_MAX) return corsError(request, 'Too large.', 413);
  try {
    const res = await extFetch(env, name, rest, { method: request.method, body });
    const out = await res.text();
    const status = res.status === 401 || res.status === 403 ? 502 : res.status;
    return new Response([204, 205, 304].includes(status) ? null : out, { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      ...corsHeaders(request) } });
  } catch (e) {
    return corsError(request, `${name}: ${e.message}.`, 502);
  }
}

// null: no extension, or it didn't answer well (the stick then shows no Learn button); else {"movie_603": "Good", …}
async function extLearned(env) {
  try {
    const res = await extFetch(env, 'learn', '/progress', {}, EXT_MINE_MS);
    const got = res?.ok ? await res.json() : null;
    return got && typeof got === 'object' && !Array.isArray(got) ? got : null;
  } catch {
    return null;
  }
}

// GET /mine with the app's CUB sign-in (X-Cub-Token, X-Cub-Profile; accounts in CUB_ACCOUNTS only, as /grades) ->
// {"rows": [...] as /home, "marks": {"tv_93740": "scheduled", ...}, "grades": {"movie_603": 2, ...}, "new":
// {"tv_93740": "S3 E5", ...}}: the rows of Lampa's CUB home that are yours, for the top of lampa-native's Home,
// every film's mark and grade (the film page's ⋯ and ★ show them; grades: D1 grades as /grades, "skip" = Didn't
// watch / not mine), the series with a new episode out (nextNew, freshOut): first in Continue browsing, and "mylist":
// ["movie_603", ...], what My list holds (the film page's ⋯ adds or removes), "left": {"movie_603": 4000, ...}, the
// seconds left of each film started (3 min in, under 90 %, not graded), for its poster, and "tv_1399": "26 ep", a
// series' aired episodes after your furthest watched one (none when caught up), "percent": {"movie_603": 43, ...},
// how far in each of those films is (a Continue tile's bar), and "seen": ["movie_603", ...],
// the films in the history played to 90 % (graded or not): a genre page hides them with the graded and marked ones,
// "next": {"tv_1399": "S3 E5 · up next", ...}, a series' episode to go on with (Continue browsing's tiles), and
// "coming": [[date, card, what, state], ...], the app's Coming up, and "torbox_days": 3, the days left on TorBox's plan
// when PLAN_WARN_DAYS or fewer (0: ended; none otherwise), Home's line.
// A graded film is watched: out of My list, Finish later and Continue browsing; a graded series may be
// watched on, so only "not mine" (skip) takes it out.
// Rows: Continue browsing, the curator's rows (refreshCurated), For you, New in 4K (both made by the hourly cron), Because
// you loved X, My list, Finish later, Rate what you watched.
// Continue browsing: Lampa's (favorite.js continues): the series in the history, newest first, 19 at most; here
// also the films being watched (3 min in, under 90 %: the timeline; shorter is a try of a release, ~2 min of its
// sound and picture; their film page still resumes from 10 s), which Lampa's main screen leaves out. Out of it:
// Viewed, Thrown and Scheduled, and series whose last aired episode is watched. Finish later: the Scheduled ones.
// Rate what you watched (grades-patch.js's row): the history played past 70 % (a series: any episode), no grade yet.
// Never cached: it changes with every film played.
// CUB's dump (2026-10-31): {bookmarks: [{id, type, card_id, card_type: movie|tv, time (ms), data: Lampa's card as
// JSON text, …}]}, oldest first: ~320 KB for 365 history entries. Only the newest 100 history cards are parsed (the
// free plan's 10 ms of CPU a request; Lampa keeps 100 in its own history).
async function mine(request, env) {
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  // a failure reads as nothing (a part of the page, not the page), said in the log: a missed setup.sh shows there
  const db = (sql, ...args) => (env.DB ? env.DB.prepare(sql).bind(...args).all().then((r) => r.results).catch((e) => {
    console.warn('mine db', e.message);
    return [];
  }) : []);
  const [dump, ours, graded, picks, uhd, follows, told, learned, curated, plan] = await Promise.all([cubApi(request, 'bookmarks/dump'),
    db('SELECT card, mark FROM marks WHERE who = ?', who), env.DB ? gradeValues(env, who).catch(() => null) : null,
    db('SELECT cards, why FROM foryou WHERE who = ?', who), db('SELECT type, id, card FROM uhd WHERE card IS NOT NULL ORDER BY t DESC, pos LIMIT 100'),
    db('SELECT person, name, coming FROM follows WHERE who = ?', who),
    db('SELECT t, card, head, line FROM news WHERE who = ? AND t > ? ORDER BY t DESC LIMIT ?', who, Date.now() - NEWS_DAYS * 86400e3,
      NEWS_MAX), extLearned(env), db('SELECT rows, extra FROM curated WHERE who = ?', who), db("SELECT note FROM health WHERE name = 'plan'")]);
  if (!dump || !Array.isArray(dump.bookmarks)) return corsError(request, 'CUB unavailable.', 502);
  const marks = {};
  for (const b of dump.bookmarks) if (MARKS.includes(b.type) && /^(movie|tv)$/.test(b.card_type)) marks[`${b.card_type}_${b.card_id}`] = b.type;
  for (const m of ours) marks[m.card] = m.mark;
  const grades = {};
  for (const r of graded || []) if (r.g != null) grades[r.card] = r.g; // null: removed
  const byTime = (a, b) => (Number(b.time) || 0) - (Number(a.time) || 0);
  const newest = (...types) => dump.bookmarks.filter((b) => types.includes(b.type) && /^(movie|tv)$/.test(b.card_type)).sort(byTime);
  const keyOf = (b) => `${b.card_type}_${b.card_id}`;
  const once = (list) => { // each film once, where it first comes
    const seen = new Set();
    return list.filter((b) => !seen.has(keyOf(b)) && seen.add(keyOf(b)));
  };
  const markOf = (b) => marks[keyOf(b)];
  const all = newest('history');
  const recent = all.slice(0, 100).map((b) => (AWAY.has(markOf(b)) ? { ...bookmarkCard(b), away: true } : bookmarkCard(b)))
    .filter((h) => h?.card);
  const history = recent.filter((h) => !h.away);
  const later = once([...all.filter((b) => markOf(b) === 'scheduled'), ...newest('scheduled')]).slice(0, 40).map(bookmarkCard)
    .filter(Boolean);
  // My list (one list, not three): Lampa's Bookmarks and Later together, newest first
  const listed = once(newest('book', 'wath'));
  const mylist = listed.slice(0, 40).map(bookmarkCard).filter(Boolean);
  const series = history.filter((h) => h.type === 'tv').slice(0, 30);
  // every series in the history but Not interested and Finish later ones: a new season may come years later
  const followed = once(all.filter((b) => b.card_type === 'tv' && !['thrown', 'scheduled'].includes(markOf(b))))
    .map(bookmarkCard).filter(Boolean);
  const info = await shows(env, [...new Set([...series, ...later, ...followed, ...mylist].filter((h) => h.type === 'tv')
    .map((h) => Number(h.card.id)))]);
  const hash = (c) => lampaHash(c.original_title || c.title || '');
  const lastKey = (h) => {
    const s = info.get(Number(h.card.id));
    return s && s.last ? episodeKey(s.last.split(':').map(Number), s.original) : null;
  };
  const keys = [...recent.filter((h) => h.type === 'movie').map((h) => hash(h.card)), ...series.map(lastKey).filter(Boolean)];
  const points = new Map(keys.length && env.DB ? (await env.DB.prepare(
    'SELECT hash, time, duration, percent FROM timeline WHERE hash IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(keys)).all().then((r) => r.results).catch(() => [])).map((p) => [p.hash, p]) : []);
  const gradedOut = (h) => {
    const g = grades[`${h.type}_${h.card.id}`];
    return g !== undefined && (h.type === 'movie' || g === 'skip');
  };
  const started = (h) => {
    const p = points.get(hash(h.card));
    return p && p.time >= FILM_STARTED_S && p.percent < 90 && !gradedOut(h);
  };
  const going = (h) => (h.type === 'tv' ? series.includes(h) && !gradedOut(h) && !(points.get(lastKey(h))?.percent >= 90)
    : started(h));
  // ponytail: every point past 70 % read (~300 in 2026-10, one small query)
  const done = new Map((await db('SELECT hash, percent, updated FROM timeline WHERE percent >= 70')).map((p) => [p.hash, p]));
  // a series once you're caught up: its last aired episode past 70 % (not one episode of it)
  const watched = (h) => (h.type === 'movie' ? done.has(hash(h.card)) : done.has(lastKey(h)));
  const rate = recent.filter((h) => !(`${h.type}_${h.card.id}` in grades) && watched(h)).slice(0, 20);
  const places = new Map([...info].filter(([, s]) => s.last).map(([id, s]) => [id, place(s, done)]));
  // Coming up and new episodes: not the series graded Not for me or marked Not interested (a My list one too)
  const mine = (h) => !gradedOut(h) && marks[`${h.type}_${h.card.id}`] !== 'thrown';
  const newOnes = followed.filter(mine).map((h) => {
    const s = info.get(Number(h.card.id));
    const next = s && s.imdb && places.has(s.id) ? nextNew(s, places.get(s.id), Date.now()) : null;
    return next && { h, next, imdb: s.imdb, key: `${h.card.id}/${next[0]}/${next[1]}` };
  }).filter(Boolean);
  const langs = askedLangs(request);
  const out = await freshOut(env, newOnes, langs);
  const fresh = {};
  for (const x of newOnes) if (out.has(x.key)) fresh[`tv_${x.h.card.id}`] = `S${x.next[0]} E${x.next[1]}`;
  const isNew = (h) => h.type === 'tv' && `tv_${h.card.id}` in fresh && !gradedOut(h);
  const continuing = [...followed.filter(isNew), ...history.filter((h) => going(h) && !isNew(h))].slice(0, 19);
  // English cards: a series' from shows, the others from the search index or TMDB (15 a request at most)
  // My list and Finish later without what you watched, here or in Lampa: a film 90 % or marked
  // Watched it, a series that ended, to its last episode; one running on stays (a new season may come). Hidden, not
  // removed from CUB (Lampa's Bookmarks keep them; ⋯ removes).
  const finished = (h) => gradedOut(h) || marks[`${h.type}_${h.card.id}`] === 'viewed' || (h.type === 'movie'
    ? done.get(hash(h.card))?.percent >= 90
    : ['Ended', 'Canceled'].includes(info.get(Number(h.card.id))?.status) && done.get(lastKey(h))?.percent >= 90);
  const lists = [['Continue browsing', continuing], ['My list', mylist.filter((h) => !finished(h))],
    ['Finish later', later.filter((h) => !finished(h))], ['Rate what you watched', rate]];
  const rest = [...new Map(lists.flatMap(([, l]) => l).filter((h) => !(h.type === 'tv' && info.has(Number(h.card.id))))
    .map((h) => [`${h.type}:${h.card.id}`, h])).values()];
  const english = await englishCards(env, rest.map((h) => [h.type, Number(h.card.id)]), rest.map((h) => cardOf(h.card, h.type)), 15);
  const cardsOf = new Map(rest.map((h, i) => [`${h.type}:${h.card.id}`, english[i]]));
  const cardFor = (h) => (h.type === 'tv' && info.has(Number(h.card.id)) ? JSON.parse(info.get(Number(h.card.id)).card)
    : cardsOf.get(`${h.type}:${h.card.id}`));
  // For you and New in 4K (the hourly cron's): without what you played, graded or marked
  const played = new Set(all.map(keyOf));
  const unseen = (type, id) => !played.has(`${type}_${id}`) && !(`${type}_${id}` in grades) && !marks[`${type}_${id}`];
  // The curator's rows (refreshCurated): its picks first, then For you without them, New in 4K, Because you loved X;
  // each card once in them, a row of ROW_MIN at least.
  const onHome = new Set();
  // a row's cards kept, checked (min) and claimed in one pass: a later row never shows what an earlier one does
  const newOnHome = (cards, keep, max, min = 0) => {
    const these = cards.filter((c) => keep(c) && !onHome.has(`${c[1]}_${c[0]}`)).slice(0, max);
    if (these.length < min) return [];
    these.forEach((c) => onHome.add(`${c[1]}_${c[0]}`));
    return these;
  };
  const rowsOf = (rows, keep) => rows.map(([title, cards]) => [title, newOnHome(cards, keep, CURATED_CARDS, ROW_MIN)])
    .filter(([, cards]) => cards.length);
  const unseenCard = (c) => unseen(c[1], c[0]);
  const picked = rowsOf(JSON.parse(curated[0]?.rows || '[]'), unseenCard);
  const forYou = newOnHome(JSON.parse(picks[0]?.cards || '[]'), unseenCard, FORYOU_HOME);
  const why = JSON.parse(picks[0]?.why || '{}'); // For you's "loved Up": the row's title says it while one is focused
  const because = Object.fromEntries(forYou.map((c) => [`${c[1]}_${c[0]}`, why[`${c[1]}_${c[0]}`]]).filter(([, b]) => b));
  const in4k = uhd.filter((r) => unseen(r.type, r.id) && !onHome.has(`${r.type}_${r.id}`)).slice(0, 20) // 20 parsed, not 100
    .map((r) => JSON.parse(r.card));
  in4k.forEach((c) => onHome.add(`${c[1]}_${c[0]}`));
  // ponytail: an older curated.extra may still hold "Watch again" (hidden 12-28) until tonight's rebuild
  const loved = rowsOf(JSON.parse(curated[0]?.extra || '[]').filter(([title]) => title !== 'Watch again'), unseenCard);
  // A series tile's line in Continue browsing: its episode to go on with, the one after
  // the furthest watched, aired: "S3 E5 · up next", or "S1 E7 · 12m left" while it is being watched.
  const nextOf = new Map();
  for (const h of continuing.filter((x) => x.type === 'tv')) {
    const s = info.get(Number(h.card.id));
    const at = places.get(Number(h.card.id));
    if (!at) continue;
    // nothing watched to 90 % yet: the first episode, only while it is being watched ("S1 E1 · 30m left"; the
    // seasons before may have been watched elsewhere)
    const n = at.w ? after(at.seasons, at.w) : [at.seasons.find(([x]) => x > 0)?.[0] || 1, 1];
    if (n[0] < at.ls || (n[0] === at.ls && n[1] <= at.le)) nextOf.set(s.id, [n, episodeKey(n, s.original), !at.w]);
  }
  const partly = new Map(nextOf.size ? (await db('SELECT hash, time, duration FROM timeline WHERE percent < 90 AND hash '
    + 'IN (SELECT value FROM json_each(?))', JSON.stringify([...nextOf.values()].map(([, k]) => k)))).map((p) => [p.hash, p]) : []);
  const leftText = (sec) => {
    const m = Math.max(1, Math.round(sec / 60));
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m left`;
  };
  const next = {};
  for (const [id, [n, k, first]] of nextOf) {
    const p = partly.get(k);
    const going = p && p.time >= 60 && p.duration > p.time;
    if (first && !going) continue;
    next[`tv_${id}`] = `S${n[0]} E${n[1]} · ${going ? leftText(p.duration - p.time) : 'up next'}`;
  }
  // Coming up, [date, card, what, state, [season, episode] (a series')] by date: the next episode of each series you
  // follow for four weeks: a new one aired (out in your audio languages, state "out", or only in English so far,
  // "waiting": dated today), or the next to air once you're caught up ("airs"); a new season's start wherever you are in
  // it ("airs"); and My list's films not out yet ("film": its date, past four weeks too; the app shows those as Later).
  const today = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.now() + 28 * 86400e3).toISOString().slice(0, 10);
  // "S6 E3 · next after your E2", "Season 4 starts · you finished season 3"
  const what = ([n, e], w, how) => (e === 1 ? `Season ${n} starts${how} · you finished season ${w[0]}`
    : `S${n} E${e}${how} · next after your E${w[1]}`);
  // "out in Russian or Ukrainian", "no Russian or Ukrainian yet" (English asked too, or any language: "no release
  // yet"): not out as far as known (asked and none, or not asked yet), not a claim that an English one is
  const waiting = !langs.length || langs.includes('EN') ? ' · no release yet' : ` · no ${langNames(langs)} yet`;
  const outIn = langs.length ? ` · out in ${langNames(langs)}` : ' · out';
  const coming = newOnes.map((x) => [today, JSON.parse(info.get(Number(x.h.card.id)).card), what(x.next,
    places.get(Number(x.h.card.id)).w, out.has(x.key) ? outIn : waiting),
  out.has(x.key) ? 'out' : 'waiting', x.next]);
  for (const h of followed.filter(mine)) {
    const s = info.get(Number(h.card.id));
    const at = s && places.get(s.id);
    if (!at?.w || at.w[0] !== at.ls || at.w[1] !== at.le || !s.next_air || s.next_air < today || s.next_air > until) continue;
    const n = after(at.seasons, at.w);
    coming.push([s.next_air, JSON.parse(s.card), what(n, at.w, ''), 'airs', n]); // caught up
  }
  // a season starting in four weeks, of a series in your history or My list, wherever you are in it
  const shown = new Set(coming.map(([, c]) => c[0]));
  for (const h of [...followed, ...mylist.filter((x) => x.type === 'tv')].filter(mine)) {
    const s = info.get(Number(h.card.id));
    const start = s && !shown.has(s.id) && JSON.parse(s.seasons || '[]').find(([, , d]) => d >= today && d <= until);
    if (!start) continue;
    shown.add(s.id);
    const at = places.get(s.id);
    const on = at?.w && after(at.seasons, at.w);
    const how = !on ? '' : on[0] === start[0] ? ` · you finished season ${at.w[0]}` : ` · you're on S${on[0]} E${on[1]}`;
    coming.push([start[2], JSON.parse(s.card), `Season ${start[0]} starts${how}`, 'airs', [start[0], 1]]);
  }
  for (const h of mylist) {
    const date = h.type === 'movie' ? h.card.release_date || '' : today;
    const card = date > today && !finished(h) && mine(h) && cardFor(h);
    if (card) coming.push([date, card, "From My list · in cinemas first, here once it's out digitally", 'film']);
  }
  // the films of the people you follow, as My list's: each once, not one you graded or marked
  const films = new Set(coming.filter(([, c]) => c[1] === 'movie').map(([, c]) => c[0]));
  for (const f of follows) {
    for (const [date, card, how] of JSON.parse(f.coming || '[]')) {
      if (date <= today || films.has(card[0]) || !unseen('movie', card[0])) continue;
      films.add(card[0]);
      coming.push([date, card, `${how === 'directs' ? `${f.name}'s new film` : `With ${f.name}`} · in `
        + "cinemas first, here once it's out digitally", 'film']);
    }
  }
  // What's new, newest first, [t, card, head, line]: the new episodes out
  // in your audio languages (when a release was first seen) and the news kept in D1 (refreshFollows: films the people
  // you follow announced), NEWS_DAYS back; the app keeps when you last looked
  const outLine = langs.length ? `Out in ${langNames(langs)}` : 'Out';
  const since = Date.now() - NEWS_DAYS * 86400e3;
  const news = [...newOnes.filter((x) => out.get(x.key) > since).map((x) => {
    const c = JSON.parse(info.get(Number(x.h.card.id)).card);
    return [out.get(x.key), c, `${c[2]} · S${x.next[0]} E${x.next[1]}`, outLine];
  }),
  ...told.map((r) => [r.t, JSON.parse(r.card), r.head, r.line])].sort((a, b) => b[0] - a[0]).slice(0, NEWS_MAX);
  const rank = ['out', 'waiting', 'airs', 'film']; // a day's: out first
  coming.sort((a, b) => (a[0] || '9').localeCompare(b[0] || '9') || rank.indexOf(a[3]) - rank.indexOf(b[3]));
  const rows = [];
  for (const [title, cards] of [['Continue browsing', continuing.map(cardFor)], ...picked, ['For you', forYou], ['New in 4K', in4k],
    ...loved, ...lists.slice(1).map(([title, l]) => [title, l.map(cardFor)])]) {
    if (cards.length) rows.push([title, cards]);
  }
  const left = {}, percent = {}; // percent: how far in, for the app's Continue tile bar
  for (const h of recent) {
    if (h.type === 'movie' && !['viewed', 'thrown'].includes(marks[`movie_${h.card.id}`]) && started(h)) {
      const p = points.get(hash(h.card));
      left[`movie_${h.card.id}`] = p.duration - p.time;
      percent[`movie_${h.card.id}`] = p.percent;
    }
  }
  for (const [id, at] of places) {
    if (at.w && at.left && grades[`tv_${id}`] !== 'skip' && !['viewed', 'thrown'].includes(marks[`tv_${id}`])) left[`tv_${id}`] = `${at.left} ep`;
  }
  const seen = all.filter((b) => b.card_type === 'movie').map((b) => [keyOf(b), bookmarkCard(b)])
    .filter(([, h]) => h && done.get(hash(h.card))?.percent >= 90).map(([k]) => k);
  // TorBox's plan: the days left, PLAN_WARN_DAYS or fewer (0: ended), for Home's line; none further off or on a free plan
  const planDays = Math.max(0, Math.ceil((Date.parse(plan[0]?.note ?? '') - Date.now()) / 86400e3));
  return new Response(JSON.stringify({ rows, marks, grades, new: fresh, mylist: listed.map(keyOf), left, percent,
    seen: [...new Set(seen)], next, coming, follows: follows.map((f) => f.person), news, because,
    ...(learned ? { learned } : {}), ...(planDays <= PLAN_WARN_DAYS ? { torbox_days: planDays } : {}) }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
}

// GET /mine/history?tz=<the stick's minutes east of UTC>: what was
// played here and in Lampa, newest first: {items: [[t (ms), card, what, left, lampa, [hash, ...]], ...]}, 100 at most.
// A title of CUB's history once for each day it was played: the timeline's dated points (lampa-native's carry the card,
// Lampa's only its hash: matched by the history's original titles and, for episodes, shows' seasons: 66 of 67 on
// 2026-11-02), a series' episodes of that day on one row ("S1 E6 and E7"). A title with no dated point (Lampa's
// points before 2026-08 carry none): one row at CUB's own time (when it last went to the history's front), with its
// furthest point (and only it to Mark unwatched). CUB's time on a later day than any point (a play that saved none:
// under a minute, or DDD's answer lost): a row of its own that day with nothing known. what: the episodes, "" a film;
// left: the newest point's seconds left, 0 watched (90 %), -1 no point; lampa: 1 when Lampa played all of it (points without
// a card), 0 here or not known; the hashes: the row's points (Mark unwatched). Two films of one original title share
// Lampa's key (Lampa's own timeline does too).
// Points under a minute (a release tried) are left out.
// ponytail: a film played here and later in Lampa keeps the card, so it says "here"; a column per point if it matters
const NEWS_DAYS = 30;
const NEWS_MAX = 20;
const HISTORY_MAX = 100;
const HISTORY_TITLES = 150; // the newest: their JSON and episodes' keys are the CPU (~5 ms locally, as /mine)
const TRIED_S = 60;
const DATED = Date.UTC(2020, 0, 1); // Lampa's undated points say 1970
// [[season, episode], ...] in order → "S1 E6", "S1 E6 and E7", "S1 E3 to E7" (one run), "S1 E1, E5 and S2 E1"
function episodesText(eps) {
  if (!eps.length) return '';
  const name = ([s, e], i) => (i > 0 && s === eps[i - 1][0] ? `E${e}` : `S${s} E${e}`);
  const run = eps.every(([s, e], i) => i === 0 || (s === eps[i - 1][0] && e === eps[i - 1][1] + 1));
  if (eps.length > 2 && run) return `${name(eps[0], 0)} to E${eps.at(-1)[1]}`;
  const names = eps.map(name);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}
async function historyPage(request, env) {
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  const dump = await cubApi(request, 'bookmarks/dump');
  if (!dump || !Array.isArray(dump.bookmarks)) return corsError(request, 'CUB unavailable.', 502);
  const tz = Math.max(-840, Math.min(840, Number(new URL(request.url).searchParams.get('tz')) || 0)) * 60e3;
  const titles = new Map(); // "movie_603" → {type, card, t}: each title once, its newest history bookmark
  for (const b of dump.bookmarks.filter((x) => x.type === 'history').sort((x, y) => (Number(y.time) || 0) - (Number(x.time) || 0))) {
    if (titles.size >= HISTORY_TITLES) break;
    const h = /^(movie|tv)$/.test(b.card_type) && !titles.has(`${b.card_type}_${b.card_id}`) && bookmarkCard(b);
    if (h) titles.set(`${h.type}_${h.card.id}`, { ...h, t: Number(b.time) || 0 });
  }
  const info = await shows(env, [...titles.values()].filter((h) => h.type === 'tv').map((h) => Number(h.card.id)));
  const of = new Map(); // Lampa's key → [title, season, episode]
  for (const [key, h] of titles) {
    if (h.type === 'movie') of.set(lampaHash(h.card.original_title || h.card.title || ''), [key, 0, 0]);
    const s = h.type === 'tv' && info.get(Number(h.card.id));
    for (const [n, count] of s ? JSON.parse(s.seasons || '[]') : []) {
      for (let e = 1; e <= count; e++) of.set(episodeKey([n, e], s.original), [key, n, e]);
    }
  }
  // ponytail: every point read (433 on 2026-11-02, one small query), as GET /timeline does
  const points = env.DB ? await env.DB.prepare('SELECT * FROM timeline').all().then((r) => r.results).catch(() => []) : [];
  const played = new Map();
  for (const p of points) {
    const at = p.card ? [p.card, p.season || 0, p.episode || 0] : of.get(p.hash);
    if (!at || !titles.has(at[0]) || (p.time < TRIED_S && p.percent < 90)) continue;
    if (!played.has(at[0])) played.set(at[0], []);
    played.get(at[0]).push({ ...p, s: at[1], e: at[2] });
  }
  const items = [];
  const byEpisode = (a, b) => a.s - b.s || a.e - b.e;
  for (const [key, h] of titles) {
    const all = played.get(key) || [];
    const days = new Map();
    for (const p of all.filter((x) => x.updated > DATED)) {
      const d = Math.floor((p.updated + tz) / 86400e3);
      days.set(d, [...(days.get(d) || []), p]);
    }
    const cubDay = Math.floor((h.t + tz) / 86400e3);
    if (!days.size) days.set(null, all);
    else if (!days.has(cubDay) && h.t > Math.max(...[...days.values()].flat().map((p) => p.updated))) days.set(cubDay, []);
    for (const [d, ps] of days) {
      const newest = d === null ? [...ps].sort(byEpisode).at(-1) : ps.reduce((a, b) => (!a || b.updated > a.updated ? b : a), null);
      const eps = h.type !== 'tv' ? [] : d === null ? (newest?.s > 0 ? [newest] : [])
        : [...new Map(ps.sort(byEpisode).filter((p) => p.s > 0).map((p) => [`${p.s}:${p.e}`, p])).values()];
      items.push([d === null || !newest ? h.t : newest.updated, h, episodesText(eps.map((p) => [p.s, p.e])),
        !newest ? -1 : newest.percent >= 90 ? 0 : Math.max(0, newest.duration - newest.time), ps.length && ps.every((p) => !p.card) ? 1 : 0,
        d === null ? (newest ? [newest.hash] : []) : ps.map((p) => p.hash)]);
    }
  }
  items.sort((a, b) => b[0] - a[0]);
  const shown = items.slice(0, HISTORY_MAX);
  // English cards: a series' from shows, the others from the search index or TMDB (15 a request at most)
  const rest = [...new Map(shown.map(([, h]) => h).filter((h) => !(h.type === 'tv' && info.has(Number(h.card.id))))
    .map((h) => [`${h.type}:${h.card.id}`, h])).values()];
  const english = await englishCards(env, rest.map((h) => [h.type, Number(h.card.id)]), rest.map((h) => cardOf(h.card, h.type)), 15);
  const cards = new Map(rest.map((h, i) => [`${h.type}:${h.card.id}`, english[i]]));
  const cardFor = (h) => (h.type === 'tv' && info.has(Number(h.card.id)) ? JSON.parse(info.get(Number(h.card.id)).card)
    : cards.get(`${h.type}:${h.card.id}`));
  return new Response(JSON.stringify({ items: shown.map(([t, h, ...more]) => [t, cardFor(h), ...more]) }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
}

// GET /mine/year?y=2026&tz=<the stick's offset, minutes> (the stick's token and CUB sign-in) -> Your <year>:
// {year, hours, films, started, episodes, series, days, run: [days in a row, its last day (ms)], genre: [name, titles],
// director: [name, films], loved, posters: [Home cards], posterTitle, since}. What it counts: a film or an episode
// played past TRIED_S (or finished), in the year, here or in Lampa: the timeline's points (one a film or episode,
// stamped since the plugin's sync, ~August 2026; Lampa's older ones carry no time: they count in the year CUB's
// history last played their title in), the play log's rows (each play, rewatches too: the time watched, not only how
// far), CUB's history (a title's last play, a day watched). films: finished (90 %), started: played at all; episodes:
// finished; hours: how far each got (or the play log's sum, when more). genre and director: of the films finished and
// the series with an episode finished (title_info, from TMDB once). loved: those graded Loved; posters: them, then
// the most watched. since: the first stamped point (before it, the year's days are CUB's).
const YEAR_INFO_CALL = 10; // titles a call of its own asks TMDB for (a film's credits: ~50 KB of JSON each to parse)
const YEAR_INFO_CALLS = 15;
const YEAR_POSTERS = 10;
async function yearPage(request, env) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  if (!env.DB) return corsError(request, 'No database.', 503);
  const q = new URL(request.url).searchParams;
  const year = /^20\d\d$/.test(q.get('y') || '') ? Number(q.get('y')) : new Date().getUTCFullYear();
  const tz = Math.max(-840, Math.min(840, Number(q.get('tz')) || 0)) * 60e3;
  const from = Date.UTC(year, 0, 1) - tz;
  const to = Date.UTC(year + 1, 0, 1) - tz;
  const inYear = (t) => t >= from && t < to;
  const day = (t) => Math.floor((t + tz) / 86400e3);
  const rows = (sql, ...args) => env.DB.prepare(sql).bind(...args).all().then((r) => r.results);
  const [dump, points, plays, graded, since] = await Promise.all([cubApi(request, 'bookmarks/dump'),
    rows('SELECT * FROM timeline'),
    rows('SELECT tl, t, start, time, duration, percent FROM play_log WHERE t >= ? AND t < ?', from, to).catch(() => []),
    gradeValues(env, who).catch(() => []),
    rows('SELECT min(updated) AS t FROM timeline WHERE updated > ?', DATED).then((r) => r[0]?.t || 0)]);
  if (!dump || !Array.isArray(dump.bookmarks)) return corsError(request, 'CUB unavailable.', 502);
  // each title once, its newest history bookmark: those CUB last played in the year or after it
  const titles = new Map();
  for (const b of dump.bookmarks.filter((x) => x.type === 'history' && Number(x.time) >= from)
    .sort((x, y) => (Number(y.time) || 0) - (Number(x.time) || 0))) {
    const h = /^(movie|tv)$/.test(b.card_type) && !titles.has(`${b.card_type}_${b.card_id}`) && bookmarkCard(b);
    if (h) titles.set(`${h.type}_${h.card.id}`, { ...h, t: Number(b.time) || 0 });
  }
  const info = await shows(env, [...titles.values()].filter((h) => h.type === 'tv').map((h) => Number(h.card.id)));
  const of = new Map(); // Lampa's key → [title, season, episode]
  for (const [key, h] of titles) {
    if (h.type === 'movie') of.set(lampaHash(h.card.original_title || h.card.title || ''), [key, 0, 0]);
    const s = h.type === 'tv' && info.get(Number(h.card.id));
    for (const [n, count] of s ? JSON.parse(s.seasons || '[]') : []) {
      for (let e = 1; e <= count; e++) of.set(episodeKey([n, e], s.original), [key, n, e]);
    }
  }
  const logged = new Map(); // a key's time watched in the year by the play log (each play from where it started)
  const played = new Map(); // a key's newest play in the year past a try (t), and whether one finished it
  const days = new Set();
  for (const p of plays) {
    const secs = Math.max(0, Math.min(p.time || 0, p.duration || 0) - (p.start || 0));
    logged.set(p.tl, (logged.get(p.tl) || 0) + secs);
    if (secs < TRIED_S && !(p.percent >= 90)) continue; // a release tried and left: no day watched
    days.add(day(p.t));
    const was = played.get(p.tl);
    played.set(p.tl, { t: Math.max(was?.t || 0, p.t), done: was?.done || p.percent >= 90 });
  }
  const per = new Map(); // title → {secs, done (a film finished), episodes finished, last}
  for (const p of points) {
    const at = p.card ? [p.card, p.season || 0, p.episode || 0] : of.get(p.hash);
    if (!at) continue;
    const dated = p.updated > DATED;
    const h = titles.get(at[0]);
    // played again after the year (January's look back): its plays in the year, from the play log
    const later = dated && p.updated >= to && played.get(p.hash);
    if (!later && ((p.time < TRIED_S && p.percent < 90) || (dated ? !inYear(p.updated) : !h || !inYear(h.t)))) continue;
    const finished = later ? later.done : p.percent >= 90;
    const secs = later ? logged.get(p.hash)
      : Math.max(p.percent >= 90 ? p.duration : Math.min(p.time, p.duration), logged.get(p.hash) || 0);
    const t = per.get(at[0]) || { secs: 0, done: false, episodes: 0, last: 0 };
    t.secs += secs;
    if (finished) {
      if (at[1] > 0) t.episodes += 1;
      else t.done = true;
    }
    t.last = Math.max(t.last, later ? later.t : dated ? p.updated : h.t);
    per.set(at[0], t);
    if (!later) days.add(day(dated ? p.updated : h.t)); // later: its days are the play log's
  }
  const films = [...per].filter(([k]) => k.startsWith('movie_'));
  const watched = [...per].filter(([k, t]) => t.done || t.episodes > 0).map(([k]) => k);
  const [type, id] = [(k) => k.split('_')[0], (k) => Number(k.split('_')[1])];
  // genres and directors: TMDB's, asked once a title (calls of the worker's own, YEAR_INFO_CALL titles each)
  const known = async () => new Map((await rows(`SELECT type, id, genres, people FROM title_info
    WHERE type || '_' || id IN (SELECT value FROM json_each(?))`, JSON.stringify(watched)).catch(() => []))
    .map((r) => [`${r.type}_${r.id}`, r]));
  let about = await known();
  const missing = watched.filter((k) => !about.has(k)).slice(0, YEAR_INFO_CALL * YEAR_INFO_CALLS);
  if (missing.length) {
    const chunks = [];
    for (let i = 0; i < missing.length; i += YEAR_INFO_CALL) chunks.push(missing.slice(i, i + YEAR_INFO_CALL));
    await upTo(Promise.all(chunks.map((c) => (env.SELF
      ? env.SELF.fetch('https://self/year/info', { method: 'POST', body: JSON.stringify({ titles: c }),
        headers: { 'X-Play-Token': env.PLAY_TOKEN, 'Content-Type': 'application/json' } })
      : titleInfo(env, c)).catch(() => {}))), 8000, null);
    about = await known();
  }
  const top = (counts) => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] || [];
  const genres = new Map();
  const directors = new Map();
  for (const k of watched) {
    const a = about.get(k);
    if (!a) continue;
    for (const g of JSON.parse(a.genres)) genres.set(g, (genres.get(g) || 0) + 1);
    if (k.startsWith('movie_')) for (const d of JSON.parse(a.people)) directors.set(d, (directors.get(d) || 0) + 1);
  }
  const director = top(directors);
  // the longest run of days in a row with something watched
  let run = [0, 0];
  let n = 0;
  const sorted = [...days].sort((a, b) => a - b);
  sorted.forEach((d, i) => {
    n = i > 0 && d === sorted[i - 1] + 1 ? n + 1 : 1;
    if (n > run[0]) run = [n, d * 86400e3];
  });
  const grade = new Map(graded.map((g) => [g.card, Number(g.g)]));
  const loved = watched.filter((k) => grade.get(k) === 2).sort((a, b) => per.get(b).last - per.get(a).last);
  const most = [...per].filter(([k]) => !loved.includes(k)).sort((a, b) => b[1].secs - a[1].secs).map(([k]) => k);
  const shown = [...loved, ...most].slice(0, YEAR_POSTERS);
  const rest = shown.filter((k) => !(type(k) === 'tv' && info.has(id(k))));
  const english = await englishCards(env, rest.map((k) => [type(k), id(k)]),
    rest.map((k) => (titles.has(k) ? cardOf(titles.get(k).card, type(k)) : [id(k), type(k), '', '', '', 0, ''])), YEAR_POSTERS);
  const cards = new Map(rest.map((k, i) => [k, english[i]]));
  const posters = shown.map((k) => (cards.has(k) ? cards.get(k) : JSON.parse(info.get(id(k)).card))).filter((c) => c && c[4]);
  return new Response(JSON.stringify({
    year, hours: Math.round([...per.values()].reduce((s, t) => s + t.secs, 0) / 3600),
    films: films.filter(([, t]) => t.done).length, started: films.length,
    episodes: [...per.values()].reduce((s, t) => s + t.episodes, 0),
    series: [...per].filter(([k, t]) => k.startsWith('tv_') && t.episodes > 0).length,
    days: days.size, run, genre: top(genres), director: director[1] >= 2 ? director : [],
    loved: loved.length, posters, posterTitle: loved.length ? `Loved in ${year}` : `Most watched in ${year}`,
    since: inYear(since) ? day(since) * 86400e3 : 0, // a local day, as the run's
  }), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) } });
}

// POST /year/info {titles: ["movie_603", "tv_1399", ...]} (the worker's own call, the stick's token) -> 204: their
// genres and directors (a series: its creators) from TMDB into title_info. One that fails is asked next time.
async function titleInfo(env, keys) {
  const got = await Promise.all(keys.filter((k) => /^(movie|tv)_\d{1,10}$/.test(k)).slice(0, YEAR_INFO_CALL).map(async (k) => {
    const [kind, n] = k.split('_');
    const res = await tmdb(env, `${kind}/${n}`, kind === 'movie' ? '&append_to_response=credits' : '').catch(() => null);
    const m = res?.ok ? await res.json().catch(() => null) : null;
    if (!m?.id) return null;
    const people = kind === 'movie' ? (m.credits?.crew || []).filter((c) => c.job === 'Director').map((c) => c.name)
      : (m.created_by || []).map((c) => c.name);
    return { type: kind, id: m.id, genres: JSON.stringify((m.genres || []).map((g) => g.name)),
      people: JSON.stringify(people.filter(Boolean)), t: Date.now() };
  }));
  const rows = got.filter(Boolean);
  if (rows.length) {
    await env.DB.prepare(`INSERT OR REPLACE INTO title_info (type, id, genres, people, t)
      SELECT value->>'type', value->>'id', value->>'genres', value->>'people', value->>'t' FROM json_each(?)`)
      .bind(JSON.stringify(rows)).run();
  }
}

// POST /mine/unwatch {hashes: [Lampa's key, ...]} (the same sign-in) -> 204: History's Mark unwatched. The points go
// back to the start, stamped now, so Lampa takes them too (the newer wins).
async function unwatch(request, env) {
  if (!(await cubUser(request, env))) return corsError(request, 'CUB sign-in required.', 401);
  const hashes = (await request.json().catch(() => ({}))).hashes;
  if (!Array.isArray(hashes) || !hashes.length || hashes.length > 2000 || !hashes.every((h) => /^\d{1,10}$/.test(String(h)))) {
    return corsError(request, 'Bad hashes.', 400);
  }
  if (!env.DB) return corsError(request, 'No database.', 502);
  await env.DB.prepare('UPDATE timeline SET time = 0, percent = 0, updated = ?2 WHERE hash IN (SELECT value FROM json_each(?1))')
    .bind(JSON.stringify(hashes.map(String)), Date.now()).run();
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

// POST /mine/<list>/movie/<tmdb id> or /mine/<list>/tv/<tmdb id> (the same sign-in) -> 204. history: a film played
// here goes to the front of Lampa's history, as Lampa puts one there when its torrents open (torrent.js): Lampa's
// recommendations and Continue browsing come from it; one already there is moved (its bookmark id, as Lampa sends
// it). The card as Lampa keeps one (Utils.clearCard's fields, TMDB en-US). scheduled, thrown, viewed: the film's
// mark (one at a time, as Lampa's), none: no mark; in D1 (CUB's marks need Premium). unhistory: out of the history
// (History's Remove), as Lampa removes one.
// lampa-native's voice search: the remote's voice button records the request on the stick (16 kHz WAV).
// POST /voice/hear (the stick's X-Play-Token, the WAV) -> {text}: Deepgram Nova-3 on Workers AI (~0.4 s; English,
// Russian). The stick then asks Claude Code on a Mac at home what was meant (voice-claude.py, voice-prompt.json's
// answer) and POSTs /voice/find {text, understood} -> {intent, by, open, results: [Home card + confidence 0-100, -1
// = found by the filters]}: each guess looked up on TMDB (a year off by more than one halves it), a recommendation's
// filters searched too (TMDB discover). Without "understood" (the MacBook off, the plan's limit reached) a free
// Workers AI model reads the text here: titles as well as Claude in the test of 2026-10-31, recommendations worse.
// open: one title that sure (70+) and 50 ahead of the next opens at once (an exact title Claude rates 70-80, a same-name
// one 10: Foundation, Темная материя, 2026-10-31).
const HEARS = '@cf/deepgram/nova-3';
// Llama 3.3 70B fast, measured 2026-11-28 against the Llama 4 Scout before it: the same six titles found (Russian and
// English, a description), 0.8-1.1 s against 4-7 s; a recommendation with the viewer's taste 3.7-4.9 s against 17-38 s
// (past the stick's 30 s), and picks that fit the taste
const READS = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const VOICE_WAV_MAX = 1e6; // 30 s
const GENRES = {
  movie: { action: 28, adventure: 12, animation: 16, comedy: 35, crime: 80, documentary: 99, drama: 18, family: 10751,
    fantasy: 14, history: 36, horror: 27, music: 10402, mystery: 9648, romance: 10749, 'science fiction': 878,
    'sci-fi': 878, thriller: 53, war: 10752, western: 37 },
  tv: { 'action & adventure': 10759, action: 10759, adventure: 10759, animation: 16, comedy: 35, crime: 80,
    documentary: 99, drama: 18, family: 10751, kids: 10762, mystery: 9648, 'sci-fi & fantasy': 10765,
    'science fiction': 10765, 'sci-fi': 10765, fantasy: 10765, 'war & politics': 10768, war: 10768, western: 37 },
};

const voicePrompt = () => VOICE.system.join('\n').replace('{today}', new Date().toISOString().slice(0, 10));
const jsonIn = (s) => { try { return JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)); } catch { return null; } };
const voiceAnswer = (request, o) => new Response(JSON.stringify(o), {
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
});

async function voiceHear(request, env) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  if (Number(request.headers.get('Content-Length')) > VOICE_WAV_MAX) return corsError(request, 'A WAV of 30 s at most.', 413);
  const wav = await request.arrayBuffer();
  if (wav.byteLength <= 44 || wav.byteLength > VOICE_WAV_MAX) return corsError(request, 'A WAV of 30 s at most.', 413);
  try {
    const o = await env.AI.run(HEARS, { audio: { body: new Blob([wav]).stream(), contentType: 'audio/wav' },
      detect_language: true, smart_format: true });
    return voiceAnswer(request, { text: (o?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '').trim() });
  } catch {
    return corsError(request, 'Speech to text failed.', 502);
  }
}

// A guess on TMDB: its year first, any year when that finds nothing.
async function voiceLookUp(env, guess) {
  const type = guess.type === 'tv' ? 'tv' : 'movie';
  const year = Math.trunc(Number(guess.year)) || 0;
  const look = (extra) => tmdb(env, `search/${type}`,
    `&include_adult=false&query=${encodeURIComponent(guess.title.slice(0, 100))}${extra}`)
    .then((res) => (res.ok ? res.json() : {})).then((o) => (o.results || []).filter((m) => m.poster_path))
    .catch(() => []);
  const m = (year && (await look(`&${type === 'tv' ? 'first_air_date_year' : 'year'}=${year}`))[0]) || (await look(''))[0];
  if (!m) return null;
  const off = year && Math.abs(Number((m.release_date || m.first_air_date || '').slice(0, 4)) - year) > 1;
  return [...cardOf(m, type), Math.round(Math.min(1, Math.max(0, Number(guess.confidence) || 0)) * (off ? 50 : 100))];
}

// A recommendation's filters: keywords (any of 3), genres (any), years (up to today), family = rated PG at most.
async function voiceDiscover(env, d) {
  const type = d.type === 'tv' ? 'tv' : 'movie';
  const date = type === 'tv' ? 'first_air_date' : 'primary_release_date';
  const keywords = (await Promise.all((Array.isArray(d.keywords) ? d.keywords : []).slice(0, 3)
    .map((k) => tmdb(env, 'search/keyword', `&query=${encodeURIComponent(String(k).slice(0, 50))}`)
      .then((res) => (res.ok ? res.json() : {})).then((o) => o.results?.[0]?.id).catch(() => null)))).filter(Boolean);
  const genres = new Set((Array.isArray(d.genres) ? d.genres : []).map((g) => GENRES[type][String(g).toLowerCase()]));
  if (d.family && type === 'tv') genres.add(10751).add(10762);
  genres.delete(undefined);
  const today = new Date().toISOString().slice(0, 10);
  const from = Math.trunc(Number(d.from)) || 0, to = Math.trunc(Number(d.to)) || 0;
  const query = `&include_adult=false&sort_by=popularity.desc&vote_count.gte=${from >= Number(today.slice(0, 4)) - 2 ? 20 : 100}`
    + (from ? `&${date}.gte=${from}-01-01` : '') + `&${date}.lte=${to && `${to}-12-31` < today ? `${to}-12-31` : today}`
    + (keywords.length ? `&with_keywords=${keywords.join('|')}` : '') + (genres.size ? `&with_genres=${[...genres].join('|')}` : '')
    + (d.family && type === 'movie' ? '&certification_country=US&certification.lte=PG' : '');
  const o = await tmdb(env, `discover/${type}`, query).then((res) => (res.ok ? res.json() : {})).catch(() => ({}));
  return (o.results || []).filter((m) => m.poster_path).map((m) => [...cardOf(m, type), -1]);
}

async function voiceFind(request, env) {
  const started = Date.now();
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const ask = await request.json().catch(() => null);
  const text = String(ask?.text || '').trim().slice(0, 1000); // a theme's "Not: ..." makes it longer than speech
  let understood = ask?.understood && typeof ask.understood === 'object' ? ask.understood : null;
  // a Tonight theme without the home server's understanding: chosen from the candidates the worker has (themeFromPool)
  if (!understood && text && typeof ask?.theme === 'string') {
    // a D1 failure (or no curated table: setup.sh not run) is the free-form way too
    const picked = await themeFromPool(request, env, ask.theme, text, ask.taste, started)
      .catch((e) => (console.log('theme', String(e)), null));
    if (picked) return picked;
  }
  // the reading below gets what is left of a theme's time (CUB's mirrors and the pool's models spent the rest)
  const left = typeof ask?.theme === 'string' ? THEME_ALL - (Date.now() - started) : VOICE_MS;
  if (!understood && text && left < THEME_LAST) return corsError(request, 'Not understood.', 502);
  const by = understood ? 'claude' : 'workers-ai';
  const t0 = Date.now();
  const ran = Boolean(!understood && text && env.AI); // the model asked here: its time in Server-Timing
  if (ran) {
    const { o, said } = await readsRun(env, [{ role: 'system', content: voicePrompt() },
      { role: 'user', content: withTaste(text, ask.taste) }], 600, Math.min(VOICE_MS, left)); // the JSON: under 400 tokens
    understood = typeof said === 'object' ? said : jsonIn(String(said));
    if (!understood) { // its shape and why it stopped, not the titles
      console.log('voice model said', Object.keys(o || {}), String(said).length, o?.usage?.completion_tokens,
        o?.choices?.[0]?.finish_reason);
    }
  }
  const t1 = Date.now();
  const timing = (tmdbMs) => [ran && `model;dur=${t1 - t0}`, tmdbMs != null && `tmdb;dur=${tmdbMs}`]
    .filter(Boolean).join(', ');
  if (!understood) {
    const res = corsError(request, 'Not understood.', 502);
    res.headers.set('Server-Timing', timing(null));
    return res;
  }
  const intent = ['title', 'describe', 'recommend'].includes(understood.intent) ? understood.intent : 'title';
  const guesses = (Array.isArray(understood.candidates) ? understood.candidates : [])
    .filter((c) => c && typeof c.title === 'string' && c.title.trim()).slice(0, 8);
  const [found, more] = await Promise.all([Promise.all(guesses.map((g) => voiceLookUp(env, g))),
    intent === 'recommend' && understood.discover ? voiceDiscover(env, understood.discover) : []]);
  const seen = new Set();
  const results = [...found.filter(Boolean), ...more]
    .filter((c) => !seen.has(`${c[1]}:${c[0]}`) && seen.add(`${c[1]}:${c[0]}`)).slice(0, 20);
  const [a, b] = results;
  const open = intent !== 'recommend' && Boolean(a) && a[7] >= 70 && (!b || b[7] <= a[7] - 50);
  const res = voiceAnswer(request, { intent, by, open, results });
  res.headers.set('Server-Timing', timing(Date.now() - t1)); // where an answer's time went
  return res;
}

// What a recommendation knows of the viewer (voice-prompt.json reads it): the request, then "About the viewer:" and
// /voice/taste's text. Capped: a long one only slows the model.
const TASTE_MAX = 6000;
const VOICE_MS = 20000; // the model's reading at most (3.7-4.9 s with the taste, measured 2026-11-28): inside the stick's 30 s
const withTaste = (text, taste) => (typeof taste === 'string' && taste.trim() ? `${text}\n\nAbout the viewer:\n${taste.slice(0, TASTE_MAX)}` : text);

// GET /voice/taste?country=BG (the stick's token and CUB sign-in) -> {taste}: the newest of the films and series graded
// Loved, Good and Meh or worse (original titles, with the year), and what is popular on their services in the country
// now (Home's Netflix and other rows, as they are: never waited for long). The stick sends it with a request to Claude
// or to /voice/find, so a recommendation fits this viewer and a theme ("New on my services") picks from those rows.
const TASTE_LISTS = [['Disliked', '<= 0', 15], ['Liked', '= 1', 20], ['Loved', '= 2', 40]]; // a cut takes Loved's oldest
async function voiceTaste(request, env, ctx) {
  if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  if (!env.DB) return corsError(request, 'No database.', 502);
  const iso = new URL(request.url).searchParams.get('country') || '';
  const name = "coalesce(v->>'$.card.original_title', v->>'$.card.original_name', v->>'$.card.title', v->>'$.card.name')";
  const year = "substr(coalesce(v->>'$.card.release_date', v->>'$.card.first_air_date', ''), 1, 4)";
  const [lists, netflix, services] = await Promise.all([
    Promise.all(TASTE_LISTS.map(([, g, n]) => env.DB.prepare(`SELECT ${name} AS name, ${year} AS year FROM grades
      WHERE who = ? AND typeof(v->>'$.g') = 'integer' AND v->>'$.g' ${g} ORDER BY t DESC LIMIT ${n}`).bind(who).all()
      .then((r) => r.results))),
    upTo(top10Rows(env, ctx, iso).catch(() => null), 1500, null),
    upTo(serviceRows(env, ctx, iso).catch(() => null), 1500, null)]);
  // the rows first, Loved last: a cut (TASTE_MAX) takes the oldest Loved, never what "On my services" picks from
  const lines = [...(netflix || []), ...(services?.rows || [])].filter(([, cards]) => cards.length)
    .map(([title, cards]) => `${title}: ${cards.map((c) => (c[3] ? `${c[2]} (${c[3]})` : c[2])).join('; ')}`);
  for (const [i, [label]] of TASTE_LISTS.entries()) {
    const xs = lists[i].filter((x) => x.name);
    if (xs.length) lines.push(`${label}: ${xs.map((x) => (x.year ? `${x.name} (${x.year})` : x.name)).join('; ')}`);
  }
  let taste = lines.join('\n');
  if (taste.length > TASTE_MAX) { // a whole title last
    // after the last title or line that fits: never into an earlier line's titles
    const end = Math.max(taste.lastIndexOf('; ', TASTE_MAX), taste.lastIndexOf('\n', TASTE_MAX));
    taste = taste.slice(0, end > 0 ? end : TASTE_MAX);
  }
  return new Response(JSON.stringify({ taste }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(request) },
  });
}

const LAMPA_FIELDS = ['poster_path', 'overview', 'release_date', 'id', 'original_title', 'original_language', 'title',
  'backdrop_path', 'popularity', 'vote_count', 'vote_average', 'imdb_id', 'original_name', 'name', 'first_air_date',
  'origin_country', 'status', 'number_of_seasons', 'number_of_episodes'];
async function bookmark(request, env, list, type, id) {
  const who = await cubUser(request, env);
  if (!who) return corsError(request, 'CUB sign-in required.', 401);
  if (!['history', 'book', 'unbook', 'unhistory'].includes(list)) {
    if (!env.DB) return corsError(request, 'No database.', 502);
    await (list === 'none'
      ? env.DB.prepare('DELETE FROM marks WHERE who = ? AND card = ?').bind(who, `${type}_${id}`)
      : env.DB.prepare(`INSERT INTO marks (who, card, mark, t) VALUES (?1, ?2, ?3, ?4)
          ON CONFLICT (who, card) DO UPDATE SET mark = excluded.mark, t = excluded.t`).bind(who, `${type}_${id}`, list, Date.now())
    ).run();
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  // removing: each bookmark with the card CUB keeps in it (as Lampa sends one), no TMDB; unhistory is History's Remove
  const removes = { unbook: ['book', 'wath'], unhistory: ['history'] }[list];
  const [res, dump] = await Promise.all([removes ? null : tmdb(env, `${type}/${id}`), cubApi(request, 'bookmarks/dump')]);
  if ((!removes && !res.ok) || !dump || !Array.isArray(dump.bookmarks)) return corsError(request, 'TMDB or CUB unavailable.', 502);
  const mine = dump.bookmarks.filter((b) => String(b.card_id) === String(id) && b.card_type === type);
  const send = async (method, kind, bookmarkId, data) => {
    const json = await cubApi(request, `bookmarks/${method}`, { type: kind, data, card_id: String(id), id: String(bookmarkId) });
    if (!json || json.error) throw new Error(`CUB refused ${method} ${kind}${json ? ` (${json.code})` : ''}`);
  };
  try {
    if (removes) {
      for (const b of mine.filter((x) => removes.includes(x.type))) {
        await send('remove', b.type, b.id, typeof b.data === 'string' ? b.data : JSON.stringify(b.data));
      }
    } else {
      const m = await res.json();
      const card = { source: 'tmdb', genre_ids: (m.genres || []).map((g) => g.id) };
      for (const k of LAMPA_FIELDS) if (m[k] != null) card[k] = m[k];
      if (card.poster_path) card.img = `https://image.tmdb.org/t/p/w300${card.poster_path}`;
      await send('add', list, mine.find((b) => b.type === list)?.id ?? 0, JSON.stringify(card));
    }
  } catch (e) {
    return corsError(request, `${e.message}.`, 502);
  }
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

export default {
  async scheduled(event, env) {
    if (!env.DB) return undefined;
    // each job's last good run or failure in health (job)
    if (event.cron === HOURLY_CRON) {
      const empty = !(await env.DB.prepare('SELECT 1 FROM uhd LIMIT 1').first()); // the first run fills it at once
      if (new Date(event.scheduledTime).getUTCHours() === 4 || empty) return job(env, 'uhd', refreshUhd(env, event.scheduledTime));
      // follows beside For you (25 of the 50 subrequests), not beside New in 4K (up to 35); a failure stays theirs
      const night = [1, 2, 3].includes(new Date(event.scheduledTime).getUTCHours());
      return Promise.all([job(env, 'foryou', refreshForYou(env)),
        env.SELF && job(env, 'top10', ownCall(env, '/top10/refresh')),
        // Kids mode's titles, not in the night's full runs (refreshKids)
        !night && env.SELF && job(env, 'kids', ownCall(env, '/kids/refresh')),
        job(env, 'follows', refreshFollows(env, event.scheduledTime)),
        // the curator's rows (refreshCurated: For you's of the hour before); the LLM's once a night
        env.SELF && job(env, 'curate', ownCall(env, `/curate/refresh?t=${event.scheduledTime}`)),
        night && job(env, 'adds', dropProbeAdds(env, event.scheduledTime))]);
    }
    const language = TITLE_CRONS[event.cron];
    if (!language) return undefined;
    // TorBox's plan beside the English index's 45 of the 50 subrequests
    return Promise.all([job(env, `titles ${language}`, refreshTitles(env, language)),
      language === 'en-US' && env.TORBOX_API_KEY && job(env, 'plan', torboxPlan(env))]);
  },

  // Whatever a route throws (a DB or network error nobody caught) is a 500 with CORS and a log line, not Cloudflare's
  // error page: the Lampa plugin can read the first, and `wrangler tail` shows which route failed.
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.log('failed', request.method, new URL(request.url).pathname, String(e));
      return corsError(request, 'The worker failed.', 500);
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (!METHODS.includes(request.method)) {
    return corsError(request, `${request.method}: this worker answers ${METHODS.join(', ')} and OPTIONS.`, 405);
  }

  // The app's screens spend the TMDB key (and the Workers quota): the stick's token first, as /card. No other client
  // asks them: the Lampa plugin uses /grades, /timeline, /mdblist and ?url= only; imdb-import.py sends the token.
  if (/^\/(home|search|season\/|person\/|find\/|discover\/|kids\/)/.test(path) && !isStick(request, env)) {
    return corsError(request, 'Forbidden.', 403);
  }
  if (path === '/grades' && request.method === 'POST') return grades(request, env);
  if (path === '/home' && request.method === 'GET') return home(request, env, ctx);
  if (path === '/top10/refresh' && request.method === 'GET') { // the worker's own call (top10Rows, the hourly cron)
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    if (!env.DB) return corsError(request, 'No database.', 503);
    return refreshTop10(env, url.searchParams.get('country') || '').then((done) => new Response(JSON.stringify(done),
      { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }), ownFailure);
  }
  if (path === '/curate/refresh' && request.method === 'GET') { // the worker's own call (the hourly cron)
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    if (!env.DB) return corsError(request, 'No database.', 503);
    return refreshCurated(env, Number(url.searchParams.get('t')) || Date.now()).then(() => new Response(null, { status: 204 }), ownFailure);
  }
  if (path === '/search' && request.method === 'GET') return search(request, env);
  if (/^\/kids\//.test(path) && !env.DB) return corsError(request, 'No database.', 503);
  if (path === '/kids/home' && request.method === 'GET') return kidsHome(request, env);
  if (path === '/kids/search' && request.method === 'GET') return kidsSearch(request, env);
  if (path === '/kids/refresh' && request.method === 'GET') { // the worker's own call (the hourly cron)
    return refreshKids(env, Date.now()).then(() => new Response(null, { status: 204 }), ownFailure);
  }
  const kid = path.match(/^\/kids\/refresh\/(movie|tv)\/(\d+)$/);
  if (kid && request.method === 'GET') { // refreshKids' own calls
    await refreshKidsTitle(env, kid[1], Number(kid[2]));
    return new Response(null, { status: 204 });
  }
  const gate = path.match(/^\/kids\/check\/(movie|tv)\/(\d+)$/);
  if (gate && request.method === 'GET') return kidsCheck(request, env, gate[1], gate[2]);
  const film = path.match(/^\/card\/(movie|tv)\/(\d+)$/);
  if (film && request.method === 'GET') { // the token first: each new address spends MDBList's daily 1,000
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    return edgeCached(request, ctx, () => filmCard(request, env, film[1], film[2]));
  }
  const season = path.match(/^\/season\/(\d+)\/(\d+)$/);
  if (season && request.method === 'GET') {
    return edgeCached(request, ctx, () => seasonPage(request, env, season[1], season[2]));
  }
  const actor = path.match(/^\/person\/(\d+)$/);
  if (actor && request.method === 'GET') return edgeCached(request, ctx, () => personPage(request, env, actor[1]));
  const imdb = path.match(/^\/find\/(tt\d{1,10})$/);
  if (imdb && request.method === 'GET') return edgeCached(request, ctx, () => findImdb(request, env, imdb[1]));
  const picked = path.match(/^\/discover\/([a-z-]+)$/);
  if (picked && request.method === 'GET') return edgeCached(request, ctx, () => discover(request, env, picked[1]));
  const ext = path.match(/^\/ext\/([a-z][a-z0-9]{0,15})(\/[\w/-]*)$/);
  if (ext && /^(GET|POST)$/.test(request.method)) {
    return extension(request, env, ext[1], ext[2] + url.search);
  }
  if (path === '/torbox' && request.method === 'GET') return torboxAccount(request, env);
  const drop = path.match(/^\/torbox\/drop\/([0-9a-f]{40})$/);
  if (drop && request.method === 'POST') return torboxDrop(request, env, drop[1]);
  const mv = path.match(/^\/maxvol\/(tt\d+)$/);
  if (mv && request.method === 'GET') {
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    return env.DB ? new Response(JSON.stringify(await maxvolAudio(env, mv[1])), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    }) : corsError(request, 'No database.', 503);
  }
  // The streams addon's address, for the app to ask it itself when it refuses the worker (Cloudflare's shared IPs)
  if (path === '/addon' && request.method === 'GET') {
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    return env.STREAM_ADDON ? new Response(env.STREAM_ADDON) : corsError(request, 'No streams addon set.', 404);
  }
  const src = path.match(/^\/streams\/(movie|series)\/(tt\d+)(?:\/(\d+)\/(\d+))?$/);
  if (src && /^(GET|POST)$/.test(request.method) && (src[1] === 'series') === Boolean(src[3])) {
    return sources(request, env, ctx, src[1], src[2], src[3], src[4]);
  }

  const rated = path.match(/^\/ratings(?:\/(tt\d{1,10}))?$/);
  if (rated && (request.method === 'GET' ? rated[1] : request.method === 'POST' && !rated[1])) {
    return ratings(request, env, rated[1]);
  }
  if (/^\/segments\/(jobs|own)$/.test(path) && env.DB) return introJobs(request, env);
  const told = path.match(/^\/recap\/(\d{1,10})\/(\d{1,3})\/(\d{1,4})$/);
  if (told && request.method === 'GET') return recap(request, env, Number(told[1]), Number(told[2]), Number(told[3]));
  const noted = path.match(/^\/notes\/(movie|tv)\/(\d{1,10})\/(facts|ending|parents)$/);
  if (noted && /^(GET|POST)$/.test(request.method)) return notes(request, env, noted[1], noted[2], noted[3]);
  const skip = path.match(/^\/segments\/(movie|tv)\/(\d+)\/(tt\d+)$/);
  if (skip && request.method === 'GET') return segments(request, env, skip[1], skip[2], skip[3]);
  const tracks = path.match(/^\/audio\/([0-9a-f]{40})$/);
  if (tracks && request.method === 'GET') return audio(request, env, tracks[1]);
  const link = path.match(/^\/play\/([0-9a-f]{40})$/);
  if (link && request.method === 'GET') return play(request, env, ctx, link[1]);
  const file = path.match(/^\/stream\/(\d+)\/(\d+)$/);
  if (file && /^(GET|HEAD)$/.test(request.method)) return stream(request, env, ctx, file[1], file[2]);
  if (path === '/timeline') return timeline(request, env);
  if (path === '/plays' && request.method === 'GET') return playsPage(request, env);
  if (path === '/mine' && request.method === 'GET') return mine(request, env);
  if (path === '/mine/history' && request.method === 'GET') return historyPage(request, env);
  if (path === '/mine/year' && request.method === 'GET') return yearPage(request, env);
  if (path === '/year/info' && request.method === 'POST') { // the worker's own call (yearPage)
    if (!isStick(request, env)) return corsError(request, 'Forbidden.', 403);
    if (!env.DB) return corsError(request, 'No database.', 503);
    const keys = (await request.json().catch(() => ({}))).titles;
    if (!Array.isArray(keys)) return corsError(request, 'Bad titles.', 400);
    await titleInfo(env, keys);
    return new Response(null, { status: 204 });
  }
  if (path === '/mine/unwatch' && request.method === 'POST') return unwatch(request, env);
  const followed = path.match(/^\/mine\/(follow|unfollow)\/(\d{1,10})$/);
  if (followed && request.method === 'POST') return follow(request, env, followed[1] === 'follow', followed[2]);
  const listed = path
    .match(/^\/mine\/(history|unhistory|book|unbook|viewed|scheduled|thrown|none)\/(movie|tv)\/(\d+)$/);
  if (listed && request.method === 'POST') return bookmark(request, env, listed[1], listed[2], listed[3]);
  if (path === '/voice/hear' && request.method === 'POST') return voiceHear(request, env);
  if (path === '/voice/find' && request.method === 'POST') return voiceFind(request, env);
  if (path === '/voice/taste' && request.method === 'GET') return voiceTaste(request, env, ctx);

  // The Lampa plugin's routes, only when wanted (PASS_THROUGH=1 in wrangler.toml's [vars]): open to anyone, they
  // spend the MDBList key and pass requests through
  if (env.PASS_THROUGH !== '1') return corsError(request, 'Not found.', 404);
  const scores = path.match(/^\/mdblist\/(movie|show)(?:\/(\d+))?$/);
  if (scores && (scores[2] || request.method === 'POST')) return mdblist(request, env, scores[1], scores[2], ctx);
  // the Lampa plugin playing a torrent a probe added (its requestdl, answered by TorBox with its key): the user's
  // now, the night leaves it alone
  const out = await passThrough(request);
  const played = out.status === 200 ? pluginPlay(request) : null;
  if (played !== null && env.DB) {
    ctx.waitUntil(env.DB.prepare('DELETE FROM added WHERE id = ?').bind(played).run().catch(() => {}));
  }
  return out;
}
