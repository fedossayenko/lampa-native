// Tests for the routes lampa-native uses (GET /home, GET /card). Run: node --test 'worker/*.test.js'  (Node 22+, no dependencies; fetch is mocked)
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from './cloudflare-worker.js';

const env = { TMDB_API_KEY: 'eyJ.test.token', STREAM_ADDON: 'https://torrentio.strem.fun/', PLAY_TOKEN: 'stick-token' };
const tv = { 'X-Play-Token': 'stick-token' };
let asked = []; // every URL the worker fetched
let headers = []; // and the headers it sent with each

function tmdbAnswers(byPath) {
  asked = [];
  headers = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    headers.push(new Headers(init?.headers));
    const body = byPath[new URL(url).pathname.replace('/3/', '')];
    return body ? new Response(JSON.stringify(body)) : new Response('down', { status: 500 });
  };
}

test('sends only what a card draws: [id, type, name, year, poster, score, backdrop]', async () => {
  tmdbAnswers({
    'trending/all/day': {
      results: [
        { id: 1, media_type: 'movie', title: 'Film', release_date: '2026-05-01', poster_path: '/p.jpg',
          backdrop_path: '/b.jpg', vote_average: 8.64, overview: 'a long text the stick never needs' },
        { id: 2, media_type: 'tv', name: 'Series', first_air_date: '2021-09-24', poster_path: '/q.jpg', vote_average: 0 },
        { id: 3, media_type: 'person', name: 'Actor', profile_path: '/a.jpg' },
        { id: 4, media_type: 'movie', title: 'No poster', release_date: '2020-01-01', poster_path: null },
        { id: 5, media_type: 'movie', title: 'Few votes', release_date: '2026-11-01', poster_path: '/f.jpg', vote_average: 9.4,
          vote_count: 12 },
      ],
    },
    'movie/now_playing': { results: [] },
    'movie/upcoming': { results: [] },
  });
  const res = await worker.fetch(new Request('https://w/home', { headers: tv }), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
  // the other five rows failed (500) and are left out instead of blanking the screen
  assert.deepEqual((await res.json()).rows, [
    ['In cinemas now', []], ['Today in trend', [[1, 'movie', 'Film', '2026', '/p.jpg', 86, '/b.jpg'],
      [2, 'tv', 'Series', '2021', '/q.jpg', 0, ''], [5, 'movie', 'Few votes', '2026', '/f.jpg', 0, '']]], // 12 votes: no score
    ['Coming to cinemas', []],
  ]);
});

test('asks TMDB for English names and descriptions', async () => {
  tmdbAnswers({});
  await worker.fetch(new Request('https://w/home', { headers: tv }), env);
  await worker.fetch(new Request('https://w/card/movie/7', { headers: tv }), env);
  const tmdbUrls = asked.filter((u) => u.includes('api.themoviedb.org'));
  assert.equal(tmdbUrls.length, 7); // Home's 6 rows + the film
  for (const u of tmdbUrls) assert.equal(new URL(u).searchParams.get('language'), 'en-US', u);
});

// The stick's org.json (Android's) turns JSON null into the text "null", the tests' one throws: never send null.
test('always sends strings, even when TMDB leaves out the name or the date', async () => {
  tmdbAnswers({ 'movie/popular': { results: [{ id: 5, poster_path: '/p.jpg' }] } });
  const { rows } = await (await worker.fetch(new Request('https://w/home', { headers: tv }), env)).json();
  assert.deepEqual(rows, [['Popular films', [[5, 'movie', '', '', '/p.jpg', 0, '']]]]);
});

test('answers 502 when every row fails', async () => {
  tmdbAnswers({});
  assert.equal((await worker.fetch(new Request('https://w/home', { headers: tv }), env)).status, 502);
});

const card = async (path) => worker.fetch(new Request('https://w/card/' + path, { headers: tv }), env);

test('film page: display-ready strings, the verdict first, then TMDB and the MDBList scores', async () => {
  tmdbAnswers({
    'movie/7': {
      title: 'Dune: Part Two', original_title: 'Dune: Part Two', release_date: '2024-02-27', runtime: 166,
      genres: [{ name: 'Science Fiction' }, { name: 'Adventure' }], overview: 'Paul Atreides…', backdrop_path: '/b.jpg',
      vote_average: 8.15, poster_path: '/p.jpg', production_companies: [{ name: 'Legendary' }], imdb_id: 'tt15239678',
      credits: {
        cast: ['Timothée Chalamet', 'Zendaya', 'Rebecca Ferguson', 'Javier Bardem', 'Josh Brolin', 'Austin Butler',
          'Florence Pugh'].map((name) => ({ name, character: 'x' })),
        crew: [{ job: 'Producer', name: 'Mary Parent' }, { job: 'Director', name: 'Denis Villeneuve' }],
      },
      recommendations: { results: [
        { id: 438631, media_type: 'movie', title: 'Dune', release_date: '2021-09-15', poster_path: '/d.jpg', vote_count: 12000, vote_average: 7.8 },
        { id: 1, media_type: 'movie', title: 'No poster', release_date: '2020-01-01', poster_path: null, vote_count: 900 },
        { id: 2, media_type: 'movie', title: 'Few votes', release_date: '2020-01-01', poster_path: '/f.jpg', vote_count: 12 },
        { id: 3, media_type: 'movie', title: 'Not out', release_date: '2999-01-01', poster_path: '/n.jpg', vote_count: 900 },
      ] },
    },
    '/tmdb/movie/7': {
      ratings: [
        { source: 'imdb', value: 8.5 }, { source: 'tomatoes', value: 92 }, { source: 'metacritic', value: 79 },
        { source: 'letterboxd', value: 4.4, score: 88 }, { source: 'popcorn', value: 95 }, { source: 'trakt', value: null },
      ],
    },
  });
  const res = await card('movie/7');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=86400');
  assert.deepEqual(await res.json(), {
    name: 'Dune: Part Two',
    original: '', // same as the name
    line: '2024 · 2h 46m · Science Fiction, Adventure',
    overview: 'Paul Atreides…',
    // verdict = (92×4 + 79×3 + 85×3 + 88×0.5) / 10.5 = 86 → Excellent
    scores: [['Excellent', '86', 86], ['TMDB', '8.2', 82], ['IMDb', '8.5', 85], ['RT', '92%', 92], ['MC', '79', 79],
      ['LB', '4.4', 88]],
    seasons: [],
    imdb: 'tt15239678', // the stick asks /streams with it as soon as the page opens
    episodes: [],
    people: 'Director Denis Villeneuve · Cast Timothée Chalamet, Zendaya, Rebecca Ferguson, Javier Bardem, Josh Brolin, Austin Butler',
    cast: [], // the photos row: only people with a photo (these have none)
    collection: '',
    parts: [],
    next: [],
    trailer: '',
    runtime: 166, // minutes: the app's "ends at 23:41"
    // More like this: TMDB's recommendations from the same call; no poster, under 50 votes, not out: left out
    similar: [[438631, 'movie', 'Dune', '2021', '/d.jpg', 78, '']],
    where: '', // no ?country=
    family: false, cert: '',
  });
});

test('film page: where to watch it in ?country=, subscription and free services in JustWatch\'s order, each once', async () => {
  const s = (provider_name, display_priority) => ({ provider_name, display_priority });
  tmdbAnswers({ 'tv/9': { name: 'SVU', 'watch/providers': { results: {
    BG: { flatrate: [s('SkyShowtime', 9), s('Netflix', 1), s('Amazon Prime Video', 3), s('Apple TV Amazon Channel', 6), s('Apple TV Plus', 7), { display_priority: 8 }],
      free: [s('Netflix', 1)], ads: [s('Disney Plus', 5), s('Netflix Standard with Ads', 2), s('Hulu')],
      rent: [s('Google Play Movies', 4)] },
    GB: { flatrate: [s('YouTube Premium', 1)] },
    US: { flatrate: [s('Peacock Premium', 1), s('Peacock Premium Plus', 2), s('Paramount Plus', 3),
      s('Paramount Plus Essential', 4), s('Paramount+ Amazon Channel', 5), s('Paramount Plus Apple TV Channel ', 6)] } } } } });
  assert.equal((await (await card('tv/9?country=BG')).json()).where, 'On Netflix · Prime Video · Disney+ · Apple TV',
    'ad tiers and channels are their service; 4 at most; no rent or buy');
  assert.ok(asked[0].includes('recommendations,content_ratings,watch/providers'), 'the same TMDB call');
  assert.equal((await (await card('tv/9?country=US')).json()).where, 'On Peacock · Paramount+', 'its plans and stores: once');
  assert.equal((await (await card('tv/9?country=GB')).json()).where, 'On YouTube Premium', 'a service named Premium keeps it');
  assert.equal((await (await card('tv/9?country=FR')).json()).where, '', 'nothing in that country');
  asked.length = 0;
  assert.equal((await (await card('tv/9?country=bg%27')).json()).where, '', 'not a country code');
  assert.ok(!asked[0].includes('watch/providers'), 'without a country not asked');
});

test('film page: the cast row (12 with photos) and the other films of its collection as Home cards, oldest first', async () => {
  const people = Array.from({ length: 15 }, (_, i) => ({ id: 100 + i, name: `Actor ${i}`, character: `Role ${i}`, profile_path: i === 1 ? null : `/a${i}.jpg` }));
  tmdbAnswers({
    'movie/7': { title: 'Dune: Part Two', credits: { cast: people, crew: [] }, belongs_to_collection: { id: 726871, name: 'Dune Collection' } },
    'collection/726871': {
      name: 'Dune Collection',
      parts: [
        { id: 7, title: 'Dune: Part Two', release_date: '2024-02-27', poster_path: '/2.jpg', vote_average: 8.15, backdrop_path: '/b2.jpg' },
        { id: 3, title: 'Dune: Part Three', release_date: '', poster_path: null, vote_average: 0 }, // not out: no poster
        { id: 6, title: 'Dune', release_date: '2021-09-15', poster_path: '/1.jpg', vote_average: 7.8, backdrop_path: '/b1.jpg' },
      ],
    },
  });
  const film = await (await card('movie/7')).json();
  assert.equal(film.cast.length, 12);
  // TMDB's person id last: OK on a photo opens their page (/person)
  assert.deepEqual(film.cast.slice(0, 2), [['Actor 0', 'Role 0', '/a0.jpg', 100], ['Actor 2', 'Role 2', '/a2.jpg', 102]]);
  assert.equal(film.people, '', 'the photos row names the cast: the text line does not repeat it');
  assert.equal(film.collection, 'Dune Collection');
  // not this film (7): its page doesn't offer itself
  assert.deepEqual(film.parts, [[6, 'movie', 'Dune', '2021', '/1.jpg', 78, '/b1.jpg']]);
  assert.deepEqual(film.next, [], 'Dune is before it, Part Three has no date');
});

test('film page: next, the parts out after it and by today by full date (one year holds two), not one due later', async () => {
  const soon = new Date(Date.now() + 86400e3).toISOString().slice(0, 10); // later this year (or early the next)
  const p = (id, title, release_date) => ({ id, title, release_date, poster_path: `/${id}.jpg` });
  tmdbAnswers({
    'movie/604': { title: 'The Matrix Reloaded', release_date: '2003-05-15', belongs_to_collection: { id: 2344 } },
    'collection/2344': { name: 'The Matrix Collection', parts: [p(624860, 'The Matrix Resurrections', '2021-12-16'),
      p(605, 'The Matrix Revolutions', '2003-11-05'), p(603, 'The Matrix', '1999-03-31'), p(1, 'The Matrix 5', soon)] },
  });
  const film = await (await card('movie/604')).json();
  assert.deepEqual(film.next, [605, 624860], 'Revolutions first (the same year), the one due tomorrow not yet');
  assert.deepEqual(film.parts.map((c) => c[0]), [603, 605, 624860, 1], 'parts still lists them all');
});

test('film page: its trailer, the newest official YouTube Trailer, else any Trailer, else a Teaser; none: ""', async () => {
  const v = (key, type, official, date, site = 'YouTube') => ({ key, site, type, official, published_at: date });
  const trailerOf = async (videos) => {
    tmdbAnswers({ 'movie/7': { title: 'Dune', videos: { results: videos } } });
    return (await (await card('movie/7')).json()).trailer;
  };
  assert.equal(await trailerOf([v('t1', 'Trailer', true, '2023-05-03'), v('t2', 'Trailer', true, '2023-12-21'),
    v('fan', 'Trailer', false, '2024-01-01'), v('tease', 'Teaser', true, '2024-02-01'), v('vimeo', 'Trailer', true, '2024-03-01', 'Vimeo'),
    v('clip', 'Clip', true, '2024-03-01')]), 't2');
  assert.equal(await trailerOf([v('fan', 'Trailer', false, '2024-01-01'), v('tease', 'Teaser', true, '2024-02-01')]), 'fan');
  assert.equal(await trailerOf([v('tease', 'Teaser', true, '2024-02-01'), v('clip', 'Featurette', true, '2024-03-01')]), 'tease');
  assert.equal(await trailerOf([]), '');
  assert.ok(asked[0].includes('append_to_response=credits,external_ids,videos,recommendations'), 'the same TMDB call');
});

test('a collection with nothing but this film: no collection row', async () => {
  tmdbAnswers({
    'movie/7': { title: 'Dune', belongs_to_collection: { id: 1, name: 'Dune Collection' } },
    'collection/1': { name: 'Dune Collection', parts: [{ id: 7, title: 'Dune', poster_path: '/1.jpg' }] },
  });
  const film = await (await card('movie/7')).json();
  assert.equal(film.collection, '');
  assert.deepEqual(film.parts, []);
});

test('film page without its collection (TMDB failed) still opens', async () => {
  tmdbAnswers({ 'movie/7': { title: 'Dune', belongs_to_collection: { id: 1, name: 'Dune Collection' } } });
  const film = await (await card('movie/7')).json();
  assert.equal(film.collection, '');
  assert.deepEqual(film.parts, []);
});

test('series: original name, seasons with their TMDB scores (no specials, no unrated), creators, MDBList asked as "show"', async () => {
  tmdbAnswers({
    'tv/9': {
      name: 'Squid Game', original_name: '오징어 게임', first_air_date: '2021-09-17', number_of_seasons: 2, genres: [],
      vote_average: 7.9, created_by: [{ name: 'Hwang Dong-hyuk' }], credits: { cast: [] },
      seasons: [{ season_number: 0, vote_average: 7, episode_count: 3 }, { season_number: 1, vote_average: 8.4, episode_count: 9 },
        { season_number: 2, vote_average: 0, episode_count: 7 }],
      external_ids: { imdb_id: 'tt10919420' },
    },
    '/tmdb/show/9': { ratings: [{ source: 'imdb', value: 8 }] },
  });
  const film = await (await card('tv/9')).json();
  assert.equal(film.original, '오징어 게임');
  assert.equal(film.line, '2021 · 2 seasons');
  assert.deepEqual(film.scores, [['TMDB', '7.9', 79], ['IMDb', '8.0', 80]]); // under 3 sources: no verdict
  assert.deepEqual(film.seasons, [['S1', '8.4', 84]]);
  assert.equal(film.people, 'Created by Hwang Dong-hyuk');
  assert.equal(film.imdb, 'tt10919420'); // TV details carry it only in external_ids
  assert.deepEqual(film.episodes, [[1, 9], [2, 7]]); // [season, episodes], no specials
  assert.equal(film.runtime, 0); // a film's only
  assert.match(asked.find((u) => u.includes('/3/tv/9')), /append_to_response=credits,external_ids/);
});

test('film page without MDBList still opens; fields TMDB leaves out are empty strings, never null', async () => {
  tmdbAnswers({ 'movie/5': { title: 'Film' } }); // MDBList answers 500
  const res = await card('movie/5');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(),
    { name: 'Film', original: '', line: '', overview: '', scores: [], seasons: [], imdb: '', episodes: [], people: '',
      cast: [], collection: '', parts: [], next: [], trailer: '', runtime: 0, where: '', family: false, cert: '', similar: [] });
});

test('film page answers TMDB\'s 404 as 404 and other TMDB failures as 502', async () => {
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  assert.equal((await card('movie/1')).status, 404);
  tmdbAnswers({});
  assert.equal((await card('tv/1')).status, 502);
});

test('season: its episodes\' numbers, names, runtimes, overviews, stills and air dates', async () => {
  tmdbAnswers({ 'tv/1396/season/2': { episodes: [
    { episode_number: 8, name: 'Better Call Saul', runtime: 47, overview: 'Badger is arrested.', still_path: '/s8.jpg',
      air_date: '2009-04-26', vote_average: 8.64 },
    { episode_number: 9, name: 'Episode 9', runtime: null, overview: '', still_path: null, air_date: '2026-11-10' },
    { episode_number: 10, name: 'Episode 10', runtime: null, overview: '', still_path: null, air_date: null }] } });
  const res = await worker.fetch(new Request('https://w/season/1396/2', { headers: tv }), env);
  assert.deepEqual((await res.json()).episodes, [[8, 'Better Call Saul', 47, 'Badger is arrested.', '/s8.jpg', '2009-04-26', 86],
    [9, 'Episode 9', 0, '', '', '2026-11-10', 0], [10, 'Episode 10', 0, '', '', '', 0]]);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=86400');
  assert.equal((await worker.fetch(new Request('https://w/season/1/1', { headers: tv }), env)).status, 502, 'TMDB down');
});

test('season in the audio language: its names and overviews where TMDB has the overview translated', async () => {
  const byLanguage = {
    en: [{ episode_number: 1, name: 'Pilot', overview: 'Walt is ill.' }, { episode_number: 2, name: 'Cat', overview: 'A body.' }],
    ru: [{ episode_number: 1, name: 'Пилот', overview: 'Уолт болен.' }, { episode_number: 2, name: 'Эпизод 2', overview: '' }],
  };
  const fake = async (url) => {
    asked.push(String(url));
    const language = new URL(url).searchParams.get('language');
    return new Response(JSON.stringify({ episodes: byLanguage[language === 'en-US' ? 'en' : language] }));
  };
  asked = [];
  globalThis.fetch = fake;
  const res = await worker.fetch(new Request('https://w/season/1396/1?lang=RU', { headers: tv }), env);
  assert.deepEqual((await res.json()).episodes.map((e) => [e[1], e[3]]),
    [['Пилот', 'Уолт болен.'], ['Cat', 'A body.']]);
  assert.equal(asked.length, 2);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=86400');
  globalThis.fetch = async (url) => (new URL(url).searchParams.get('language') === 'en-US' ? fake(url)
    : Promise.reject(new Error('reset')));
  const down = await worker.fetch(new Request('https://w/season/1396/1?lang=RU', { headers: tv }), env);
  assert.deepEqual((await down.json()).episodes.map((e) => e[1]), ['Pilot', 'Cat'], 'Russian call failed: English');
  assert.equal(down.headers.get('Cache-Control'), 'max-age=300', 'and kept 5 minutes only');
  globalThis.fetch = async (url) => (new URL(url).searchParams.get('language') === 'en-US' ? fake(url)
    : new Response('{"episodes": [', { status: 200 })); // cut off mid-body
  const broken = await worker.fetch(new Request('https://w/season/1396/1?lang=RU', { headers: tv }), env);
  assert.deepEqual((await broken.json()).episodes.map((e) => e[1]), ['Pilot', 'Cat'], 'a broken Russian body: English');
  globalThis.fetch = fake;
  for (const lang of ['EN', '', 'ru', 'R1']) {
    asked = [];
    await worker.fetch(new Request(`https://w/season/1396/1?lang=${lang}`, { headers: tv }), env);
    assert.equal(asked.length, 1, `?lang=${lang}: en-US only`);
  }
});

const person = async (id) => worker.fetch(new Request('https://w/person/' + id, { headers: tv }), env);
const credit = (id, type, name, date, votes, average, more = {}) => ({
  id, media_type: type, [type === 'tv' ? 'name' : 'title']: name, [type === 'tv' ? 'first_air_date' : 'release_date']: date,
  poster_path: `/p${id}.jpg`, vote_count: votes, vote_average: average, character: 'Someone', genre_ids: [18], ...more,
});

test('actor page: best rated (weighted by votes), then films and series newest first; not themselves, no talk shows', async () => {
  tmdbAnswers({
    'person/517': {
      name: 'Pierce Brosnan', birthday: '1953-05-16', deathday: null, place_of_birth: 'Drogheda, Ireland',
      biography: 'An Irish actor.', profile_path: '/pb.jpg',
      combined_credits: {
        cast: [
          credit(1, 'movie', 'GoldenEye', '1995-11-16', 4000, 7.0),
          credit(2, 'movie', 'Obscure Gem', '2010-01-01', 12, 9.5), // 9.5 from 12 votes: not above GoldenEye
          credit(3, 'movie', 'The Thomas Crown Affair', '1999-08-06', 1500, 6.8),
          credit(4, 'movie', 'Upcoming', '', 0, 0), // not out yet (no date, or later than today): nothing to watch
          credit(8, 'movie', 'Sequel', '2999-01-01', 0, 0),
          credit(1, 'movie', 'GoldenEye', '1995-11-16', 4000, 7.0, { character: 'Another role' }), // once
          credit(5, 'movie', 'No poster', '2001-01-01', 50, 6.0, { poster_path: null }),
          credit(6, 'movie', 'A documentary', '2015-01-01', 100, 7.5, { character: 'Himself' }),
          credit(7, 'movie', 'Bond at 60', '2022-01-01', 30, 7.0, { character: 'James Bond (archive footage)' }),
          credit(20, 'tv', 'MobLand', '2025-03-30', 900, 8.1),
          credit(21, 'tv', 'Remington Steele', '1982-10-01', 300, 7.3),
          credit(22, 'tv', 'The Late Show', '2015-09-08', 800, 6.5, { genre_ids: [10767] }), // a talk show
          credit(23, 'tv', 'The Simpsons', '1989-12-17', 10000, 8.0, { episode_count: 1 }), // a guest voice: not his
          credit(24, 'tv', 'Bag of Bones', '2011-12-11', 0, 0, { episode_count: 2 }), // a two-part mini-series: his
        ],
      },
    },
  });
  const res = await person(517);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=86400');
  const p = await res.json();
  assert.equal(new URL(asked[0]).searchParams.get('append_to_response'), 'combined_credits'); // one TMDB call
  assert.match(p.line, /^Born 1953 \(\d+\) · Drogheda, Ireland$/);
  assert.equal(p.about, 'An Irish actor.');
  const ids = Object.fromEntries(p.rows.map(([title, cards]) => [title, cards.map((c) => c[0])]));
  assert.deepEqual(ids, {
    Coming: [8], // dated after today (an undated one waits for its date)
    'Best rated': [20, 1, 21, 3, 2],
    Films: [2, 3, 1],
    Series: [20, 24, 21],
  });
  assert.deepEqual(p.rows[3][1][0], [20, 'tv', 'MobLand', '2025', '/p20.jpg', 81, '']); // Home cards
});

test('a director\'s page: the films directed (not produced), then roles, each once; "Director" first in the line; Coming', async () => {
  const directed = (id, name, date, more = {}) => ({ ...credit(id, 'movie', name, date, 3000, 7.9, more), job: 'Director', character: undefined });
  tmdbAnswers({
    'person/137427': {
      name: 'Denis Villeneuve', known_for_department: 'Directing', birthday: '1967-10-03', place_of_birth: 'Quebec, Canada',
      biography: 'A Canadian filmmaker.',
      combined_credits: {
        cast: [credit(9, 'movie', 'A role', '2019-01-01', 50, 6.0), credit(2, 'movie', 'Prisoners', '2013-09-19', 3000, 7.9),
          credit(10, 'movie', 'A documentary', '2020-01-01', 50, 7.0, { character: 'Himself' })],
        crew: [directed(1, 'Arrival', '2016-11-10'), directed(2, 'Prisoners', '2013-09-19'),
          directed(3, 'Dune: Part Three', '2999-12-18'), { ...directed(4, 'A production', '2020-01-01'), job: 'Producer' },
          { ...directed(1, 'Arrival', '2016-11-10'), job: 'Screenplay' }],
      },
    },
  });
  const p = await (await person(137427)).json();
  assert.match(p.line, /^Director · Born 1967 \(\d+\) · Quebec, Canada$/);
  assert.deepEqual(Object.fromEntries(p.rows.map(([t, cards]) => [t, cards.map((c) => c[2])])),
    { Coming: ['Dune: Part Three'], 'Best rated': ['Arrival', 'Prisoners', 'A role'], Films: ['A role', 'Arrival', 'Prisoners'] });
});

test('film page: no TMDB score under 50 votes', async () => {
  tmdbAnswers({ 'movie/9': { title: 'Few votes', vote_average: 9.1, vote_count: 3 } });
  assert.deepEqual((await (await card('movie/9')).json()).scores, []);
  tmdbAnswers({ 'movie/9': { title: 'Enough', vote_average: 7.2, vote_count: 50 } });
  assert.deepEqual((await (await card('movie/9')).json()).scores, [['TMDB', '7.2', 72]]);
});

test('film page: the director first in the photos row, as "Director"', async () => {
  tmdbAnswers({
    'movie/7': { title: 'Dune: Part Two', credits: {
      cast: [{ id: 100, name: 'Timothée Chalamet', character: 'Paul', profile_path: '/t.jpg' }],
      crew: [{ id: 137427, name: 'Denis Villeneuve', job: 'Director', profile_path: '/d.jpg' },
        { id: 5, name: 'A producer', job: 'Producer', profile_path: '/p.jpg' }] } },
    'movie/8': { title: 'Gran Torino', credits: {
      cast: [{ id: 190, name: 'Clint Eastwood', character: 'Walt', profile_path: '/c.jpg' }],
      crew: [{ id: 190, name: 'Clint Eastwood', job: 'Director', profile_path: '/c.jpg' }] } },
  });
  const film = await (await card('movie/7')).json();
  assert.deepEqual(film.cast, [['Denis Villeneuve', 'Director', '/d.jpg', 137427], ['Timothée Chalamet', 'Paul', '/t.jpg', 100]]);
  assert.deepEqual((await (await card('movie/8')).json()).cast, [['Clint Eastwood', 'Director', '/c.jpg', 190]], 'once');
});

test('actor page: died; no series, no row; TMDB\'s 404 → 404', async () => {
  tmdbAnswers({
    'person/1': {
      name: 'Gone', birthday: '1930-08-25', deathday: '2020-10-31', place_of_birth: '', biography: '', profile_path: null,
      combined_credits: { cast: [credit(1, 'movie', 'Film', '1962-10-05', 3000, 7.0)] },
    },
  });
  const p = await (await person(1)).json();
  assert.equal(p.line, '1930–2020');
  assert.deepEqual(p.rows.map(([title]) => title), ['Best rated', 'Films']);
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  assert.equal((await person(2)).status, 404);
});

// Sources: Torrentio's list filtered by audio language, biggest first; TorBox's cache checked for the first 6 only
// (5 rows fit on the stick's screen, measured), then the rest in a second call.
const streamsEnv = { ...env, TORBOX_API_KEY: 'tb-test-key' };
const hash = (i) => i.toString(16).padStart(40, '0');
const tio = (i, gb, langs = '🇷🇺 / 🇺🇦') => ({
  name: 'Torrentio\n4k DV | HDR',
  title: `Film.${i}.2024.2160p\n👤 ${100 - i} 💾 ${gb} GB ⚙️ Rutracker${langs ? '\n' + langs : ''}`,
  infoHash: hash(i), fileIdx: 0, behaviorHints: { filename: `Film.${i}.mkv` },
});
const streams = async (path, e = streamsEnv) => worker.fetch(new Request('https://w/streams/' + path, { headers: tv }), e);
// 15 releases, sizes in no order; 0-11 have Russian + Ukrainian audio, 12-13 English only (no flags), 14 Korean
const sizes = [3, 40.5, 7, 12, 60, 1.2, 25, 9, 33, 2, 18, 5, 70, 15, 8];
const fifteen = { '/stream/movie/tt1.json': { streams: sizes.map((gb, i) => tio(i, gb, i < 12 ? undefined : i < 14 ? '' : '🇰🇷')) } };
const bySize = (ids) => [...ids].sort((a, b) => sizes[b] - sizes[a]);
const ruUa = bySize([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

test('sources: RU/UA asked → only those, biggest first; the first 6 with TorBox\'s cached mark, checked for those 6 only', async () => {
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(4) }, { hash: hash(8) }] } });
  const res = await streams('movie/tt1?lang=RU,UA');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=600'); // a download Play started: the app asks past it
  const body = await res.json();
  assert.deepEqual(body.streams.map((r) => r[0]), ruUa.slice(0, 6).map(hash));
  assert.equal(body.next, 6); // the rest: from=6
  assert.equal(body.total, 12);
  assert.equal(body.best, undefined, 'a cached one among the first 6: no best, no second check');
  assert.equal(asked.filter((u) => u.includes('checkcached')).length, 1);
  // every language in the film's list, most releases first: the picker; no flags = English
  assert.deepEqual(body.languages, [['RU', 12], ['UA', 12], ['EN', 2], ['KR', 1]]);
  // [hash, fileIdx, title, badges, size, seeders, tracker, languages, cached: 1 yes / 0 no / -1 unknown, audio: null
  // = not read yet]
  assert.deepEqual(body.streams[0], [hash(4), 0, 'Film.4.mkv', ['4K', 'DV', 'HDR'], '60 GB', 96, 'Rutracker', ['RU', 'UA'], 1,
    null, null]);
  assert.deepEqual(body.streams.map((r) => r[8]), [1, 0, 1, 0, 0, 0]); // 60 GB (#4), 40.5, 33 (#8), … by size
  const check = new URL(asked.find((u) => u.includes('checkcached')));
  assert.deepEqual(check.searchParams.get('hash').split(','), ruUa.map(hash)); // all of them, in one call (best)
  const i = asked.findIndex((u) => u.includes('checkcached'));
  assert.equal(headers[i].get('Authorization'), 'Bearer tb-test-key');
  assert.ok(!asked[i].includes('tb-test-key')); // the key never goes into a URL
});

test('the rest: from=6 brings the others and says there is no more', async () => {
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const body = await (await streams('movie/tt1?lang=RU,UA&from=6')).json();
  assert.deepEqual(body.streams.map((r) => r[0]), ruUa.slice(6).map(hash));
  assert.equal(body.next, 0);
});

test('sources: none of the first 6 cached → best: the biggest cached one of the rest that plays, one more check', async () => {
  // the rest by size: 7 (9 GB), 2 (7), 11, 0, 9, 5; TorBox has 2 and 0
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(0) }, { hash: hash(2) }] } });
  const body = await (await streams('movie/tt1?lang=RU,UA')).json();
  assert.deepEqual(body.streams.map((r) => r[8]), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(body.best, [hash(2), 0, 'Film.2.mkv', ['4K', 'DV', 'HDR'], '7 GB', 98, 'Rutracker', ['RU', 'UA'], 1, null, null]);
  const checks = asked.filter((u) => u.includes('checkcached')).map((u) => new URL(u).searchParams.get('hash').split(','));
  assert.deepEqual(checks, [ruUa.map(hash)], 'one TorBox call');
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(0) }] } });
  assert.equal((await (await streams('movie/tt1?lang=RU,UA&from=6')).json()).best, undefined, 'the first page\'s only');
});

// Kids' Play reads the first page only: &heard=<lang> brings the best of the rest whether or not a row there plays.
test('sources &heard: best = the one last played, else the biggest heard in that language, else unknown tracks, else the biggest', async () => {
  const e = { ...streamsEnv, DB: d1() };
  // the rest by size: 7 (9 GB), 2 (7), 11 (5), 0 (3), 9, 5; TorBox has 4 (first page), 2, 11 and 0
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, 1)').run(hash(0), '[["UA","DD",6,0,""],["RU","DD",6,0,""]]');
  const cached = { success: true, data: [4, 2, 11, 0].map((i) => ({ hash: hash(i) })) };
  const best = async (q) => {
    tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': cached });
    return (await (await streams(`movie/tt1?lang=RU${q}`, e)).json()).best?.[0];
  };
  assert.equal(await best(''), undefined, 'not Kids: a cached one among the first 6, no best');
  assert.equal(await best('&heard=RU'), hash(0), 'heard in RU, smaller than 2 and 11 (tracks not known)');
  assert.equal(await best('&heard=BG'), hash(2), 'none heard in BG: the biggest whose tracks aren\'t known');
  assert.equal(await best('&heard=RU&prefer=' + hash(11)), hash(11), 'the one last played');
  assert.equal(await best(`&heard=RU&prefer=${hash(11)}&not=${hash(11)}/0,x/1`), hash(0), 'the one last played, refused');
  assert.equal(await best(`&heard=RU&not=${hash(0)}/0&not=${hash(2)}/0`), hash(11), 'refused ones (repeated): skipped');
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, 1), (?, ?, 1)').run(hash(2), '[["RU","DD",6,0,""]]', hash(11),
    '[["RU","DD",6,0,""]]');
  assert.equal(await best('&heard=BG'), hash(2), 'all known, none in BG: the biggest');
  assert.equal(await best('&heard=RU&from=6'), undefined, 'the first page\'s only');
});

test('sources: from=6 reuses from=0\'s TorBox answer kept at the edge; rows it didn\'t check are checked', async () => {
  const stored = new Map();
  globalThis.caches = { default: {
    match: async (req) => stored.get(req.url)?.clone(),
    put: async (req, res) => { stored.set(req.url, res); },
  } };
  try {
    tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(2) }] } });
    await streams('movie/tt1?lang=RU,UA');
    const rest = await (await streams('movie/tt1?lang=RU,UA&from=6')).json();
    assert.equal(asked.filter((u) => u.includes('checkcached')).length, 1, 'one TorBox call for both pages');
    assert.deepEqual(rest.streams.map((r) => r[8]), ruUa.slice(6).map((i) => Number(i === 2)));
    assert.equal(rest.streams.length, 6);
    tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
    await streams('movie/tt1?lang=RU,UA,KR&from=6'); // another list: its own check
    assert.equal(asked.filter((u) => u.includes('checkcached')).length, 1);
  } finally {
    delete globalThis.caches;
  }
});

test('sources: nothing in the languages asked → kept (nothing for TorBox to check), not no-store', async () => {
  tmdbAnswers(fifteen); // checkcached down: not asked anyway
  const res = await streams('movie/tt1?lang=BG');
  assert.equal(res.headers.get('Cache-Control'), 'max-age=600');
  assert.equal((await res.json()).total, 0);
});

test('sources: total counts every match, not the first 100 listed', async () => {
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: Array.from({ length: 120 }, (_, i) => tio(i + 1, 1 + i)) },
    '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const body = await (await streams('movie/tt1?lang=RU,UA')).json();
  assert.equal(body.total, 120);
  assert.equal((await (await streams('movie/tt1?lang=RU,UA&from=6')).json()).streams.length, 94);
});

test('languages: no lang = all of them; a language added to RU/UA brings its releases in', async () => {
  tmdbAnswers(fifteen);
  assert.equal((await (await streams('movie/tt1', env)).json()).total, 15);
  tmdbAnswers(fifteen);
  const body = await (await streams('movie/tt1?lang=RU,UA,KR', env)).json();
  assert.equal(body.total, 13);
  assert.ok(body.streams.some((r) => r[0] === hash(14)) || body.next); // 8 GB: in the first 6 or the rest
});

test('series: Torrentio is asked for the one episode; no file name → the first title line; no flags → English', async () => {
  const s = { name: 'Torrentio\n1080p', title: 'Show S01 1080p\nShow.S01E02.mkv\n👤 5 💾 900 MB ⚙️ 1337x', infoHash: hash(1), fileIdx: 2 };
  tmdbAnswers({ '/stream/series/tt2:1:2.json': { streams: [s] }, '/v1/api/torrents/checkcached': { success: true, data: null } });
  const body = await (await streams('series/tt2/1/2')).json();
  assert.deepEqual(body.streams, [[hash(1), 2, 'Show S01 1080p', ['1080p'], '900 MB', 5, '1337x', ['EN'], 0, null, null]]);
});

test('sources without a TorBox key, or with TorBox down, still come: cached unknown (-1)', async () => {
  tmdbAnswers(fifteen); // checkcached answers 500
  const down = await streams('movie/tt1');
  assert.equal(down.headers.get('Cache-Control'), 'no-store', 'not kept: the next ask checks TorBox again');
  assert.deepEqual((await down.json()).streams.map((r) => r[8]), Array(6).fill(-1));
  tmdbAnswers(fifteen);
  const body = await (await streams('movie/tt1', env)).json();
  assert.deepEqual(body.streams.map((r) => r[8]), Array(6).fill(-1));
  assert.ok(!asked.some((u) => u.includes('torbox')));
});

test('sources: each torrent once; Torrentio down → 502', async () => {
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: [tio(1, 1), tio(1, 1), tio(2, 2)] } });
  assert.equal((await (await streams('movie/tt1', env)).json()).total, 2);
  tmdbAnswers({});
  assert.equal((await streams('movie/tt1')).status, 502);
});

// Torrentio answers the worker 429 (Cloudflare's IPs are shared and rate-limited); the stick's home IP gets it, so
// the app asks Torrentio itself and posts its answer here: the same filtering, sorting and TorBox check.
test('sources: Torrentio\'s answer posted by the stick is used as Torrentio\'s own, Torrentio not asked', async () => {
  tmdbAnswers({ '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(4) }] } });
  const post = (path, body, headers = { 'X-Play-Token': 'stick-token' }) => worker.fetch(
    new Request('https://w/streams/' + path, { method: 'POST', body, headers }), { ...streamsEnv, PLAY_TOKEN: 'stick-token' });
  const body = await (await post('movie/tt1?lang=RU,UA', JSON.stringify(fifteen['/stream/movie/tt1.json']))).json();
  assert.deepEqual(body.streams.map((r) => r[0]), ruUa.slice(0, 6).map(hash));
  assert.deepEqual(body.streams.map((r) => r[8]), [1, 0, 0, 0, 0, 0]);
  assert.ok(!asked.some((u) => u.includes('torrentio')));
  assert.equal((await post('movie/tt1', 'not json')).status, 400);
  assert.equal((await post('movie/tt1', 'x'.repeat(4e6 + 1))).status, 413);
  // only the stick: a posted list spends the TorBox key's checks on any hashes
  assert.equal((await post('movie/tt1', '{"streams":[]}', {})).status, 403);
});

// Badges from Torrentio's quality line, the torrent name and the file name. Real names from Dune: Part Two's list.
test('badges: resolution, Dolby Vision, HDR, REMUX, codec, audio; in that order, each once', async () => {
  const row = (name, title, filename) => ({ name, title: `${title}\n👤 1 💾 1 GB ⚙️ x`, infoHash: hash(1),
    behaviorHints: { filename } });
  const cases = [
    [row('Torrentio\n4k DV | HDR', 'Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX[TGx]',
      'Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-FLUX.mkv'), ['4K', 'DV', 'HDR', 'HEVC', 'Atmos', 'DD+']],
    [row('Torrentio\n4k DV', 'Dune.Part.Two.2024.UHD.BluRay.2160p.TrueHD.Atmos.7.1.DV.HEVC.REMUX-FraMeSToR',
      undefined), ['4K', 'DV', 'REMUX', 'HEVC', 'Atmos', 'TrueHD']],
    [row('Torrentio\n4k DV | HDR10+', 'Dune.Part.Two.2024.MULTI.2160p.4KLight.DV.HDR10Plus.WEBRip.DDP.5.1.x265-ESPER',
      undefined), ['4K', 'DV', 'HDR10+', 'HEVC', 'DD+']],
    [row('Torrentio\n1080p', 'Dune Part Two 2024 1080p BluRay DTS-HD MA 7.1 x264', undefined), ['1080p', 'DTS']],
    [row('Torrentio\n720p', 'Dune.Part.Two.2024.720p.WEBRip.AC3.x264', undefined), ['720p', 'DD']],
    [row('Torrentio\nDVDRip', 'Dune.Part.Two.2024.DVDRip.AV1.EAC3', undefined), ['AV1', 'DD+']], // DVDRip isn't DV
  ];
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: cases.map(([st], i) => ({ ...st, infoHash: hash(i) })) } });
  const body = await (await streams('movie/tt1', env)).json();
  assert.deepEqual(body.streams.map((r) => r[3]), cases.map(([, badges]) => badges)); // equal sizes: Torrentio's order
});

// Whole Blu-ray discs (BDMV folders of .m2ts) don't play in DDD (UnrecognizedInputFormat): last, badged "Disc".
// Real names from The Dark Knight's, Interstellar's and Oppenheimer's lists.
test('discs: last whatever their size, "Disc" first among their badges; remuxes and encodes aren\'t discs', async () => {
  const row = (title, size, filename) => ({ name: 'Torrentio\n4k', title: `${title}\n👤 1 💾 ${size} ⚙️ x`,
    infoHash: hash(size.length), behaviorHints: { filename } });
  const names = [
    ['Темный рыцарь / The Dark Knight [2008 UHD Blu-ray disc 2160p] [IMAX Edition] [EUR] Dub + Sub Rus Eng', '67.89 GB'],
    ['Interstellar.2014.2160p.BluRay.HEVC.DTS-HD.MA.5.1-TASTED', '84.1 GB'],
    ['Interstellar.2014.2160p.4K.UHD.Full.Blu-Ray.HEVC.DTS-HD-MassModz', '84.2 GB'],
    ['OPPENHEIMER.2023.4K.UHD.COMPLETE.BLURAY-MassModz', '92.02 GB'],
    ['Oppenheimer (CZ/EN)(2023)[2160p][HDR10+/DoVi][IMAX][REMUX][HEVC]', '107.8 GB'],
    ['Interstellar.2014.1080p.BluRay.REMUX-DDB', '33.26 GB'],
    ['Interstellar (2014) IMAX Complete (2160p BluRay x265 HEVC 10bit SDR AAC 5.1 Joy) [UTR]', '11.3 GB'],
    ['Interstellar (2014) IMAX (1080p BluRay x265 HEVC 10bit AAC 5.1 Q22 Joy) [UTR]', '5.5 GB'],
    ['Movie.2020.1080p.BluRay.HEVC.10bit.AAC-GRP', '3.1 GB'], // a small HEVC encode named like a disc
    ['Interstellar.2014.2160p.BluRay.HEVC.HDR.DTS-HD.MA.5.1.IVA', '89.29 GB', 'Interstellar.2014.2160p.IVA.mkv'], // one file
  ];
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: names.map(([t, s, f], i) => ({ ...row(t, s, f), infoHash: hash(i) })) } });
  const body = await (await streams('movie/tt1', env)).json();
  const all = [...body.streams, ...(await (await streams('movie/tt1?from=6', env)).json()).streams];
  assert.deepEqual(all.map((r) => r[4]),
    ['107.8 GB', '89.29 GB', '33.26 GB', '11.3 GB', '5.5 GB', '3.1 GB', '92.02 GB', '84.2 GB', '84.1 GB', '67.89 GB']);
  assert.deepEqual(all.map((r) => r[3][0] === 'Disc'), [...Array(6).fill(false), ...Array(4).fill(true)]);
});

// Cinema masters (DCP, ProRes) are one .mov the stick can't play: last whatever their size, badged "Cinema".
test('cinema masters: last, "Cinema"; a plain .mov isn\'t one', async () => {
  const row = (title, size, filename, i) => ({ name: 'Torrentio\n4k', title: `${title}\n👤 1 💾 ${size} ⚙️ x`,
    infoHash: hash(i), behaviorHints: { filename } });
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: [
    row('Зверополис 2  Zootopia 2 [2025, DCP, ProRes4444, 2K] Dub (MovieDalen)', '182.3 GB', 'Zootopia.2.2025.DCP.ProRes.2K-SOFCJ.mov', 0),
    row('Movie.2025.JPEG2000.DCI.4K', '300 GB', 'Movie.mxf', 1),
    row('Zootopia 2', '20.1 GB', 'Zootopia 2.mkv', 2),
    row('Movie.2025.1080p.WEB-DL', '5 GB', 'Movie.mov', 3),
    row('Movie.2025.2160p.DCI.4K.HEVC', '9 GB', 'Movie.2025.2160p.DCI.4K.HEVC.mkv', 4), // encodes of a master play
    row('Movie.2025.DCP-Rip.1080p', '4 GB', 'Movie.2025.DCP-Rip.1080p.mkv', 5),
    row('Movie.2025.DCP-Rip.1080p', '3 GB', undefined, 6), // no file name: the name decides
    row('Movie.2025.2160p.DCI.4K.HEVC', '2 GB', undefined, 7),
    row('Movie.2025.DCP.2K', '100 GB', undefined, 8),
    // real names (Coyote vs. Acme, Zootopia 2, The Odyssey): encodes from a DCP play; a ProRes one doesn't
    row('Coyote.vs.Acme.2026.2160p.DCP.SDR.DAUL.AUDIO.H264-AOC', '74.08 GB', undefined, 9),
    row('Coyote.vs.Acme.2026.1080p.DCP.Ukr Eng', '6.99 GB', undefined, 10),
    row('Zootopia.2.2025.1440p.DCP.WEBRIP.AC3.SDR.H264', '15.31 GB', undefined, 11),
    row('The Odyssey - Prologue (2025) IMAX DCPrip 4K ProRes 4444 PCM 5.1-hutaoing', '39.32 GB', undefined, 12),
    row('Road.Trip.2025.DCP.2K', '120 GB', undefined, 13), // "Trip" isn't a rip
    row('Short.2025.DCP.2K', '40 GB', undefined, 14), // a short film's master
  ] } });
  const body = await (await streams('movie/tt1', env)).json();
  const all = [...body.streams, ...(await (await streams('movie/tt1?from=6', env)).json()).streams];
  assert.deepEqual(all.map((r) => [r[4], r[3][0] === 'Cinema']),
    [['74.08 GB', false], ['20.1 GB', false], ['15.31 GB', false], ['9 GB', false], ['6.99 GB', false], ['5 GB', false],
      ['4 GB', false], ['3 GB', false], ['2 GB', false], ['300 GB', true], ['182.3 GB', true], ['120 GB', true], ['100 GB', true], ['40 GB', true], ['39.32 GB', true]]);
});

test('masters and discs: a rip or a WEB-DL from a DCP plays; "Trip" is a title; a bare DCP of unknown size is one', async () => {
  const row = (title, size, i, name = 'Torrentio\n4k') => ({ name, title: `${title}\n👤 1 💾 ${size} ⚙️ x`, infoHash: hash(100 + i) });
  const cases = [['Movie.2025.DCP-Rip.2K', '40 GB', undefined], ['Movie.2025.DCP.WEB-DL', '35 GB', undefined],
    ['Road.Trip.2014.2160p.BluRay.HEVC.DTS-HD.MA.5.1-GRP', '80 GB', 'Disc'],
    ['Movie.2014.2160p.BluRay.HEVC.BDRip', '20 GB', undefined], ['Movie.2025.DCP.2K', '?', 'Cinema'],
    ['The.Grip.2025.DCP.2K', '120 GB', 'Cinema'], ["Charlotte's.Web.1973.DCP.2K", '150 GB', 'Cinema'],
    ['Webster.2014.2160p.BluRay.HEVC.DTS-HD.MA-GRP', '60 GB', 'Disc'], ['Movie.2025.WEB-DLRip.DCP', '40 GB', undefined],
    ['Movie.2025.1080p.WEB.DCP', '40 GB', undefined], ['Movie.2019.2160p.UHD.BluRay.HEVC.UHDRip-GRP', '20 GB', undefined],
    ['Movie.DCP.WEBDLRip', '35 GB', undefined], ['Drip.2025.DCP.2K', '90 GB', 'Cinema'],
    ['Movie.2014.2160p.BluRayRip.HEVC', '20 GB', undefined], ['Movie.2014.1080p.BRip.AVC', '20 GB', undefined],
    ['Movie.2025.2160p.DCP.Ukr Eng', '45 GB', undefined],
    ['Movie.2025.DCP.2K', '120 GB', 'Cinema', 'Torrentio\n1440p'], ['Movie.2025.DCP.2K', '120 GB', 'Cinema', 'Torrentio\n1080p']];
  for (const [i, [title, size, badge, name]] of cases.entries()) {
    tmdbAnswers({ '/stream/movie/tt1.json': { streams: [row(title, size, i, name)] } });
    const [r] = (await (await streams('movie/tt1', env)).json()).streams;
    assert.equal(['Disc', 'Cinema'].includes(r[3][0]) ? r[3][0] : undefined, badge, title);
  }
});

// A disc's stream file (.m2ts, .mts, .vob, .iso: Media3 reads none) is a Disc whatever the name; a 3D release (a stereo
// layout named) is last, badged "3D". Real names from The Duchess's and The House of Magic's lists (2026-12).
test('disc files and 3D: an .m2ts or a .vob is a Disc, a .ts isn\'t; halfOU/HSBS are "3D", OU/SBS/side by side only beside a 3D, "3D" in a title alone isn\'t', async () => {
  const row = (title, filename, i) => ({ name: 'Torrentio\n1080p', title: `${title}\n👤 1 💾 ${30 - i} GB ⚙️ x`,
    infoHash: hash(200 + i), behaviorHints: { filename } });
  const cases = [
    ['Герцогиня / The Duchess [2008 BDRemux 1080p]', '00001.m2ts', 'Disc'],
    ['Movie.2010.AVCHD.1080i', 'STREAM/00000.MTS', 'Disc'],
    ['Movie.1999.DVD5', 'VTS_01_1.VOB', 'Disc'],
    ['Movie.2023.1080p.HDTV.ts', 'Movie.2023.1080p.HDTV.ts', undefined], // a plain MPEG-TS plays
    ['Movie.2023.Parts.1080p', 'Movie.2023.Parts.1080p.mkv', undefined], // "ts" inside a name
    ['Кот Гром и заколдованный дом в 3Д / The House of Magic 3D [2013, BDRip, 1080p] OverUnder / Вертикальная стереопара',
      'TheHouseOfMagic.Rip by SeRoGa00.mkv', '3D'],
    ['Кот Гром и заколдованный дом / The House of Magic (2013) BDRip 1080p от Ash61 | 3D-Video | halfOU | Лицензия',
      'TheHouseOfMagic(2013)3D-halfOU(Ash61)R5.mkv', '3D'],
    ['Avatar.2009.1080p.3D.HSBS.BluRay.x264', undefined, '3D'],
    ['Gravity.2013.3D.1080p.BluRay.Half-SBS.DTS.x264', undefined, '3D'],
    ['Кот Гром и заколдованный дом / The House of Magic (2013) BDRip 1080p от Leonardo and Scarabey | Лицензия',
      'The House of Magic.2013.1080p.BluRay.x264-LEONARDO_[scarabey.org].mkv', undefined],
    ['Step.Up.3D.2010.1080p.BluRay.x264-GRP', 'Step.Up.3D.2010.1080p.BluRay.x264-GRP.mkv', undefined], // the title's 3D
    ['Tout ou rien (2020) 1080p WEB-DL', 'Tout.ou.rien.2020.1080p.mkv', undefined], // French "or"
    // the ambiguous layouts: only with a 3D beside them
    ['TOUT OU RIEN (2020) 1080p WEB-DL', undefined, undefined],
    ['Side by Side (2012) 1080p WEB-DL', 'Side.by.Side.2012.1080p.WEB-DL.mkv', undefined], // a documentary
    ['Show.S01E01.1080p.SBS.WEB-DL', 'Show.S01E01.1080p.SBS.WEB-DL.mkv', undefined], // Korea's SBS
    ['Movie.2012.3D.SBS.1080p.BluRay.x264', undefined, '3D'],
    ['Фильм / Movie (2012) 3Д Over-Under 1080p', undefined, '3D'],
  ];
  for (const [i, [title, filename, badge]] of cases.entries()) {
    tmdbAnswers({ '/stream/movie/tt1.json': { streams: [row(title, filename, i)] } });
    const [r] = (await (await streams('movie/tt1', env)).json()).streams;
    assert.equal(['Disc', '3D'].includes(r[3][0]) ? r[3][0] : undefined, badge, title);
  }
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: cases.map(([title, filename], i) => row(title, filename, i)) } });
  const all = [...(await (await streams('movie/tt1', env)).json()).streams,
    ...(await (await streams('movie/tt1?from=6', env)).json()).streams];
  assert.deepEqual(all.map((r) => ['Disc', '3D'].includes(r[3][0])), [...Array(8).fill(false), ...Array(9).fill(true)],
    'the ones that play first, whatever their size');
});

// Bootlegs (a cinema camera, a telecine, a screener) play, but are never picked for anyone: badged "Bootleg" from either
// name, and not the worker's best. Kids mode's first pick was a TELECINE .avi.
test('bootlegs: either name says it, a short tag only in capitals, a file\'s .ts isn\'t one; never the best', async () => {
  const row = (title, filename, i, size = 30 - i) => ({ name: 'Torrentio\n1080p', title: `${title}\n👤 1 💾 ${size} GB ⚙️ x`,
    infoHash: hash(300 + i), behaviorHints: { filename } });
  const cases = [
    ['Film.2026.Pa.TELECINE', 'Film.2026.Pa.TELECINE.avi', true],
    ['Film 2026 TELESYNC', 'Film.2026.mkv', true], // the torrent's name says it, the file's doesn't
    ['Film.2026.1080p.TS', undefined, true], // no file name: the torrent's last tag kept
    ['Film.2026.CAM', undefined, true],
    ['Film.2026.HDTS.x264-GRP', undefined, true],
    ['Film 2026 CAMRip', 'Film.2026.CAMRip.avi', true],
    ['Film.2026.DVDScr', 'Film.2026.DVDScr.avi', true],
    ['Cam.2018.1080p.WEB-DL', 'Cam.2018.1080p.WEB-DL.mkv', false], // a title
    ['Film.2026.HDTV', 'Film.2026.TS', false], // an MPEG-TS file
    ['Film.2026.BluRay.DTS-HD', 'Film.2026.BluRay.DTS-HD.mkv', false],
    ['Scream.2022.1080p', 'Scream.2022.1080p.mkv', false],
  ];
  for (const [i, [title, filename, bootleg]] of cases.entries()) {
    tmdbAnswers({ '/stream/movie/tt1.json': { streams: [row(title, filename, i)] } });
    const [r] = (await (await streams('movie/tt1', env)).json()).streams;
    assert.equal(r[3].includes('Bootleg'), bootleg, title);
  }
  // past the first rows TorBox has a bootleg (bigger) and a plain one: the plain one is the best
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: [...Array(6)].map((_, i) => row(`Film.2026.1080p.${i}`, undefined, 20 + i, 50 - i))
    .concat([row('Film.2026.TELECINE', undefined, 30, 9), row('Film.2026.720p', undefined, 31, 5)]) },
  '/v1/api/torrents/checkcached': { success: true, data: [{ hash: hash(330) }, { hash: hash(331) }] } });
  const body = await (await streams('movie/tt1')).json();
  assert.equal(body.best?.[0], hash(331));
  assert.ok(!body.best[3].includes('Bootleg'));
});

// Play: a TorBox link for one file of a torrent, for DDD. Only with the stick's token: the route adds torrents to
// the TorBox account and hands out its download links.
const playEnv = { ...streamsEnv, PLAY_TOKEN: 'stick-token' };
const H = 'ab'.repeat(20);
function torbox(answers) {
  asked = [];
  headers = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    headers.push(new Headers(init?.headers));
    const u = new URL(url);
    const key = u.pathname.replace('/v1/api/torrents/', '') + (u.searchParams.get('id') ? '?id' : '');
    const body = answers[key];
    if (init?.body) asked.push(await new Response(init.body).text());
    return body ? new Response(JSON.stringify(body)) : new Response('down', { status: 500 });
  };
}
const pack = {
  id: 11, hash: H, download_present: true, download_finished: true, progress: 1,
  files: [
    { id: 0, name: 'Show S01/Show.S01E01.mkv', short_name: 'Show.S01E01.mkv', size: 2e9 },
    { id: 1, name: 'Show S01/Show.S01E02.mkv', short_name: 'Show.S01E02.mkv', size: 3e9 },
    { id: 2, name: 'Show S01/Extras.mkv', short_name: 'Extras.mkv', size: 1e9 },
    { id: 3, name: 'Show S01/sample.nfo', short_name: 'sample.nfo', size: 9e9 },
  ],
};
const play = (path, token = 'stick-token') =>
  worker.fetch(new Request('https://w/play/' + path, { headers: token ? { 'X-Play-Token': token } : {} }), playEnv);

test('play: without the stick\'s token nothing is asked of TorBox', async () => {
  torbox({});
  assert.equal((await play(`${H}?file=1`, null)).status, 403);
  assert.equal((await play(`${H}?file=1`, 'stick-tokeN')).status, 403);
  assert.equal((await worker.fetch(new Request(`https://w/play/${H}`, { headers: { 'X-Play-Token': '' } }), streamsEnv)).status, 403); // no secret set
  assert.deepEqual(asked, []);
});

test('play: adds the torrent, picks the file Torrentio meant by its name, answers TorBox\'s link (never cached)', async () => {
  torbox({
    createtorrent: { success: true, data: { torrent_id: 11, hash: H } },
    'mylist?id': { success: true, data: pack },
    requestdl: { success: true, data: 'https://store.torbox.app/dl/xyz' },
  });
  const res = await play(`${H}?file=0&name=Show.S01E02.mkv`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), { url: 'https://store.torbox.app/dl/xyz', time: 0, percent: 0 }); // no tl
  assert.ok(asked[1].includes(`magnet:?xt=urn:btih:${H}`), asked[1]); // the createtorrent form
  const dl = new URL(asked.find((u) => u.includes('requestdl')));
  assert.equal(dl.searchParams.get('torrent_id'), '11');
  assert.equal(dl.searchParams.get('file_id'), '1'); // by name, though Torrentio's index said 0
  assert.equal(dl.searchParams.get('token'), 'tb-test-key'); // requestdl takes the key as a parameter only
  for (const h of headers) assert.equal(h.get('Authorization'), 'Bearer tb-test-key');
});

test('play: a zamunda.life pack row takes the episode it names from the pack; none there: told so', async () => {
  torbox({
    createtorrent: { success: true, data: { torrent_id: 11, hash: H } },
    'mylist?id': { success: true, data: { ...pack, files: [...pack.files,
      { id: 4, name: 'Show S01/Show s01 ep03.avi', short_name: 'Show s01 ep03.avi', size: 1e9 },
      { id: 5, name: 'Show S01/[x] Show S1 - 04.mp4', short_name: '[x] Show S1 - 04.mp4', size: 1e9 },
      { id: 6, name: 'Show S01/Show.S01E05-E06.mkv', short_name: 'Show.S01E05-E06.mkv', size: 2e9 },
      { id: 8, name: 'Show S01/Show S01E07-08.mkv', short_name: 'Show S01E07-08.mkv', size: 2e9 }] } },
    requestdl: { success: true, data: 'https://store.torbox.app/dl/xyz' },
  });
  const named = async (tag) => play(`${H}?file=-1&name=${encodeURIComponent(`Show.S01.WEB-DL · ${tag}`)}`);
  assert.equal((await named('S01E01')).status, 200);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '0'); // not the biggest
  assert.equal((await named('S01E03')).status, 200);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '4'); // "s01 ep03"
  assert.equal((await named('S01E04')).status, 200);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '5'); // "S1 - 04"
  assert.equal((await named('S01E06')).status, 200);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '6'); // "E05-E06"
  assert.equal((await named('S01E08')).status, 200);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '8'); // "S01E07-08"
  const none = await named('S01E09');
  assert.equal(none.status, 404);
  assert.match(await none.text(), /No S01E09 in this release/);
  torbox({ createtorrent: { success: true, data: { torrent_id: 11, hash: H } }, requestdl: { success: true, data: 'u' },
    'mylist?id': { success: true, data: { ...pack, files: [{ id: 7, name: 'Gravity.Falls.Pilot.mkv', size: 1e9 }] } } });
  assert.equal((await named('S01E01')).status, 200); // a single-episode release named otherwise: its only video
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '7');
});

test('play: a torrent already in the account is found in the list; no name match → Torrentio\'s index → the biggest video', async () => {
  torbox({
    createtorrent: { success: false, error: 'DOWNLOAD_EXISTS' },
    mylist: { success: true, data: [{ id: 5, hash: 'cd'.repeat(20) }, { id: 11, hash: H.toUpperCase() }] },
    'mylist?id': { success: true, data: pack },
    requestdl: { success: true, data: 'https://store.torbox.app/dl/xyz' },
  });
  assert.equal((await play(`${H}?file=2&name=Other.mkv`)).status, 200);
  assert.equal(new URL(asked.find((u) => u.includes('requestdl'))).searchParams.get('file_id'), '2');
  await play(`${H}?file=-1&name=`);
  assert.equal(new URL(asked.findLast((u) => u.includes('requestdl'))).searchParams.get('file_id'), '1'); // 3 GB, not the .nfo
});

test('play: still downloading on TorBox → 202 with its progress; TorBox down → 502', async () => {
  torbox({
    createtorrent: { success: true, data: { torrent_id: 11 } },
    'mylist?id': { success: true, data: { ...pack, download_present: false, download_finished: false, progress: 0.423 } },
  });
  const res = await play(`${H}?file=1`);
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { progress: 42 });
  torbox({});
  assert.equal((await play(`${H}?file=1`)).status, 502);
});

// Timeline: one table of resume points (D1) shared by lampa-native and Lampa (through the torbox-en plugin), keyed
// by Lampa's hash of the title; per point the newer one wins. D1 is node:sqlite here, with D1's API around it.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./timeline.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./titles.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./shows.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./fresh.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./uhd.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./foryou.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./marks.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./segments.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./follows.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./news.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./audio.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./grades.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./top10.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./plays.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./year.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./ratings.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./kids.sql', import.meta.url), 'utf8'));

  db.exec(readFileSync(new URL('./notes.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./recaps.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./health.sql', import.meta.url), 'utf8'));

  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  // D1's batch: the statements in one transaction
  const batch = async (list) => {
    db.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  return { prepare: (sql) => stmt(sql), batch, raw: db };
}
const ready = {
  createtorrent: { success: true, data: { torrent_id: 11 } },
  'mylist?id': { success: true, data: pack },
  requestdl: { success: true, data: 'https://store.torbox.app/dl/xyz' },
  '/api/users/get': { user: { id: 42 } },
};
const tlEnv = () => ({ ...playEnv, DB: d1(), CUB_ACCOUNTS: '42' });
const stick = { 'X-Play-Token': 'stick-token' };
const lampa = { 'X-Cub-Token': 'cub-token', 'X-Cub-Profile': '7' };
const getTimeline = (e, h = stick) => worker.fetch(new Request('https://w/timeline', { headers: h }), e);
const postTimeline = (e, timelines, h = stick) => worker.fetch(new Request('https://w/timeline', {
  method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ timelines }),
}), e);

test('timeline: the stick saves where DDD stopped (stamped now), Lampa reads it, play resumes there', async () => {
  torbox(ready);
  const e = tlEnv();
  assert.equal((await postTimeline(e, [{ hash: '123', time: 3000, duration: 7000, percent: 43, card: 'movie_155' }])).status, 204);
  const { timelines } = await (await getTimeline(e, lampa)).json();
  assert.ok(Math.abs(timelines['123'].updated - Date.now()) < 5000, 'stamped by the worker');
  assert.deepEqual({ ...timelines['123'], updated: 0 }, { time: 3000, duration: 7000, percent: 43, updated: 0, card: 'movie_155' });
  const res = await (await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=123`, { headers: stick }), e)).json();
  assert.deepEqual(res, { url: 'https://store.torbox.app/dl/xyz', time: 3000, percent: 43 });
});

test('timeline: Lampa pushes its own (with its stamps, episodes keep season and episode); per point the newer wins', async () => {
  torbox(ready);
  const e = tlEnv();
  await postTimeline(e, [
    { hash: '1', time: 100, duration: 1000, percent: 10, updated: 2000 },
    { hash: '2', time: 600, duration: 2400, percent: 25, updated: 2000, card: 'tv_1399', season: 1, episode: 5 },
  ], lampa);
  await postTimeline(e, [{ hash: '1', time: 50, duration: 1000, percent: 5, updated: 1000 }], lampa); // older: ignored
  await postTimeline(e, [{ hash: '2', time: 900, duration: 2400, percent: 38, updated: 3000 }], lampa); // newer: wins
  const { timelines } = await (await getTimeline(e)).json();
  assert.deepEqual(timelines['1'], { time: 100, duration: 1000, percent: 10, updated: 2000 });
  assert.deepEqual(timelines['2'], { time: 900, duration: 2400, percent: 38, updated: 3000, card: 'tv_1399', season: 1, episode: 5 });
});

test("timeline: ?hash= gives only those points (one series's episodes, for the stick)", async () => {
  torbox(ready);
  const e = tlEnv();
  await postTimeline(e, ['1', '2', '3'].map((hash) => ({ hash, time: 100, duration: 1000, percent: 10 })));
  const only = (q) => worker.fetch(new Request(`https://w/timeline?hash=${q}`, { headers: stick }), e).then((r) => r.json());
  assert.deepEqual(Object.keys((await only('3,1,9')).timelines).sort(), ['1', '3']);
  assert.deepEqual((await only('9')).timelines, {});
});

test('timeline: only the stick or an allowed CUB account; bad points are refused; no point → play from the start', async () => {
  torbox({ ...ready, '/api/users/get': { user: { id: 9 } } });
  const e = tlEnv();
  assert.equal((await getTimeline(e, {})).status, 403);
  assert.equal((await getTimeline(e, lampa)).status, 403); // CUB account 9 isn't in CUB_ACCOUNTS
  assert.equal((await postTimeline(e, [{ hash: '1', time: 1, duration: 2, percent: 50 }], { 'X-Play-Token': 'nope' })).status, 403);
  assert.equal((await postTimeline(e, [{ hash: 'x1', time: 1, duration: 2, percent: 50 }])).status, 400);
  assert.equal((await postTimeline(e, [{ hash: '1', time: 'x', duration: 2, percent: 50 }])).status, 400);
  assert.equal((await postTimeline(e, Array.from({ length: 2001 }, (_, i) => ({ hash: String(i), time: 1, duration: 2, percent: 50 })))).status, 400);
  assert.equal(e.DB.raw.prepare('select count(*) n from timeline').get().n, 0);
  torbox(ready);
  assert.deepEqual(await (await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=5`, { headers: stick }), e)).json(),
    { url: 'https://store.torbox.app/dl/xyz', time: 0, percent: 0 });
});

test('search: films and series with a poster, as Home cards; the query reaches TMDB whole, Cyrillic too', async () => {
  tmdbAnswers({
    'search/multi': {
      results: [
        { id: 155, media_type: 'movie', title: 'The Dark Knight', release_date: '2008-07-16', poster_path: '/k.jpg',
          vote_average: 8.5, backdrop_path: '/kb.jpg' },
        { id: 3, media_type: 'person', name: 'Christian Bale', profile_path: '/a.jpg' },
        { id: 4, media_type: 'tv', name: 'No poster', poster_path: null },
      ],
    },
  });
  const res = await worker.fetch(new Request('https://w/search?q=' + encodeURIComponent('тёмный рыцарь & co'), { headers: tv }), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
  assert.deepEqual((await res.json()).results, [[155, 'movie', 'The Dark Knight', '2008', '/k.jpg', 85, '/kb.jpg']]);
  const url = new URL(asked[0]);
  assert.equal(url.searchParams.get('query'), 'тёмный рыцарь & co');
  assert.equal(url.searchParams.get('include_adult'), 'false');
});

test('search: an empty query asks nothing', async () => {
  tmdbAnswers({});
  const res = await worker.fetch(new Request('https://w/search?q=%20', { headers: tv }), env);
  assert.deepEqual((await res.json()).results, []);
  assert.equal(asked.length, 0);
  assert.equal(res.headers.get('Cache-Control'), 'no-store'); // nothing found isn't kept: the index may fill later
});

// The search index: what the crons store, and what one or two letters find.
const known = {
  'discover/movie': { results: [
    { id: 155, title: 'The Dark Knight', original_title: 'The Dark Knight', release_date: '2008-07-16', poster_path: '/k.jpg',
      vote_average: 8.5, vote_count: 34000, backdrop_path: '/kb.jpg' },
    { id: 157336, title: 'Interstellar', original_title: 'Interstellar', release_date: '2014-11-05', poster_path: '/i.jpg',
      vote_average: 8.4, vote_count: 37000 },
    { id: 9, title: 'No poster', vote_count: 99999, poster_path: null },
  ] },
  'discover/tv': { results: [
    { id: 1396, name: 'Breaking Bad', original_name: 'Breaking Bad', first_air_date: '2008-01-20', poster_path: '/b.jpg',
      vote_average: 8.9, vote_count: 16000 },
    { id: 93405, name: 'Squid Game', original_name: '오징어 게임', first_air_date: '2021-09-17', poster_path: '/s.jpg',
      vote_average: 7.8, vote_count: 15000 },
  ] },
};
const russian = {
  'discover/movie': { results: [{ id: 155, title: 'Тёмный рыцарь', poster_path: '/k.jpg' },
    { id: 777, title: 'Not in the English run', poster_path: '/x.jpg' }] },
  'discover/tv': { results: [{ id: 1396, name: 'Во все тяжкие', poster_path: '/b.jpg' }] },
};
const indexed = async () => {
  const e = { ...env, DB: d1() };
  tmdbAnswers(known);
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  assert.ok(asked.length <= 45, 'the free plan allows 50 calls a run');
  assert.ok(asked.every((u) => new URL(u).searchParams.get('language') === 'en-US'));
  tmdbAnswers(russian);
  await worker.scheduled({ cron: '37 3 * * *' }, e);
  assert.ok(asked.every((u) => new URL(u).searchParams.get('language') === 'ru-RU'));
  return e;
};
const find = async (e, q) => {
  tmdbAnswers({ 'search/multi': { results: [
    { id: 155, media_type: 'movie', title: 'The Dark Knight', poster_path: '/k.jpg', release_date: '2008-07-16', vote_average: 8.5 },
    { id: 5, media_type: 'movie', title: 'Inter Nos', poster_path: '/n.jpg', release_date: '1982-01-01', vote_average: 6 },
  ] } });
  const res = await worker.fetch(new Request('https://w/search?q=' + encodeURIComponent(q), { headers: tv }), e);
  return (await res.json()).results.map((c) => c[2]);
};

test('search index: one or two letters find well-known titles by any word, the most voted first, without TMDB', async () => {
  const e = await indexed();
  assert.deepEqual(await find(e, 'i'), ['Interstellar']);
  assert.equal(asked.length, 0, 'too short for TMDB search: the index alone');
  assert.deepEqual(await find(e, 'b'), ['Breaking Bad']);
  assert.deepEqual(await find(e, 'т'), ['The Dark Knight', 'Breaking Bad'], 'Тёмный рыцарь, Во все тяжкие');
  assert.deepEqual(await find(e, 'во'), ['Breaking Bad'], 'Во все тяжкие');
  assert.deepEqual(await find(e, 'ры'), ['The Dark Knight'], 'any word: рыцарь');
  assert.deepEqual(await find(e, '오징'), ['Squid Game'], 'the original title');
  assert.deepEqual(await find(e, 'kn'), ['The Dark Knight']);
  const rows = e.DB.raw.prepare('SELECT id FROM titles ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(rows, [155, 1396, 93405, 157336], 'no poster: left out; the Russian run adds no titles');
});

test('search index: from three letters TMDB search too, after the index, each title once', async () => {
  const e = await indexed();
  assert.deepEqual(await find(e, 'inter'), ['Interstellar', 'The Dark Knight', 'Inter Nos']);
  assert.equal(asked.length, 1);
  assert.deepEqual(await find(e, 'тёмный р'), ['The Dark Knight', 'Inter Nos'], 'ё as е; two words');
});

test('search index: a title off every list for a month leaves it', async () => {
  const e = await indexed();
  e.DB.raw.prepare('UPDATE titles SET seen = 0 WHERE id = 1396').run();
  tmdbAnswers({ 'discover/movie': known['discover/movie'] });
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  assert.deepEqual(e.DB.raw.prepare('SELECT id FROM titles ORDER BY id').all().map((r) => r.id), [155, 93405, 157336]);
});

test('film page: kept at the edge a day, so the stick may ask for it ahead (one MDBList lookup a film a day)', async () => {
  const stored = new Map();
  globalThis.caches = { default: {
    match: async (req) => stored.get(req.url)?.clone(),
    put: async (req, res) => { stored.set(req.url, res); },
  } };
  try {
    tmdbAnswers({ 'movie/7': { title: 'Dune' } });
    const first = await (await worker.fetch(new Request('https://w/card/movie/7?v=3', { headers: tv }), env, { waitUntil: (p) => p }))
      .json();
    const calls = asked.length;
    assert.ok(calls > 0);
    const again = await (await worker.fetch(new Request('https://w/card/movie/7?v=3', { headers: tv }), env)).json();
    assert.equal(asked.length, calls, 'nothing asked again');
    assert.deepEqual(again, first);
    assert.equal((await worker.fetch(new Request('https://w/card/movie/7?v=3'), env)).status, 403, 'token before cache');
    assert.equal(asked.length, calls);
    tmdbAnswers({});
    assert.equal((await worker.fetch(new Request('https://w/card/movie/8?v=3', { headers: tv }), env)).status, 502);
    assert.equal((await worker.fetch(new Request('https://w/card/movie/9?v=3'), env)).status, 403, 'no token');
    assert.equal(stored.size, 1, 'a failure is not kept');
  } finally {
    delete globalThis.caches;
  }
});

// /mine: Lampa's CUB rows that are yours, from the CUB account the app signed in to. CUB and TMDB answer by path.
const cubDump = (bookmarks) => ({ secuses: true, version: 9, bookmarks });
const bm = (id, type, card_type, time, card) => ({ id, type, card_id: String(card.id), card_type, time, data: JSON.stringify(card) });
function cub(answers) {
  asked = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    asked.push(u.hostname + u.pathname + (init?.body ? ' ' + String(init.body) : ''));
    const body = answers[u.pathname.replace(/^\/(3|api)\//, '')];
    return body ? new Response(JSON.stringify(body)) : new Response('{"error":true,"code":500}', { status: 500 });
  };
}
const mineEnv = () => ({ ...env, DB: d1(), CUB_ACCOUNTS: '42' });
const getMine = (e, h = lampa) => worker.fetch(new Request('https://w/mine', { headers: h }), e);

test('mine: Continue browsing = the history\'s series, newest first, minus Viewed and Thrown, in English', async () => {
  const e = mineEnv();
  const got = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'tv', 100, { id: 1399, name: 'Игра престолов', poster_path: '/got-ru.jpg', source: 'tmdb' }),
      bm(2, 'history', 'tv', 300, { id: 83867, name: 'Андор', poster_path: '/andor-ru.jpg', source: 'cub' }),
      bm(3, 'history', 'tv', 200, { id: 5, name: 'Брошенный', source: 'tmdb' }),
      bm(4, 'thrown', 'tv', 210, { id: 5, name: 'Брошенный' }),
      bm(5, 'history', 'movie', 400, { id: 603, title: 'Матрица', original_title: 'The Matrix' }),
      bm(6, 'history', 'tv', 500, { id: 77, name: 'KP only', source: 'kp' }),
      bm(7, 'book', 'tv', 600, { id: 66, name: 'A bookmark' }),
    ]),
    'tv/83867': { id: 83867, name: 'Andor', first_air_date: '2022-09-21', poster_path: '/andor-en.jpg', vote_average: 8.4,
      status: 'Ended' },
    'tv/1399': { id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17', poster_path: '/got-en.jpg', vote_average: 8.5,
      backdrop_path: '/b.jpg', status: 'Ended' },
    'tv/5': { id: 5, name: 'Thrown away', poster_path: '/t.jpg' },
  };
  cub(got);
  const res = await getMine(e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const body = await res.json();
  assert.deepEqual(body.rows[0], ['Continue browsing', [
    [83867, 'tv', 'Andor', '2022', '/andor-en.jpg', 84, ''],
    [1399, 'tv', 'Game of Thrones', '2011', '/got-en.jpg', 85, '/b.jpg'],
  ]]);
  assert.deepEqual(body.rows.map(([t, cards]) => [t, cards.map((c) => c[0])]).slice(1), [['My list', [66]]]);
  assert.deepEqual(body.mylist, ['tv_66']);
  assert.deepEqual(body.marks, { tv_5: 'thrown' });
  assert.ok(!asked.some((u) => u.includes('tv/5')), 'a thrown series isn\'t asked about');
  cub(got);
  await getMine(e);
  assert.ok(!asked.some((u) => /tv\/(1399|83867)/.test(u)), 'the series kept: TMDB not asked again');
});

test('mine: a series whose last aired episode is watched leaves; Finish later = Scheduled, out of Continue', async () => {
  const e = mineEnv();
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 3000, 3100, 97, 1)')
    .run(lampaHashOf('18Carrie'));
  cub({
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'tv', 1, { id: 288673, name: 'Кэрри' }),
      bm(2, 'history', 'tv', 2, { id: 196322, name: 'Тёмная материя' }),
      bm(3, 'history', 'tv', 3, { id: 93740, name: 'Основание' }),
      bm(4, 'scheduled', 'tv', 4, { id: 93740, name: 'Основание' }),
    ]),
    'tv/288673': { id: 288673, name: 'Carrie', original_name: 'Carrie', poster_path: '/c.jpg',
      last_episode_to_air: { season_number: 1, episode_number: 8 } },
    'tv/196322': { id: 196322, name: 'Dark Matter', original_name: 'Dark Matter', poster_path: '/d.jpg',
      last_episode_to_air: { season_number: 2, episode_number: 10 } },
    'tv/93740': { id: 93740, name: 'Foundation', original_name: 'Foundation', poster_path: '/f.jpg',
      last_episode_to_air: { season_number: 3, episode_number: 10 } },
  });
  const { rows, marks } = await (await getMine(e)).json();
  assert.deepEqual(rows.map(([t, cards]) => [t, cards.map((c) => c[2])]),
    [['Continue browsing', ['Dark Matter']], ['Finish later', ['Foundation']], ['Rate what you watched', ['Carrie']]]);
  assert.deepEqual(marks, { tv_93740: 'scheduled' });
});

test('mine: films being watched (3 min in) join the series (the timeline, by Lampa\'s hash of the original title)', async () => {
  const e = mineEnv();
  const point = (title, time, percent) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, ?, 7000, ?, 1)').run(lampaHashOf(title), time, percent);
  point('The Matrix', 3000, 43);
  point('Finished', 6900, 95);
  point('Opened', 5, 0);
  point('Tried', 123, 1); // a release's first two minutes: its picture and sound
  point('Started', 200, 3);
  const film = (id, original) => ({ id, title: 'RU ' + original, original_title: original, poster_path: `/${id}.jpg` });
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([
    bm(1, 'history', 'movie', 1, film(603, 'The Matrix')), bm(2, 'history', 'movie', 2, film(8, 'Finished')),
    bm(3, 'history', 'movie', 3, film(9, 'Opened')), bm(4, 'history', 'movie', 4, film(10, 'Tried')),
    bm(5, 'history', 'movie', 5, film(11, 'Started')),
  ]) });
  const { rows, seen } = await (await getMine(e)).json();
  assert.deepEqual(rows[0][1].map((c) => c[0]), [11, 603]); // newest first
  assert.deepEqual(seen, ['movie_8']); // played to 95 %: a genre page hides it
  assert.equal(rows[0][1][1][2], 'RU The Matrix', 'TMDB down: the card CUB kept');
});

test('mine: Rate what you watched = the history played past 70 % (a series: any episode), no grade yet; the grades', async () => {
  const e = mineEnv();
  e.GRADES = { get: async (k) => (k === '42:7' ? { movie_603: { g: 2, t: 1 }, movie_9: { g: null, t: 2 },
    movie_10: { g: 'skip', t: 3 } } : null) };
  const point = (key, percent) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, ?, 1)').run(lampaHashOf(key), percent);
  point('The Matrix', 95); // graded
  point('Gone Girl', 80);
  point('Ungraded', 75); // its grade removed
  point('Not mine', 90); // "Didn't watch / not mine"
  point('Half', 50);
  point('Thrown', 99); // marks don't matter
  point('29Foundation', 72); // its last aired: caught up
  point('11:1Long', 70); // season 11, episode 1 of 2 aired: not caught up
  const film = (id, original) => ({ id, title: 'RU ' + original, original_title: original, poster_path: `/${id}.jpg` });
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([
    bm(1, 'history', 'movie', 1, film(603, 'The Matrix')), bm(2, 'history', 'movie', 2, film(8, 'Gone Girl')),
    bm(3, 'history', 'movie', 3, film(9, 'Ungraded')), bm(4, 'history', 'movie', 4, film(10, 'Not mine')),
    bm(5, 'history', 'movie', 5, film(11, 'Half')), bm(6, 'history', 'movie', 6, film(12, 'Thrown')),
    bm(7, 'thrown', 'movie', 7, film(12, 'Thrown')),
    bm(8, 'history', 'tv', 8, { id: 93740, name: 'Основание', original_name: 'Foundation', number_of_seasons: 3 }),
    bm(9, 'history', 'tv', 9, { id: 1399, name: 'Игра престолов', original_name: 'Game of Thrones', number_of_seasons: 8 }),
    bm(10, 'history', 'tv', 10, { id: 5, name: 'Долгий', original_name: 'Long' }),
  ]),
  'tv/93740': { id: 93740, name: 'Foundation', original_name: 'Foundation', poster_path: '/f.jpg', status: 'Returning Series',
    last_episode_to_air: { season_number: 2, episode_number: 9 } },
  'tv/1399': { id: 1399, name: 'Game of Thrones', original_name: 'Game of Thrones', poster_path: '/g.jpg', status: 'Ended',
    last_episode_to_air: { season_number: 8, episode_number: 6 } },
  'tv/5': { id: 5, name: 'Long', original_name: 'Long', poster_path: '/l.jpg', status: 'Ended',
    last_episode_to_air: { season_number: 11, episode_number: 2 } } });
  const { rows, grades } = await (await getMine(e)).json();
  assert.deepEqual(rows.find(([t]) => t === 'Rate what you watched')[1].map((c) => c[0]), [93740, 12, 9, 8]);
  assert.deepEqual(grades, { movie_603: 2, movie_10: 'skip' }, 'removed ones left out');
});

test('mine: a new episode out with RU/UA audio goes first in Continue browsing, named in "new"', async () => {
  const e = mineEnv();
  const ago = (days) => Date.now() - days * 86400e3;
  const day = (days) => new Date(ago(days)).toISOString().slice(0, 10);
  const watched = (key, days) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 95, ?)').run(lampaHashOf(key), ago(days));
  watched('34Foundation', 11); // up to date: E5, the last aired, came after
  watched('19Dark Matter', 500); // its season 2 began after
  watched('13Peaky Blinders', 30); // behind: season 2 long out
  watched('11Severance', 30); // up to date: E2 not aired yet
  watched('37Euphoria', 160); // E8 came after, but 150 days ago
  watched("11Widow's Bay", 20); // E2-E10 since: E2's own date unknown
  const show = (id, name, imdb, seasons, last, aired) => ({ id, name, original_name: name, poster_path: `/${id}.jpg`,
    external_ids: { imdb_id: imdb }, seasons: [{ season_number: 0, episode_count: 3, air_date: '2020-01-01' },
      ...seasons.map(([n, count, air]) => ({ season_number: n, episode_count: count, air_date: air }))],
    last_episode_to_air: { season_number: last[0], episode_number: last[1], air_date: aired } });
  const ru = { streams: [{ infoHash: 'a'.repeat(40), title: 'Foundation.S03E05.2160p\n👤 50 💾 5 GB ⚙️ rutor\n🇷🇺 / 🇬🇧' }] };
  const en = { streams: [{ infoHash: 'b'.repeat(40), title: 'Dark.Matter.S02E01.1080p\n👤 900 💾 2 GB ⚙️ TGx' }] };
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'tv', 1, { id: 93740, name: 'Основание' }), bm(2, 'history', 'tv', 2, { id: 196322, name: 'Тёмная материя' }),
      bm(3, 'history', 'tv', 3, { id: 60574, name: 'Острые козырьки' }), bm(4, 'history', 'tv', 4, { id: 95396, name: 'Разделение' }),
      bm(5, 'history', 'tv', 5, { id: 85552, name: 'Эйфория' }), bm(6, 'history', 'tv', 6, { id: 270476, name: 'Залив вдов' }),
      bm(7, 'book', 'tv', 7, { id: 7, name: 'Пилот' }),
    ]),
    'tv/93740': show(93740, 'Foundation', 'tt0804484', [[1, 10, '2021-09-23'], [2, 10, '2023-07-14'], [3, 10, day(60)]],
      [3, 5], day(7)),
    'tv/196322': show(196322, 'Dark Matter', 'tt12688584', [[1, 9, '2024-05-08'], [2, 10, day(2)]], [2, 1], day(2)),
    'tv/60574': show(60574, 'Peaky Blinders', 'tt2442560', [[1, 6, '2013-09-12'], [2, 6, '2014-10-02'], [3, 6, day(-10)]],
      [2, 6], '2014-11-06'), // behind, and season 3 starts in 10 days
    'tv/7': { id: 7, name: 'Pilot', original_name: 'Pilot', poster_path: '/7.jpg', external_ids: { imdb_id: 'tt7' },
      seasons: [{ season_number: 1, episode_count: 8, air_date: day(-20) }] }, // My list, not out yet
    'tv/95396': { ...show(95396, 'Severance', 'tt11280740', [[1, 9, day(40)]], [1, 1], day(40)),
      next_episode_to_air: { air_date: day(-5) } },
    'tv/85552': show(85552, 'Euphoria', 'tt8772296', [[3, 8, day(200)]], [3, 8], day(150)),
    'tv/270476': show(270476, "Widow's Bay", 'tt1', [[1, 10, day(60)]], [1, 10], day(5)),
    '/stream/series/tt0804484:3:5.json': ru,
    '/stream/series/tt12688584:2:1.json': en,
  };
  cub(answers);
  const first = await (await getMine(e)).json();
  assert.deepEqual(first.rows[0][1].map((c) => c[2]), ["Foundation", "Widow's Bay", 'Euphoria', 'Peaky Blinders',
    'Dark Matter'], 'Severance: watched to its last aired');
  assert.deepEqual(first.new, { tv_93740: 'S3 E5' }, 'Dark Matter S2 E1: no Russian or Ukrainian yet');
  assert.deepEqual(first.news.map(([t, c, head, line]) => [typeof t, c[2], head, line]),
    [['number', 'Foundation', 'Foundation · S3 E5', 'Out in Russian or Ukrainian']], 'What\'s new: when it came out');
  assert.deepEqual(first.left, { tv_93740: '1 ep', tv_196322: '1 ep', tv_60574: '9 ep', tv_85552: '1 ep',
    tv_270476: '9 ep' }, 'aired after the furthest watched (Peaky Blinders: S1 E4-6 and season 2); Severance: none');
  assert.deepEqual(first.next, { tv_93740: 'S3 E5 · up next', tv_270476: 'S1 E2 · up next', tv_85552: 'S3 E8 · up next',
    tv_60574: 'S1 E4 · up next', tv_196322: 'S2 E1 · up next' }, 'Continue browsing\'s tiles: the episode after the furthest watched');
  assert.deepEqual(first.coming.map(([date, c, what, state, episode]) => [date, c[2], what, state, episode]), [
    [day(0), 'Foundation', 'S3 E5 · out in Russian or Ukrainian · next after your E4', 'out', [3, 5]],
    [day(0), 'Dark Matter', 'Season 2 starts · no Russian or Ukrainian yet · you finished season 1', 'waiting', [2, 1]],
    [day(-5), 'Severance', 'S1 E2 · next after your E1', 'airs', [1, 2]],
    [day(-10), 'Peaky Blinders', "Season 3 starts · you're on S1 E4", 'airs', [3, 1]],
    [day(-20), 'Pilot', 'Season 1 starts', 'airs', [1, 1]]],
  'caught up on Severance: its next air date; a season starting, wherever you are in it (Pilot: in My list)');
  assert.deepEqual(asked.filter((u) => u.includes('torrentio')).sort(),
    ['torrentio.strem.fun/stream/series/tt0804484:3:5.json', 'torrentio.strem.fun/stream/series/tt12688584:2:1.json']);
  cub(answers);
  const again = await (await getMine(e)).json();
  assert.deepEqual(again.new, { tv_93740: 'S3 E5' });
  assert.ok(!asked.some((u) => u.includes('torrentio')), 'out: kept; not out: asked again in 3 hours');
  e.DB.raw.prepare('UPDATE fresh SET t = 0').run();
  cub({ ...answers, '/stream/series/tt12688584:2:1.json': { streams: [{ ...en.streams[0], title: en.streams[0].title + '\n🇺🇦' }] } });
  assert.deepEqual((await (await getMine(e)).json()).new, { tv_93740: 'S3 E5', tv_196322: 'S2 E1' });
  e.DB.raw.prepare('UPDATE fresh SET t = 0, out = NULL').run();
  cub({ ...answers, '/stream/series/tt0804484:3:5.json': undefined });
  assert.deepEqual((await (await getMine(e)).json()).new, {}, 'Torrentio down: no label');
  // the stick's own audio languages: Ukrainian only, English, any
  cub({ ...answers, '/stream/series/tt12688584:2:1.json': { streams: [{ ...en.streams[0], title: en.streams[0].title + '\n🇺🇦' }] } });
  const lang = async (q) => (await (await worker.fetch(new Request('https://w/mine?lang=' + q, { headers: lampa }), e)).json())
    .coming.slice(0, 2).map(([, c, what, state]) => [c[2], what, state]);
  assert.deepEqual(await lang('UA'), [
    ['Dark Matter', 'Season 2 starts · out in Ukrainian · you finished season 1', 'out'],
    ['Foundation', 'S3 E5 · no Ukrainian yet · next after your E4', 'waiting']], 'Foundation has 🇷🇺 / 🇬🇧 only');
  cub(answers);
  assert.deepEqual((await lang('EN')).map(([, what, state]) => [what.split(' · ')[1], state]),
    [['out in English', 'out'], ['out in English', 'out']], 'no flags = English');
  cub({ ...answers, '/stream/series/tt0804484:3:5.json': { streams: [] }, '/stream/series/tt12688584:2:1.json': { streams: [] } });
  assert.deepEqual((await lang('')).map(([, what, state]) => [what.split(' · ')[1], state]),
    [['no release yet', 'waiting'], ['no release yet', 'waiting']], 'any language, nothing out');
  // graded Not for me (Foundation, out) or marked Not interested (Pilot, in My list): not in Coming up, no new label
  e.GRADES = { get: async (k) => (k === '42:7' ? { tv_93740: { g: 'skip', t: 1 } } : null) };
  cub({ ...answers, 'bookmarks/dump': cubDump([bm(1, 'history', 'tv', 1, { id: 93740, name: 'Основание' }),
    bm(2, 'history', 'tv', 2, { id: 196322, name: 'Тёмная материя' }), bm(7, 'book', 'tv', 7, { id: 7, name: 'Пилот' }),
    bm(8, 'thrown', 'tv', 8, { id: 7, name: 'Пилот' })]) });
  const hidden = await (await getMine(e)).json();
  assert.deepEqual(hidden.coming.map(([, c]) => c[2]), ['Dark Matter']);
  // a My list film not out yet, marked Not interested: not in Coming up either
  const soon = new Date(Date.now() + 9 * 86400e3).toISOString().slice(0, 10);
  const later = { id: 77, title: 'Скоро', original_title: 'Soon', release_date: soon, poster_path: '/77.jpg' };
  cub({ ...answers, 'bookmarks/dump': cubDump([bm(9, 'book', 'movie', 9, later)]),
    'movie/77': { id: 77, title: 'Soon', release_date: soon, poster_path: '/77.jpg' } });
  assert.deepEqual((await (await getMine(e)).json()).coming.map(([, c]) => c[2]), ['Soon'], 'listed: shown');
  cub({ ...answers, 'bookmarks/dump': cubDump([bm(9, 'book', 'movie', 9, later), bm(10, 'thrown', 'movie', 10, later)]),
    'movie/77': { id: 77, title: 'Soon', release_date: soon, poster_path: '/77.jpg' } });
  assert.deepEqual((await (await getMine(e)).json()).coming, [], 'Not interested: hidden');
  assert.deepEqual(hidden.new, {});
});

test('mine: a series only started (no episode to 90 %): its first episode\'s line', async () => {
  const e = mineEnv();
  const ago = (days) => Date.now() - days * 86400e3;
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1200, 3000, 40, ?)')
    .run(lampaHashOf('11Pluribus'), ago(1));
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([bm(1, 'history', 'tv', 1, { id: 225171, name: 'Плюрибус' })]),
    'tv/225171': { id: 225171, name: 'Pluribus', original_name: 'Pluribus', poster_path: '/p.jpg', external_ids: { imdb_id: 'tt9' },
      seasons: [{ season_number: 0, episode_count: 1, air_date: '2025-01-01' }, { season_number: 1, episode_count: 9, air_date: '2025-11-07' }],
      last_episode_to_air: { season_number: 1, episode_number: 3, air_date: '2025-11-14' } } });
  assert.deepEqual((await (await getMine(e)).json()).next, { tv_225171: 'S1 E1 · 30m left' });
  e.DB.raw.prepare('DELETE FROM timeline').run(); // opened, nothing played (or S3 E1 started, S1-S2 seen elsewhere)
  assert.deepEqual((await (await getMine(e)).json()).next, {}, 'no line rather than a wrong S1 E1');
});

test('mine: a new season years later: any series in the history, past its newest 100; not a Not interested one', async () => {
  const e = mineEnv();
  const ago = (days) => Date.now() - days * 86400e3;
  const day = (days) => new Date(ago(days)).toISOString().slice(0, 10);
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 100, 0)').run(lampaHashOf('18Severance'));
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 100, 0)').run(lampaHashOf('16Gone'));
  const films = Array.from({ length: 120 }, (_, i) => bm(1000 + i, 'history', 'movie', 1000 + i, { id: 5000 + i, title: `F${i}` }));
  const show = (id, name, imdb) => ({ id, name, original_name: name, poster_path: `/${id}.jpg`, status: 'Returning Series',
    external_ids: { imdb_id: imdb }, seasons: [{ season_number: 1, episode_count: 8, air_date: '2022-02-18' },
      { season_number: 2, episode_count: 10, air_date: day(3) }],
    last_episode_to_air: { season_number: 2, episode_number: 1, air_date: day(3) } });
  cub({
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([...films, bm(1, 'history', 'tv', 1, { id: 95396, name: 'Разделение' }),
      bm(2, 'history', 'tv', 2, { id: 7, name: 'Ушедший' }), bm(3, 'thrown', 'tv', 3, { id: 7, name: 'Ушедший' })]),
    'tv/95396': show(95396, 'Severance', 'tt11280740'),
    'tv/7': show(7, 'Gone', 'tt7'),
    '/stream/series/tt11280740:2:1.json': { streams: [{ infoHash: 'c'.repeat(40), title: 'Severance.S02E01\n👤 9 💾 3 GB ⚙️ x\n🇷🇺' }] },
  });
  const { rows, new: fresh } = await (await getMine(e)).json();
  assert.deepEqual(fresh, { tv_95396: 'S2 E1' });
  assert.equal(rows[0][1][0][2], 'Severance', 'first in Continue browsing though 120 films came after it');
  assert.ok(!asked.some((u) => u.includes('tv/7')), 'Not interested: not followed');
});

test('shows: TMDB asked again on the next air date, a month after it ended, every 3 days without a date', async () => {
  const e = mineEnv();
  const ago = (days) => Date.now() - days * 86400e3;
  const row = (id, status, nextAir, days) => e.DB.raw.prepare(`INSERT INTO shows (id, original, last, card, t, imdb, seasons,
    aired, status, next_air) VALUES (?, 'x', '1:1', '[1,"tv","x","","",0,""]', ?, 'tt', '[]', null, ?, ?)`).run(id, ago(days), status, nextAir);
  const day = (days) => new Date(ago(days)).toISOString().slice(0, 10);
  row(1, 'Ended', null, 20); // kept
  row(2, 'Ended', null, 31); // asked
  row(3, 'Returning Series', day(-5), 2); // kept: airs in 5 days
  row(4, 'Returning Series', day(0), 0.5); // asked: airs today
  row(5, 'Returning Series', null, 2); // kept
  row(6, 'Returning Series', null, 4); // asked
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([1, 2, 3, 4, 5, 6].map((id) =>
    bm(id, 'history', 'tv', id, { id, name: `S${id}` }))) });
  await getMine(e);
  assert.deepEqual(asked.filter((u) => u.includes('themoviedb')).map((u) => u.match(/tv\/(\d+)/)[1]).sort(), ['2', '4', '6']);
});

test('mine/book and mine/unbook: My list is CUB\'s Bookmarks (Later too, when removing)', async () => {
  const e = mineEnv();
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([bm(11, 'wath', 'movie', 1, { id: 603, title: 'Матрица' }), bm(12, 'book', 'movie', 3, { id: 603 }),
      bm(13, 'book', 'movie', 2, { id: 605, title: 'Revolutions' })]),
    'bookmarks/add': { secuses: true },
    'bookmarks/remove': { secuses: true },
    'movie/603': { id: 603, title: 'The Matrix', poster_path: '/m.jpg' },
    'movie/604': { id: 604, title: 'Reloaded', poster_path: '/r.jpg' },
  };
  cub(answers);
  const post = (path) => worker.fetch(new Request('https://w/mine/' + path, { method: 'POST', headers: lampa }), e);
  assert.equal((await post('book/movie/604')).status, 204);
  const sent = (method) => asked.filter((u) => u.includes(`bookmarks/${method}`)).map((u) => new URLSearchParams(u.split(' ')[1]));
  assert.deepEqual(sent('add').map((f) => [f.get('type'), f.get('card_id'), f.get('id')]), [['book', '604', '0']]);
  cub(answers);
  assert.equal((await post('unbook/movie/603')).status, 204);
  assert.deepEqual(sent('remove').map((f) => [f.get('type'), f.get('id')]).sort(), [['book', '12'], ['wath', '11']]);
  cub(answers);
  const { rows, mylist } = await (await getMine(e)).json();
  assert.deepEqual(mylist, ['movie_603', 'movie_605'], 'in Bookmarks (newest) and Later: once, at its newest');
  assert.deepEqual(rows.map(([t]) => t), ['My list']);
});

test('mine: My list and Finish later leave out what you watched (a film 90 % or Watched it, an ended series to its end)', async () => {
  const e = mineEnv();
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 95, 1)').run(lampaHashOf('Seen'));
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 50, 1)').run(lampaHashOf('Half'));
  const film = (id, original) => ({ id, title: original, original_title: original, poster_path: `/${id}.jpg` });
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([
    bm(1, 'book', 'movie', 1, film(1, 'Seen')), bm(2, 'book', 'movie', 2, film(2, 'Half')), bm(3, 'wath', 'movie', 3, film(3, 'Marked')),
    bm(4, 'viewed', 'movie', 4, film(3, 'Marked')), bm(5, 'book', 'tv', 5, { id: 9, name: 'Show', poster_path: '/9.jpg' }),
    bm(6, 'book', 'tv', 6, { id: 10, name: 'Done' }), bm(7, 'history', 'tv', 7, { id: 10, name: 'Done' }),
    bm(8, 'scheduled', 'movie', 8, film(1, 'Seen')), bm(9, 'scheduled', 'movie', 9, film(2, 'Half')),
  ]),
  'tv/9': { id: 9, name: 'Show', original_name: 'Show', poster_path: '/9.jpg', status: 'Returning Series',
    last_episode_to_air: { season_number: 1, episode_number: 2 } },
  'tv/10': { id: 10, name: 'Done', original_name: 'Done', poster_path: '/10.jpg', status: 'Ended',
    last_episode_to_air: { season_number: 1, episode_number: 2 } } });
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 95, 1)').run(lampaHashOf('12Done'));
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 1, 2, 95, 1)').run(lampaHashOf('12Show'));
  const { rows, mylist } = await (await getMine(e)).json();
  assert.deepEqual(rows.find(([t]) => t === 'My list')[1].map((c) => c[0]), [9, 2], 'Show runs on: a new season may come');
  assert.deepEqual(rows.find(([t]) => t === 'Finish later')[1].map((c) => c[0]), [2]);
  assert.deepEqual(mylist.sort(), ['movie_1', 'movie_2', 'movie_3', 'tv_10', 'tv_9'], 'still in it: ⋯ can remove them');
});

// A grade says a film is watched: it leaves your lists. A series graded may be watched on (Good after season 1), so
// only "not mine" takes it out. Films started say how long is left, for their posters.
test('mine: a graded film leaves My list, Finish later and Continue browsing; a series only when not mine; "left"', async () => {
  const e = mineEnv();
  e.GRADES = { get: async (k) => (k === '42:7' ? { movie_1: { g: 2, t: 1 }, movie_2: { g: 'skip', t: 1 },
    movie_3: { g: 0, t: 1 }, tv_9: { g: 1, t: 1 }, tv_10: { g: 'skip', t: 1 } } : null) };
  const point = (title, time, percent) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, ?, 7000, ?, 1)').run(lampaHashOf(title), time, percent);
  point('Graded half', 3000, 43);
  point('Half', 3000, 43);
  point('Later half', 1000, 14);
  const film = (id, original) => ({ id, title: original, original_title: original, poster_path: `/${id}.jpg` });
  const show = (id, name) => ({ id, name, original_name: name, poster_path: `/${id}.jpg` });
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([
    bm(1, 'book', 'movie', 1, film(1, 'Loved')), bm(2, 'scheduled', 'movie', 2, film(2, 'Not mine')),
    bm(3, 'history', 'movie', 3, film(3, 'Graded half')), bm(4, 'history', 'movie', 4, film(4, 'Half')),
    bm(5, 'book', 'tv', 5, show(9, 'Good show')), bm(6, 'book', 'tv', 6, show(10, 'Not my show')),
    bm(7, 'history', 'movie', 7, film(5, 'Later half')), bm(8, 'scheduled', 'movie', 8, film(5, 'Later half')),
  ]),
  'tv/9': { ...show(9, 'Good show'), status: 'Returning Series', last_episode_to_air: { season_number: 1, episode_number: 2 } },
  'tv/10': { ...show(10, 'Not my show'), status: 'Returning Series', last_episode_to_air: { season_number: 1, episode_number: 2 } } });
  const { rows, left, percent } = await (await getMine(e)).json();
  const row = (title) => (rows.find(([t]) => t === title) || [, []])[1].map((c) => c[0]);
  assert.deepEqual(row('My list'), [9]);
  assert.deepEqual(row('Finish later'), [5]);
  assert.deepEqual(row('Continue browsing'), [4]);
  assert.deepEqual(left, { movie_4: 4000, movie_5: 6000 }, 'graded: none; Finish later: its time too');
  assert.deepEqual(percent, { movie_4: 43, movie_5: 14 }, 'how far in, for a Continue tile\'s bar');
});

test('cron at 04 UTC: New in 4K from CUB\'s 4K list, well-known ones, each kept from its first day; /mine shows the unseen', async () => {
  const e = { ...mineEnv(), GRADES: { get: async () => ({ movie_3: { g: 1, t: 1 } }) } };
  const list = { movie: [[1, 500, null], [2, 20, null], [3, 300, 6.1], [4, 10, 7.4], [5, 200, null]], tv: [[9, 150, 7.9]] };
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'tmdb.cub.best') {
      const page = Number(u.searchParams.get('page'));
      const results = page === 1 ? list[u.searchParams.get('cat')].map(([id, votes, imdb]) => ({ id, vote_count: String(votes), imdb_rating: imdb })) : [];
      return new Response(JSON.stringify({ results }));
    }
    const m = u.pathname.match(/\/3\/(movie|tv)\/(\d+)$/);
    return m ? new Response(JSON.stringify({ id: Number(m[2]), title: `T${m[2]}`, name: `T${m[2]}`, poster_path: '/p.jpg' }))
      : new Response('{}', { status: 404 });
  };
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 4, 23) }, e);
  const kept = e.DB.raw.prepare('SELECT type, id, pos FROM uhd ORDER BY t DESC, pos').all().map((r) => `${r.type}${r.id}`);
  assert.deepEqual(kept, ['movie1', 'tv9', 'movie3', 'movie4', 'movie5'], '2: 20 votes, IMDb none');
  list.movie.unshift([6, 900, 8]);
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 10, 1, 4, 23) }, e);
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([bm(1, 'history', 'movie', 1, { id: 1, title: 'Played' })]) });
  const { rows } = await (await getMine(e)).json();
  assert.deepEqual(rows.find(([t]) => t === 'New in 4K')[1].map((c) => c[0]), [6, 9, 4, 5], 'newest first; played 1, graded 3 left out');
});

test('cron other hours: For you from TMDB recommendations of graded films, ranked per account; /mine leaves out played', async () => {
  const grades = { '42:7': { movie_1: { g: 2, t: 1, card: { title: 'Вверх', original_title: 'Up' } }, movie_2: { g: 1, t: 2 },
    movie_3: { g: -1, t: 3 }, movie_4: { g: 0, t: 4 }, movie_12: { g: 1, t: 5, card: { title: 'Heat' } }, movie_20: { g: 'skip', t: 6 } } };
  const e = { ...mineEnv(), GRADES: { list: async () => ({ keys: [{ name: '42:7' }] }), get: async (k) => grades[k] ?? null } };
  const rec = (id, votes = 500, rating = 7, genres = []) => ({ id, title: `R${id}`, poster_path: '/p.jpg', vote_count: votes,
    vote_average: rating, genre_ids: genres, release_date: '2020-01-01' });
  const recs = {
    1: [rec(10), rec(11), rec(12), rec(13, 100), rec(14, 500, 5), rec(15, 500, 7, [16])],
    2: [rec(11), rec(16)],
    3: [rec(16), rec(17)],
    12: [rec(18)],
  };
  let asks = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const r = u.pathname.match(/\/3\/movie\/(\d+)$/);
    if (r && u.searchParams.get('append_to_response')?.startsWith('recommendations')) { // a seed: its details, its recommendations
      asks++;
      return new Response(JSON.stringify({ id: Number(r[1]), title: { 1: 'Up', 12: 'Heat' }[r[1]] || `S${r[1]}`,
        recommendations: { results: recs[r[1]] || [] } }));
    }
    const m = u.pathname.match(/\/3\/(movie|tv)\/(\d+)$/);
    return m ? new Response(JSON.stringify({ id: Number(m[2]), title: `R${m[2]}`, poster_path: '/p.jpg' })) : new Response('{}', { status: 404 });
  };
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.equal(asks, 0, 'New in 4K empty: that first');
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos, card) VALUES ('movie', 99, 1, 0, null)").run();
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.equal(asks, 4, 'Loved, Good, Good, Bad: OK and skip are no seeds');
  const top = JSON.parse(e.DB.raw.prepare('SELECT cards FROM foryou WHERE who = ?').get('42:7').cards).map((c) => c[0]);
  assert.deepEqual(top, [11, 10, 18], '12 graded; 13 few votes, 14 low, 15 a cartoon, 16 cancelled by Bad, 17 below 0');
  // why: the Loved or Liked film that gave each most, by TMDB's English name (the grade's card is in CUB's language)
  assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT why FROM foryou WHERE who = ?').get('42:7').why),
    { movie_11: 'loved Up', movie_10: 'loved Up', movie_18: 'liked Heat' });
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 6, 23) }, e);
  assert.equal(asks, 4, 'kept a week');
  e.DB.raw.prepare("UPDATE recs SET name = NULL WHERE key = 'movie_3'").run(); // a row from before names
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 7, 23) }, e);
  assert.equal(asks, 5, 'a row without its name is asked again');
  e.DB.raw.prepare("UPDATE recs SET name = '' WHERE key = 'movie_3'").run(); // TMDB had none
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 8, 23) }, e);
  assert.equal(asks, 5, 'a name TMDB lacks is not asked every hour');
  const gone = globalThis.fetch;
  globalThis.fetch = async (url) => (/\/3\/movie\/3$/.test(new URL(url).pathname) ? (asks++, new Response('{}', { status: 404 })) : gone(url));
  e.DB.raw.prepare("UPDATE recs SET name = NULL WHERE key = 'movie_3'").run();
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 9, 23) }, e);
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 10, 23) }, e);
  assert.equal(asks, 6, 'gone from TMDB: asked once, then kept for the week');
  assert.notEqual(e.DB.raw.prepare("SELECT list FROM recs WHERE key = 'movie_3'").get().list, '[]', 'its list kept');
  globalThis.fetch = gone;
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([bm(1, 'history', 'movie', 1, { id: 11, title: 'Seen' })]) });
  e.GRADES.get = async (k) => grades[k] ?? null;
  const mine = await (await getMine(e)).json();
  assert.deepEqual(mine.rows.find(([t]) => t === 'For you')[1].map((c) => c[0]), [10, 18]);
  assert.deepEqual(mine.because, { movie_10: 'loved Up', movie_18: 'liked Heat' }, 'the cards shown only');
});

test('mine: no CUB sign-in, or an account not allowed → 401; CUB down → 502; nothing to continue → no row', async () => {
  const e = mineEnv();
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await getMine(e)).status, 401);
  assert.equal((await getMine(e, {})).status, 401);
  cub({ 'users/get': { user: { id: 42 } } });
  assert.equal((await getMine(e)).status, 502);
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([]) });
  assert.deepEqual(await (await getMine(e)).json(), { rows: [], marks: {}, grades: {}, new: {}, mylist: [], left: {}, percent: {},
    seen: [], next: {}, coming: [], follows: [], news: [], because: {} });
});

test('mine/history: a film played on the stick goes to the front of Lampa\'s history as Lampa\'s card; again: moved', async () => {
  const e = mineEnv();
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([bm(34634269, 'history', 'movie', 1, { id: 603, title: 'Матрица' })]),
    'bookmarks/add': { secuses: true },
    'movie/603': { id: 603, title: 'The Matrix', original_title: 'The Matrix', poster_path: '/m.jpg', genres: [{ id: 28 }],
      release_date: '1999-03-30', vote_average: 8.2, credits: { cast: [] }, homepage: 'x' },
    'tv/1399': { id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17', number_of_seasons: 8, genres: [] },
  };
  cub(answers);
  const post = (path) => worker.fetch(new Request('https://w/mine/history/' + path, { method: 'POST', headers: lampa }), e);
  assert.equal((await post('movie/603')).status, 204);
  const sent = new URLSearchParams(asked.find((u) => u.includes('bookmarks/add')).split(' ')[1]);
  assert.equal(sent.get('type'), 'history');
  assert.equal(sent.get('card_id'), '603');
  assert.equal(sent.get('id'), '34634269', 'already there: Lampa sends its bookmark id');
  assert.deepEqual(JSON.parse(sent.get('data')), { source: 'tmdb', genre_ids: [28], id: 603, title: 'The Matrix',
    original_title: 'The Matrix', poster_path: '/m.jpg', release_date: '1999-03-30', vote_average: 8.2,
    img: 'https://image.tmdb.org/t/p/w300/m.jpg' });
  cub(answers);
  assert.equal((await post('tv/1399')).status, 204);
  assert.equal(new URLSearchParams(asked.find((u) => u.includes('bookmarks/add')).split(' ')[1]).get('id'), '0');
  cub({ ...answers, 'bookmarks/add': undefined });
  assert.equal((await post('tv/1399')).status, 502, 'CUB refused');
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await post('tv/1399')).status, 401);
});

test('history: each title once a day it was played, newest first, in the stick\'s time zone; Lampa\'s points by hash', async () => {
  const e = mineEnv();
  const at = (iso) => Date.parse(iso);
  const point = (key, time, percent, updated, card = null, season = null, episode = null) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated, card, season, episode) VALUES (?, ?, 3000, ?, ?, ?, ?, ?)')
    .run(lampaHashOf(key), time, percent, updated, card, season, episode);
  point('15Dark Matter', 2900, 97, at('2026-10-27T19:00Z')); // Lampa's: 21:00 at UTC+2
  point('16Dark Matter', 2950, 98, at('2026-10-27T20:00Z'));
  point('17Dark Matter', 2990, 100, at('2026-10-27T22:30Z')); // 00:30 the next day there
  point('21Dark Matter', 3000, 100, at('2026-10-31T16:49Z'));
  point('22Dark Matter', 500, 16, at('2026-11-02T20:00Z'), 'tv_196322', 2, 2); // played here
  point('Top Gun: Maverick', 2800, 93, at('2026-11-01T19:25Z'), 'movie_361743');
  point('Star Wars', 3000, 100, 0); // Lampa's, before its points carried a time
  point('Never', 5, 0, at('2026-10-20T10:00Z')); // a release tried: left out
  point('Not in the history', 900, 30, at('2026-11-02T10:00Z'));
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'tv', at('2026-11-02T20:00Z'), { id: 196322, name: 'Тёмная материя' }),
      bm(2, 'history', 'movie', at('2026-11-02T18:00Z'), { id: 361743, title: 'Топ Ган: Мэверик', original_title: 'Top Gun: Maverick' }),
      bm(3, 'history', 'movie', at('2025-05-01T12:00Z'), { id: 11, title: 'Звёздные войны', original_title: 'Star Wars' }),
      bm(4, 'history', 'movie', at('2025-06-01T12:00Z'), { id: 12, title: 'Никогда', original_title: 'Never' }),
      bm(5, 'history', 'tv', at('2024-01-01T12:00Z'), { id: 196322, name: 'Тёмная материя' }),
      bm(6, 'book', 'movie', at('2026-11-02T21:00Z'), { id: 13, title: 'Закладка' }),
    ]),
    'tv/196322': { id: 196322, name: 'Dark Matter', original_name: 'Dark Matter', poster_path: '/d.jpg',
      seasons: [{ season_number: 1, episode_count: 9 }, { season_number: 2, episode_count: 10 }],
      last_episode_to_air: { season_number: 2, episode_number: 3 } },
    'movie/361743': { id: 361743, title: 'Top Gun: Maverick', release_date: '2022-05-21', poster_path: '/t.jpg' },
  };
  cub(answers);
  const res = await worker.fetch(new Request('https://w/mine/history?tz=120', { headers: lampa }), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const { items } = await res.json();
  assert.deepEqual(items.map(([t, c, what, left, lampaPlayed, hashes]) => [new Date(t).toISOString().slice(0, 16), c[2], what,
    left, lampaPlayed, hashes.length]), [
    ['2026-11-02T20:00', 'Dark Matter', 'S2 E2', 2500, 0, 1],
    ['2026-11-02T18:00', 'Top Gun: Maverick', '', -1, 0, 0], // CUB says played again, no point saved: nothing known
    ['2026-11-01T19:25', 'Top Gun: Maverick', '', 0, 0, 1],
    ['2026-10-31T16:49', 'Dark Matter', 'S2 E1', 0, 1, 1],
    ['2026-10-27T22:30', 'Dark Matter', 'S1 E7', 0, 1, 1],
    ['2026-10-27T20:00', 'Dark Matter', 'S1 E5 and E6', 0, 1, 2],
    ['2025-06-01T12:00', 'Никогда', '', -1, 0, 0], // no point: CUB's time, nothing known
    ['2025-05-01T12:00', 'Звёздные войны', '', 0, 1, 1], // no dated point: CUB's time
  ]);
  assert.deepEqual(items[0][5], [lampaHashOf('22Dark Matter')]);
  cub(answers);
  const utc = (await (await worker.fetch(new Request('https://w/mine/history', { headers: lampa }), e)).json()).items;
  assert.deepEqual(utc.filter(([, c]) => c[0] === 196322).map(([, , what]) => what), ['S2 E2', 'S2 E1', 'S1 E5 to E7'],
    'UTC: the 27th\'s three episodes on one day');
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await worker.fetch(new Request('https://w/mine/history', { headers: lampa }), e)).status, 401);
});

test('history: Mark unwatched puts its points back to the start, stamped now; Remove takes it out of CUB\'s history', async () => {
  const e = mineEnv();
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 2900, 3000, 97, 5)').run('123');
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 2900, 3000, 97, 5)').run('456');
  const post = (path, body, h = lampa) => worker.fetch(new Request('https://w/mine/' + path,
    { method: 'POST', headers: h, body: body && JSON.stringify(body) }), e);
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([bm(7, 'history', 'tv', 1, { id: 1399, name: 'Игра престолов' }),
      bm(8, 'book', 'tv', 2, { id: 1399, name: 'Игра престолов' }), bm(9, 'history', 'tv', 3, { id: 1399, name: 'Игра престолов' })]),
    'bookmarks/remove': { secuses: true },
    'tv/1399': { id: 1399, name: 'Game of Thrones', genres: [] },
  };
  cub(answers);
  const before = Date.now();
  assert.equal((await post('unwatch', { hashes: ['123'] })).status, 204);
  const rows = e.DB.raw.prepare('SELECT hash, time, percent, updated FROM timeline ORDER BY hash').all();
  assert.deepEqual(rows.map((r) => [r.hash, r.time, r.percent]), [['123', 0, 0], ['456', 2900, 97]]);
  assert.ok(rows[0].updated >= before, 'stamped now: Lampa takes it');
  cub(answers);
  assert.equal((await post('unwatch', { hashes: ['1; DROP'] })).status, 400);
  assert.equal((await post('unwatch', { hashes: [] })).status, 400);
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await post('unwatch', { hashes: ['456'] })).status, 401);
  cub({ ...answers, 'tv/1399': undefined }); // TMDB down: a removal doesn't need it
  assert.equal((await post('unhistory/tv/1399')).status, 204);
  assert.ok(!asked.some((u) => u.includes('themoviedb')), 'TMDB not asked');
  const removed = asked.filter((u) => u.includes('bookmarks/remove')).map((u) => new URLSearchParams(u.split(' ')[1]));
  assert.deepEqual(removed.map((p) => [p.get('type'), p.get('id'), JSON.parse(p.get('data')).name]),
    [['history', '7', 'Игра престолов'], ['history', '9', 'Игра престолов']], 'not the bookmark; the card CUB keeps');
});

test('mine/<mark>: kept in D1 per account and profile (CUB\'s marks need Premium); one at a time; none removes it', async () => {
  const e = mineEnv();
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'tv', 3, { id: 1399, name: 'Игра престолов' }), bm(2, 'history', 'movie', 2, { id: 7340, title: 'Кэрри' }),
      bm(3, 'history', 'tv', 1, { id: 196322, name: 'Тёмная материя' }),
    ]),
    'tv/1399': { id: 1399, name: 'Game of Thrones', poster_path: '/g.jpg' },
    'tv/196322': { id: 196322, name: 'Dark Matter', poster_path: '/d.jpg' },
  };
  const post = (path, h = lampa) => worker.fetch(new Request('https://w/mine/' + path, { method: 'POST', headers: h }), e);
  const titles = async () => { cub(answers); return (await (await getMine(e)).json()); };
  cub(answers);
  assert.equal((await post('scheduled/tv/1399')).status, 204);
  assert.ok(!asked.some((u) => u.includes('bookmarks/')), 'nothing asked of CUB');
  cub(answers);
  assert.equal((await post('thrown/movie/7340')).status, 204);
  let body = await titles();
  assert.deepEqual(body.rows.map(([t, c]) => [t, c.map((x) => x[2])]), [['Continue browsing', ['Dark Matter']], ['Finish later', ['Game of Thrones']]]);
  assert.deepEqual(body.marks, { tv_1399: 'scheduled', movie_7340: 'thrown' });
  cub(answers);
  await post('viewed/tv/1399'); // one at a time
  cub(answers);
  await post('none/movie/7340');
  body = await titles();
  assert.deepEqual(body.marks, { tv_1399: 'viewed' });
  assert.deepEqual(body.rows.map(([t]) => t), ['Continue browsing']);
  cub({ ...answers, 'users/get': { user: { id: 42 } } });
  assert.equal((await post('scheduled/tv/1399', { 'X-Cub-Token': 'other', 'X-Cub-Profile': '8' })).status, 204);
  assert.deepEqual((await titles()).marks, { tv_1399: 'viewed' }, 'another profile\'s marks are its own');
  assert.equal((await post('look/tv/1399')).status, 404, 'not one of the app\'s marks');
});

test('follow: a person\'s coming films (directed, or a lead) reach Coming up; each film once; unfollow; asked again daily', async () => {
  const e = mineEnv();
  const later = (days) => new Date(Date.now() + days * 86400e3).toISOString().slice(0, 10);
  const directed = (id, name, date) => ({ ...credit(id, 'movie', name, date, 0, 0), job: 'Director', character: undefined });
  const villeneuve = { id: 137427, name: 'Denis Villeneuve', known_for_department: 'Directing', combined_credits: { crew: [
    directed(3, 'Dune: Part Three', later(10)), { ...directed(4, 'A far one', later(200)), poster_path: null }, directed(5, 'Undated', ''),
    directed(1, 'Arrival', '2016-11-10')] } };
  const zendaya = { id: 505710, name: 'Zendaya', known_for_department: 'Acting', combined_credits: { cast: [
    credit(3, 'movie', 'Dune: Part Three', later(10), 0, 0, { order: 1 }), credit(6, 'movie', 'A small part', later(5), 0, 0, { order: 12 }),
    credit(7, 'movie', 'The Drama', later(20), 0, 0, { order: 0 })] } };
  const answers = { 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([]), 'person/137427': villeneuve, 'person/505710': zendaya };
  const post = (path, h = lampa) => worker.fetch(new Request('https://w/mine/' + path, { method: 'POST', headers: h }), e);
  cub(answers);
  assert.equal((await post('follow/137427')).status, 204);
  cub(answers);
  assert.equal((await post('follow/505710')).status, 204);
  cub(answers);
  const body = await (await getMine(e)).json();
  assert.deepEqual(body.follows.sort(), [137427, 505710]);
  assert.deepEqual(body.coming.map(([date, c, what, state]) => [date ? 'dated' : 'later', c[2], what.split(' · ')[0], state]), [
    ['dated', 'Dune: Part Three', "Denis Villeneuve's new film", 'film'], // once, by whoever comes first
    ['dated', 'The Drama', 'With Zendaya', 'film'],
    ['dated', 'A far one', "Denis Villeneuve's new film", 'film'], // past four weeks: its date too (the app's Later)
  ]);
  assert.equal(body.coming[2][0], later(200));
  assert.equal(body.coming[2][1][4], '', 'no poster yet: "", never null (the stick would ask for "null")');
  cub(answers);
  assert.equal((await post('unfollow/505710')).status, 204);
  cub(answers);
  assert.deepEqual((await (await getMine(e)).json()).follows, [137427]);
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await post('follow/1')).status, 401);
  // the hourly cron (not New in 4K's run): asked again once a day; a film not seen before is news (What's new)
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 0)").run();
  e.DB.raw.prepare('UPDATE follows SET t = 0').run();
  const hour = new Date(); hour.setUTCHours(10);
  cub({ 'person/137427': { ...villeneuve, combined_credits: { crew: [directed(3, 'Dune: Part Three', later(10)),
    directed(8, 'Announced', '2027-12-17')] } } });
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: hour.getTime() }, { ...e, GRADES: undefined });
  const row = e.DB.raw.prepare('SELECT coming, known, t FROM follows').get();
  assert.deepEqual(JSON.parse(row.coming).map(([, c]) => c[2]), ['Dune: Part Three', 'Announced']);
  assert.deepEqual(JSON.parse(row.known).sort(), [3, 4, 8], 'the films seen, before and now');
  assert.ok(row.t > 0);
  cub(answers);
  const { news } = await (await getMine(e)).json();
  assert.deepEqual(news.map(([t, c, head, line]) => [typeof t, c[2], head, line]),
    [['number', 'Announced', 'Denis Villeneuve', 'New film: Announced · 17 Dec 2027']], 'Dune: Part Three was known');
  cub({});
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: hour.getTime() }, { ...e, GRADES: undefined });
  assert.ok(!asked.some((u) => u.includes('person/')), 'not again the same day');
  // TMDB failing for one: stamped all the same, so it doesn't hold the others back every hour
  e.DB.raw.prepare('UPDATE follows SET t = 0').run();
  cub({});
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: hour.getTime() }, { ...e, GRADES: undefined });
  assert.ok(e.DB.raw.prepare('SELECT t FROM follows').get().t > 0);
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM news').get().n, 1, 'once');
  cub(answers);
  assert.equal((await post('follow/137427')).status, 204, 'followed again (another device)');
  assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT known FROM follows').get().known).sort(), [3, 4, 8], 'what was seen kept');
});

// Lampa's Utils.hash, as the app's Timeline.key: Java's String.hashCode, positive.
function lampaHashOf(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return String(Math.abs(h));
}
test('Lampa\'s hash: the same keys as Lampa and the app (TimelineTest)', () => {
  assert.equal(lampaHashOf('The Dark Knight'), '13906648'); // TimelineTest's, which matches Lampa's timeline
});

// Series: DDD gets the episode asked for and the ones after it as a playlist of this worker's /stream addresses.
const season = {
  id: 11, hash: H, download_present: true, progress: 1,
  files: [
    { id: 5, name: 'Foundation S01/Foundation.S01E10.mkv', short_name: 'Foundation.S01E10.mkv', size: 3e9 },
    { id: 4, name: 'Foundation S01/Foundation.S01E09.mkv', short_name: 'Foundation.S01E09.mkv', size: 3e9 },
    { id: 3, name: 'Foundation S01/Foundation.S01E08.mkv', short_name: 'Foundation.S01E08.mkv', size: 3e9 },
    { id: 7, name: 'Foundation S01/Foundation.S01E10.sample.mkv', short_name: 'Foundation.S01E10.sample.mkv', size: 1e7 },
    { id: 6, name: 'Foundation S01/Foundation.S02E01.mkv', short_name: 'Foundation.S02E01.mkv', size: 3e9 },
  ],
};
const seasonEnv = () => ({ ...playEnv, DB: d1() });
const series = (e, q) => worker.fetch(new Request(`https://w/play/${H}?${q}`, { headers: stick }), e).then((r) => r.json());

test('play a series\' episode: DDD\'s playlist from it on, in order, Lampa\'s keys, samples left out', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: season } });
  const e = seasonEnv();
  const res = await series(e, 'file=1&name=Foundation.S01E09.mkv&tl=1&series=Foundation');
  assert.deepEqual(res.playlist.map(([s, ep, key, name]) => [s, ep, key, name]), [
    [1, 9, lampaHashOf('19Foundation'), 'Foundation.S01E09.mkv'],
    [1, 10, lampaHashOf('110Foundation'), 'Foundation.S01E10.mkv'],
    [2, 1, lampaHashOf('21Foundation'), 'Foundation.S02E01.mkv'],
  ]);
  assert.equal(res.url, res.playlist[0][4], 'DDD starts on the episode asked for');
  assert.ok(res.playlist[1][4].startsWith(`https://w/stream/11/5?tl=${lampaHashOf('110Foundation')}&prev=${lampaHashOf('19Foundation')}&sig=`));
  const again = await series(e, 'file=1&name=Foundation.S01E09.mkv&tl=1&series=Foundation');
  assert.deepEqual(again.playlist, res.playlist, 'the same addresses every time: DDD keeps its resume point per address');
  // a film, or no series asked: one link as before
  assert.equal((await series(e, 'file=1&name=Foundation.S01E09.mkv')).playlist, undefined);
});

test('play a film &ask: its torrent and file too; the home server\'s own signed /stream address of them is answered', async () => {
  torbox(ready);
  const e = seasonEnv();
  assert.equal((await series(e, 'file=1')).stream, undefined, 'not asked');
  const { url, stream } = await series(e, 'file=1&ask=1');
  assert.equal(url, 'https://store.torbox.app/dl/xyz', 'DDD still gets TorBox\'s link');
  assert.match(stream, /^\d+\/\d+$/);
  torbox(ready);
  const sig = createHmac('sha256', 'stick-token').update(`${stream}//`).digest('hex').slice(0, 32); // ask.py's stream_url
  const res = await worker.fetch(new Request(`https://w/stream/${stream}?tl=&prev=&sig=${sig}`, { headers: { Range: 'bytes=1-1' } }), e);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), url);
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM timeline').get().n, 0, 'nothing marked watched');
});

test('stream: TorBox\'s link for an address /play made; any other → 403, TorBox asked nothing', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: season } });
  const e = seasonEnv();
  const next = (await series(e, 'name=Foundation.S01E09.mkv&series=Foundation')).playlist[1][4];
  torbox(ready);
  const res = await worker.fetch(new Request(next), e);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://store.torbox.app/dl/xyz');
  assert.ok(asked.some((u) => u.includes('torrent_id=11&file_id=5')));
  for (const bad of [next.replace('sig=', 'sig=0'), next.replace('/stream/11/5', '/stream/11/6'), next.replace(/tl=\d+/, 'tl=1')]) {
    torbox(ready);
    assert.equal((await worker.fetch(new Request(bad), e)).status, 403, bad);
    assert.deepEqual(asked, []);
  }
});

test('stream: the next episode\'s first ask marks the one streamed before it watched; seeks and cold starts don\'t', async () => {
  const stored = new Map();
  globalThis.caches = { default: {
    match: async (req) => stored.get(req.url)?.clone(),
    put: async (req, res) => { stored.set(req.url, res); },
  } };
  try {
    torbox({ ...ready, 'mylist?id': { success: true, data: season } });
    const e = seasonEnv();
    const list = (await series(e, 'name=Foundation.S01E09.mkv&series=Foundation')).playlist;
    const percent = (key) => e.DB.raw.prepare('SELECT percent FROM timeline WHERE hash = ?').get(key)?.percent;
    torbox(ready);
    const ask = (url, range) => worker.fetch(new Request(url, { headers: range ? { Range: range } : {} }), e);
    await ask(list[0][4]); // S1E9 starts (/play kept its link: no TorBox call)
    assert.deepEqual(asked, []);
    await ask(list[2][4], 'bytes=0-'); // S2E1 by hand: S1E10 never streamed
    assert.equal(percent(list[1][2]), undefined);
    await ask(list[1][4], 'bytes=5000000-'); // a seek into S1E10 isn't its start
    assert.equal(percent(list[0][2]), undefined);
    await ask(list[1][4]); // DDD goes on to S1E10: S1E9 watched
    assert.equal(percent(list[0][2]), 100);
  } finally {
    delete globalThis.caches;
  }
});

// Skip times: IntroDB (IMDb id) and TheIntroDB (TMDB id) merged into DDD's "segments" format, kept in D1.
// Foundation S1 E9 as both answered on 2026-10-31: they differ on the intro's end (84 s / 58.9 s).
let keys = []; // the Authorization each was asked with
function skipAnswers(byHost) {
  asked = [];
  keys = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    keys.push(new Headers(init?.headers).get('Authorization'));
    const u = new URL(url);
    const body = byHost[u.hostname]?.(u.searchParams);
    return body === undefined ? new Response('down', { status: 500 })
      : body === null ? new Response('{"error":"Not found"}', { status: 404 }) : new Response(JSON.stringify(body));
  };
}
const foundation = {
  'api.introdb.app': (q) => (q.get('episode') === '9' ? {
    intro: { start_ms: 0, end_ms: 84000 }, recap: null, outro: { start_ms: 3390000, end_ms: 3451000 } } : null),
  'api.theintrodb.org': (q) => (q.get('episode') === '9' ? {
    intro: [{ start_ms: null, end_ms: 58867 }], credits: [{ start_ms: 3395489, end_ms: null }] } : { intro: [] }),
};
const skip = (path, headers = stick) => worker.fetch(new Request(`https://w/segments/${path}`, { headers }), skipEnv);
let skipEnv;

test('segments: the intro that ends first, the credits that start last; episodes with none left out', async () => {
  skipEnv = { ...playEnv, DB: d1() };
  skipAnswers(foundation);
  const res = await skip('tv/93740/tt0804484?e=1:9,1:10');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { '1:9': 'intro:0-58867;credits:3395489-' });
  assert.equal(asked.length, 4);
  assert.ok(asked.includes('https://api.introdb.app/segments?imdb_id=tt0804484&season=1&episode=9'));
  assert.ok(asked.includes('https://api.theintrodb.org/v4/media?tmdb_id=93740&season=1&episode=9'));
  // again: both from D1, the one with none too (a day)
  skipAnswers({});
  assert.deepEqual(await (await skip('tv/93740/tt0804484?e=1:9,1:10')).json(), { '1:9': 'intro:0-58867;credits:3395489-' });
  assert.equal(asked.length, 0);
});

test('segments: a film under "0:0", a recap, an end before the next scene; not kept while one is down', async () => {
  skipEnv = { ...playEnv, DB: d1() };
  skipAnswers({
    'api.introdb.app': () => ({ intro: null, recap: { start_ms: 95000, end_ms: 259000 },
      outro: { start_ms: 10452995, end_ms: 10822200 } }),
  }); // TheIntroDB down
  assert.deepEqual(await (await skip('movie/872585/tt15398776')).json(),
    { '0:0': 'recap:95000-259000;credits:10452995-10822200' });
  assert.equal(asked[0], 'https://api.introdb.app/segments?imdb_id=tt15398776&is_movie=true');
  assert.equal(asked[1], 'https://api.theintrodb.org/v4/media?tmdb_id=872585');
  assert.equal(skipEnv.DB.raw.prepare('select count(*) n from segments').get().n, 0); // asked again next time
  skipAnswers({});
  assert.deepEqual(await (await skip('tv/1/tt1?e=2:1')).json(), {});
  assert.equal(skipEnv.DB.raw.prepare('select count(*) n from segments').get().n, 0);
});

test('segments: the stick only, 6 episodes at most, nonsense ones dropped', async () => {
  skipEnv = { ...playEnv, DB: d1() };
  skipAnswers(foundation);
  assert.equal((await skip('tv/93740/tt0804484?e=1:9', {})).status, 403);
  skipEnv.THEINTRODB_API_KEY = 'tidb-key';
  assert.equal(asked.length, 0);
  await skip('tv/93740/tt0804484?e=1:1,1:2,x,1:3,1:4,1:5,1:6,1:7');
  assert.equal(asked.length, 12);
  assert.equal(keys.filter((k) => k === 'Bearer tidb-key').length, 6); // TheIntroDB's, with the key
});

// Our own intro times (intro-detect.py on a Mac at home) beat the community's, per release; missing ones queue a job.
test('segments: our own intro for the release played wins; episodes without one queue a job', async () => {
  skipEnv = { ...playEnv, DB: d1() };
  skipAnswers(foundation);
  const asks = (q) => skip(`tv/93740/tt0804484?e=1:9,1:10&h=${H}&f=8&n=Foundation.S01E09.mkv&o=Foundation${q}`);
  assert.deepEqual(await (await asks('')).json(), { '1:9': 'intro:0-58867;credits:3395489-' });
  const job = skipEnv.DB.raw.prepare('SELECT key, file, name, series FROM intro_jobs').all();
  assert.deepEqual(job.map((j) => ({ ...j })), [{ key: `${H}/1/9`, file: 8, name: 'Foundation.S01E09.mkv', series: 'Foundation' }]);
  // the detector takes it, finds S1 E9's titles at 31.8-113.9 s and none in E10 (the finale's own opening): 0-0
  const jobs = await (await worker.fetch(new Request('https://w/segments/jobs', { headers: stick }), skipEnv)).json();
  assert.deepEqual(jobs.jobs.map((j) => [j.key, j.have]), [[`${H}/1/9`, []]]);
  const own = (body, token = stick) => worker.fetch(new Request('https://w/segments/own', {
    method: 'POST', headers: { ...token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), skipEnv);
  assert.equal((await own({ intros: [] }, {})).status, 403);
  assert.equal((await own({ intros: [{ hash: H, season: 1, episode: 9, start: 31800, end: 113900, recap: 31800 },
    { hash: H, season: 1, episode: 8, start: 20000, end: 100000, recap: 25000 }, // a recap past the intro: none
    { hash: H, season: 1, episode: 10, start: 0, end: 0 }, { hash: H, season: 1, episode: 1, start: 5, end: 5 },
    { hash: 'x', season: 1, episode: 1, start: 0, end: 1 }, null],
    done: [`${H}/1/9`] })).status, 204);
  assert.equal(skipEnv.DB.raw.prepare('SELECT count(*) n FROM intro_jobs').get().n, 0);
  skipAnswers(foundation);
  assert.deepEqual(await (await asks('')).json(), { '1:9': 'recap:0-31800;intro:31800-113900;credits:3395489-' });
  assert.equal(skipEnv.DB.raw.prepare('SELECT count(*) n FROM intros').get().n, 3, 'E8, E9 and E10\'s none; not 5-5');
  assert.equal(skipEnv.DB.raw.prepare(`SELECT recap_ms FROM intros WHERE key = '${H}/1/8'`).get().recap_ms, null);
  assert.equal(skipEnv.DB.raw.prepare('SELECT count(*) n FROM intro_jobs').get().n, 0, 'nothing left to find');
  // another release of the same episodes: the community's again
  assert.deepEqual(await (await skip(`tv/93740/tt0804484?e=1:9&h=${'cd'.repeat(20)}`)).json(), { '1:9': 'intro:0-58867;credits:3395489-' });
});

test('play ?probe: links that mark nothing watched, and /stream answers them', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: season } });
  const e = seasonEnv();
  const res = await series(e, 'file=1&name=Foundation.S01E09.mkv&series=Foundation&probe=1');
  assert.deepEqual(res.playlist.map(([s, ep]) => [s, ep]).slice(-3), [[1, 9], [1, 10], [2, 1]], 'the whole torrent');
  const e10 = res.playlist.find(([s, ep]) => s === 1 && ep === 10)[4];
  assert.ok(e10.startsWith('https://w/stream/11/5?tl=&prev=&sig='), e10);
  torbox(ready);
  assert.equal((await worker.fetch(new Request(e10), e)).status, 302);
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM timeline').get().n, 0);
});

// Voice search: the stick's token only; Nova-3 hears the WAV, TMDB checks what was understood.
const voiceEnv = (ai) => ({ ...env, PLAY_TOKEN: 'stick-token', AI: { calls: [], async run(model, input) { this.calls.push([model, input]); return ai(model, input); } } });
const voice = (path, body, e, token = 'stick-token') => worker.fetch(new Request(`https://w/voice/${path}`, {
  method: 'POST', body, headers: { 'X-Play-Token': token, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) } }), e);

test('voice/hear: the WAV goes to Nova-3 as it came; the transcript back; no token or no audio → nothing asked', async () => {
  const e = voiceEnv(() => ({ results: { channels: [{ alternatives: [{ transcript: ' Покажи Интерстеллар. ' }] }] } }));
  const wav = new Uint8Array(3200);
  assert.equal((await voice('hear', wav, e, 'wrong')).status, 403);
  assert.equal((await voice('hear', new Uint8Array(10), e)).status, 413);
  assert.equal(e.AI.calls.length, 0);
  const res = await voice('hear', wav, e);
  assert.deepEqual(await res.json(), { text: 'Покажи Интерстеллар.' });
  const [model, input] = e.AI.calls[0];
  assert.equal(model, '@cf/deepgram/nova-3');
  assert.equal(input.audio.contentType, 'audio/wav');
  assert.equal((await new Response(input.audio.body).arrayBuffer()).byteLength, 3200);
});

test('voice/find: Claude\'s guesses checked on TMDB by year (any year when none), confidence 0-100; one sure title opens', async () => {
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const q = u.searchParams.get('query'), year = u.searchParams.get('year');
    const films = {
      Interstellar: [{ id: 157336, title: 'Interstellar', release_date: '2014-11-05', poster_path: '/i.jpg', vote_average: 8.4 }],
      Interstellar2: [{ id: 1, title: 'Interstellar 2', release_date: '2030-01-01', poster_path: '/x.jpg' }],
    };
    if (u.pathname === '/3/search/movie') return Response.json({ results: (year && q === 'Interstellar2') ? [] : films[q] || [] });
    return new Response('down', { status: 500 });
  };
  const e = voiceEnv(() => assert.fail('Claude understood it: no model here'));
  const ask = (understood) => voice('find', JSON.stringify({ text: 'Покажи Интерстеллар', understood }), e).then((r) => r.json());
  const one = await ask({ intent: 'title', candidates: [{ title: 'Interstellar', year: 2014, type: 'movie', confidence: 0.97 }] });
  assert.deepEqual(one, { intent: 'title', by: 'claude', open: true,
    results: [[157336, 'movie', 'Interstellar', '2014', '/i.jpg', 84, '', 97]] });
  // found only without its year, 16 years off: half as sure; a guess TMDB doesn't know is left out; two close ones
  const two = await ask({ intent: 'describe', candidates: [{ title: 'Interstellar', year: 2014, type: 'movie', confidence: 0.6 },
    { title: 'Interstellar2', year: 2014, type: 'movie', confidence: 0.8 }, { title: 'Nothing', year: 1990, type: 'movie', confidence: 0.9 }] });
  assert.deepEqual(two.results.map((c) => [c[0], c[7]]), [[157336, 60], [1, 40]]);
  assert.equal(two.open, false);
  // an exact title Claude rates 80 beside a same-name one at 10 (Foundation the series, the film): opens
  const named = await ask({ intent: 'title', candidates: [{ title: 'Interstellar', year: 2014, type: 'movie', confidence: 0.8 },
    { title: 'Interstellar2', year: 2030, type: 'movie', confidence: 0.1 }] });
  assert.deepEqual([named.open, named.results.map((c) => c[7])], [true, [80, 10]]);
});

test('voice/find: a recommendation = the picks, then TMDB discover by its keywords, genres, years, family (PG); each once', async () => {
  const discovered = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/search/keyword') return Response.json({ results: [{ id: { robot: 14544, android: 310 }[u.searchParams.get('query')] }] });
    if (u.pathname === '/3/search/movie') return Response.json({ results: [{ id: 1184918, title: 'The Wild Robot', release_date: '2024-09-12', poster_path: '/w.jpg' }] });
    if (u.pathname === '/3/discover/movie') {
      discovered.push(u.searchParams);
      return Response.json({ results: [{ id: 1184918, title: 'The Wild Robot', release_date: '2024-09-12', poster_path: '/w.jpg' },
        { id: 2, title: 'Robo', release_date: '2025-01-01', poster_path: '/r.jpg' }, { id: 3, title: 'No poster' }] });
    }
    return new Response('down', { status: 500 });
  };
  const year = new Date().getUTCFullYear();
  const e = voiceEnv(() => null);
  const res = await (await voice('find', JSON.stringify({ text: 'new film about robots for the family', understood: {
    intent: 'recommend', candidates: [{ title: 'The Wild Robot', year: 2024, type: 'movie', confidence: 0.9 }],
    discover: { type: 'movie', keywords: ['robot', 'android'], genres: ['Animation', 'Family', 'Nonsense'], from: year - 2, to: year + 3, family: true } } }), e)).json();
  assert.deepEqual(res.results.map((c) => [c[0], c[7]]), [[1184918, 90], [2, -1]]);
  assert.equal(res.open, false); // a recommendation never opens by itself
  const p = discovered[0];
  assert.equal(p.get('with_keywords'), '14544|310');
  assert.equal(p.get('with_genres'), '16|10751');
  assert.equal(p.get('primary_release_date.gte'), `${year - 2}-01-01`);
  assert.equal(p.get('primary_release_date.lte'), new Date().toISOString().slice(0, 10)); // nothing not out yet
  assert.equal(p.get('certification.lte'), 'PG');
  assert.equal(p.get('vote_count.gte'), '20'); // new ones have few votes yet
});

test('voice/find: no Claude answer → the free model reads the text (the shared prompt, today\'s date); nothing → 502', async () => {
  globalThis.fetch = async () => Response.json({ results: [{ id: 286217, title: 'The Martian', release_date: '2015-09-30', poster_path: '/m.jpg' }] });
  const e = voiceEnv(() => ({ response: 'Sure! ```json\n{"intent": "describe", "candidates": [{"title": "The Martian", "year": 2015, "type": "movie", "confidence": 0.99}], "discover": null}\n```' }));
  const res = await (await voice('find', JSON.stringify({ text: 'фильм где мужик на Марсе выращивает картошку' }), e)).json();
  assert.deepEqual([res.by, res.open, res.results[0][0], res.results[0][7]], ['workers-ai', true, 286217, 99]);
  const [model, input] = e.AI.calls[0];
  assert.equal(model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.ok(input.messages[0].content.includes(`Today is ${new Date().toISOString().slice(0, 10)}.`));
  assert.equal(input.messages[1].content, 'фильм где мужик на Марсе выращивает картошку');
  assert.equal((await voice('find', JSON.stringify({ text: 'hmm' }), voiceEnv(() => ({ response: 'no idea' })))).status, 502);
  assert.equal((await voice('find', JSON.stringify({ text: 'x' }), e, 'wrong')).status, 403);
});

test('the app\'s screens need the stick\'s token (they spend the TMDB key); the plugin\'s routes and CORS preflights don\'t', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [] } });
  for (const path of ['home', 'search?q=dune', 'season/1396/1', 'person/1', 'find/tt0133093', 'discover/thriller']) {
    const none = await worker.fetch(new Request('https://w/' + path), env);
    assert.equal(none.status, 403, path);
    assert.equal(none.headers.get('Access-Control-Allow-Origin'), '*');
    const wrong = await worker.fetch(new Request('https://w/' + path, { headers: { 'X-Play-Token': 'nope' } }), env);
    assert.equal(wrong.status, 403, path);
  }
  assert.deepEqual(asked, [], 'TMDB was never asked');
  assert.equal((await worker.fetch(new Request('https://w/home', { method: 'OPTIONS' }), env)).status, 204);
  assert.equal((await worker.fetch(new Request('https://w/genre/horror', { headers: tv }), env)).status, 404, 'no /genre any more');
});

test('find: a title by its IMDb id (films first), null when TMDB has none', async () => {
  tmdbAnswers({ 'find/tt0133093': { movie_results: [{ id: 603, title: 'The Matrix', release_date: '1999-03-31',
    poster_path: '/m.jpg', vote_average: 8.2 }], tv_results: [] },
  'find/tt0903747': { movie_results: [], tv_results: [{ id: 1396, name: 'Breaking Bad', first_air_date: '2008-01-20',
    poster_path: '/b.jpg' }] }, 'find/tt0000001': { movie_results: [], tv_results: [] } });
  const find = async (id) => (await worker.fetch(new Request('https://w/find/' + id, { headers: tv }), env)).json();
  assert.deepEqual((await find('tt0133093')).card.slice(0, 4), [603, 'movie', 'The Matrix', '1999']);
  assert.deepEqual((await find('tt0903747')).card.slice(0, 2), [1396, 'tv']);
  assert.equal((await find('tt0000001')).card, null);
  assert.ok(asked[0].includes('external_source=imdb_id'));
});

test('discover: a genre with filters, one TMDB page; decade, country, score and sort reach TMDB; nonsense ones don\'t', async () => {
  const queries = [];
  globalThis.fetch = async (url) => {
    queries.push(new URL(url));
    return new Response(JSON.stringify({ total_pages: 900, results: [
      { id: 1, title: 'Prisoners', release_date: '2013-09-20', poster_path: '/p.jpg', vote_average: 8.1 },
      { id: 2, title: 'No poster', poster_path: null }] }));
  };
  const ask = async (q) => worker.fetch(new Request('https://w/discover/thriller' + q, { headers: tv }), env);
  const o = await (await ask('?years=2010&country=US&score=70&sort=best&page=2')).json();
  assert.deepEqual(o.cards.map((c) => c[2]), ['Prisoners']);
  assert.equal(o.pages, 500, 'TMDB gives 500 pages at most');
  const p = queries[0].searchParams;
  assert.equal(queries[0].pathname, '/3/discover/movie');
  assert.deepEqual([p.get('with_genres'), p.get('primary_release_date.gte'), p.get('primary_release_date.lte'),
    p.get('with_origin_country'), p.get('vote_average.gte'), p.get('sort_by'), p.get('vote_count.gte'), p.get('page')],
  ['53', '2010-01-01', '2019-12-31', 'US', '7', 'vote_average.desc', '300', '2']);
  await ask('?type=tv&years=older&country=us&score=7&sort=new');
  const t = queries[1].searchParams;
  assert.equal(queries[1].pathname, '/3/discover/tv');
  assert.deepEqual([t.get('with_keywords'), t.get('first_air_date.lte'), t.get('with_origin_country'), t.get('vote_average.gte'),
    t.get('sort_by')], ['316362', '1979-12-31', null, null, 'first_air_date.desc']);
  assert.equal((await ask('x'.replace('x', '') + '?type=movie').then((r) => r.status)), 200);
  assert.equal((await worker.fetch(new Request('https://w/discover/kids', { headers: tv }), env)).status, 404, 'no Kids genre for films');
  for (const sort of ['constructor', '__proto__', 'toString']) assert.equal((await ask('?sort=' + sort)).status, 200, sort);
});

test('torbox: the account\'s plan and torrents, for the stick only; TorBox down → 502', async () => {
  const e = { ...env, TORBOX_API_KEY: 'k', PLAY_TOKEN: 'stick-token' };
  globalThis.fetch = async (url) => new Response(JSON.stringify(String(url).includes('/user/me') ? { data: { plan: 2 } }
    : { data: [{ id: 1 }, { id: 2 }] }));
  const get = (h) => worker.fetch(new Request('https://w/torbox', { headers: h }), e);
  assert.deepEqual(await (await get({ 'X-Play-Token': 'stick-token' })).json(), { plan: 'Pro', torrents: 2 });
  assert.equal((await get({})).status, 403);
  globalThis.fetch = async () => new Response('down', { status: 503 });
  assert.equal((await get({ 'X-Play-Token': 'stick-token' })).status, 502);
});

test('torbox/drop: the torrent with that hash leaves the account, for the stick only; not there → deleted false', async () => {
  const e = { ...env, TORBOX_API_KEY: 'k', PLAY_TOKEN: 'stick-token' };
  const drop = (h, hash = 'ab'.repeat(20)) => worker.fetch(new Request(`https://w/torbox/drop/${hash}`, { method: 'POST',
    headers: h }), e);
  torbox({ mylist: { success: true, data: [{ id: 5, hash: 'cd'.repeat(20) }, { id: 7, hash: 'AB'.repeat(20) }] },
    controltorrent: { success: true } });
  e.DB = d1();
  e.DB.raw.prepare('INSERT INTO added (hash, id, t) VALUES (?, 7, 1)').run('ab'.repeat(20));
  assert.deepEqual(await (await drop({ 'X-Play-Token': 'stick-token' })).json(), { deleted: true });
  assert.deepEqual(e.DB.raw.prepare('SELECT id FROM added').all(), [], 'the night has nothing left to drop');
  assert.deepEqual(JSON.parse(asked.at(-1)), { torrent_id: 7, operation: 'delete' });
  assert.deepEqual(await (await drop({ 'X-Play-Token': 'stick-token' }, 'ef'.repeat(20))).json(), { deleted: false });
  assert.equal((await drop({})).status, 403);
  torbox({ mylist: { success: false, error: 'AUTH_ERROR' } });
  assert.equal((await drop({ 'X-Play-Token': 'stick-token' })).status, 502, 'a refused list is not an empty account');
  torbox({ mylist: { success: true, data: [{ id: 7, hash: 'ab'.repeat(20) }] }, controltorrent: { success: false } });
  assert.equal((await drop({ 'X-Play-Token': 'stick-token' })).status, 502, 'TorBox refused: not reported as done');
});

test('streams addon: none set → 503 (no fallback in the app); /addon gives its address to the stick only', async () => {
  assert.equal((await worker.fetch(new Request('https://w/streams/movie/tt1'), streamsEnv)).status, 403, 'no token');
  const none = await worker.fetch(new Request('https://w/streams/movie/tt1', { headers: tv }), { ...streamsEnv, STREAM_ADDON: '' });
  assert.equal(none.status, 503);
  const e = { ...env, PLAY_TOKEN: 'stick-token' };
  assert.equal((await worker.fetch(new Request('https://w/addon'), e)).status, 403);
  const a = await worker.fetch(new Request('https://w/addon', { headers: { 'X-Play-Token': 'stick-token' } }), e);
  assert.equal(a.status, 200);
  assert.equal(await a.text(), 'https://torrentio.strem.fun/');
});

test('pass-through: off unless PASS_THROUGH=1; TorBox only gets the key, other hosts are refused, CORS on every answer', async () => {
  const off = await worker.fetch(new Request('https://w/?url=' + encodeURIComponent('https://api.torbox.app/v1/x')), env);
  assert.equal(off.status, 404);
  assert.equal((await worker.fetch(new Request('https://w/mdblist/movie/603'), env)).status, 404, 'the plugin\'s scores too');
  const on = { ...env, PASS_THROUGH: '1' };
  let sent;
  globalThis.fetch = async (url, init) => { sent = [String(url), new Headers(init.headers)]; return new Response('ok'); };
  const ok = await worker.fetch(new Request('https://w/?url=' + encodeURIComponent('https://api.torbox.app/v1/x'),
    { headers: { 'X-Api-Key': 'k', Cookie: 'c=1', Accept: 'application/json' } }), on);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(sent[0], 'https://api.torbox.app/v1/x');
  assert.equal(sent[1].get('Authorization'), 'Bearer k');
  assert.equal(sent[1].get('cookie'), null);
  assert.equal(sent[1].get('accept'), 'application/json');
  const parser = await worker.fetch(new Request('https://w/?url=' + encodeURIComponent('https://jacred.xyz/api'),
    { headers: { 'X-Api-Key': 'k' } }), on);
  assert.equal(parser.status, 200);
  assert.equal(sent[1].get('Authorization'), null);
  const other = await worker.fetch(new Request('https://w/?url=' + encodeURIComponent('https://evil.example/')), on);
  assert.equal(other.status, 400);
  sent = null;
  const plain = await worker.fetch(new Request('https://w/?url=' + encodeURIComponent('http://api.torbox.app/v1/x'),
    { headers: { 'X-Api-Key': 'k' } }), on);
  assert.equal(plain.status, 400, 'https only: the key never goes out in the clear');
  assert.equal(sent, null);
  assert.equal(other.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal((await worker.fetch(new Request('https://w/'), on)).status, 400);
  const torbox = 'https://w/?url=' + encodeURIComponent('https://api.torbox.app/v1/x');
  globalThis.fetch = async (url, init) => new Response(await new Response(init.body).text(), { status: 401,
    headers: { 'X-Up': '1' } });
  const refused = await worker.fetch(new Request(torbox, { method: 'POST', body: 'a=1' }), on);
  assert.deepEqual([refused.status, refused.headers.get('X-Up'), refused.headers.get('Access-Control-Allow-Origin'),
    await refused.text()], [401, '1', '*', 'a=1'], "TorBox's answer as it came, the body passed on, CORS added");
  globalThis.fetch = async () => { throw new Error('reset'); };
  const down = await worker.fetch(new Request(torbox), on);
  assert.deepEqual([down.status, down.headers.get('Access-Control-Allow-Origin')], [502, '*']);
  const pre = await worker.fetch(new Request(torbox, { method: 'OPTIONS',
    headers: { 'Access-Control-Request-Headers': 'x-api-key' } }), on);
  assert.deepEqual([pre.status, pre.headers.get('Access-Control-Allow-Headers')], [204, 'x-api-key']);
});

// Audio: a release's tracks read from its file's first bytes (GET /audio, and after Play), for the source rows' chips.
// Synthetic MKV and MP4 files served by Range like TorBox's CDN; TorBox's API as in play.
const cat = (...parts) => {
  const all = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const be = (n, width) => Uint8Array.from({ length: width }, (_, i) => Math.floor(n / 256 ** (width - 1 - i)) % 256);
// Matroska: an element with an 8-byte size; ids as written (0x1A45DFA3)
const el = (id, ...kids) => {
  const data = cat(...kids);
  return cat(be(id, Math.ceil(Math.log2(id + 1) / 8)), Uint8Array.of(0x01), be(data.length, 7), data);
};
const elUint = (id, n) => el(id, Uint8Array.of(n));
const block = (track, frame) => el(0xa3, Uint8Array.of(0x80 | track, 0, 0, 0x80), frame);
// E-AC-3 5.1 syncframe head (strmtyp 0, fscod 0, numblkscod 3, acmod 7, lfe) with or without addbsi = JOC
function eac3(joc) {
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  put(0x0b77, 16); put(0, 2); put(0, 3); put(0x2ff, 11); put(0, 2); put(3, 2); put(7, 3); put(1, 1); put(16, 5); put(31, 5);
  put(0, 1); put(0, 1); put(0, 1); // compre, mixmdate, infomdate
  put(joc ? 1 : 0, 1);
  if (joc) { put(1, 6); put(1, 8); }
  const out = new Uint8Array(Math.ceil(bits.length / 8) + 8);
  bits.forEach((b, i) => { out[i >> 3] |= b << (7 - (i & 7)); });
  return out;
}
// TrueHD access unit: major sync, signature 0xB752, substream_info bit 7 = the 16-channel (Atmos) presentation
const truehd = (atmos) => Uint8Array.of(0x10, 0, 0, 0, 0xf8, 0x72, 0x6f, 0xba, 0, 0, 0, 0, 0xb7, 0x52, 0, 0, 0, 0, 0, 0,
  0x40, atmos ? 0xfc : 0x0c, 0, 0);
const mkvFilm = (dub = 'Дубляж', original = 'Original', dubFrame = eac3(true), originalFrame = truehd(true)) => cat(
  el(0x1a45dfa3, el(0x4282, 'matroska')),
  el(0x18538067,
    el(0x1549a966, el(0x4d80, 'test')),
    el(0x1654ae6b,
      el(0xae, elUint(0xd7, 1), elUint(0x83, 1), el(0x86, 'V_MPEGH/ISO/HEVC')),
      el(0xae, elUint(0xd7, 2), elUint(0x83, 2), el(0x86, 'A_EAC3'), el(0x22b59c, 'rus'), el(0x536e, dub),
        el(0xe1, elUint(0x9f, 6))),
      el(0xae, elUint(0xd7, 3), elUint(0x83, 2), el(0x86, 'A_TRUEHD'), el(0x22b59c, 'eng'), el(0x536e, original),
        el(0xe1, elUint(0x9f, 8))),
      el(0xae, elUint(0xd7, 4), elUint(0x83, 2), el(0x86, 'A_DTS'), el(0x22b59c, 'ukr'), el(0x22b59d, 'uk-UA'),
        el(0xe1, elUint(0x9f, 6))),
      el(0xae, elUint(0xd7, 5), elUint(0x83, 2), el(0x86, 'A_AC3'), el(0x536e, 'Commentary'), el(0xe1, elUint(0x9f, 2)))),
    el(0x1f43b675, el(0xbf, new Uint8Array(4)), elUint(0xe7, 0), // CRC-32 first, as ffmpeg's muxer writes
      block(1, new Uint8Array(300 * 1024)), // a key frame past the first 256 KB read: stepped over, not read
      block(2, dubFrame),
      block(3, originalFrame),
      block(4, Uint8Array.of(0x7f, 0xfe, 0x80, 0x01, 0, 0, 0, 0, 0x64, 0x58, 0x20, 0x25)), // DTS core + HD substream
      block(5, new Uint8Array(16)))));
// MP4: boxes; moov after a 300 KB mdat (not in the first read), each trak's sample tables 200 KB
const box = (type, ...kids) => {
  const data = cat(...kids);
  return cat(be(data.length + 8, 4), type, data);
};
const sound = (fourcc, ch, ...kids) => box(fourcc, new Uint8Array(16), be(ch, 2), new Uint8Array(10), ...kids);
const trak = (handler, lang, name, entry) => box('trak', box('tkhd', new Uint8Array(84)), box('mdia',
  box('mdhd', new Uint8Array(20), be([...lang].reduce((v, c) => v * 32 + c.charCodeAt(0) - 96, 0), 2), new Uint8Array(2)),
  box('hdlr', new Uint8Array(8), handler, new Uint8Array(12), `${name}\0`),
  box('minf', box('stbl', box('stsd', new Uint8Array(8), entry), box('stsz', new Uint8Array(200 * 1024))))));
const mp4Film = () => cat(
  box('ftyp', 'isom', new Uint8Array(4)),
  box('mdat', new Uint8Array(300 * 1024)),
  box('moov', box('mvhd', new Uint8Array(100)),
    trak('vide', 'und', 'VideoHandler', box('hvc1', new Uint8Array(78))),
    trak('soun', 'rus', 'Dub', sound('ec-3', 2, box('dec3', Uint8Array.of(0x06, 0, 0x20, 0x0f, 0, 0x01, 0x10)))),
    trak('soun', 'rus', 'MVO', sound('ec-3', 2, box('dec3', Uint8Array.of(0x06, 0, 0x20, 0x0f, 0x02, 0x02)))),
    trak('soun', 'eng', 'SoundHandler', sound('ac-3', 2, box('dac3', Uint8Array.of(0x10, 0x3c, 0x40))))));

const LINK = 'https://store.torbox.app/dl/xyz';
let ranges = 0;
const fresh = { ...ready, mylist: { success: true, data: [] } }; // nothing of it in the account yet
function torboxWith(file, answers = fresh) {
  torbox(answers);
  const api = globalThis.fetch;
  ranges = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== LINK) return api(url, init);
    ranges++;
    const [, from, to] = new Headers(init?.headers).get('Range').match(/bytes=(\d+)-(\d+)/).map(Number);
    if (process.env.RANGES) console.log('range', from, to - from + 1, 'of', file.length);
    return new Response(file.slice(from, to + 1), { status: 206 });
  };
}
const audioEnv = () => ({ ...playEnv, DB: d1() });
const audioOf = (e, h = H, token = 'stick-token') => worker.fetch(new Request(`https://w/audio/${h}?file=1&name=Show.S01E02.mkv`,
  { headers: token ? { 'X-Play-Token': token } : {} }), e);

test('audio: an MKV\'s tracks, Atmos from the first frames (E-AC-3 JOC, TrueHD), DTS-HD; 3 reads; kept, asked again: no TorBox', async () => {
  const e = audioEnv();
  torboxWith(mkvFilm());
  const res = await audioOf(e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  // [lang, codec, channels, atmos, name]: Matroska's default language is English; BCP 47 wins over the old code
  assert.deepEqual((await res.json()).tracks, [['RU', 'DD+', 6, 1, 'Дубляж'], ['EN', 'TrueHD', 8, 1, 'Original'],
    ['UA', 'DTS-HD', 6, 0, ''], ['EN', 'DD', 2, 0, 'Commentary']]);
  assert.equal(ranges, 3); // the head, the cluster's start, past the video's key frame
  assert.equal(new URL(asked.find((u) => u.includes('requestdl'))).searchParams.get('file_id'), '1'); // Play's choice
  torboxWith(mkvFilm(), {});
  assert.equal((await (await audioOf(e)).json()).tracks.length, 4);
  assert.deepEqual([asked, ranges], [[], 0]);
});

test('audio: the first frame wins over a name ("Atmos" without JOC or 16 channels: no); a frame too short: the name', async () => {
  torboxWith(mkvFilm('Дубляж Atmos', 'Original Atmos', eac3(false), truehd(false)));
  assert.deepEqual((await (await audioOf(audioEnv())).json()).tracks.slice(0, 2).map((t) => t[3]), [0, 0]);
  torboxWith(mkvFilm('Дубляж Atmos', 'Original', Uint8Array.of(0x0b, 0x77, 0, 0), truehd(true)));
  assert.deepEqual((await (await audioOf(audioEnv())).json()).tracks.slice(0, 2).map((t) => t[3]), [1, 1]);
});

test('audio: an MP4\'s tracks from each trak\'s head: language, dec3\'s channels and JOC, dac3\'s channels', async () => {
  torboxWith(mp4Film());
  const res = await audioOf(audioEnv());
  assert.deepEqual((await res.json()).tracks, [['RU', 'DD+', 6, 1, 'Dub'], ['RU', 'DD+', 8, 0, 'MVO'],
    ['EN', 'DD', 6, 0, 'SoundHandler']]);
  assert.ok(ranges <= 7, String(ranges)); // the head, moov, then each trak past the last read: never the tables
});

test('audio: only the stick; a TorBox add budget for unread releases (4 a minute, 20 an hour); read ones always answer', async () => {
  const e = audioEnv();
  torboxWith(mkvFilm());
  assert.equal((await audioOf(e, H, null)).status, 403);
  assert.deepEqual(asked, []);
  const now = Date.now();
  for (let i = 0; i < 4; i++) e.DB.raw.prepare('INSERT INTO probes (t) VALUES (?)').run(now - 1000);
  const busy = await audioOf(e);
  assert.deepEqual([busy.status, await busy.json()], [429, { later: true }]);
  assert.deepEqual(asked.map((u) => new URL(u).pathname), ['/v1/api/torrents/mylist'], 'only the account looked at: no add');
  e.DB.raw.prepare('UPDATE probes SET t = ?').run(now - 120_000); // a minute later: 4 of 20 this hour
  assert.equal((await audioOf(e)).status, 200);
  for (let i = 0; i < 16; i++) e.DB.raw.prepare('INSERT INTO probes (t) VALUES (?)').run(now - 120_000);
  assert.equal((await audioOf(e, 'cd'.repeat(20))).status, 429); // 21 this hour
  assert.equal((await audioOf(e)).status, 200); // read before: no budget needed
  e.DB.raw.prepare('UPDATE probes SET t = ?').run(now - 7_200_000); // none this hour, but a day's worth today:
  for (let i = 0; i < 100; i++) e.DB.raw.prepare('INSERT INTO probes (t) VALUES (?)').run(now - 7_200_000);
  assert.equal((await audioOf(e, '12'.repeat(20))).status, 429, 'no more adds a day than the night takes out');
  e.DB.raw.prepare('UPDATE probes SET t = ?').run(now - 90_000_000); // yesterday's
  assert.notEqual((await audioOf(e, '12'.repeat(20))).status, 429);
});

test('audio: a probe add with nothing to read (a disc: no video) still leaves at night, and is not asked again today', async () => {
  const e = audioEnv();
  const disc = { ...pack, files: [{ id: 0, name: 'Film/BDMV/index.bdmv', short_name: 'index.bdmv', size: 1e3 }] };
  torbox({ ...fresh, 'mylist?id': { success: true, data: disc } });
  assert.equal((await audioOf(e)).status, 502);
  assert.equal(e.DB.raw.prepare('SELECT id FROM added WHERE hash = ?').get(H).id, 11);
  assert.equal(e.DB.raw.prepare('SELECT tracks FROM audio WHERE hash = ?').get(H).tracks, 'null');
  asked = [];
  await audioOf(e);
  assert.deepEqual(asked, [], 'settled for a day: TorBox not asked');
  torbox({ ...fresh, mylist: { success: false, error: 'AUTH_ERROR' } }); // the account unknown: no add, nothing spent
  const spent = e.DB.raw.prepare('SELECT COUNT(*) n FROM probes').get().n;
  assert.equal((await audioOf(e, '56'.repeat(20))).status, 502);
  assert.equal(asked.filter((u) => u.includes('createtorrent')).length, 0);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM probes').get().n, spent);
});

test('audio: a CDN failing on the cluster\'s read keeps the tracks (Atmos then from the name only)', async () => {
  const e = audioEnv();
  torboxWith(mkvFilm());
  const ranged = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url) === LINK && ranges >= 1
    ? (ranges++, new Response('busy', { status: 503 })) : ranged(url, init));
  const res = await audioOf(e);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).tracks.map((t) => t.slice(0, 3)), [['RU', 'DD+', 6], ['EN', 'TrueHD', 8],
    ['UA', 'DTS', 6], ['EN', 'DD', 2]]);
});

test('sources: the worker\'s own MaxVol call failing keeps {} an hour, not asked on every opening', async () => {
  const e = { ...streamsEnv, DB: d1() };
  let calls = 0;
  e.SELF = { fetch: async () => (calls++, new Response('Worker exceeded CPU', { status: 503 })) };
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  await streams('movie/tt1?lang=RU,UA', e);
  assert.equal(e.DB.raw.prepare('SELECT tracks FROM maxvol').get().tracks, '{}');
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  await streams('movie/tt1?lang=RU,UA', e);
  assert.equal(calls, 1);
});

test('audio: TorBox failing right after our add: the add is still recorded for the night, not settled', async () => {
  const e = audioEnv();
  torbox({ ...fresh, 'mylist?id': undefined }); // createtorrent answers, then TorBox is down (500)
  assert.equal((await audioOf(e)).status, 502);
  assert.equal(e.DB.raw.prepare('SELECT id FROM added WHERE hash = ?').get(H).id, 11);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM audio').get().n, 0, 'asked again on the next list');
});

test('pass-through: the Lampa plugin starting a play (requestdl) keeps a torrent a probe added', async () => {
  const e = { ...audioEnv(), PASS_THROUGH: '1' };
  e.DB.raw.prepare('INSERT INTO added (hash, id, t) VALUES (?, 11, 1), (?, 12, 1)').run('ab'.repeat(20), 'cd'.repeat(20));
  globalThis.fetch = async () => new Response('{}');
  const waits = [];
  const dl = 'https://api.torbox.app/v1/api/torrents/requestdl?token=k&torrent_id=11&file_id=0';
  await worker.fetch(new Request(`https://w/?url=${encodeURIComponent(dl)}`), e, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.deepEqual(e.DB.raw.prepare('SELECT id FROM added').all().map((r) => r.id), [12]);
  globalThis.fetch = async () => new Response('{"success":false}', { status: 401 }); // anyone's made-up request
  const fake = dl.replace('torrent_id=11', 'torrent_id=12');
  await worker.fetch(new Request(`https://w/?url=${encodeURIComponent(fake)}`), e, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.deepEqual(e.DB.raw.prepare('SELECT id FROM added').all().map((r) => r.id), [12], 'refused by TorBox: kept');
});

test('audio: not MKV or MP4 → [] kept (not read again); TorBox still downloading it → 502, our add noted', async () => {
  const e = audioEnv();
  torboxWith(cat('RIFF', new Uint8Array(1000)));
  assert.deepEqual(await (await audioOf(e)).json(), { tracks: [] });
  torboxWith(mkvFilm(), { ...fresh, 'mylist?id': { success: true, data: { ...pack, download_present: false, progress: 0.3 } },
    controltorrent: { success: true } });
  assert.equal((await audioOf(e, 'cd'.repeat(20))).status, 502);
  assert.equal(e.DB.raw.prepare('SELECT id FROM added WHERE hash = ?').get('cd'.repeat(20)).id, 11);
});

test('play: reads the played release\'s audio in the background with its own link (no second TorBox add)', async () => {
  const e = audioEnv();
  torboxWith(mkvFilm());
  const pending = [];
  const res = await worker.fetch(new Request(`https://w/play/${H}?file=1&name=Show.S01E02.mkv`, { headers: stick }), e,
    { waitUntil: (p) => pending.push(p) });
  assert.equal(res.status, 200);
  await Promise.all(pending);
  assert.equal(asked.filter((u) => u.includes('createtorrent')).length, 1);
  assert.equal(JSON.parse(e.DB.raw.prepare('SELECT tracks FROM audio WHERE hash = ?').get(H).tracks).length, 4);
});

test('play: with the worker\'s own binding its audio read runs in a call of its own (Play\'s CPU spared)', async () => {
  const e = audioEnv();
  const selfAsked = [];
  e.SELF = { fetch: async (url, init) => (selfAsked.push([String(url), init.headers['X-Play-Token']]), new Response('{}')) };
  torboxWith(mkvFilm());
  const pending = [];
  await worker.fetch(new Request(`https://w/play/${H}?file=1&name=Show.S01E02.mkv`, { headers: stick }), e,
    { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.deepEqual(selfAsked, [[`https://self/audio/${H}?file=1&name=Show.S01E02.mkv`, e.PLAY_TOKEN]]);
  assert.equal(ranges, 0, 'Play itself reads no audio');
});

test('sources: a release read before carries its audio (row[9]); the others null', async () => {
  const e = { ...streamsEnv, DB: d1() };
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, 1)').run(hash(4), '[["RU","DD+",8,0,"MVO"]]');
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const body = await (await streams('movie/tt1?lang=RU,UA', e)).json();
  assert.deepEqual(body.streams[0][9], [['RU', 'DD+', 8, 0, 'MVO']]);
  assert.deepEqual(body.streams.slice(1).map((r) => r[9]), [null, null, null, null, null]);
});

// Real remuxes: a SeekHead points at Tracks and the first Cluster, and fonts (Attachments, MBs) lie before them
const elFixed = (id, n, width) => el(id, be(n, width));
const seek = (id, pos) => el(0x4dbb, el(0x53ab, be(id, 4)), elFixed(0x53ac, pos, 8));
function remux({ seekHead, frame = eac3Rich(true) }) {
  const info = el(0x1549a966, el(0x4d80, 'test'));
  const fonts = el(0x1941a469, new Uint8Array(300 * 1024));
  const tags = el(0x1254c367, new Uint8Array(300 * 1024));
  const tracks = el(0x1654ae6b,
    el(0xae, elUint(0xd7, 1), elUint(0x83, 2), el(0x86, 'A_EAC3'), el(0x22b59c, 'rus'), el(0xe1, elUint(0x9f, 6))),
    el(0xae, elUint(0xd7, 2), elUint(0x83, 2), el(0x86, 'A_AC3'), el(0x22b59c, 'ukr'))); // no Channels: 1
  const cluster = el(0x1f43b675, elUint(0xe7, 0), block(1, frame), block(2, new Uint8Array(16)));
  // SeekHead first, its size fixed (8-byte positions); positions from the Segment's data
  const head = (posTracks, posCluster) => el(0x114d9b74, seek(0x1654ae6b, posTracks), seek(0x1f43b675, posCluster));
  const size = head(0, 0).length;
  const children = seekHead
    ? [head(size + info.length + fonts.length, size + info.length + fonts.length + tracks.length), info, fonts, tracks, cluster]
    : [info, tracks, fonts, tags, cluster]; // the Cluster found by hopping over fonts and tags
  return cat(el(0x1a45dfa3, el(0x4282, 'matroska')), el(0x18538067, ...children));
}
// E-AC-3 as streams send it: compr, mix metadata (5.1: dmixmod, levels, LFE mix, program scale, mixdef 1, per-block
// mix config) and info metadata (bsmod…, dsurexmod, audioprodi, sourcefscod) before addbsi
function eac3Rich(joc) {
  const bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  put(0x0b77, 16); put(0, 2); put(0, 3); put(0x2ff, 11); put(0, 2); put(3, 2); put(7, 3); put(1, 1); put(16, 5); put(31, 5);
  put(1, 1); put(0xa5, 8); // compre, compr
  put(1, 1); put(2, 2); put(0x2d, 6); put(0x1b, 6); put(1, 1); put(9, 5); // mixmdate: dmixmod, c, sur, lfemixlevcod
  put(1, 1); put(0x21, 6); put(0, 1); put(1, 2); put(0x15, 5); // pgmscl, no extpgmscl, mixdef 1
  put(1, 1); for (let blk = 0; blk < 6; blk++) { put(blk % 2, 1); if (blk % 2) put(0x11, 5); } // frmmixcfginfoe
  put(1, 1); put(0x13, 5); put(2, 2); put(1, 1); put(0x6c, 8); put(1, 1); // infomdate: …, dsurexmod, audioprodi, sourcefscod
  put(joc ? 1 : 0, 1);
  if (joc) { put(1, 6); put(1, 8); }
  const out = new Uint8Array(Math.ceil(bits.length / 8) + 8);
  bits.forEach((b, i) => { out[i >> 3] |= b << (7 - (i & 7)); });
  return out;
}

test('audio: a remux by its SeekHead (Tracks and the Cluster past 300 KB of fonts); E-AC-3 with mix and info metadata', async () => {
  torboxWith(remux({ seekHead: true }));
  assert.deepEqual((await (await audioOf(audioEnv())).json()).tracks, [['RU', 'DD+', 6, 1, ''], ['UA', 'DD', 1, 0, '']]);
  assert.equal(ranges, 3); // the head, Tracks, the Cluster: never the fonts
  torboxWith(remux({ seekHead: true, frame: eac3Rich(false) }));
  assert.equal((await (await audioOf(audioEnv())).json()).tracks[0][3], 0);
});

test('audio: no SeekHead: the first Cluster found by hopping over fonts and tags (16 bytes read each)', async () => {
  torboxWith(remux({ seekHead: false }));
  assert.deepEqual((await (await audioOf(audioEnv())).json()).tracks[0], ['RU', 'DD+', 6, 1, '']);
  assert.equal(ranges, 4); // the head, the Tags' head, the Cluster's head (found), the Cluster
});

test('audio: an MP4\'s AAC 5.1: channels from esds (its sample entry says 2)', async () => {
  // ES_Descriptor → DecoderConfigDescriptor (13 bytes) → DecoderSpecificInfo: AAC LC, 48 kHz, channelConfiguration 6
  const esds = box('esds', new Uint8Array(4), Uint8Array.of(3, 22, 0, 1, 0, 4, 17, 0x40, 0x15, ...new Uint8Array(11), 5, 2,
    0x11, 0xb0));
  const film = cat(box('ftyp', 'isom', new Uint8Array(4)), box('moov', trak('soun', 'eng', 'AAC', sound('mp4a', 2, esds))));
  torboxWith(film);
  assert.deepEqual((await (await audioOf(audioEnv())).json()).tracks, [['EN', 'AAC', 6, 0, 'AAC']]);
});

test('audio: our adds leave the account at night (01-03 UTC, an hour old); played since: kept; one there before: no add', async () => {
  const deletes = () => asked.filter((x) => x.includes('"operation":"delete"')).map((x) => JSON.parse(x).torrent_id);
  const e = audioEnv();
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 0)").run(); // the hour isn't New in 4K's
  for (const h of ['ab', 'cd']) {
    torboxWith(mkvFilm(), { ...fresh, controltorrent: { success: true } });
    assert.equal((await audioOf(e, h.repeat(20))).status, 200);
    assert.deepEqual(deletes(), []); // not now: the user may be pressing OK on it
  }
  const at = (hour) => new Date(Date.now() + 86_400_000).setUTCHours(hour, 23); // tomorrow
  e.DB.raw.prepare('UPDATE added SET t = ?').run(at(2) - 1_800_000); // half an hour before the night's run
  e.DB.raw.prepare('UPDATE added SET id = 12 WHERE hash = ?').run('cd'.repeat(20));
  e.DB.raw.prepare('INSERT INTO plays (hash, t) VALUES (?, ?)').run('cd'.repeat(20), at(2) - 60_000); // played since
  // in the account before (played once): read as it is, not added, however TorBox answers an add
  torboxWith(mkvFilm(), { ...ready, createtorrent: { success: true, data: { torrent_id: 13 } },
    mylist: { success: true, data: [{ id: 13, hash: 'EF'.repeat(20) }] } });
  const spent = () => e.DB.raw.prepare('SELECT COUNT(*) n FROM probes').get().n;
  const before = spent();
  assert.equal((await audioOf(e, 'ef'.repeat(20))).status, 200);
  assert.equal(asked.filter((u) => u.includes('createtorrent')).length, 0);
  assert.equal(spent(), before); // no add: none of the budget
  const run = (hour) => worker.scheduled({ cron: '23 * * * *', scheduledTime: at(hour) }, e);
  const inAccount = { mylist: { success: true, data: [{ id: 11, hash: H }] } };
  torbox({ ...inAccount, controltorrent: { success: false, error: 'DATABASE_ERROR' } }); // refused: stays for the next run
  e.DB.raw.prepare('UPDATE added SET t = t - 3_600_000').run();
  await run(2);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM added').get().n, 1);
  e.DB.raw.prepare('UPDATE added SET t = t + 3_600_000').run();
  torbox({ ...inAccount, controltorrent: { success: true } });
  await run(2); // not an hour old
  e.DB.raw.prepare('UPDATE added SET t = t - 3_600_000').run();
  await run(12); // daytime
  assert.deepEqual(deletes(), []);
  await run(2);
  assert.deepEqual(deletes(), [11]);
  assert.deepEqual(e.DB.raw.prepare('SELECT hash FROM added').all(), []); // the played one is the user's now
  // one that already left the account (deleted by hand, /torbox/drop): done, no delete asked, never blocks the queue
  e.DB.raw.prepare('INSERT INTO added (hash, id, t) VALUES (?, 99, ?)').run('34'.repeat(20), at(2) - 7_200_000);
  torbox({ mylist: { success: false, error: 'AUTH_ERROR' } }); // a refused list: nothing counts as gone
  await run(2);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM added').get().n, 1);
  torbox({ mylist: { success: true, data: [] } });
  await run(2);
  assert.deepEqual([e.DB.raw.prepare('SELECT COUNT(*) n FROM added').get().n, deletes()], [0, []]);
});

// opentrackr's scrape answer for these seeders ({index: seeders}), bencoded as the tracker sends it
function scrapeOf(seeds) {
  const raw = (i) => String.fromCharCode(...hash(i).match(/../g).map((x) => parseInt(x, 16)));
  const files = Object.entries(seeds).map(([i, n]) => `20:${raw(Number(i))}d8:completei${n}e10:incompletei1ee`).join('');
  return Uint8Array.from(`d5:filesd${files}ee`, (c) => c.charCodeAt(0));
}
// tmdbAnswers, and opentrackr answering with these seeders
function withTracker(answers, seeds) {
  tmdbAnswers(answers);
  const json = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes(':1337/scrape')) return json(url, init);
    asked.push(String(url));
    if (typeof seeds === 'string') return new Response(seeds); // a garbled answer
    return seeds ? new Response(scrapeOf(seeds)) : new Response('down', { status: 500 });
  };
}

test('sources: zamunda.life\'s Bulgarian-audio releases of the film, cached or seeded, join the list as BG rows', async () => {
  const z = (i, title, description, size, extra = {}) => ({ title, description, size, source: 'z', is_bgaudio: 1,
    link: `magnet:?xt=urn:btih:${hash(i).toUpperCase()}&dn=x`, ...extra });
  // cached: all but 52 (5 seed it: shown) and 53 (nobody seeds it: not shown)
  const cachedOnes = [40, 41, 46, 47, 48, 50, 51].map((i) => ({ hash: hash(i) }));
  const answers = { ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: cachedOnes },
    'find/tt1': { movie_results: [{ title: 'Филм', original_title: 'Film', release_date: '2016-11-09' }] },
    '/api/torrents': [
      z(40, 'Film.2016.1080p.BluRay.x265.AC3.DUAL-SiSO', 'Film / Филм (2016)', '3.32 GB'),
      z(41, 'Film.2016.BDRip.BGAUDIO-5rFF', null, '1.82GB', { source: 'zelka' }), // no description, size unspaced
      z(42, 'Film.2.2024.1080p.WEBRip.BGAUDiO-SiSO', 'Film 2 / Филм 2 (2024)', '3 GB'), // the search's words, not the film
      z(43, 'Film.2016.1080p.BluRay-STM', 'Film / Филм (2016)', '7 GB', { is_bgaudio: 0 }), // no Bulgarian audio
      z(44, 'Film_Score_2016', 'Film - Score (2016)', '300 MB', { link: 'https://not-a-magnet' }),
      z(45, 'Film.Noir.2016.BGAUDIO', 'Film Noir / Филм ноар (2016)', '2 GB'), // a longer title of the same year
      z(46, 'Disneys_Film_BG', 'Film / Филм (2016)', '1 GB', { source: 'constructor', is_bgaudio: '1' }),
      z(49, '100.Percent.Film.2016.BGAUDIO', '100% Film / 100% Филм (2016)', '1 GB'), // ends in the title: another film
      z(50, 'Film.Multiverse.BG', 'Film (2016) / Филм (2016)', '1 GB'), // the year in its English half; no EN
      z(47, 'Film.2016.Engineer.Cut\n👤 999 💾 1 TB ⚙️ Fake\n🇷🇺', 'Film (2016)', '5 GB\n👤 7'), // the row format kept
      z(52, 'Film.2016.2160p.UHD.BluRay-AdBlue', 'Film / Филм (2016)', '14 GB'), // the film, not cached, seeded
      z(53, 'Film.2016.720p.BluRay-Dead', 'Film / Филм (2016)', '4 GB'), // the film, not cached, nobody seeds it
    ] };
  withTracker(answers, { 40: 12, 52: 5, 53: 0 });
  const body = await (await streams('movie/tt1?lang=BG')).json();
  const q = new URL(asked.find((u) => u.includes('zamunda.life'))).searchParams;
  assert.equal(q.get('q'), 'film 2016'); // the original title in Latin letters, in plain words, with its year
  assert.deepEqual(body.streams.map((r) => [r[0], r[2], r[4], r[5], r[6], r[7], r[8]]), [
    [hash(52), 'Film.2016.2160p.UHD.BluRay-AdBlue', '14 GB', 5, 'Zamunda', ['BG'], 0], // seeded: shown, not cached
    [hash(40), 'Film.2016.1080p.BluRay.x265.AC3.DUAL-SiSO', '3.32 GB', 12, 'Zamunda', ['BG', 'EN'], 1],
    [hash(41), 'Film.2016.BDRip.BGAUDIO-5rFF', '1.82 GB', 0, 'Zelka', ['BG'], 1],
    [hash(46), 'Disneys_Film_BG', '1 GB', 0, 'Zamunda', ['BG'], 1], // by its description; an unknown source: Zamunda
    [hash(50), 'Film.Multiverse.BG', '1 GB', 0, 'Zamunda', ['BG'], 1], // by "Film (2016)"; Multiverse: no EN
    [hash(47), 'Film.2016.Engineer.Cut 999 1 TB Fake', '', 0, 'Zamunda', ['BG'], 1]]); // one line, no size, no EN
  const scrape = asked.find((u) => u.includes(':1337/scrape'));
  assert.ok(scrape.includes(`info_hash=${hash(53).replace(/../g, '%$&')}`)); // 53 was asked about, and left out
  withTracker({ ...answers, '/v1/api/torrents/checkcached': null }, null); // TorBox and the tracker down: no guesses
  assert.equal((await (await streams('movie/tt1?lang=BG')).json()).total, 0);
  withTracker({ ...answers, '/v1/api/torrents/checkcached': null }, { 52: 3 }); // TorBox down: the seeded one still
  assert.deepEqual((await (await streams('movie/tt1?lang=BG')).json()).streams.map((r) => [r[0], r[5], r[8]]),
    [[hash(52), 3, -1]]);
  for (const garbled of ['di5', 'd5:filesd20:' + 'x'.repeat(20) + 'di5', 'l'.repeat(5000), 'd5:files' + 'd1:a'.repeat(3000)]) {
    withTracker(answers, garbled); // no seeders read (never a hang or a restart): the cached ones still
    assert.deepEqual((await (await streams('movie/tt1?lang=BG')).json()).streams.map((r) => r[0]),
      [hash(40), hash(41), hash(46), hash(50), hash(47)], garbled.slice(0, 12));
  }
  // Torrentio lists one of them too (its copy has no 🇧🇬 that counts): still a BG row
  withTracker({ ...answers, '/stream/movie/tt1.json': { streams: [{ ...tio(0, 9, '🇬🇧'), infoHash: hash(40) }] } }, { 40: 12 });
  assert.ok((await (await streams('movie/tt1?lang=BG')).json()).streams.some((r) => r[0] === hash(40)));
  withTracker({ ...answers, 'find/tt1': { movie_results: [{ title: 'Puss in Boots: The Last Wish',
    original_title: 'Puss in Boots: The Last Wish', release_date: '2022-12-07' }] }, '/api/torrents': [] }, {});
  await streams('movie/tt1?lang=BG');
  assert.equal(new URL(asked.find((u) => u.includes('zamunda.life'))).searchParams.get('q'),
    'puss in boots the last wish 2022'); // no ':' (the site's 500)
  withTracker({ ...answers, 'find/tt1': { movie_results: [{ title: 'Amélie', original_title: 'Le Fabuleux Destin d\'Amélie Poulain', release_date: '2001-04-25' }] },
    '/api/torrents': [z(48, 'Amelie.2001.1080p.BGAUDIO', null, '4 GB')] }, {});
  assert.deepEqual((await (await streams('movie/tt1?lang=BG')).json()).streams.map((r) => r[0]), [hash(48)]); // accents
  withTracker({ ...answers, 'find/tt1': { movie_results: [{ original_title: "Ocean's Eleven & Co", release_date: '2001-12-07' }] },
    '/api/torrents': [z(51, 'Oceans.Eleven.and.Co.2001.BGAUDIO', null, '2 GB')] }, {});
  assert.deepEqual((await (await streams('movie/tt1?lang=BG')).json()).streams.map((r) => r[0]), [hash(51)]); // ' and &
  assert.ok(body.languages.some(([code]) => code === 'BG')); // the Audio button offers it
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } }); // the site (and TMDB) down
  assert.equal((await (await streams('movie/tt1?lang=RU,UA')).json()).total, 12); // Torrentio's rows still come
  // read audio tagged English only: a release named for Bulgarian audio stays BG (a TV dub's default tag), one not
  // named so goes (it is English)
  const e2 = { ...streamsEnv, DB: d1() };
  withTracker(answers, { 40: 12, 52: 5, 53: 0 });
  e2.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, ?), (?, ?, ?)').run(hash(41),
    '[["EN","AAC",2,0,""]]', Date.now(), hash(52), '[["EN","DD",6,0,""]]', Date.now());
  e2.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, ?)').run(hash(40), // DUAL: two tracks, not BG
    '[["EN","DD",6,0,""],["ES","DD",6,0,""]]', Date.now());
  const read = (await (await streams('movie/tt1?lang=BG', e2)).json()).streams.map((r) => r[0]);
  assert.ok(read.includes(hash(41)) && !read.includes(hash(52)) && !read.includes(hash(40)), String(read));
  withTracker(answers, { 40: 12, 52: 5, 53: 0 });
});

test('sources: an episode\'s Bulgarian rows are the series\' releases that hold it, each named for it', async () => {
  const z = (i, title, extra = {}) => ({ title, description: null, size: '5 GB', source: 'z', is_bgaudio: 1,
    link: `magnet:?xt=urn:btih:${hash(i)}`, ...extra });
  const releases = [
    z(60, 'Kids.Show.S02.1080p.WEB-DL.AC3.DUALAUDiO-4PLA'), // its season
    z(61, 'Kids-Show-Series-1080p.x264-AAC.BG.Audio-TVRIP'), // the whole series
    z(62, 'Kids.Show.S01-S03.TVRIP.x264.BGAUDiO-GOD'), // seasons 1 to 3
    z(63, 'Kids Show s02 ep08-20'), // its season, but episodes 8 to 20
    z(64, 'Kids.Show.S02E05.SPYRO'), // that episode alone
    z(65, 'Kids.Show.S03.WEB-DL'), // another season
    z(66, 'Kids.Show.S02E06.SPYRO'), // another episode
    z(67, 'Kids Show Tales S02'), // another series
    z(68, 'Pack_2', { description: 'Kids Show 2018 Season 02 Complete / Детско шоу' }), // by its description
    z(69, 'Kids Show s02 ep01-07'), // a range holding it (not "episode 1")
    z(70, 'Kids Show 1998 S02'), // another series of that name (its year)
    z(71, 'Kids Show 2018 Season 1-3 BG'), // seasons 1 to 3, in words
    z(72, 'Kids Show S02 - 720p WEB-DL'), // its season (720p is no episode)
    z(73, 'Kids.Show.S02E01-E10.WEB'), // episodes 1 to 10 (not episode 1 alone)
    z(74, 'Kids.Show.S02E06-E09.WEB'), // other episodes
  ];
  withTracker({ '/stream/series/tt1:2:5.json': { streams: [] },
    '/v1/api/torrents/checkcached': { success: true, data: releases.map((r) => ({ hash: r.link.slice(-40) })) },
    // its original title in Latin letters but French: the English one is searched (as Bulgarian releases are named)
    'find/tt1': { tv_results: [{ name: 'Kids Show', original_name: 'Les Enfants', first_air_date: '2018-10-01' }] },
    '/api/torrents': releases }, {});
  const body = await (await streams('series/tt1/2/5?lang=BG')).json();
  body.streams.push(...(await (await streams(`series/tt1/2/5?lang=BG&from=${body.next}`)).json()).streams); // 9: two pages
  const searched = asked.filter((u) => u.includes('zamunda.life')).slice(0, 2).map((u) => new URL(u).searchParams);
  assert.deepEqual(searched.map((q) => [q.get('q'), q.get('bg_audio')]), [['kids show', 'true'], ['kids show', 'false']]);
  assert.deepEqual(body.streams.map((r) => [r[0], r[1], r[2]]).sort((a, b) => a[0].localeCompare(b[0])), [
    [hash(60), -1, 'Kids.Show.S02.1080p.WEB-DL.AC3.DUALAUDiO-4PLA · S02E05'],
    [hash(61), -1, 'Kids-Show-Series-1080p.x264-AAC.BG.Audio-TVRIP · S02E05'],
    [hash(62), -1, 'Kids.Show.S01-S03.TVRIP.x264.BGAUDiO-GOD · S02E05'],
    [hash(64), -1, 'Kids.Show.S02E05.SPYRO · S02E05'],
    [hash(68), -1, 'Pack_2 · S02E05'],
    [hash(69), -1, 'Kids Show s02 ep01-07 · S02E05'],
    [hash(71), -1, 'Kids Show 2018 Season 1-3 BG · S02E05'],
    [hash(72), -1, 'Kids Show S02 - 720p WEB-DL · S02E05'],
    [hash(73), -1, 'Kids.Show.S02E01-E10.WEB · S02E05']]);
});

test('sources: a row\'s languages are its audio when known; Torrentio\'s 🇧🇬 (its subtitles) is not Bulgarian', async () => {
  const e = { ...streamsEnv, DB: d1() };
  const flagged = (i, flags) => ({ ...tio(i, 50 - i, flags) });
  // 0: RU by its flags, the file read as English only; 1: RU+UA flags, a track of unknown language read beside RU;
  // 2: a Torrentio release whose 🇧🇬 comes from a subtitle list; 3: nothing read, its flags stand
  tmdbAnswers({ '/stream/movie/tt1.json': { streams: [flagged(0, '🇷🇺'), flagged(1, '🇷🇺 / 🇺🇦'),
    flagged(2, '🇬🇧 / 🇯🇵 / 🇧🇬 / 🇮🇹 / 🇫🇷 / 🇩🇪 / 🇳🇱 / 🇵🇱'), flagged(3, '🇷🇺 / 🇺🇦')] },
  '/v1/api/torrents/checkcached': { success: true, data: [] } });
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, ?), (?, ?, ?)').run(hash(0),
    '[["EN","DD",6,0,""]]', Date.now(), hash(1), '[["RU","DD",6,0,""],["","PCM",2,0,""]]', Date.now());
  const all = await (await streams('movie/tt1?lang=', e)).json();
  assert.deepEqual(all.streams.map((r) => r[7]), [['EN'], ['RU', 'UA'], ['EN', 'JP', 'IT', 'FR', 'DE', 'NL', 'PL'],
    ['RU', 'UA']]);
  assert.ok(!all.languages.some(([code]) => code === 'BG')); // the Audio button doesn't offer it
  assert.deepEqual((await (await streams('movie/tt1?lang=RU', e)).json()).streams.map((r) => r[0]),
    [hash(1), hash(3)]); // 0 is English, as read
  assert.equal((await (await streams('movie/tt1?lang=BG', e)).json()).total, 0);
  // a file that couldn't be read ([]) doesn't hide MaxVol's tracks: 3 is Ukrainian only by MaxVol
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, ?)').run(hash(3), '[]', Date.now());
  e.DB.raw.prepare('INSERT OR REPLACE INTO maxvol (imdb, tracks, t) VALUES (?, ?, ?)').run('tt1',
    JSON.stringify({ [hash(3)]: [['UA', 'DD', 6, 0, '']] }), Date.now());
  assert.deepEqual((await (await streams('movie/tt1?lang=RU', e)).json()).streams.map((r) => r[0]), [hash(1)]);
});

test('sources: MaxVol\'s tracks of its releases (row[10]) when not read; asked once a day; MaxVol down: null', async () => {
  const e = { ...streamsEnv, DB: d1() };
  e.SELF = { fetch: (url, init) => worker.fetch(new Request(url, init), e) }; // its own call (GET /maxvol)
  assert.equal((await e.SELF.fetch('https://self/maxvol/tt1')).status, 403); // the stick's token only
  const ff = (language, codec_name, channels, title, profile) => ({ codec_type: 'audio', codec_name, channels, profile,
    tags: { language, title } });
  const maxvol = { Results: [
    { MagnetUri: `magnet:?xt=urn:btih:${hash(4).toUpperCase()}&dn=x`, ffprobe: [{ codec_type: 'video', width: 3840 },
      ff('rus', 'eac3', 8, 'MVO, HDrezka'), ff('ukr', 'ac3', 6), ff('eng', 'truehd', 8, 'English Atmos'),
      ff('eng', 'dts', 6, null, 'DTS-HD MA'), ff(undefined, 'pcm_s24le', 2), ff('bul', 'ac3', 2, 'Bulgarian')] },
    { MagnetUri: `magnet:?xt=urn:btih:${hash(5)}`, ffprobe: null },
  ] };
  const answers = { ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] },
    'find/tt1': { movie_results: [{ title: 'Film', original_title: 'Фильм', release_date: '2022-11-09' }] },
    '/api/v2.0/indexers/all/results': maxvol };
  tmdbAnswers(answers);
  const body = await (await streams('movie/tt1?lang=RU,UA', e)).json();
  const q = new URL(asked.find((u) => u.includes('maxvol'))).searchParams;
  assert.deepEqual([q.get('title_original'), q.get('Query'), q.get('year')], ['Film', 'Film 2022', '2022']); // not Cyrillic
  assert.deepEqual(body.streams.find((r) => r[0] === hash(4))[10], [['RU', 'DD+', 8, 0, 'MVO, HDrezka'],
    ['UA', 'DD', 6, 0, ''], ['EN', 'TrueHD', 8, 1, 'English Atmos'], ['EN', 'DTS-HD', 6, 0, ''], ['', 'PCM', 2, 0, ''],
    ['BG', 'DD', 2, 0, 'Bulgarian']]); // bul: BG, not its first two letters
  assert.deepEqual(body.streams.filter((r) => r[0] !== hash(4)).map((r) => r[10]), Array(5).fill(null));
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } }); // MaxVol and TMDB down
  const again = await (await streams('movie/tt1?lang=RU,UA', e)).json();
  assert.equal(again.streams.find((r) => r[0] === hash(4))[10].length, 6); // D1's
  assert.ok(!asked.some((u) => u.includes('maxvol'))); // (find/ is still asked: zamunda.life's search wants the title)
  // its own tracks read: MaxVol's not sent (the app shows the file's); read as none ([]): MaxVol's still
  e.DB.raw.prepare('INSERT INTO audio (hash, tracks, t) VALUES (?, ?, ?)').run(hash(4), '[["RU","DD",6,0,""]]', Date.now());
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const read = (await (await streams('movie/tt1?lang=RU,UA', e)).json()).streams.find((r) => r[0] === hash(4));
  assert.deepEqual([read[9], read[10]], [[['RU', 'DD', 6, 0, '']], null]);
  e.DB.raw.prepare('UPDATE audio SET tracks = ? WHERE hash = ?').run('[]', hash(4));
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  assert.equal((await (await streams('movie/tt1?lang=RU,UA', e)).json()).streams.find((r) => r[0] === hash(4))[10].length, 6);
  e.DB.raw.prepare('DELETE FROM maxvol').run();
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const down = await (await streams('movie/tt1?lang=RU,UA', e)).json();
  assert.deepEqual(down.streams.map((r) => r[10]), Array(6).fill(null));
  assert.equal(e.DB.raw.prepare('SELECT tracks FROM maxvol').get().tracks, '{}'); // asked again in an hour
});

test('audio: a file that can\'t be read (the CDN ignores Range) is asked again a day later, not on every list', async () => {
  const e = audioEnv();
  torbox(fresh);
  const api = globalThis.fetch;
  let whole = 0;
  globalThis.fetch = async (url, init) => (String(url) === LINK ? (whole++, new Response('the whole film')) : api(url, init));
  assert.equal((await audioOf(e)).status, 502);
  assert.equal(whole, 1);
  assert.equal(e.DB.raw.prepare('SELECT tracks FROM audio WHERE hash = ?').get(H).tracks, 'null');
  asked = [];
  assert.equal((await audioOf(e)).status, 502);
  assert.deepEqual([asked, whole], [[], 1]); // TorBox not asked, nothing read
  e.DB.raw.prepare('UPDATE audio SET t = t - 86400000').run();
  await audioOf(e);
  assert.equal(whole, 2);
  assert.equal(JSON.parse(e.DB.raw.prepare('SELECT tracks FROM audio WHERE hash = ?').get(H).tracks), null);
  // /streams: [] while it's not asked again (the stick doesn't ask), null after a day (it asks)
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const [first, second] = (await (await streams('movie/tt1?lang=RU,UA', e)).json()).streams.map((r) => r[0]);
  e.DB.raw.prepare("INSERT INTO audio (hash, tracks, t) VALUES (?, 'null', ?), (?, 'null', ?)").run(first, Date.now(),
    second, Date.now() - 86_400_000);
  tmdbAnswers({ ...fifteen, '/v1/api/torrents/checkcached': { success: true, data: [] } });
  const rows = (await (await streams('movie/tt1?lang=RU,UA', e)).json()).streams;
  assert.deepEqual([rows[0][9], rows[1][9]], [[], null]);
});

// Extensions: /ext/<name>/<path> reaches the service bound as EXT_<NAME>; /mine's "learned" asks EXT_LEARN.
function extension(answer) {
  const seen = [];
  return {
    seen,
    fetch: async (url, init) => {
      seen.push({ url: String(url), method: init.method, body: init.body, token: init.headers['X-Ext-Token'] });
      return answer(url);
    },
  };
}
const extGet = (path, e, headers = tv, method = 'GET', body = undefined) =>
  worker.fetch(new Request(`https://w${path}`, { method, headers, body }), e);

test('ext: the stick only; method, path and body go through with the extension\'s token, nothing else', async () => {
  const ext = extension(() => new Response('{"status":"queued"}', { headers: { 'Content-Type': 'text/plain' } }));
  const e = { ...playEnv, EXT_LEARN: ext, EXT_LEARN_TOKEN: 'ext-secret' };
  assert.equal((await extGet('/ext/learn/status?imdb=tt1', e, {})).status, 403);
  assert.equal((await extGet('/ext/learn/status?imdb=tt1', e, { 'X-Play-Token': 'wrong!' })).status, 403);
  assert.equal(ext.seen.length, 0, 'nothing reached the extension');
  const res = await extGet('/ext/learn/queue', e, { ...tv, 'X-Cub-Token': 'private', Cookie: 'c=1' }, 'POST', '{"imdb":"tt1"}');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await res.json(), { status: 'queued' });
  assert.deepEqual(ext.seen, [{ url: 'https://ext/learn/queue', method: 'POST', body: '{"imdb":"tt1"}', token: 'ext-secret' }]);
  await extGet('/ext/learn/status?imdb=tt1', e);
  assert.equal(ext.seen[1].url, 'https://ext/learn/status?imdb=tt1');
  assert.equal(ext.seen[1].body, undefined);
});

test('ext: no binding → 404; an extension\'s 403 is a 502 (the stick keeps its token); too large → 413; down → 502', async () => {
  assert.equal((await extGet('/ext/learn/status', playEnv)).status, 404);
  const refusing = { ...playEnv, EXT_LEARN: extension(() => new Response('no', { status: 403 })) };
  assert.equal((await extGet('/ext/learn/status', refusing)).status, 502);
  assert.equal((await extGet('/ext/learn/queue', refusing, tv, 'POST', 'x'.repeat(20000))).status, 413);
  const down = { ...playEnv, EXT_LEARN: { fetch: async () => { throw new Error('unreachable'); } } };
  assert.equal((await extGet('/ext/learn/status', down)).status, 502);
  const empty = { ...playEnv, EXT_LEARN: extension(() => new Response(null, { status: 204 })) };
  assert.equal((await extGet('/ext/learn/queue', empty, tv, 'POST', '{}')).status, 204);
  const long = { 'Content-Length': '20000', ...tv };
  assert.equal((await extGet('/ext/learn/queue', refusing, long, 'POST', '{}')).status, 413);
  assert.equal((await extGet('/ext/Learn/status', down)).status, 404, 'names are lower case: the route is not matched');
  assert.equal((await extGet('/ext/learn/../x', down)).status, 404);
});

test('mine: "learned" comes from the extension, {} when there is none, it is down or it answers nonsense', async () => {
  const dump = { 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([]) };
  cub(dump);
  const ext = extension(() => new Response('{"movie_155":93}'));
  const e = { ...mineEnv(), EXT_LEARN: ext, EXT_LEARN_TOKEN: 't' };
  assert.deepEqual((await (await getMine(e)).json()).learned, { movie_155: 93 });
  assert.deepEqual(ext.seen.map((r) => [r.url, r.method]), [['https://ext/learn/progress', undefined]]);
  cub(dump);
  assert.equal('learned' in (await (await getMine(mineEnv())).json()), false, 'no extension: no key');
  cub(dump);
  assert.deepEqual((await (await getMine({ ...mineEnv(), EXT_LEARN: extension(() => new Response('{}')) })).json()).learned, {});
  for (const bad of [() => new Response('nope', { status: 500 }), () => new Response('[1]'), () => new Response('<html>')]) {
    cub(dump);
    assert.equal('learned' in (await (await getMine({ ...mineEnv(), EXT_LEARN: extension(bad) })).json()), false);
  }
  cub(dump);
  const down = { fetch: async () => { throw new Error('timeout'); } };
  assert.equal('learned' in (await (await getMine({ ...mineEnv(), EXT_LEARN: down })).json()), false);
});

// The Cache API's key is the address with only the parameters an answer depends on: ?x=<random> can't miss it.
test('edge cache: unknown query parameters share one entry, a language or version doesn\'t', async () => {
  const kept = new Map();
  globalThis.caches = { default: {
    match: async (req) => kept.get(req.url)?.clone(),
    put: async (req, res) => { kept.set(req.url, res); },
  } };
  try {
    tmdbAnswers({ 'tv/1/season/1': { episodes: [{ episode_number: 1, name: 'Pilot' }] } });
    const get = (q) => worker.fetch(new Request('https://w/season/1/1' + q, { headers: tv }), env);
    assert.equal((await get('?v=2&x=1')).status, 200);
    assert.equal((await get('?x=2&v=2&y=3')).status, 200);
    assert.equal(asked.length, 1, 'the second came from the cache');
    await get('?v=3');
    assert.equal(asked.length, 2, 'another version is another entry');
  } finally {
    delete globalThis.caches;
  }
});

// /mdblist is open (the plugin can't hold our token) and spends the key /card's scores share.
test('mdblist: a title and a batch are kept a day at the location; new batches are capped; bad ids refused', async () => {
  const kept = new Map();
  globalThis.caches = { default: {
    match: async (req) => kept.get(req.url)?.clone(),
    put: async (req, res) => { kept.set(req.url, res); },
  } };
  const on = { ...env, PASS_THROUGH: '1', MDBLIST_API_KEY: 'k' };
  const mdb = [];
  globalThis.fetch = async (url, init) => {
    mdb.push(String(url));
    return String(url).includes('/tmdb/movie/603') ? new Response(JSON.stringify({ ratings: [{ source: 'imdb', value: 8.7 }] }),
      { headers: { 'X-RateLimit-Remaining': '900' } })
      : new Response(JSON.stringify(JSON.parse(init.body).ids.map((id) => ({ ids: { tmdb: Number(id) }, ratings: [{ source: 'imdb', value: 7 }] }))));
  };
  try {
    const one = () => worker.fetch(new Request('https://w/mdblist/movie/603?x=' + Math.random()), on);
    assert.deepEqual(await (await one()).json(), { imdb: 8.7 });
    assert.equal((await one()).status, 200);
    assert.equal(mdb.length, 1, 'the second title ask came from the cache');
    const batch = (ids) => worker.fetch(new Request('https://w/mdblist/movie', { method: 'POST', body: JSON.stringify({ ids }) }), on);
    assert.deepEqual(await (await batch([2, 1])).json(), { 1: { imdb: 7 }, 2: { imdb: 7 } });
    assert.equal((await batch([1, 2, 2])).status, 200);
    assert.equal(mdb.length, 2, 'the same ids in another order: one MDBList call');
    assert.equal((await batch([])).status, 400);
    assert.equal((await batch(['1; DROP'])).status, 400);
    for (let i = 100; i < 200; i++) await batch([i]); // 98 more fill today's 100
    const before = mdb.length;
    assert.equal((await batch([9999])).status, 429, 'the 101st new batch of the day');
    assert.equal(mdb.length, before, 'and MDBList was not asked');
    assert.equal((await batch([100])).status, 200, 'a kept one still answers');
  } finally {
    delete globalThis.caches;
  }
});

// A route that throws is a 500 with CORS and a log line (not Cloudflare's error page); every call out has a timeout.
test('a route that throws answers 500 with CORS; calls out carry a timeout signal', async () => {
  const log = console.log;
  console.log = () => {};
  try {
    const res = await worker.fetch(new Request('https://w/timeline', { headers: stick }), env); // no DB: the query throws
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  } finally {
    console.log = log;
  }
  let signal;
  globalThis.fetch = async (url, init) => { signal = init?.signal; return new Response('{"results":[]}'); };
  await worker.fetch(new Request('https://w/home', { headers: stick }), env);
  assert.ok(signal instanceof AbortSignal, 'TMDB with a v4 token');
  await worker.fetch(new Request('https://w/home', { headers: stick }), { ...env, TMDB_API_KEY: 'a'.repeat(32) });
  assert.ok(signal instanceof AbortSignal, 'TMDB with a v3 key');
  cub({ 'users/get': { user: { id: 42 } } });
  globalThis.fetch = async (url, init) => { signal = init?.signal; return new Response('{"user":{"id":42}}'); };
  await worker.fetch(new Request('https://w/timeline', { headers: lampa }), { ...env, DB: d1(), CUB_ACCOUNTS: '42' });
  assert.ok(signal instanceof AbortSignal, 'CUB');
});

test('CUB_ACCOUNTS: spaces around the ids don\'t matter', async () => {
  cub({ 'users/get': { user: { id: 42 } } });
  const ok = await worker.fetch(new Request('https://w/timeline', { headers: lampa }), { ...env, DB: d1(), CUB_ACCOUNTS: '7, 42 ,9' });
  assert.equal(ok.status, 200);
  const no = await worker.fetch(new Request('https://w/timeline', { headers: lampa }), { ...env, DB: d1(), CUB_ACCOUNTS: '7, 43' });
  assert.equal(no.status, 403);
});

test('bodies: a stick\'s streams post with a null in it is skipped, not a 500; too long a body is refused by its header', async () => {
  const post = (path, body, headers = {}) => worker.fetch(new Request('https://w' + path, { method: 'POST', body,
    headers: { ...stick, ...headers } }), env);
  tmdbAnswers({});
  const res = await post('/streams/movie/tt1', JSON.stringify({ streams: [null, 5, { infoHash: 'a'.repeat(40), title: 'T' }] }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).total, 1);
  assert.equal((await post('/streams/movie/tt1', '{}', { 'Content-Length': '5000000' })).status, 413);
  assert.equal((await post('/voice/hear', 'x', { 'Content-Length': '2000000' })).status, 413);
});

// The hourly run has 50 subrequests on the free plan; follows (10) and the night's drops (13) share them with For you.
test('cron For you: the recommendations and the cards missing from the index together stay within RECS_FETCH, however many accounts', async () => {
  const seeds = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`movie_${i + 1}`, { g: 2, t: i + 1 }]));
  const grades = { '42:7': seeds, '43:1': seeds };
  const e = { ...mineEnv(), GRADES: { list: async () => ({ keys: [{ name: '42:7' }, { name: '43:1' }] }), get: async (k) => grades[k] ?? null } };
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos, card) VALUES ('movie', 99, 1, 0, null)").run();
  let calls = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls++;
    if (u.searchParams.get('append_to_response')?.startsWith('recommendations')) { // 30 each, none in the title index
      const n = Number(u.pathname.split('/')[3]);
      return new Response(JSON.stringify({ title: 'S', recommendations: { results: Array.from({ length: 30 }, (_, i) => ({
        id: 1000 + n * 30 + i, title: 'R', poster_path: '/p.jpg', vote_count: 500, vote_average: 7, genre_ids: [] })) } }));
    }
    const m = u.pathname.match(/\/3\/(movie|tv)\/(\d+)$/);
    return new Response(JSON.stringify({ id: Number(m[2]), title: 'R', poster_path: '/p.jpg' }));
  };
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.ok(calls <= 25, `${calls} TMDB calls`);
  assert.ok(calls > 20, 'the budget was used, not skipped');
});

test('cron For you: rows from before names are asked again after new seeds, NAMELESS (15) a run', async () => {
  const seeds = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`movie_${i + 1}`, { g: 2, t: i + 1 }]));
  const e = { ...mineEnv(), GRADES: { list: async () => ({ keys: [{ name: '42:7' }] }), get: async (k) => (k === '42:7' ? seeds : null) } };
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos, card) VALUES ('movie', 99, 1, 0, null)").run();
  for (let i = 2; i <= 21; i++) e.DB.raw.prepare('INSERT INTO recs (key, list, t) VALUES (?, ?, ?)').run(`movie_${i}`, '[]', Date.now());
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.searchParams.get('append_to_response')?.startsWith('recommendations')) asked.push(u.pathname.split('/')[3]);
    else if (u.pathname.startsWith('/3/movie/')) return new Response('{}', { status: 404 }); // cards: none needed here
    return new Response(JSON.stringify({ title: 'S', recommendations: { results: [] } }));
  };
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.equal(asked.length, 1 + 15, 'the new seed and 15 of the 20 nameless');
  assert.equal(asked[0], '1', 'the new seed first');
});

test('the daily run purges what nothing reads any more, and keeps the rest', async () => {
  const e = { ...env, DB: d1() };
  const day = 86400e3;
  const old = Date.now() - 100 * day;
  const fresh = Date.now() - day;
  for (const t of [old, fresh]) {
    e.DB.raw.prepare('INSERT INTO segments (key, value, t) VALUES (?, ?, ?)').run(`tv/1/1/${t}`, '', t);
    e.DB.raw.prepare('INSERT INTO fresh (key, out, t) VALUES (?, ?, ?)').run(`k${t}`, null, t);
    e.DB.raw.prepare('INSERT INTO news (who, key, t, card, head, line) VALUES (?, ?, ?, ?, ?, ?)').run('w', `k${t}`, t, '[]', 'h', 'l');
    e.DB.raw.prepare('INSERT INTO recs (key, list, t) VALUES (?, ?, ?)').run(`movie_${t}`, '[]', t);
    e.DB.raw.prepare('INSERT INTO maxvol (imdb, tracks, t) VALUES (?, ?, ?)').run(`tt${t}`, '{}', t);
    e.DB.raw.prepare('INSERT INTO intro_jobs (key, file, name, series, t) VALUES (?, ?, ?, ?, ?)').run(`h${t}`, 1, 'n', 's', t);
  }
  tmdbAnswers(known);
  await worker.scheduled({ cron: '37 3 * * *' }, e); // the Russian index run purges nothing: once a day is enough
  for (const table of ['segments', 'fresh', 'news', 'recs', 'maxvol', 'intro_jobs']) {
    assert.equal(e.DB.raw.prepare(`SELECT count(*) n FROM ${table}`).get().n, 2, `${table}: kept by the Russian run`);
  }
  tmdbAnswers(known);
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  for (const table of ['segments', 'fresh', 'news', 'recs', 'maxvol', 'intro_jobs']) {
    assert.equal(e.DB.raw.prepare(`SELECT count(*) n FROM ${table}`).get().n, 1, table);
    assert.ok(e.DB.raw.prepare(`SELECT t FROM ${table}`).get().t > old + day, `${table}: the new one stays`);
  }
});

test('segments/jobs: a job taken goes to the back, so five the detector can\'t finish never starve the rest', async () => {
  const e = { ...env, DB: d1() };
  for (let i = 1; i <= 7; i++) e.DB.raw.prepare('INSERT INTO intro_jobs (key, file, name, series, t) VALUES (?, 1, ?, ?, ?)').run(`${'a'.repeat(40)}/1/${i}`, 'n', 's', i);
  const take = async () => (await (await worker.fetch(new Request('https://w/segments/jobs', { headers: stick }), e)).json()).jobs.map((j) => j.key.split('/')[2]);
  assert.deepEqual(await take(), ['1', '2', '3', '4', '5']);
  assert.deepEqual(await take(), ['6', '7', '1', '2', '3'], 'the two never taken come first');
});

// Grades are D1 rows (grades.sql), one a film: two devices posting at once can't overwrite each other, and the grades of
// an install that kept them in KV move by themselves.
test('grades: POST merges per film (the newer t wins, null = removed is kept); sign-in required; two posts together lose nothing', async () => {
  const e = { ...env, DB: d1(), CUB_ACCOUNTS: '42' };
  cub({ 'users/get': { user: { id: 42 } } });
  const post = (grades, headers = lampa, init = {}) => worker.fetch(new Request('https://w/grades', { method: 'POST', headers,
    body: JSON.stringify({ grades }), ...init }), e);
  const first = await post({ movie_1: { g: 2, t: 10, card: { id: 1 } }, tv_2: { g: 1, t: 10 }, bad: { g: 1, t: 1 }, movie_3: { g: 1 } });
  assert.deepEqual(await first.json(), { movie_1: { g: 2, t: 10, card: { id: 1 } }, tv_2: { g: 1, t: 10 } });
  const second = await (await post({ movie_1: { g: 0, t: 5 }, tv_2: { g: null, t: 20 }, movie_4: { g: -1, t: 1 } })).json();
  assert.deepEqual(second, { movie_1: { g: 2, t: 10, card: { id: 1 } }, tv_2: { g: null, t: 20 }, movie_4: { g: -1, t: 1 } },
    'older t ignored, a removal kept, a new film added');
  // two devices at once: each its own film, both stay
  await Promise.all([post({ movie_5: { g: 1, t: 30 } }), post({ movie_6: { g: 2, t: 30 } })]);
  assert.deepEqual(Object.keys(await (await post({})).json()).sort(), ['movie_1', 'movie_4', 'movie_5', 'movie_6', 'tv_2']);
  assert.equal((await post({}, {})).status, 401, 'no sign-in');
  assert.equal((await post([])).status, 400);
  assert.equal((await post({}, lampa, { headers: { ...lampa, 'Content-Length': '9000000' } })).status, 413);
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await post({})).status, 401, 'not in CUB_ACCOUNTS');
  assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM grades WHERE who = '42:7'").get().n, 5);
});

test('grades: an account still in KV is copied to D1 on first use and then D1 rules; the hourly run moves the others', async () => {
  const kv = { '42:7': { movie_1: { g: 2, t: 5 }, tv_2: { g: 'skip', t: 6 }, bad: { g: 1, t: 1 } }, '43:1': { movie_9: { g: 1, t: 1 } } };
  const e = { ...env, DB: d1(), CUB_ACCOUNTS: '42', GRADES: { list: async () => ({ keys: Object.keys(kv).map((name) => ({ name })) }),
    get: async (k) => kv[k] ?? null } };
  cub({ 'users/get': { user: { id: 42 } } });
  const res = await worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa,
    body: JSON.stringify({ grades: { movie_1: { g: 0, t: 4 } } }) }), e);
  assert.deepEqual(await res.json(), { movie_1: { g: 2, t: 5 }, tv_2: { g: 'skip', t: 6 } }, 'KV\'s kept, the older post ignored');
  kv['42:7'] = { movie_77: { g: 1, t: 99 } }; // KV changes after the move: not read again
  const again = await (await worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa, body: '{"grades":{}}' }), e)).json();
  assert.deepEqual(Object.keys(again).sort(), ['movie_1', 'tv_2']);
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos, card) VALUES ('movie', 99, 1, 0, null)").run();
  tmdbAnswers({});
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.equal(e.DB.raw.prepare("SELECT count(*) n FROM grades WHERE who = '43:1'").get().n, 1, 'the cron moved the other account');
});

test('grades: 5000 grades with cards go in chunks, no bound value near D1\'s 2 MB; one over the limit is refused', async () => {
  const e = { ...env, DB: d1(), CUB_ACCOUNTS: '42' };
  let widest = 0;
  const prepare = e.DB.prepare;
  e.DB.prepare = (sql) => {
    const st = prepare(sql);
    return { ...st, bind: (...a) => { widest = Math.max(widest, ...a.map((x) => String(x).length)); return st.bind(...a); } };
  };
  cub({ 'users/get': { user: { id: 42 } } });
  const many = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`movie_${i + 1}`,
    { g: 1, t: 1000 + i, card: { id: i + 1, overview: 'x'.repeat(400) } }]));
  const post = (grades) => worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa, body: JSON.stringify({ grades }) }), e);
  const res = await post(many(5000));
  assert.equal(res.status, 200);
  assert.equal(Object.keys(await res.json()).length, 5000);
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM grades').get().n, 5000);
  assert.ok(widest < 1e6, `${widest} characters in one bound value`);
  assert.equal((await post(many(5001))).status, 413);
});


// Netflix's Top 10 (Settings → Country): its file of every country and week, read in chunks of any size
const TSV_HEAD = 'country_name\tcountry_iso2\tweek\tcategory\tweekly_rank\tshow_title\tseason_title\tcumulative_weeks_in_top_10\n';
const tsvLines = (country, iso, week, list) => list.map(([category, rank, title]) =>
  `${country}\t${iso}\t${week}\t${category}\t${rank}\t${title}\tN/A\t1\n`).join('');
const TSV = TSV_HEAD
  + tsvLines('Argentina', 'AR', '2026-11-15', [['Films', 1, 'Uno']]) + tsvLines('Argentina', 'AR', '2026-11-08', [['Films', 1, 'Old']])
  + tsvLines('Bulgaria', 'BG', '2026-11-15', [['TV', 2, 'Lupin'], ['TV', 1, 'Black Doves'], ['TV', 3, 'Lupin'], ['Films', 1, 'Heist']])
  + tsvLines('Bulgaria', 'BG', '2026-11-08', [['TV', 1, 'Older']]).repeat(40)
  + tsvLines('Vietnam', 'VN', '2026-11-15', [['Films', 1, 'Last']]);
function chunked(text, size) {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({ pull(c) {
    if (at >= bytes.length) return c.close();
    c.enqueue(bytes.slice(at, at += size));
  } });
}
const tmdbSearch = {
  'Black Doves': [{ id: 1, name: 'Black Doves', first_air_date: '2024-12-05', poster_path: '/d.jpg', popularity: 50 }],
  Lupin: [{ id: 3, name: 'Lupin the Third', poster_path: '/l3.jpg', popularity: 90 },
    { id: 2, name: 'Lupin', first_air_date: '2021-01-08', poster_path: '/l.jpg', popularity: 40 },
    { id: 4, name: 'Lupin', poster_path: '/old.jpg', popularity: 1 }],
  Heist: [{ id: 9, title: 'Heist', release_date: '2026-10-01', poster_path: '/h.jpg', popularity: 5 }],
};
function netflixAnswers(size = 7) {
  asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const u = new URL(url);
    if (u.hostname === 'www.netflix.com') return new Response(chunked(TSV, size));
    if (u.pathname.startsWith('/3/search/')) return new Response(JSON.stringify({ results: tmdbSearch[u.searchParams.get('query')] || [] }));
    return new Response('down', { status: 500 });
  };
}

test('Top 10: a country\'s newest week, best first, whatever size the chunks come in; series once; exact names first', async () => {
  for (const size of [1, 5, 64, 100000]) {
    netflixAnswers(size);
    const e = { ...env, DB: d1() };
    const res = await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e);
    const got = await res.json();
    assert.equal(got.week, '2026-11-15', `chunks of ${size}`);
    assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT rows FROM top10 WHERE country = ?').get('BG').rows), got.rows);
    assert.deepEqual(got.rows, [
      ['Top 10 series on Netflix in Bulgaria', [[1, 'tv', 'Black Doves', '2024', '/d.jpg', 0, ''], [2, 'tv', 'Lupin', '2021', '/l.jpg', 0, '']]],
      ['Top 10 films on Netflix in Bulgaria', [[9, 'movie', 'Heist', '2026', '/h.jpg', 0, '']]],
    ]);
  }
  // the first country and the last one too
  for (const [iso, title] of [['AR', 'Uno'], ['VN', 'Last']]) {
    netflixAnswers(3);
    tmdbSearch[title] = [{ id: 7, title, poster_path: '/x.jpg' }];
    const e = { ...env, DB: d1() };
    assert.equal((await (await worker.fetch(new Request(`https://w/top10/refresh?country=${iso}`, { headers: tv }), e)).json()).rows.length, 1);
    assert.equal(JSON.parse(e.DB.raw.prepare('SELECT rows FROM top10').get().rows)[0][1][0][2], title);
  }
});

test('Top 10: titles found once (TMDB not asked again); a country Netflix doesn\'t list or no token: nothing', async () => {
  netflixAnswers();
  const e = { ...env, DB: d1() };
  await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e);
  netflixAnswers();
  await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e);
  assert.deepEqual(asked.filter((u) => u.includes('/search/')), []);
  assert.equal(await (await worker.fetch(new Request('https://w/top10/refresh?country=XX', { headers: tv }), e)).text(), 'null');
  assert.equal((await worker.fetch(new Request('https://w/top10/refresh?country=BG'), e)).status, 403);
});

test('Home with ?country=: its Netflix rows first; a first ask reads them behind the answer, kept by nobody until read', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const own = [];
  const waits = [];
  const e = { ...env, DB: d1(), SELF: { fetch: async (u, init) => (own.push([u, init.headers['X-Play-Token']]), new Response('null')) } };
  const ctx = { waitUntil: (p) => waits.push(p) };
  const first = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual((await first.json()).rows.map(([t]) => t), ['Today in trend']);
  await Promise.all(waits);
  assert.deepEqual(own, [['https://self/top10/refresh?country=BG', 'stick-token']]);
  assert.equal((await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx)).headers.get('Cache-Control'), 'no-store');
  assert.equal(own.length, 1); // asked once: the cron reads it if that one failed
  e.DB.raw.prepare("UPDATE top10 SET week = '2026-11-15', rows = ?").run(JSON.stringify([['Top 10 series on Netflix in Bulgaria', [[1, 'tv', 'B', '', '/b.jpg', 0, '']]]]));
  const next = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
  assert.equal(next.headers.get('Cache-Control'), 'max-age=3600');
  assert.deepEqual((await next.json()).rows.map(([t]) => t), ['Top 10 series on Netflix in Bulgaria', 'Today in trend']);
  for (const c of ['ZZ', 'constructor', '__proto__']) {
    const none = await worker.fetch(new Request(`https://w/home?country=${c}`, { headers: tv }), e, ctx);
    assert.deepEqual((await none.json()).rows.map(([t]) => t), ['Today in trend'], c);
    assert.equal(none.headers.get('Cache-Control'), 'max-age=3600');
  }
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM top10').get().n, 1);
});

test('Top 10: Netflix down → tried again in 6 hours, not at the next hourly run; the rows it had stay', async () => {
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-01-04', '[[\"r\", []]]', ?, 0)").run(Date.now());
  globalThis.fetch = async () => new Response('down', { status: 503 });
  assert.equal((await worker.fetch(new Request('https://w/top10/refresh', { headers: tv }), e)).status, 500);
  const row = e.DB.raw.prepare('SELECT rows, t FROM top10').get();
  assert.ok(Date.now() - row.t < 5000);
  assert.equal(row.rows, '[["r", []]]');
  netflixAnswers();
  assert.equal(await (await worker.fetch(new Request('https://w/top10/refresh', { headers: tv }), e)).text(), 'null'); // none due
});

test('Top 10: the app\'s Settings → Country lists the same countries as the worker', () => {
  const js = readFileSync(new URL('./cloudflare-worker.js', import.meta.url), 'utf8');
  const java = readFileSync(new URL('../app/src/local/lampanative/Home.java', import.meta.url), 'utf8');
  const worker = Object.fromEntries([...js.slice(js.indexOf('const NETFLIX_COUNTRIES'), js.indexOf('};', js.indexOf('const NETFLIX_COUNTRIES')))
    .matchAll(/([A-Z]{2}): '((?:[^'\\]|\\.)*)'/g)].map(([, iso, name]) => [iso, name.replace(/\\'/g, "'")]));
  const list = java.slice(java.indexOf('COUNTRIES = '), java.indexOf(';', java.indexOf('COUNTRIES = ')));
  const app = Object.fromEntries([...list.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('').split('|').map((c) => [c.slice(0, 2), c.slice(3)]));
  assert.equal(Object.keys(worker).length, 94);
  assert.deepEqual(app, worker);
});

test('Top 10: read again only once a newer week can be out (its Sunday + 9 days), every 6 hours until then', async () => {
  const e = { ...env, DB: d1() };
  const day = 86400e3;
  const at = (days) => new Date(Date.now() - days * day).toISOString().slice(0, 10);
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', ?, '[]', ?, 0), ('AR', ?, '[]', ?, 0)")
    .run(at(3), Date.now(), at(10), Date.now());
  netflixAnswers();
  assert.equal((await (await worker.fetch(new Request('https://w/top10/refresh', { headers: tv }), e)).json()).country, 'AR');
  netflixAnswers();
  assert.equal(await (await worker.fetch(new Request('https://w/top10/refresh', { headers: tv }), e)).text(), 'null'); // BG's week is 3 days old
});

test('Home: a country read with no rows is kept as any Home', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-15', '[]', ?, ?)").run(Date.now(), Date.now());
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
});

test('Top 10: a country Netflix lists but the file lacks: today as its week, kept and not read again for 9 days', async () => {
  netflixAnswers();
  const e = { ...env, DB: d1() };
  assert.deepEqual((await (await worker.fetch(new Request('https://w/top10/refresh?country=US', { headers: tv }), e)).json()).rows, []);
  const row = e.DB.raw.prepare('SELECT week, rows FROM top10').get();
  assert.equal(row.week, new Date().toISOString().slice(0, 10));
  e.DB.raw.prepare('UPDATE top10 SET t = 0').run();
  assert.equal(await (await worker.fetch(new Request('https://w/top10/refresh', { headers: tv }), e)).text(), 'null');
});

test('Home: D1 failing → no Netflix rows and no read started', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const own = [];
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('D1 down'); }, run: async () => { throw new Error('D1 down'); } }) }) };
  const e = { ...env, DB: broken, SELF: { fetch: async (u) => own.push(u) } };
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.deepEqual((await res.json()).rows.map(([t]) => t), ['Today in trend']);
  assert.deepEqual(own, []);
});

test('Top 10: a title TMDB had none of is looked for again a day later', async () => {
  netflixAnswers();
  const e = { ...env, DB: d1() };
  const keep = tmdbSearch.Heist;
  delete tmdbSearch.Heist;
  await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e);
  assert.equal(e.DB.raw.prepare("SELECT card FROM top10_titles WHERE key = 'movie:Heist'").get().card, 'null');
  tmdbSearch.Heist = keep;
  netflixAnswers();
  await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e);
  assert.deepEqual(asked.filter((u) => u.includes('/search/')), []); // within the day: not again
  e.DB.raw.prepare("UPDATE top10_titles SET t = 0 WHERE key = 'movie:Heist'").run();
  netflixAnswers();
  const { rows } = await (await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e)).json();
  assert.equal(asked.filter((u) => u.includes('/search/')).length, 1);
  assert.equal(rows[1][1][0][2], 'Heist');
});

test('Home: the first read failed → Home kept as ever (max-age), no Netflix rows', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '', '[]', ?, ?)").run(Date.now(), Date.now());
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
});

test('Home right after a pick: the first read\'s rows when it is done in time', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const rows = [['Top 10 films on Netflix in Bulgaria', [[9, 'movie', 'H', '', '/h.jpg', 0, '']]]];
  const e = { ...env, DB: d1(), SELF: { fetch: async () => new Response(JSON.stringify({ rows })) } };
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.deepEqual((await res.json()).rows.map(([t]) => t), ['Top 10 films on Netflix in Bulgaria', 'Today in trend']);
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
});

test('Top 10: workerd\'s big reads (readAtLeast), the path Cloudflare runs', async () => {
  const proto = ReadableStreamBYOBReader.prototype;
  proto.readAtLeast = async function (min, view) { // workerd's: at least min bytes unless the stream ends
    let n = 0;
    for (;;) {
      const { done, value } = await this.read(new Uint8Array(view.buffer, n, view.byteLength - n));
      if (value) { view = new Uint8Array(value.buffer); n += value.byteLength; }
      if (done || n >= min) return { done: done && n === 0, value: new Uint8Array(view.buffer, 0, n) };
    }
  };
  try {
    for (const size of [700, 5000]) {
      const bytes = new TextEncoder().encode(TSV);
      let at = 0;
      // a bare byte stream that answers each read in place (node's Response around it never settles a BYOB read)
      const body = new ReadableStream({ type: 'bytes', pull(c) {
        const req = c.byobRequest;
        if (at >= bytes.length) {
          c.close();
          req?.respond(0);
          return;
        }
        const n = Math.min(size, req.view.byteLength, bytes.length - at);
        req.view.set(bytes.subarray(at, at += n));
        req.respond(n);
      } });
      globalThis.fetch = async (url) => (new URL(url).hostname === 'www.netflix.com' ? { ok: true, body }
        : new Response(JSON.stringify({ results: tmdbSearch[new URL(url).searchParams.get('query')] || [] })));
      const e = { ...env, DB: d1() };
      const got = await (await worker.fetch(new Request('https://w/top10/refresh?country=BG', { headers: tv }), e)).json();
      assert.deepEqual(got.rows.map(([t, c]) => [t, c.map((x) => x[2])]), [
        ['Top 10 series on Netflix in Bulgaria', ['Black Doves', 'Lupin']], ['Top 10 films on Netflix in Bulgaria', ['Heist']]], `chunks of ${size}`);
    }
  } finally {
    delete proto.readAtLeast;
  }
});

// Home's rows of the other services (JustWatch's popular titles of the country, by TMDB id)
function servicesAnswer(lists, ok = true) {
  asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    const u = new URL(url);
    if (u.hostname === 'apis.justwatch.com') {
      if (!ok) return new Response('down', { status: 503 });
      const q = JSON.parse(init.body);
      assert.equal(q.variables.c, 'BG');
      return new Response(JSON.stringify({ data: Object.fromEntries(Object.entries(lists).map(([p, items]) => [p, { edges: items.map(([t, id]) =>
        ({ node: { objectType: t, content: { externalIds: { tmdbId: String(id) } } } })) }])) }));
    }
    const m = u.pathname.match(/^\/3\/(movie|tv)\/(\d+)$/);
    if (m) return new Response(JSON.stringify({ id: Number(m[2]), name: `N${m[2]}`, title: `N${m[2]}`, poster_path: '/p.jpg', vote_average: 7 }));
    if (u.pathname === '/3/trending/all/day') return new Response(JSON.stringify({ results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] }));
    return new Response('down', { status: 500 });
  };
}

test('Home with ?country=: a row per service that has titles there, in order, after Netflix\'s; their cards kept', async () => {
  servicesAnswer({ dnp: [['SHOW', 11], ['MOVIE', 12]], mxx: [], prv: [['SHOW', 13]], atp: [], sst: [['SHOW', 0]] });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', ?, ?, ?)")
    .run(JSON.stringify([['Top 10 series on Netflix in Bulgaria', [[1, 'tv', 'B', '', '/b.jpg', 0, '']]]]), Date.now(), Date.now());
  const { rows } = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} })).json();
  assert.deepEqual(rows.map(([t, c]) => [t, c.map((x) => `${x[1]}:${x[0]}`)]).slice(0, 3), [
    ['Top 10 series on Netflix in Bulgaria', ['tv:1']],
    ['Popular on Disney+ in Bulgaria', ['tv:11', 'movie:12']],
    ['Popular on Prime Video in Bulgaria', ['tv:13']],
  ]);
  assert.equal(rows[3][0], 'Today in trend');
  servicesAnswer({ dnp: [['SHOW', 11], ['MOVIE', 12]], mxx: [], prv: [['SHOW', 13]], atp: [], sst: [] });
  await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.deepEqual(asked.filter((u) => /\/3\/(movie|tv)\/\d+$/.test(new URL(u).pathname)), []); // cards from the titles index
});

test('Home: JustWatch down → no service rows, Home as ever; no country → JustWatch not asked', async () => {
  servicesAnswer({}, false);
  const e = { ...env, DB: d1() };
  const down = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(down.status, 200);
  assert.ok(!(await down.json()).rows.some(([t]) => t.startsWith('Popular on')));
  servicesAnswer({});
  await worker.fetch(new Request('https://w/home', { headers: tv }), e, { waitUntil: () => {} });
  assert.deepEqual(asked.filter((u) => u.includes('justwatch')), []);
});

test('Home: the services\' rows kept 12 hours at the Cloudflare location, a failure an hour', async () => {
  const kept = new Map();
  const ages = [];
  globalThis.caches = { default: {
    match: async (k) => kept.get(k.url)?.clone(),
    put: async (k, res) => { ages.push(res.headers.get('Cache-Control')); kept.set(k.url, res); },
  } };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const e = { ...env, DB: d1() };
    // an older shape under the key (v1 kept bare ids under /popular/BG; one under v2 must not break Home either)
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify([[['tv', 11]]])));
    servicesAnswer({ dnp: [['SHOW', 11]], mxx: [['SHOW', 11]], prv: [], atp: [], sst: [] });
    const first = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx)).json();
    await Promise.all(waits);
    assert.deepEqual(first.rows.filter(([t]) => t.startsWith('Popular')).map(([t, c]) => [t, c.length]),
      [['Popular on Disney+ in Bulgaria', 1], ['Popular on HBO Max in Bulgaria', 1]]);
    assert.equal(asked.filter((u) => new URL(u).pathname === '/3/tv/11').length, 1); // on two services, asked once
    servicesAnswer({});
    const again = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    assert.deepEqual(asked.filter((u) => u.includes('justwatch') || /^\/3\/tv\/\d+$/.test(new URL(u).pathname)), []);
    assert.equal((await again.json()).rows.filter(([t]) => t.startsWith('Popular')).length, 2);
    kept.clear();
    servicesAnswer({}, false);
    await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    await Promise.all(waits);
    servicesAnswer({});
    await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    assert.deepEqual(asked.filter((u) => u.includes('justwatch')), []); // the failure is kept
    assert.ok(ages.every((a) => a === 'max-age=129600')); // 36 hours; freshness in the entry
    const last = await kept.get('https://justwatch.cache/v2/popular/BG').clone().json();
    assert.ok(last.done && Math.abs(last.fresh - Date.now() - 3600e3) < 5000); // the failure: an hour
  } finally {
    delete globalThis.caches;
  }
});

test('Home: 20 new cards a Home; until all are found Home is not kept, the next one brings the rest', async () => {
  const many = Array.from({ length: 35 }, (_, i) => ['MOVIE', 100 + i]);
  servicesAnswer({ dnp: many.slice(0, 12), mxx: many.slice(12, 24), prv: many.slice(24), atp: [], sst: [] });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
  const first = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  const count = (rows) => rows.filter(([t]) => t.startsWith('Popular')).reduce((n, [, c]) => n + c.length, 0);
  assert.equal(count((await first.json()).rows), 20);
  const next = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(next.headers.get('Cache-Control'), 'max-age=3600');
  assert.equal(count((await next.json()).rows), 35);
});

test('Home: a country Netflix doesn\'t list asks no JustWatch; a service JustWatch fails alone leaves only its row out', async () => {
  servicesAnswer({});
  const e = { ...env, DB: d1() };
  await worker.fetch(new Request('https://w/home?country=XX', { headers: tv }), e, { waitUntil: () => {} });
  assert.deepEqual(asked.filter((u) => u.includes('justwatch')), []);
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'apis.justwatch.com') return new Response(JSON.stringify({ errors: [{ message: 'mxx failed' }],
      data: { dnp: { edges: [{ node: { objectType: 'SHOW', content: { externalIds: { tmdbId: '11' } } } }] }, mxx: null } }));
    if (u.pathname === '/3/tv/11') return new Response(JSON.stringify({ id: 11, name: 'S', poster_path: '/p.jpg' }));
    if (u.pathname === '/3/trending/all/day') return new Response(JSON.stringify({ results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] }));
    return new Response('down', { status: 500 });
  };
  const { rows } = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} })).json();
  assert.deepEqual(rows.filter(([t]) => t.startsWith('Popular')).map(([t]) => t), ['Popular on Disney+ in Bulgaria']);
});

test('Home: a title TMDB lacks (404) stays out and Home is kept: done is "nothing cut by the budget"', async () => {
  servicesAnswer({ dnp: [['SHOW', 11], ['MOVIE', 999]], mxx: [], prv: [], atp: [], sst: [] });
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => (new URL(url).pathname === '/3/movie/999' ? new Response('{}', { status: 404 }) : inner(url, init));
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
  assert.deepEqual((await res.json()).rows.find(([t]) => t.startsWith('Popular on Disney+'))[1].map((c) => c[0]), [11]);
});

test('Home: a TMDB failure (not a 404) on a card → not done: Home not kept, the next build asks it again', async () => {
  servicesAnswer({ dnp: [['SHOW', 11], ['MOVIE', 998]], mxx: [], prv: [], atp: [], sst: [] });
  const inner = globalThis.fetch;
  let down = true;
  globalThis.fetch = async (url, init) => (new URL(url).pathname === '/3/movie/998' && down ? new Response('busy', { status: 429 }) : inner(url, init));
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
  const first = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(first.headers.get('Cache-Control'), 'no-store');
  down = false;
  const next = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(next.headers.get('Cache-Control'), 'max-age=3600');
  assert.equal((await next.json()).rows.find(([t]) => t.startsWith('Popular on Disney+'))[1].length, 2);
});

test('Home: exactly 20 new cards → all asked, nothing cut, Home kept', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ['MOVIE', 200 + i]);
  servicesAnswer({ dnp: many.slice(0, 12), mxx: many.slice(12), prv: [], atp: [], sst: [] });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
});

function cacheStub() {
  const kept = new Map();
  globalThis.caches = { default: {
    match: async (k) => kept.get(k.url)?.clone(),
    put: async (k, res) => { kept.set(k.url, res); },
  } };
  return kept;
}

test('Home: one card TMDB keeps failing → built again a minute later, done after 3 builds without a new card', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const e = { ...env, DB: d1() };
    e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
    const answers = [];
    for (let i = 0; i < 4; i++) {
      servicesAnswer({ dnp: [['SHOW', 11], ['MOVIE', 997]], mxx: [], prv: [], atp: [], sst: [] });
      const inner = globalThis.fetch;
      globalThis.fetch = async (url, init) => (new URL(url).pathname === '/3/movie/997' ? new Response('oops', { status: 500 }) : inner(url, init));
      const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
      await Promise.all(waits);
      answers.push(res.headers.get('Cache-Control'));
      const v = await kept.get('https://justwatch.cache/v2/popular/BG').clone().json();
      if (!v.done) {
        v.retry = 0; // the minute is over
        kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify(v)));
      }
    }
    assert.deepEqual(answers, ['no-store', 'no-store', 'no-store', 'max-age=3600']); // the first found card 11
  } finally {
    delete globalThis.caches;
  }
});

test('Home: JustWatch slower than SERVICES_WAIT → Home without those rows, not kept; the build goes on for the next', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    let release;
    const slow = new Promise((ok) => { release = ok; });
    servicesAnswer({ dnp: [['SHOW', 11]], mxx: [], prv: [], atp: [], sst: [] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (new URL(url).hostname === 'apis.justwatch.com' ? (await slow, inner(url, init)) : inner(url, init));
    const e = { ...env, DB: d1(), SERVICES_WAIT: '20' };
    e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
    const first = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    assert.equal(first.headers.get('Cache-Control'), 'no-store');
    assert.ok(!(await first.json()).rows.some(([t]) => t.startsWith('Popular on')));
    assert.equal(waits.length, 2); // the services' build and the best rows' (none: no MDBList key)
    release();
    await Promise.all(waits);
    const next = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    assert.equal(next.headers.get('Cache-Control'), 'max-age=3600');
    assert.ok((await next.json()).rows.some(([t]) => t === 'Popular on Disney+ in Bulgaria'));
    assert.ok(kept.size === 1);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: JustWatch failing on a rebuild keeps the rows it had (an hour), not none', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const row = [['Popular on Disney+ in Bulgaria', [[11, 'tv', 'S', '', '/p.jpg', 70, '']]]];
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ rows: row, done: false, retry: 0, tries: 1 })));
    servicesAnswer({}, false);
    const e = { ...env, DB: d1() };
    const res = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx)).json();
    await Promise.all(waits);
    assert.deepEqual(res.rows.filter(([t]) => t.startsWith('Popular on')), row);
    assert.deepEqual((await kept.get('https://justwatch.cache/v2/popular/BG').clone().json()).rows, row);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: unfinished rows are not built again within their minute', async () => {
  const kept = cacheStub();
  try {
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ rows: [], done: false, retry: Date.now() + 60e3, tries: 1 })));
    servicesAnswer({});
    const e = { ...env, DB: d1() };
    const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
    assert.deepEqual(asked.filter((u) => u.includes('justwatch')), []);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  } finally {
    delete globalThis.caches;
  }
});

test('Home: a build cut by the budget that found cards starts the try count again; one that found none counts', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const many = Array.from({ length: 35 }, (_, i) => ['MOVIE', 300 + i]);
    servicesAnswer({ dnp: many.slice(0, 12), mxx: many.slice(12, 24), prv: many.slice(24), atp: [], sst: [] });
    const e = { ...env, DB: d1() };
    await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    await Promise.all(waits);
    const v = await kept.get('https://justwatch.cache/v2/popular/BG').clone().json();
    assert.equal(v.done, false);
    assert.equal(v.tries, 0); // 30 found
    // TMDB throws for every card: no progress, counted
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ ...v, retry: 0 })));
    servicesAnswer({ dnp: many.slice(0, 12), mxx: many.slice(12, 24), prv: many.slice(24), atp: [], sst: [] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (/^\/3\/movie\/\d+$/.test(new URL(url).pathname) ? Promise.reject(new Error('reset')) : inner(url, init));
    const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    await Promise.all(waits);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal((await kept.get('https://justwatch.cache/v2/popular/BG').clone().json()).tries, 1);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: a slow rebuild keeps the rows Home had; two Homes within a build start one build', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const row = [['Popular on Disney+ in Bulgaria', [[11, 'tv', 'S', '', '/p.jpg', 70, '']]]];
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ rows: row, done: false, retry: 0, tries: 0, missing: 2 })));
    let release;
    const slow = new Promise((ok) => { release = ok; });
    servicesAnswer({ dnp: [['SHOW', 11]], mxx: [], prv: [], atp: [], sst: [] });
    const inner = globalThis.fetch;
    let builds = 0;
    globalThis.fetch = async (url, init) => (new URL(url).hostname === 'apis.justwatch.com' ? (builds++, await slow, inner(url, init)) : inner(url, init));
    const e = { ...env, DB: d1(), SERVICES_WAIT: '20' };
    // the second Home comes while the first one's build still waits on JustWatch (a build takes seconds)
    const a = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx)).json();
    const b = await (await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx)).json();
    for (const h of [a, b]) assert.deepEqual(h.rows.filter(([t]) => t.startsWith('Popular on')), row);
    release();
    await Promise.all(waits);
    assert.equal(builds, 1);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: at the 12-hour rebuild a JustWatch failure keeps the rows (the entry outlives its freshness)', async () => {
  const kept = cacheStub();
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  try {
    const row = [['Popular on Disney+ in Bulgaria', [[11, 'tv', 'S', '', '/p.jpg', 70, '']]]];
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ rows: row, done: true, fresh: Date.now() - 1 })));
    servicesAnswer({}, false);
    const e = { ...env, DB: d1() };
    e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
    const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, ctx);
    await Promise.all(waits);
    assert.ok(asked.some((u) => u.includes('justwatch'))); // past its freshness: asked again
    assert.deepEqual((await res.json()).rows.filter(([t]) => t.startsWith('Popular on')), row);
    assert.deepEqual((await kept.get('https://justwatch.cache/v2/popular/BG').clone().json()).rows, row);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: the cache failing drops only the services\' rows; Netflix\'s stay', async () => {
  globalThis.caches = { default: { match: async () => { throw new Error('cache down'); }, put: async () => { throw new Error('cache down'); } } };
  try {
    servicesAnswer({ dnp: [['SHOW', 11]], mxx: [], prv: [], atp: [], sst: [] });
    const e = { ...env, DB: d1() };
    e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', ?, ?, ?)")
      .run(JSON.stringify([['Top 10 series on Netflix in Bulgaria', [[1, 'tv', 'B', '', '/b.jpg', 0, '']]]]), Date.now(), Date.now());
    const waits = [];
    const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: (p) => waits.push(p) });
    await Promise.allSettled(waits);
    assert.equal(res.status, 200);
    const titles = (await res.json()).rows.map(([t]) => t);
    assert.equal(titles[0], 'Top 10 series on Netflix in Bulgaria');
    assert.equal(titles[1], 'Popular on Disney+ in Bulgaria'); // built, though the cache can't keep it
  } finally {
    delete globalThis.caches;
  }
});

test('Home: whole rows past their 12 hours are still done while rebuilt (Home kept)', async () => {
  const kept = cacheStub();
  try {
    const row = [['Popular on Disney+ in Bulgaria', [[11, 'tv', 'S', '', '/p.jpg', 70, '']]]];
    kept.set('https://justwatch.cache/v2/popular/BG', new Response(JSON.stringify({ rows: row, done: true, fresh: Date.now() - 1 })));
    let release;
    const slow = new Promise((ok) => { release = ok; });
    servicesAnswer({ dnp: [['SHOW', 11]], mxx: [], prv: [], atp: [], sst: [] });
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, init) => (new URL(url).hostname === 'apis.justwatch.com' ? (await slow, inner(url, init)) : inner(url, init));
    const e = { ...env, DB: d1(), SERVICES_WAIT: '20' };
    e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', '[]', ?, ?)").run(Date.now(), Date.now());
    const waits = [];
    const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: (p) => waits.push(p) });
    assert.equal(res.headers.get('Cache-Control'), 'max-age=3600');
    assert.equal(res.headers.get('X-Services'), 'cache'); // the rows Home had, while the rebuild is slow
    assert.deepEqual((await res.json()).rows.filter(([t]) => t.startsWith('Popular on')), row);
    release();
    await Promise.all(waits);
  } finally {
    delete globalThis.caches;
  }
});

test('Home: Netflix\'s lookup failing (a bad row) → Home without them and not kept', async () => {
  tmdbAnswers({ 'trending/all/day': { results: [{ id: 5, media_type: 'movie', title: 'T', poster_path: '/t.jpg' }] } });
  const e = { ...env, DB: d1() };
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', 'not json', ?, ?)").run(Date.now(), Date.now());
  const res = await worker.fetch(new Request('https://w/home?country=BG', { headers: tv }), e, { waitUntil: () => {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('voice/taste: the newest Loved, Liked and Disliked (original titles, years; skip and removed left out) and the country\'s Home rows', async () => {
  const e = { ...env, PLAY_TOKEN: 'stick-token', DB: d1(), CUB_ACCOUNTS: '42' };
  cub({ 'users/get': { user: { id: 42 } } });
  await worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa, body: JSON.stringify({ grades: {
    movie_1: { g: 2, t: 10, card: { id: 1, title: 'Дюна', original_title: 'Dune', release_date: '2021-09-15' } },
    tv_2: { g: 2, t: 20, card: { id: 2, name: 'Сёгун', original_name: 'Shōgun', first_air_date: '2024-02-27' } },
    movie_3: { g: 1, t: 5, card: { id: 3, title: 'Heat', release_date: '1995' } },
    movie_4: { g: -1, t: 5, card: { id: 4, original_title: 'Cats', release_date: '2019' } },
    movie_5: { g: 0, t: 6, card: { id: 5, original_title: 'Tenet' } },
    tv_6: { g: 'skip', t: 7, card: { id: 6, original_name: 'Skipped' } },
    movie_7: { g: null, t: 8, card: { id: 7, original_title: 'Removed' } }, movie_8: { g: 1, t: 1, card: { id: 8 } } } }) }), e);
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', ?, ?, ?)")
    .run(JSON.stringify([['Top 10 series in Bulgaria', [[9, 'tv', 'Wednesday', '2022', '/w.jpg', 85, '']]]]), Date.now(), Date.now());
  const taste = (headers, q = '') => worker.fetch(new Request(`https://w/voice/taste${q}`, { headers }), e);
  const { taste: text } = await (await taste({ ...stick, ...lampa })).json();
  assert.equal(text, 'Disliked: Tenet; Cats (2019)\nLiked: Heat (1995)\nLoved: Shōgun (2024); Dune (2021)');
  const bg = (await (await taste({ ...stick, ...lampa }, '?country=BG')).json()).taste;
  assert.ok(bg.startsWith('Top 10 series in Bulgaria: Wednesday (2022)\nDisliked: '), bg);
  const many = {};
  for (let i = 0; i < 40; i++) many[`movie_${100 + i}`] = { g: 2, t: 100 + i, card: { id: 100 + i, original_title: `${'A rather long film title '.repeat(8)}${i}` } };
  await worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa, body: JSON.stringify({ grades: many }) }), e);
  const long = (await (await taste({ ...stick, ...lampa }, '?country=BG')).json()).taste;
  assert.ok(long.length <= 6000 && long.startsWith('Top 10 series in Bulgaria') && long.includes('\nDisliked: Tenet')
    && /\nLoved: .*title \d+$/.test(long), long.slice(-80)); // the oldest Loved cut, a whole title last
  assert.equal((await taste(lampa)).status, 403, 'the stick\'s only');
  assert.equal((await taste(stick)).status, 401, 'a CUB sign-in');
});

test('voice/find: the worker\'s own model gets the viewer\'s taste after the request; Claude\'s answer needs none', async () => {
  globalThis.fetch = async () => Response.json({ results: [] });
  const e = voiceEnv(() => ({ response: '{"intent": "recommend", "candidates": [], "discover": null}' }));
  await voice('find', JSON.stringify({ text: 'Scare me', taste: 'Loved: Alien (1979)' }), e);
  assert.equal(e.AI.calls[0][1].messages[1].content, 'Scare me\n\nAbout the viewer:\nLoved: Alien (1979)');
  await voice('find', JSON.stringify({ text: 'x'.repeat(1200) }), e);
  assert.equal(e.AI.calls[1][1].messages[1].content.length, 1000, 'a theme\'s Not: list fits, capped');
});

test('voice/taste: a line whose first title crosses the cap goes whole, the line before it stays whole', async () => {
  const e = { ...env, PLAY_TOKEN: 'stick-token', DB: d1(), CUB_ACCOUNTS: '42' };
  cub({ 'users/get': { user: { id: 42 } } });
  e.DB.raw.prepare("INSERT INTO top10 (country, week, rows, asked, t) VALUES ('BG', '2026-11-22', ?, ?, ?)")
    .run(JSON.stringify([['Top 10 series in Bulgaria', [[9, 'tv', 'Wednesday', '2022', '/w.jpg', 85, '']]]]), Date.now(), Date.now());
  const first = 'Top 10 series in Bulgaria: Wednesday (2022)\nLiked: ';
  const liked = 'L'.repeat(5990 - first.length - 'B; '.length); // the Liked line "B; LLL…" ends at 5990
  await worker.fetch(new Request('https://w/grades', { method: 'POST', headers: lampa, body: JSON.stringify({ grades: {
    movie_1: { g: 1, t: 1, card: { id: 1, original_title: liked } },
    movie_3: { g: 1, t: 2, card: { id: 3, original_title: 'B' } },
    movie_2: { g: 2, t: 1, card: { id: 2, original_title: 'A Loved film past the cap' } } } }) }), e);
  const { taste } = await (await worker.fetch(new Request('https://w/voice/taste?country=BG', { headers: { ...stick, ...lampa } }), e)).json();
  assert.equal(taste, `${first}B; ${liked}`, 'not cut after B, the earlier line\'s last "; "');
});

test('voice/find: the model\'s answer in OpenAI\'s shape (choices) is read too; the time it took in Server-Timing', async () => {
  globalThis.fetch = async () => Response.json({ results: [{ id: 157336, title: 'Interstellar', release_date: '2014-11-05', poster_path: '/i.jpg' }] });
  const e = voiceEnv(() => ({ choices: [{ message: { content: '{"intent": "title", "candidates": [{"title": "Interstellar", "year": 2014, "type": "movie", "confidence": 0.9}], "discover": null}' } }] }));
  const res = await voice('find', JSON.stringify({ text: 'Покажи Интерстеллар' }), e);
  assert.deepEqual((await res.json()).results.map((c) => c[0]), [157336]);
  assert.match(res.headers.get('Server-Timing'), /^model;dur=\d+, tmdb;dur=\d+$/);
  const bad = await voice('find', JSON.stringify({ text: 'hmm' }), voiceEnv(() => ({ choices: [{ message: { content: 'no idea' } }] })));
  assert.deepEqual([bad.status, /^model;dur=\d+$/.test(bad.headers.get('Server-Timing'))], [502, true], 'a failure timed too');
  const calls = e.AI.calls.length;
  const claude = await voice('find', JSON.stringify({ text: 'x', understood: { intent: 'title', candidates: [] } }), e);
  assert.match(claude.headers.get('Server-Timing'), /^tmdb;dur=\d+$/, 'Claude answered: no model time here');
  assert.equal(e.AI.calls.length, calls, 'nor a model asked');
  assert.equal((await voice('find', '{}', e)).headers.get('Server-Timing'), '', 'nothing said: nothing timed');
});

// The play log: a row a play, moved on by DDD's reports; a playlist's next episode a row of its own.
test('plays: Play logs the title, the release, its file and where it came from; reports move it on; DDD\'s answer says how it ended', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Show.S01.1080p.WEB-DL' } } });
  const e = tlEnv();
  await postTimeline(e, [{ hash: '77', time: 600, duration: 3000, percent: 20, card: 'tv_5' }]); // an earlier evening's point
  const res = await worker.fetch(new Request(`https://w/play/${H}?file=1&name=Show.S01E02.mkv&tl=77&card=tv_5&title=Show&s=1&e=2`
    + '&via=home%3ANetflix+Top+10&opened=42',
    { headers: stick }), e);
  assert.equal(res.status, 200);
  const logged = () => e.DB.raw.prepare('SELECT * FROM play_log ORDER BY id').all()
    .map(({ id, t, updated, audio, lang, sub, speed, error, ...r }) => r); // what DDD played: its own test
  assert.deepEqual(logged(), [{ tl: '77', card: 'tv_5', title: 'Show', season: 1, episode: 2, hash: H,
    release: 'Show.S01.1080p.WEB-DL', file: 'Show.S01E02.mkv', start: 600, time: null, duration: null, percent: null, end_by: null,
    via: 'home:Netflix Top 10', opened: 42 }]);
  await postTimeline(e, [{ hash: '77', time: 900, duration: 3000, percent: 30, card: 'tv_5', season: 1, episode: 2 }]);
  await postTimeline(e, [{ hash: '77', time: 960, duration: 3000, percent: 32, card: 'tv_5', season: 1, episode: 2, end: 'user' }]);
  assert.deepEqual(logged().map((r) => [r.time, r.percent, r.end_by]), [[960, 32, 'user']]);
  // DDD went on to the next episode by itself: its reports make a row with the release played
  await postTimeline(e, [{ hash: '78', time: 120, duration: 3000, percent: 4, card: 'tv_5', season: 1, episode: 3 }]);
  await postTimeline(e, [{ hash: '78', time: 3000, duration: 3000, percent: 100, card: 'tv_5', season: 1, episode: 3, end: 'completion' }]);
  assert.deepEqual(logged().slice(1), [{ tl: '78', card: 'tv_5', title: 'Show', season: 1, episode: 3, hash: H,
    release: 'Show.S01.1080p.WEB-DL', file: null, start: 0, time: 3000, duration: 3000, percent: 100, end_by: 'completion',
    via: null, opened: null }]); // DDD's choice, not the app's
  // Lampa's points are resume points only; a point of no play here (none in 12 hours, no card) logs nothing
  await postTimeline(e, [{ hash: '77', time: 2000, duration: 3000, percent: 66, updated: Date.now() + 5000 }], lampa);
  await postTimeline(e, [{ hash: '90', time: 100, duration: 1000, percent: 10 }]);
  assert.equal(logged().length, 2);
  assert.equal(logged()[0].time, 960);
  // GET /plays: newest first, the stick's only
  torbox(ready);
  const plays = await (await worker.fetch(new Request('https://w/plays?n=1', { headers: stick }), e)).json();
  assert.deepEqual(plays.plays.map((p) => p.tl), ['78']);
  assert.ok('via' in plays.plays[0] && 'opened' in plays.plays[0]);
  assert.equal((await worker.fetch(new Request('https://w/plays', { headers: lampa }), e)).status, 403);
});

test('plays: a rewatch of a finished film starts at 0 (as DDD does), so its hours count', async () => {
  torbox(ready);
  const e = tlEnv();
  await postTimeline(e, [{ hash: '61', time: 7000, duration: 7000, percent: 100, card: 'movie_155' }]);
  await postTimeline(e, [{ hash: '62', time: 1000, duration: 7000, percent: 14, card: 'movie_156' }]);
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=61&card=movie_155`, { headers: stick }), e);
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=62&card=movie_156`, { headers: stick }), e);
  assert.deepEqual(e.DB.raw.prepare('SELECT tl, start FROM play_log ORDER BY tl').all().map((r) => [r.tl, r.start]),
    [['61', 0], ['62', 1000]]);
  // Resume at … near the end (the app's &from=): DDD starts there, and so does the row
  await postTimeline(e, [{ hash: '63', time: 7310, duration: 7941, percent: 92, card: 'movie_157' }]);
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=63&card=movie_157&from=7310`, { headers: stick }), e);
  assert.equal(e.DB.raw.prepare("SELECT start FROM play_log WHERE tl = '63'").get().start, 7310);
});

test('plays: an older app (no card) gets its card from the first report; a probe or a link not ready logs nothing', async () => {
  torbox(ready);
  const e = tlEnv();
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=55`, { headers: stick }), e);
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=56&probe=1`, { headers: stick }), e);
  await worker.fetch(new Request(`https://w/play/${H}?file=1`, { headers: stick }), e); // no key
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, download_present: false, progress: 0.5 } } });
  assert.equal((await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=57`, { headers: stick }), e)).status, 202);
  await postTimeline(e, [{ hash: '55', time: 700, duration: 7000, percent: 10, card: 'movie_155' }]);
  assert.deepEqual(e.DB.raw.prepare('SELECT tl, card, title, release, time FROM play_log').all().map((r) => ({ ...r })),
    [{ tl: '55', card: 'movie_155', title: null, release: null, time: 700 }]);
});

test('play: a release whose file is a disc\'s stream (a "BDRemux" that is a lone 00001.m2ts) is refused, and a Disc after', async () => {
  const e = tlEnv();
  const duchess = 'Герцогиня / The Duchess [2008 BDRemux 1080p]'; // Torrentio gives no file name: the name can't tell
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: duchess,
    files: [{ id: 0, name: 'The Duchess/00001.m2ts', short_name: '00001.m2ts', size: 3.4e10 }] } },
  '/stream/movie/tt1.json': { streams: [{ name: 'Torrentio\n1080p', title: `${duchess}\n👤 3 💾 33.95 GB ⚙️ Rutracker`, infoHash: H },
    { name: 'Torrentio\n720p', title: 'Герцогиня / The Duchess [2008 BDRip 720p]\n👤 4 💾 4.94 GB ⚙️ Rutracker', infoHash: hash(1),
      behaviorHints: { filename: 'Gercoginja.2008.D.BDRip.720p.mkv' } }] } });
  const before = (await (await streams('movie/tt1', { ...playEnv, DB: e.DB })).json()).streams;
  assert.deepEqual(before.map((r) => [r[0], r[3][0]]), [[H, '1080p'], [hash(1), '720p']], 'biggest first: Play picked it');
  const res = await worker.fetch(new Request(`https://w/play/${H}?file=-1&tl=5&card=movie_12&title=The%20Duchess`, { headers: stick }), e);
  assert.equal(res.status, 422);
  assert.match(await res.text(), /disc's stream: the TV can't play it/);
  const after = (await (await streams('movie/tt1', { ...playEnv, DB: e.DB })).json()).streams;
  assert.deepEqual(after.map((r) => [r[0], r[3][0]]), [[hash(1), '720p'], [H, 'Disc']], 'last, a Disc');
});

test('play: a disc torrent with a sample.mkv beside its .m2ts is still a Disc (a sample isn\'t a film)', async () => {
  const e = tlEnv();
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Movie.2008.BDRemux.1080p',
    files: [{ id: 0, name: 'Movie/BDMV/STREAM/00001.m2ts', short_name: '00001.m2ts', size: 3e10 },
      { id: 1, name: 'Movie/sample.mkv', short_name: 'sample.mkv', size: 5e7 }] } } });
  assert.equal((await worker.fetch(new Request(`https://w/play/${H}?file=-1&tl=7`, { headers: stick }), e)).status, 422);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM discs').get().n, 1);
});

test('play: a sample in a Sample/ folder doesn\'t count either; a DVD\'s .vob files (no video Play knows) are a Disc too', async () => {
  const e = tlEnv();
  const count = () => e.DB.raw.prepare('SELECT COUNT(*) AS n FROM discs').get().n;
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Movie.2008.BDRemux.1080p',
    files: [{ id: 0, name: 'Movie/BDMV/STREAM/00001.m2ts', short_name: '00001.m2ts', size: 3e10 },
      { id: 1, name: 'Movie/Sample/movie-grp.mkv', short_name: 'movie-grp.mkv', size: 5e7 }] } } });
  assert.equal((await worker.fetch(new Request(`https://w/play/${H}?file=-1&tl=8`, { headers: stick }), e)).status, 422);
  assert.equal(count(), 1, 'the Sample/ folder\'s .mkv isn\'t a film');
  const dvd = 'cd'.repeat(20);
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Movie.1999.DVD9',
    files: [{ id: 0, name: 'Movie/VIDEO_TS/VTS_01_1.VOB', short_name: 'VTS_01_1.VOB', size: 1e9 },
      { id: 1, name: 'Movie/VIDEO_TS/VTS_01_2.VOB', short_name: 'VTS_01_2.VOB', size: 1e9 }] } } });
  const res = await worker.fetch(new Request(`https://w/play/${dvd}?file=-1&tl=9`, { headers: stick }), e);
  assert.equal(res.status, 422, 'not "No video in it.": the app keeps the refusal');
  assert.match(await res.text(), /disc's stream/);
  assert.equal(count(), 2);
  assert.ok(!asked.some((u) => u.includes('requestdl')), 'no link asked for a disc');
});

test('play: an .m2ts title in a pack with .mkv titles is refused, but the pack\'s rows stay (no Disc)', async () => {
  const e = tlEnv();
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Collection.2010-2014.1080p',
    files: [{ id: 0, name: 'Collection/Film.One.2010/BDMV/STREAM/00001.m2ts', short_name: '00001.m2ts', size: 3e10 },
      { id: 1, name: 'Collection/Film.Two.2014.1080p.mkv', short_name: 'Film.Two.2014.1080p.mkv', size: 8e9 }] } } });
  const res = await worker.fetch(new Request(`https://w/play/${H}?file=0&name=00001.m2ts&tl=6`, { headers: stick }), e);
  assert.equal(res.status, 422, 'that title still can\'t play');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM discs').get().n, 0, 'Film.Two plays: the torrent isn\'t a Disc');
});

test('plays: a failed start (no duration) logs how it ended and no point; the track played, the languages asked, subtitles, speed', async () => {
  torbox(ready);
  const e = tlEnv();
  await postTimeline(e, [{ hash: '31', time: 900, duration: 7000, percent: 13, card: 'movie_9' }]); // an earlier point
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=31&card=movie_9&title=Film`, { headers: stick }), e);
  assert.equal((await postTimeline(e, [{ hash: '31', log: true, card: 'movie_9', end: 'error', lang: 'ru,uk',
    error: 'ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED' }])).status, 204);
  const rows = () => e.DB.raw.prepare('SELECT time, end_by, audio, lang, sub, speed, error FROM play_log ORDER BY id').all()
    .map((r) => ({ ...r }));
  assert.deepEqual(rows(), [{ time: null, end_by: 'error', audio: null, lang: 'ru,uk', sub: null, speed: null,
    error: 'ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED' }]);
  const { timelines } = await (await getTimeline(e)).json();
  assert.equal(timelines['31'].time, 900, 'the resume point stays');
  // Lampa can't post a log-only one (it has no play log), nor a point without numbers
  assert.equal((await postTimeline(e, [{ hash: '31', log: true }], lampa)).status, 400);
  // an answer with what DDD played
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=31&card=movie_9&title=Film`, { headers: stick }), e);
  await postTimeline(e, [{ hash: '31', time: 3000, duration: 7000, percent: 43, card: 'movie_9', end: 'user',
    audio: 'Dub|ru|audio/ac3|6', lang: 'ru,uk', sub: 'off', speed: 1.25 }]);
  assert.deepEqual(rows()[1], { time: 3000, end_by: 'user', audio: 'Dub|ru|audio/ac3|6', lang: 'ru,uk', sub: 'off', speed: 1.25,
    error: null });
  await postTimeline(e, [{ hash: '31', time: 3010, duration: 7000, percent: 43, audio: 'x\ny', speed: 99, error: '<b>' }]);
  assert.equal(rows()[1].audio, 'Dub|ru|audio/ac3|6', 'a bad value is dropped, not kept over a good one');
  const { plays } = await (await worker.fetch(new Request('https://w/plays?n=1', { headers: stick }), e)).json();
  assert.equal(plays[0].audio, 'Dub|ru|audio/ac3|6');
});

test('plays: DDD going on to the next episode ends the one before with "next", not "no answer"', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Show.S01.1080p.WEB-DL' } } });
  const e = tlEnv();
  await worker.fetch(new Request(`https://w/play/${H}?file=0&tl=41&card=tv_5&title=Show&s=1&e=1`, { headers: stick }), e);
  await postTimeline(e, [{ hash: '41', time: 2900, duration: 3000, percent: 96, card: 'tv_5', season: 1, episode: 1 }]);
  await postTimeline(e, [{ hash: '42', time: 30, duration: 3000, percent: 1, card: 'tv_5', season: 1, episode: 2 }]);
  assert.deepEqual(e.DB.raw.prepare('SELECT tl, end_by FROM play_log ORDER BY id').all().map((r) => [r.tl, r.end_by]),
    [['41', 'next'], ['42', null]]);
});

test('plays: a later episode that fails to start (no point, log-only) gets a row of its own, not yesterday\'s', async () => {
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, name: 'Show.S01.1080p.WEB-DL' } } });
  const e = tlEnv();
  const rows = () => e.DB.raw.prepare('SELECT tl, time, end_by, error FROM play_log ORDER BY id').all().map((r) => ({ ...r }));
  // yesterday: E2 played from Play (its row is within the 12 hours), then E1 today from Play, DDD goes on to E2
  await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=52&card=tv_5&title=Show&s=1&e=2`, { headers: stick }), e);
  await postTimeline(e, [{ hash: '52', time: 600, duration: 3000, percent: 20, card: 'tv_5', season: 1, episode: 2, end: 'user' }]);
  await worker.fetch(new Request(`https://w/play/${H}?file=0&tl=51&card=tv_5&title=Show&s=1&e=1`, { headers: stick }), e);
  await postTimeline(e, [{ hash: '51', time: 2900, duration: 3000, percent: 96, card: 'tv_5', season: 1, episode: 1 }]);
  await postTimeline(e, [{ hash: '52', log: true, card: 'tv_5', season: 1, episode: 2, end: 'error', error: 'ERROR_CODE_IO_UNSPECIFIED' }]);
  assert.deepEqual(rows(), [
    { tl: '52', time: 600, end_by: 'user', error: null }, // yesterday's stays
    { tl: '51', time: 2900, end_by: 'next', error: null },
    { tl: '52', time: null, end_by: 'error', error: 'ERROR_CODE_IO_UNSPECIFIED' }]);
});

// Your <year>: the timeline's points, the play log and CUB's history of the year, TMDB's genres and directors once.
test('year: hours, films, episodes, the longest run, top genre and director, Loved first on the posters', async () => {
  const e = { ...mineEnv(), ...playEnv, DB: d1(), CUB_ACCOUNTS: '42' };
  const at = (iso) => Date.parse(iso);
  const point = (key, time, duration, percent, updated, card = null, season = null, episode = null) => e.DB.raw.prepare(
    'INSERT INTO timeline (hash, time, duration, percent, updated, card, season, episode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(lampaHashOf(key), time, duration, percent, updated, card, season, episode);
  point('Dune', 9000, 9000, 100, at('2026-10-01T19:00Z'), 'movie_1'); // finished, here
  point('Before', 0, 0, 0, at('2026-09-30T22:30Z')); // the first stamped point: 00:30 on 1 October at UTC+2
  point('Dune: Part Two', 9600, 9960, 96, at('2026-10-02T19:00Z'), 'movie_2');
  point('Arrival', 2040, 7000, 29, at('2026-10-03T19:00Z')); // Lampa's, stopped early
  point('Old', 6000, 6000, 100, 0); // Lampa's, no time: CUB played it in 2025
  point('Wish', 30, 5700, 1, at('2026-10-05T10:00Z')); // tried
  point('11Dark Matter', 3000, 3000, 100, 0); // Lampa's: CUB played the series in 2026
  point('12Dark Matter', 2990, 3000, 99, at('2026-10-04T19:00Z'));
  for (const t of ['2026-03-01T19:00Z', '2026-10-01T16:30Z']) { // seen twice: the play log counts both
    e.DB.raw.prepare("INSERT INTO play_log (t, tl, card, hash, start, time, duration) VALUES (?, ?, 'movie_1', 'x', 0, 9000, 9000)")
      .run(at(t), lampaHashOf('Dune'));
  }
  e.DB.raw.prepare("INSERT INTO play_log (t, tl, hash, start) VALUES (?, '9', 'x', 0)").run(at('2026-06-01T19:00Z')); // tried: no day
  e.DB.raw.prepare("INSERT INTO play_log (t, tl, hash, start, time, duration) VALUES (?, '9', 'x', 600, 630, 6000)")
    .run(at('2026-06-02T19:00Z')); // 30 s past its resume point: no day either
  e.DB.raw.prepare("INSERT INTO grades (who, card, t, v) VALUES ('42:7', 'movie_2', 1, '{\"g\":2}')").run();
  const answers = {
    'users/get': { user: { id: 42 } },
    'bookmarks/dump': cubDump([
      bm(1, 'history', 'movie', at('2026-10-01T19:00Z'), { id: 1, title: 'Дюна', original_title: 'Dune' }),
      bm(2, 'history', 'movie', at('2026-10-02T19:00Z'), { id: 2, title: 'Дюна 2', original_title: 'Dune: Part Two' }),
      bm(3, 'history', 'movie', at('2026-10-03T19:00Z'), { id: 3, title: 'Прибытие', original_title: 'Arrival' }),
      bm(4, 'history', 'movie', at('2025-05-01T12:00Z'), { id: 4, title: 'Старый', original_title: 'Old' }),
      bm(5, 'history', 'movie', at('2026-10-05T10:00Z'), { id: 5, title: 'Желание', original_title: 'Wish' }),
      bm(6, 'history', 'tv', at('2026-10-04T19:00Z'), { id: 196322, name: 'Тёмная материя' }),
    ]),
    'tv/196322': { id: 196322, name: 'Dark Matter', original_name: 'Dark Matter', poster_path: '/d.jpg', genres: [{ name: 'Drama' }],
      created_by: [{ name: 'Blake Crouch' }], seasons: [{ season_number: 1, episode_count: 9 }] },
    'movie/1': { id: 1, title: 'Dune', release_date: '2021-09-15', poster_path: '/1.jpg', genres: [{ name: 'Science Fiction' }],
      credits: { crew: [{ job: 'Director', name: 'Denis Villeneuve' }] } },
    'movie/2': { id: 2, title: 'Dune: Part Two', release_date: '2024-02-27', poster_path: '/2.jpg',
      genres: [{ name: 'Science Fiction' }, { name: 'Adventure' }], credits: { crew: [{ job: 'Director', name: 'Denis Villeneuve' }] } },
    'movie/3': { id: 3, title: 'Arrival', release_date: '2016-11-10', poster_path: '/3.jpg' },
  };
  cub(answers);
  const res = await worker.fetch(new Request('https://w/mine/year?y=2026&tz=120', { headers: { ...stick, ...lampa } }), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const y = await res.json();
  assert.deepEqual({ ...y, posters: y.posters.map((c) => c[2]) }, {
    year: 2026, hours: Math.round((9000 * 2 + 9960 + 2040 + 3000 + 3000) / 3600), films: 2, started: 3, episodes: 2, series: 1,
    days: 5, run: [4, Date.UTC(2026, 9, 4)], genre: ['Science Fiction', 2], director: ['Denis Villeneuve', 2], loved: 1,
    posters: ['Dune: Part Two', 'Dune', 'Dark Matter', 'Arrival'], posterTitle: 'Loved in 2026', since: Date.UTC(2026, 9, 1),
  });
  assert.equal(e.DB.raw.prepare('SELECT count(*) n FROM title_info').get().n, 3, 'the films finished and the series, once');
  // January: Arrival finished in 2027 moves its point out of 2026; its 2026 play (the log) still counts there
  e.DB.raw.prepare('UPDATE timeline SET time = 7000, percent = 100, updated = ? WHERE hash = ?').run(at('2027-01-05T19:00Z'), lampaHashOf('Arrival'));
  e.DB.raw.prepare("INSERT INTO play_log (t, tl, hash, start, time, duration, percent) VALUES (?, ?, 'x', 0, 2040, 7000, 29)")
    .run(at('2026-10-03T19:00Z'), lampaHashOf('Arrival'));
  cub(answers);
  const jan = await (await worker.fetch(new Request('https://w/mine/year?y=2026&tz=120', { headers: { ...stick, ...lampa } }), e)).json();
  assert.deepEqual([jan.hours, jan.films, jan.started, jan.days], [y.hours, 2, 3, 5]);
  // started again in 2027 and left within a minute: its 2026 play still counts
  e.DB.raw.prepare('UPDATE timeline SET time = 20, percent = 0 WHERE hash = ?').run(lampaHashOf('Arrival'));
  cub(answers);
  const again = await (await worker.fetch(new Request('https://w/mine/year?y=2026&tz=120', { headers: { ...stick, ...lampa } }), e)).json();
  assert.deepEqual([again.hours, again.started, again.days], [y.hours, 3, 5]);
  // a 2026 log of tries only (and the point after the year): not a film started in 2026
  e.DB.raw.prepare('UPDATE play_log SET time = 30 WHERE tl = ?').run(lampaHashOf('Arrival'));
  cub(answers);
  const tried = await (await worker.fetch(new Request('https://w/mine/year?y=2026&tz=120', { headers: { ...stick, ...lampa } }), e)).json();
  assert.deepEqual([tried.started, tried.days, tried.posters.map((c) => c[2]).includes('Arrival')], [2, 4, false]);
  // finished in 2026 (in September, before Dune: Part Two), Loved, rewatched in 2027: a 2026 film, sorted by its 2026 play
  e.DB.raw.prepare('UPDATE play_log SET time = 7000, percent = 100, t = ? WHERE tl = ?').run(at('2026-09-01T19:00Z'), lampaHashOf('Arrival'));
  e.DB.raw.prepare("INSERT INTO grades (who, card, t, v) VALUES ('42:7', 'movie_3', 1, '{\"g\":2}')").run();
  cub(answers);
  const rewatched = await (await worker.fetch(new Request('https://w/mine/year?y=2026&tz=120', { headers: { ...stick, ...lampa } }), e)).json();
  assert.deepEqual([rewatched.films, rewatched.loved, rewatched.posters.slice(0, 2).map((c) => c[2])], [3, 2, ['Dune: Part Two', 'Arrival']]);
  cub(answers);
  await worker.fetch(new Request('https://w/mine/year?y=2026', { headers: { ...stick, ...lampa } }), e);
  assert.ok(!asked.some((u) => /\/3\/movie\/[12]$/.test(u.split(' ')[0])), 'asked TMDB once a title');
  assert.equal((await worker.fetch(new Request('https://w/mine/year', { headers: lampa }), e)).status, 403);
  cub({ 'users/get': { user: { id: 9 } } });
  assert.equal((await worker.fetch(new Request('https://w/mine/year', { headers: { ...stick, ...lampa } }), e)).status, 401);
});

// Episode ratings: IMDb's datasets read weekly by home-server/imdb-ratings.py, posted per series; the app's grid reads one.
test('ratings: the Mac posts series, the stick reads one; both need the token, nonsense is dropped, unchanged rows aren\'t written', async () => {
  const e = { ...env, DB: d1() };
  const post = (series, h = tv) => worker.fetch(new Request('https://w/ratings', {
    method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ series }) }), e);
  const get = (id, h = tv) => worker.fetch(new Request('https://w/ratings/' + id, { headers: h }), e);
  const bb = [[1, [90, 86, 0, 82]], [2, [86, 93]]];
  assert.equal((await post([{ imdb: 'tt0903747', d: bb }], {})).status, 403);
  assert.equal((await get('tt0903747', {})).status, 403);
  assert.equal((await post([{ imdb: 'tt0903747', d: bb }, { imdb: 'tt1', d: [[1, [101]]] }, { imdb: 'x', d: bb },
    { imdb: 'tt2', d: 'drop table' }, { imdb: 'tt3', d: [[1, []]] }, { imdb: 'tt4', d: [[1, [9, 'a']]] }, { imdb: 'tt6' }, null])).status, 204);
  assert.deepEqual(e.DB.raw.prepare('SELECT imdb FROM ratings').all().map((r) => r.imdb), ['tt0903747']);
  const res = await get('tt0903747');
  assert.deepEqual(await res.json(), { d: bb });
  assert.equal(res.headers.get('Cache-Control'), 'max-age=86400');
  assert.equal((await get('tt9')).status, 404, 'no row: the app shows TMDB\'s');
  const t = e.DB.raw.prepare('SELECT t FROM ratings').get().t;
  await new Promise((r) => setTimeout(r, 5));
  await post([{ imdb: 'tt0903747', d: bb }]);
  assert.equal(e.DB.raw.prepare('SELECT t FROM ratings').get().t, t, 'the same data: not written again');
  await post([{ imdb: 'tt0903747', d: [[1, [91]]] }]);
  assert.deepEqual((await (await get('tt0903747')).json()).d, [[1, [91]]]);
  assert.equal((await post(new Array(101).fill({ imdb: 'tt5', d: bb }))).status, 400, '100 a call');
  assert.equal((await post('x'.repeat(300001))).status, 413);
  for (const body of ['', 'null', '{"series":']) {
    assert.equal((await worker.fetch(new Request('https://w/ratings', { method: 'POST', headers: tv, body }), e)).status, 400, body);
  }
  assert.equal((await worker.fetch(new Request('https://w/ratings/tt1', { headers: tv }), env)).status, 503, 'no database');
  assert.equal((await worker.fetch(new Request('https://w/ratings/tt0903747', { method: 'POST', headers: tv, body: '{}' }), e)).status, 404);
});

// Kids mode: the titles the app's Kids Home, gate and search read, filled by the hourly cron's own call.
const kidsEnv = () => ({ ...streamsEnv, DB: d1() });
const HOUR = 3600e3;
const kidsHour = (slot) => Math.floor(Date.UTC(2026, 10, 29) / HOUR / 23) * 23 * HOUR + slot * HOUR; // the slot's hour (23 pages, in turn)
const kidsRefresh = async (e, at) => {
  mock.timers.enable({ apis: ['Date'], now: at });
  try {
    asked.length = 0;
    return await worker.fetch(new Request('https://w/kids/refresh', { headers: tv }), e);
  } finally {
    mock.timers.reset();
  }
};
// 40 titles asked (in the future: never due again): the table is past filling, a run lists 1 page and asks 6
const kidsSettled = (e) => {
  const put = e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, checked, t) VALUES ('tv', ?, '[]', ' ', 0, 1, 9e15, 1)");
  for (let id = 1000; id < 1040; id++) put.run(id);
};
const kidsRow = (e, id) => ({ ...e.DB.raw.prepare('SELECT type, ok, bg, ru, named, checked > 0 AS asked FROM kids_titles WHERE id = ?').get(id) });
const kz = (i, title, description) => ({ title, description, size: '2 GB', source: 'z', is_bgaudio: 1,
  link: `magnet:?xt=urn:btih:${hash(i).toUpperCase()}&dn=x` });
const listedFilm = (id, title, extra = {}) => ({ id, title, original_title: title, release_date: '2016-11-09', poster_path: '/a.jpg', popularity: 90, vote_average: 7, ...extra });
const usFilm = (...certs) => ({ imdb_id: 'tt1', title: 'Филмът', release_dates: { results: [
  { iso_3166_1: 'DE', release_dates: [{ certification: '18' }] }, { iso_3166_1: 'US', release_dates: certs.map((c) => ({ certification: c })) }] } });

test('kids: a page of films is listed, each one\'s US rating and dubs asked: Bulgarian from zamunda.life, Russian from the addon', async () => {
  const e = kidsEnv();
  withTracker({
    'discover/movie': { results: [listedFilm(10, 'Film'), listedFilm(11, 'Silent', { popularity: 50 }), listedFilm(12, 'No poster', { poster_path: null })] },
    'movie/10': usFilm('', 'PG', 'NR'), 'movie/11': { ...usFilm('G'), imdb_id: 'tt2' },
    '/api/torrents': [kz(40, 'Film.2016.1080p.BGAUDIO-SiSO', 'Film / Филм (2016)'), kz(41, 'Film.2.2016.BGAUDIO', 'Film 2 / Филм 2 (2016)'),
      kz(42, 'Silent.2016.DCP.ProRes.BGAUDIO', 'Silent (2016)')], // a cinema master: the stick can't play it, no dub
    '/v1/api/torrents/checkcached': { success: true, data: [] },
    '/stream/movie/tt1.json': { streams: [tio(1, 3), { ...tio(2, 2, ''), title: 'Film\n👤 0 💾 2 GB ⚙️ X\n🇷🇺' }] }, // seeded; not
    '/stream/movie/tt2.json': { streams: [tio(3, 3, '🇬🇧'), { ...tio(2, 2, ''), title: 'Silent\n👤 0 💾 2 GB ⚙️ X\n🇷🇺' },
      { ...tio(4, 5, ''), title: 'Silent.2016.DCP.ProRes.2K\n👤 5 💾 182 GB ⚙️ X\n🇷🇺',
        behaviorHints: { filename: 'Silent.2016.DCP.ProRes.2K.mov' } },
      { ...tio(5, 9, ''), name: 'Torrentio\n1080p', title: 'Silent.2016.DCP.2K\n👤 5 💾 120 GB ⚙️ X\n🇷🇺',
        behaviorHints: {} }] }, // seeded, but masters (a bare DCP judged by its name, not Torrentio's label)
  }, { 40: 4, 41: 9, 42: 5 });
  assert.equal((await kidsRefresh(e, kidsHour(0))).status, 204);
  const q = new URL(asked[0]).searchParams;
  assert.deepEqual(['certification_country', 'certification.lte', 'with_genres', 'include_adult', 'page'].map((k) => q.get(k)),
    ['US', 'PG', '16|10751', 'false', '1']);
  assert.deepEqual(kidsRow(e, 10), { type: 'movie', ok: 1, bg: 1, ru: 1, named: ' филмът ', asked: 1 }); // Film 2's isn't it
  assert.deepEqual(kidsRow(e, 11), { type: 'movie', ok: 1, bg: 0, ru: 0, named: ' филмът ', asked: 1 });
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM kids_titles').get().n, 2);
  assert.ok(asked.length <= 4 + 2 * 5, String(asked.length)); // a new table: 4 pages
  await kidsRefresh(e, kidsHour(1)); // the next 4 pages; the others were asked within two weeks
  assert.deepEqual(asked.map((u) => new URL(u).searchParams.get('page')), ['5', '6', '7', '1']); // the next list's 1st
});

test('kids: a dub only in bootlegs (a TELECINE torrent, a TELESYNC file) is no dub: Kids\' Play never picks one', async () => {
  const e = kidsEnv();
  withTracker({
    'discover/movie': { results: [listedFilm(10, 'Hexed'), listedFilm(11, 'Film', { popularity: 50 })] },
    'movie/10': usFilm('PG'), 'movie/11': { ...usFilm('G'), imdb_id: 'tt2' },
    '/api/torrents': [kz(40, 'Hexed.2016.TELECINE.BGAUDIO', 'Hexed / Омагьосан (2016)'), kz(41, 'Film.2016.1080p.BGAUDIO', 'Film / Филм (2016)')],
    '/v1/api/torrents/checkcached': { success: true, data: [] },
    '/stream/movie/tt1.json': { streams: [{ ...tio(1, 3, ''), title: 'Hexed.2016.1080p\n👤 5 💾 2 GB ⚙️ X\n🇷🇺',
      behaviorHints: { filename: 'Hexed.2016.TELESYNC.mkv' } }, { ...tio(2, 3, ''), title: 'Hexed 2016 CAM\n👤 5 💾 2 GB ⚙️ X\n🇷🇺' }] },
    '/stream/movie/tt2.json': { streams: [{ ...tio(3, 3, ''), title: 'Film.2016.1080p\n👤 5 💾 2 GB ⚙️ X\n🇷🇺' }] },
  }, { 40: 4, 41: 4 });
  e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, bg, ru, checked, t) VALUES ('movie', 10, ?, ' ', 90, 1, 1, 1, 0, 1)")
    .run(JSON.stringify([10, 'movie', 'Hexed', '2016'])); // marked by a bootleg before
  await kidsRefresh(e, kidsHour(0));
  assert.deepEqual([kidsRow(e, 10).bg, kidsRow(e, 10).ru], [0, 0]);
  assert.deepEqual([kidsRow(e, 11).bg, kidsRow(e, 11).ru], [1, 1]);
});

test('kids: rated for kids only: every US rating a kids\' one; none, NR, PG-13, R or TV-14 closes it, also later', async () => {
  const e = kidsEnv();
  const films = { 1: ['PG'], 2: ['PG', 'PG-13'], 3: ['NR'], 4: [], 5: ['R'], 6: ['G', 'G'] };
  const shows = { 21: 'TV-Y7', 22: 'TV-14', 23: 'TV-MA', 24: '', 25: 'TV-PG' };
  const answers = {
    'discover/movie': { results: Object.keys(films).map((id) => listedFilm(Number(id), `Film ${id}`)) },
    'discover/tv': { results: Object.keys(shows).map((id) => ({ id: Number(id), name: `Show ${id}`, first_air_date: '2020-01-01', poster_path: '/s.jpg' })) },
    '/api/torrents': [],
  };
  for (const [id, c] of Object.entries(films)) answers[`movie/${id}`] = usFilm(...c);
  for (const [id, r] of Object.entries(shows)) {
    answers[`tv/${id}`] = { external_ids: { imdb_id: 'tt9' }, content_ratings: { results: [{ iso_3166_1: 'GB', rating: 'U' }, { iso_3166_1: 'US', rating: r }] } };
  }
  answers['/stream/series/tt9:1:1.json'] = { streams: [tio(1, 3)] };
  withTracker(answers, {});
  await kidsRefresh(e, kidsHour(0)); // films
  assert.equal(asked.filter((u) => u.includes('/api/torrents?')).length, 2, 'no dub asked of one not for kids');
  await kidsRefresh(e, kidsHour(15)); // series
  const ok = (id) => kidsRow(e, id).ok;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(ok), [1, 0, 0, 0, 0, 1]);
  assert.deepEqual([21, 22, 23, 24, 25].map(ok), [1, 0, 0, 0, 1]);
  assert.equal(kidsRow(e, 21).ru, 1);
  answers['tv/21'].content_ratings.results[1].rating = 'TV-MA'; // rated again two weeks on
  await kidsRefresh(e, kidsHour(15) + 15 * 24 * HOUR);
  await kidsRefresh(e, kidsHour(15) + 15 * 24 * HOUR + HOUR);
  assert.equal(ok(21), 0);
});

test('kids: what can\'t be asked stays as it was, is not shown before, and never blocks the queue', async () => {
  const e = kidsEnv();
  const answers = {
    'discover/movie': { results: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => listedFilm(id, 'Film', { popularity: 10 - id })) },
    'movie/2': usFilm('G'), 'movie/3': usFilm('G'), 'movie/4': usFilm('G'), 'movie/5': usFilm('G'), 'movie/6': usFilm('G'),
    'movie/7': usFilm('G'), 'movie/8': usFilm('G'), // movie/1: TMDB fails
    '/api/torrents': [kz(40, 'Film.2016.BGAUDIO', 'Film / Филм (2016)')], // the addon fails too (no /stream answer)
  };
  withTracker(answers, null); // neither TorBox nor the tracker answers: can't tell
  kidsSettled(e);
  const res = await kidsRefresh(e, kidsHour(0));
  assert.deepEqual([res.status, await res.text()], [500, '1 failed: movie 1: TMDB 500'], 'the job\'s failure (health)');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((id) => kidsRow(e, id).asked), [1, 1, 1, 1, 1, 1, 0, 0], '6 a run, the popular first');
  assert.deepEqual(kidsRow(e, 1), { type: 'movie', ok: null, bg: null, ru: null, named: null, asked: 1 });
  assert.equal(e.DB.raw.prepare('SELECT checked FROM kids_titles WHERE id = 1').get().checked, kidsHour(0) - 13 * 24 * HOUR,
    'the failed one: due again in a day, not two weeks on');
  assert.deepEqual([kidsRow(e, 2).ok, kidsRow(e, 2).bg, kidsRow(e, 2).ru], [1, null, null]);
  await kidsRefresh(e, kidsHour(1));
  assert.equal(kidsRow(e, 7).asked, 1, 'the failed one doesn\'t hold the queue');
  e.DB.raw.prepare('UPDATE kids_titles SET bg = 1, ru = 1 WHERE id = 2').run();
  withTracker({ ...answers, '/api/torrents': null }, {}); // the site down two weeks on: the dubs known stay
  await kidsRefresh(e, kidsHour(0) + 15 * 24 * HOUR);
  assert.deepEqual([kidsRow(e, 2).bg, kidsRow(e, 2).ru], [1, 1]);
  withTracker({ ...answers, '/v1/api/torrents/checkcached': { success: true, data: [] } }, { 40: 0 }); // nobody has it any more
  await kidsRefresh(e, kidsHour(0) + 30 * 24 * HOUR);
  assert.equal(kidsRow(e, 2).bg, 0);
});

test('kids: six titles that always fail don\'t take every run: the next hour asks the others', async () => {
  const e = kidsEnv();
  const answers = { 'discover/movie': { results: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => listedFilm(id, 'Film', { popularity: 10 - id })) },
    'movie/7': usFilm('G'), 'movie/8': usFilm('G') }; // 1-6: TMDB fails every time
  withTracker(answers, null);
  kidsSettled(e);
  await kidsRefresh(e, kidsHour(0));
  await kidsRefresh(e, kidsHour(1));
  assert.deepEqual([kidsRow(e, 7).ok, kidsRow(e, 8).ok], [1, 1], 'asked in the second hour, behind none of the failed');
});

test('kids: TMDB down: the run fails (count, first error), the titles are due again in a day; a title gone (404) is closed', async () => {
  const e = kidsEnv();
  e.SELF = { fetch: (url, init) => worker.fetch(new Request(url, init), e) };
  kidsSettled(e);
  for (const id of [1, 2]) e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, t) VALUES ('movie', ?, ?, ' ', 1, 1)").run(id, JSON.stringify([id, 'movie', 'Film', '2016', '/a.jpg', 70, '']));
  globalThis.fetch = async (url) => new Response('{}', { status: new URL(url).pathname === '/3/movie/2' ? 404 : 500 });
  const res = await kidsRefresh(e, kidsHour(0));
  assert.equal(res.status, 500);
  assert.match(await res.text(), /^2 failed: discover\/movie TMDB 500/, 'the list page and movie 1');
  assert.deepEqual([kidsRow(e, 1).asked, kidsRow(e, 1).ok], [1, null], 'TMDB failing: due again in a day');
  assert.equal(e.DB.raw.prepare('SELECT checked FROM kids_titles WHERE id = 1').get().checked, kidsHour(0) - 13 * 24 * HOUR);
  assert.deepEqual([kidsRow(e, 2).asked, kidsRow(e, 2).ok], [1, 0], 'gone from TMDB: closed, stamped');
});

test('kids: a new table, or a row\'s worth never asked, lists 4 pages and asks 24 a run, 6 at once, 35 subrequests at most; then 1 and 6', async () => {
  const e = kidsEnv();
  let open = 0;
  let most = 0;
  const own = [];
  e.SELF = { fetch: async (url) => {
    own.push(String(url));
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 1));
    open--;
    return new Response(null, { status: 204 });
  } };
  let queries = 0;
  const prepare = e.DB.prepare;
  e.DB.prepare = (sql) => (queries++, prepare(sql));
  withTracker({}, {});
  globalThis.fetch = async (url) => { // 20 films a page, other ones on each page of each list
    asked.push(String(url));
    const q = new URL(url).searchParams;
    const from = Number(q.get('page')) * 100 + (q.get('sort_by') === 'vote_count.desc' ? 50 : 0);
    return new Response(JSON.stringify({ results: Array.from({ length: 20 }, (_, i) => listedFilm(from + i, `Film ${i}`)) }));
  };
  const run = async (slot) => {
    own.length = 0;
    queries = 0;
    await kidsRefresh(e, kidsHour(slot));
    return [asked.map((u) => new URL(u).searchParams.get('page')), own.length, queries];
  };
  assert.deepEqual(await run(0), [['1', '2', '3', '4'], 24, 7], 'empty: the first 4 pages');
  assert.ok(asked.length + own.length + queries <= 50 && most <= 6, String(most));
  assert.ok(3 + own.length <= 32, 'the cron\'s tree: the cron, /top10/refresh, /kids/refresh and its calls');
  assert.deepEqual(await run(1), [['5', '6', '7', '1'], 24, 7], '80 listed, 56 never asked: the next 4 (the list\'s 7th page, then the next list\'s)');
  const count = e.DB.raw.prepare('SELECT COUNT(*) n, TOTAL(checked = 0) fresh FROM kids_titles');
  assert.deepEqual({ ...count.get() }, { n: 160, fresh: 112 });
  e.DB.raw.prepare('UPDATE kids_titles SET checked = 1 WHERE id NOT IN (SELECT id FROM kids_titles WHERE checked = 0 LIMIT 19)').run();
  assert.deepEqual(await run(2), [['3'], 6, 4], '19 never asked: today\'s pace');
  e.DB.raw.prepare('UPDATE kids_titles SET checked = 1').run();
  assert.deepEqual(await run(3), [['4'], 6, 4], 'all asked again two weeks on: still 6 a run');
});

test('kids: each title is asked in a call of the worker\'s own; a listed one is written again a week on only', async () => {
  const e = kidsEnv();
  const own = [];
  e.SELF = { fetch: async (url, init) => (own.push([String(url), init.headers['X-Play-Token']]), worker.fetch(new Request(url, init), e)) };
  withTracker({ 'discover/movie': { results: [listedFilm(1, 'Film')] }, 'movie/1': usFilm('G'), '/api/torrents': [] }, {});
  await kidsRefresh(e, kidsHour(0));
  assert.deepEqual(own, [['https://self/kids/refresh/movie/1', 'stick-token']]);
  assert.equal(kidsRow(e, 1).ok, 1);
  const t = () => e.DB.raw.prepare('SELECT t FROM kids_titles').get().t;
  await kidsRefresh(e, kidsHour(1));
  assert.equal(t(), kidsHour(0));
  await kidsRefresh(e, kidsHour(0) + 8 * 24 * HOUR);
  assert.equal(t(), kidsHour(0) + 8 * 24 * HOUR);
  assert.equal(kidsRow(e, 1).ok, 1, 'listed again keeps what was asked');
});

const kidsGet = (e, path) => worker.fetch(new Request(`https://w/kids/${path}`, { headers: tv }), e);
const kidsFill = (e) => {
  const put = e.DB.raw.prepare('INSERT INTO kids_titles (type, id, card, words, named, pop, ok, bg, ru, t) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)');
  const row = (type, id, name, pop, ok, bg, ru, named = null) => put.run(type, id, JSON.stringify([id, type, name, '2020', '/p.jpg', 70, '']),
    ` ${name.toLowerCase()} `, named, pop, ok, bg, ru);
  row('movie', 1, 'Bulgarian Toy', 9, 1, 1, 0, ' играчка ');
  row('movie', 2, 'Both Dubs', 8, 1, 1, 1);
  row('movie', 3, 'Russian Only', 7, 1, 0, 1);
  row('movie', 4, 'Teen Toy', 6, 0, 1, 1);
  row('movie', 5, 'No Dub', 5, 1, 0, 0);
  row('movie', 6, 'Not Asked', 4, null, null, null);
  row('tv', 7, 'Bulgarian Show', 3, 1, 1, 0);
  row('tv', 8, 'Unrated Show', 2, 0, 1, 1);
  row('tv', 9, 'Russian Show', 1, 1, null, 1);
};

test('kids home: films and series in the first language, then the next one\'s; never one not rated for kids or not asked', async () => {
  const e = kidsEnv();
  const empty = await kidsGet(e, 'home');
  assert.deepEqual([await empty.json(), empty.headers.get('Cache-Control')], [{ rows: [] }, 'no-store']);
  kidsFill(e);
  const rows = async (q) => (await (await kidsGet(e, 'home' + q)).json()).rows.map(([t, l]) => [t, l.map((c) => c[0])]);
  const both = [['In Bulgarian', [1, 2]], ['Series in Bulgarian', [7]], ['In Russian', [3]], ['Series in Russian', [9]]];
  assert.deepEqual(await rows('?langs=BG,RU'), both);
  assert.deepEqual(await rows('?langs=RU,BG'), [['In Russian', [2, 3]], ['Series in Russian', [9]], ['In Bulgarian', [1]], ['Series in Bulgarian', [7]]]);
  assert.deepEqual(await rows('?langs=RU'), [['In Russian', [2, 3]], ['Series in Russian', [9]]]);
  assert.deepEqual(await rows('?langs=nope,constructor'), both, 'bad values: the defaults');
  assert.equal((await kidsGet(e, 'home')).headers.get('Cache-Control'), 'max-age=3600');
});

test('kids check: unknown, not rated for kids and no dub are no', async () => {
  const e = kidsEnv();
  kidsFill(e);
  const ask = async (path) => {
    const res = await kidsGet(e, 'check/' + path);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    return res.json();
  };
  assert.deepEqual(await ask('movie/1?langs=BG,RU'), { ok: true });
  assert.deepEqual(await ask('movie/4?langs=BG,RU'), { ok: false, why: 'rating' });
  assert.deepEqual(await ask('movie/3?langs=BG'), { ok: false, why: 'audio' });
  assert.deepEqual(await ask('movie/6'), { ok: false, why: 'unknown' }, 'not asked yet');
  assert.deepEqual(await ask('movie/999'), { ok: false, why: 'unknown' });
  assert.deepEqual(await ask('tv/1'), { ok: false, why: 'unknown' }, 'a film is not a series with the same id');
});

test('kids search: only those titles, by a word\'s start, the Bulgarian and Russian names too; the stick only', async () => {
  const e = kidsEnv();
  kidsFill(e);
  e.DB.raw.prepare("INSERT INTO titles (type, id, card, votes, seen, en, ru) VALUES ('movie', 3, '[]', 1, 1, ' x ', ' только ')").run();
  const find = async (q) => (await (await kidsGet(e, 'search?q=' + encodeURIComponent(q))).json()).results.map((c) => c[0]);
  assert.deepEqual(await find('TOY'), [1]);
  assert.deepEqual(await find('oy'), []);
  assert.deepEqual(await find('игра'), [1]);
  assert.deepEqual(await find('тольк'), [3]);
  assert.deepEqual(await find('%'), []);
  assert.deepEqual(await find(''), []);
  assert.deepEqual((await (await kidsGet(e, 'search?q=russ&langs=BG')).json()).results, []);
  for (const path of ['home', 'search?q=a', 'check/movie/1', 'refresh', 'refresh/movie/1']) {
    assert.equal((await worker.fetch(new Request(`https://w/kids/${path}`), e)).status, 403, path);
  }
  assert.equal((await kidsGet({ ...e, DB: undefined }, 'home')).status, 503);
});

test('kids play: no resume point of the household\'s, no play log row, a playlist with no Lampa keys', async () => {
  torbox(ready);
  const e = tlEnv();
  await postTimeline(e, [{ hash: '123', time: 3000, duration: 7000, percent: 43, card: 'movie_155' }]);
  const res = await (await worker.fetch(new Request(`https://w/play/${H}?file=1&tl=123&kids=1&card=movie_155&title=x`, { headers: stick }), e)).json();
  assert.deepEqual(res, { url: 'https://store.torbox.app/dl/xyz', time: 0, percent: 0 });
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) n FROM play_log').get().n, 0);
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...pack, files: [
    { id: 1, name: 'Show.S01E01.mkv', short_name: 'Show.S01E01.mkv', size: 1e9 }, { id: 2, name: 'Show.S01E02.mkv', short_name: 'Show.S01E02.mkv', size: 1e9 }] } } });
  const series = await (await worker.fetch(new Request(`https://w/play/${H}?file=-1&name=&tl=0&kids=1&series=Show`, { headers: stick }), e)).json();
  assert.deepEqual(series.playlist.map((p) => [p[0], p[1], p[2], new URL(p[4]).searchParams.get('tl'), new URL(p[4]).searchParams.get('prev')]),
    [[1, 1, '', '', ''], [1, 2, '', '', '']]);
});

test('kids: the hourly cron asks the worker\'s own /kids/refresh (its own 50 subrequests), not in the night\'s full runs', async () => {
  const called = [];
  const e = { ...kidsEnv(), SELF: { fetch: async (url) => (called.push(String(url)), new Response(null, { status: 204 })) } };
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 1)").run(); // not the first run
  tmdbAnswers({});
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.ok(called.includes('https://self/kids/refresh'));
  called.length = 0;
  for (const h of [1, 2, 3, 4]) await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, h, 23) }, e);
  assert.ok(!called.some((u) => u.includes('kids')), called.join());

});

test('notes: the home server keeps one, the stick reads it; a "none" is asked again after a month', async () => {
  const e = tlEnv();
  const at = (path, init = {}) => worker.fetch(new Request(`https://w/notes/${path}`, { headers: stick, ...init }), e);
  const put = (path, body, h = stick) => at(path, { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const facts = { article: 'Home Alone', facts: [{ text: 'John Candy worked a day.', quote: 'John Candy was available for only one day' }] };
  assert.equal((await at('movie/771/facts')).status, 404);
  assert.equal((await at('movie/771/facts', { headers: {} })).status, 403);
  assert.equal((await put('movie/771/facts', facts, {})).status, 403);
  assert.equal((await put('movie/771/facts', facts)).status, 204);
  assert.deepEqual(await (await at('movie/771/facts')).json(), facts);
  assert.equal((await at('movie/771/facts?lang=RU')).status, 404, 'another language');
  assert.equal((await at('tv/771/facts')).status, 404, 'a series numbers apart');
  assert.equal((await at('movie/771/ending')).status, 404);
  assert.equal((await put('movie/771/facts', { ...facts, article: 'Home Alone (film)' })).status, 204, 'written again');
  assert.equal((await (await at('movie/771/facts')).json()).article, 'Home Alone (film)');
  assert.equal((await put('movie/771/ending?lang=RU', { article: 'Home Alone', question: 'x?', shows: { text: 'y', quote: 'z' } })).status, 204);
  assert.equal((await put('tv/5/parents', { article: 'Bluey', items: [{ text: 'a', quote: 'b' }] })).status, 204);

  for (const bad of ['not json', 'null', '[]', {}, { article: 'x' }, { article: 'x', facts: [] }, { facts: facts.facts },
    { article: 'x', facts: 'text' }, { article: 'x', facts: [{ quote: 'q' }] }, { article: 'x', facts: [{ text: 'x'.repeat(9000) }] }]) {
    assert.equal((await put('movie/1/facts', bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal((await put('movie/1/ending', { article: 'x', shows: { text: 'y' }, fans: null })).status, 400);
  assert.equal((await put('movie/1/ending', { article: 'x', fans: { text: 'y' } })).status, 400);
  assert.equal((await at('movie/1/facts?lang=english')).status, 400);
  assert.equal((await at('movie/1/plot')).status, 404);

  const none = { article: '', none: true };
  assert.equal((await put('movie/2/ending', none)).status, 204);
  assert.deepEqual(await (await at('movie/2/ending')).json(), none);
  e.DB.raw.prepare('UPDATE notes SET t = t - ?').run(31 * 86400e3);
  assert.equal((await at('movie/2/ending')).status, 404);
  assert.equal((await at('movie/771/facts')).status, 200, 'a written one stays');
});

test('film page: a family title and its rating, the US one first, a film\'s cinema one first', async () => {
  const page = async (type, body) => {
    tmdbAnswers({ [`${type}/7`]: body });
    const got = await (await worker.fetch(new Request(`https://w/card/${type}/7`, { headers: tv }), env)).json();
    return [got.family, got.cert, new URL(asked.find((u) => u.includes(`/${type}/7`))).searchParams.get('append_to_response')];
  };
  const dates = (...countries) => ({ results: countries.map(([iso_3166_1, ...c]) => ({ iso_3166_1,
    release_dates: c.map(([type, certification]) => ({ type, certification })) })) });
  const family = [{ id: 35, name: 'Comedy' }, { id: 10751, name: 'Family' }];
  assert.deepEqual(await page('movie', { title: 'F', genres: family,
    release_dates: dates(['GB', [3, 'U']], ['US', [4, 'G'], [1, ''], [3, 'PG']]) }),
  [true, 'PG', 'credits,external_ids,videos,recommendations,release_dates']);
  assert.deepEqual((await page('movie', { title: 'F', genres: family, release_dates: dates(['GB', [3, 'U']], ['US', [3, 'NR']]) })).slice(0, 2),
    [true, 'U']);
  assert.deepEqual((await page('movie', { title: 'F', genres: family })).slice(0, 2), [true, '']);
  assert.deepEqual((await page('movie', { title: 'F', genres: [{ id: 27, name: 'Horror' }], release_dates: dates(['US', [3, 'R']]) })).slice(0, 2),
    [false, ''], 'not a family film');
  assert.deepEqual(await page('tv', { name: 'S', genres: [{ id: 10762, name: 'Kids' }],
    content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-Y' }] } }),
  [true, 'TV-Y', 'credits,external_ids,videos,recommendations,content_ratings']);

});

// Suggestions (research-2026-12-28): the kids' taste apart, the play log's lessons, out on digital, one genre a third,
// the curator's rows, Tonight's themes from the candidates.
const DAY = 86400e3;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
// TMDB for the hourly For you: a seed's details (genres, US rating) with its recommendations, a film's release dates, cards
function suggestTmdb(seeds, digital = {}) {
  asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    asked.push(u.pathname);
    const rd = u.pathname.match(/\/3\/movie\/(\d+)\/release_dates$/);
    if (rd) {
      return Response.json({ results: [{ iso_3166_1: 'US', release_dates: (digital[rd[1]] || [])
        .map((type) => ({ type, release_date: `${isoDay(Date.now() - 10 * DAY)}T00:00:00.000Z` })) }] });
    }
    const m = u.pathname.match(/\/3\/(movie|tv)\/(\d+)$/);
    if (m && u.searchParams.get('append_to_response')?.startsWith('recommendations')) {
      const s = seeds[m[2]] || {};
      return Response.json({ id: Number(m[2]), title: s.title || `S${m[2]}`, genres: (s.genres || []).map((id) => ({ id })),
        release_dates: { results: s.cert ? [{ iso_3166_1: 'US', release_dates: [{ certification: s.cert, type: 3 }] }] : [] },
        recommendations: { results: (s.recs || []).map(([id, more = {}]) => ({ id, title: `R${id}`, poster_path: '/p.jpg', vote_count: 500,
          vote_average: 7, genre_ids: [18], release_date: '2020-01-01', ...more })) } });
    }
    if (m) return Response.json({ id: Number(m[2]), title: `R${m[2]}`, poster_path: '/p.jpg', vote_count: 900, vote_average: 7 });
    return new Response('{}', { status: 404 });
  };
}
const gradedEnv = (grades) => {
  const e = mineEnv();
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos, card) VALUES ('movie', 99, 1, 0, null)").run(); // not New in 4K's run
  return { ...e, GRADES: { list: async () => ({ keys: Object.keys(grades).map((name) => ({ name })) }), get: async (k) => grades[k] ?? null } };
};
const played = (e, card, t, percent) => e.DB.raw.prepare('INSERT INTO play_log (t, tl, card, hash, percent) VALUES (?, ?, ?, ?, ?)')
  .run(t, 'tl', card, 'h', percent);
const hourly = (e) => worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);

test('For you: kids\' titles (graded or played through) seed the kids\' For you, not the grown-ups\'; given up on = Bad; out on digital only', async () => {
  const now = Date.now();
  const e = gradedEnv({ '42:7': { movie_1: { g: 2, t: 1 }, movie_2: { g: 2, t: 2 }, movie_5: { g: 1, t: 3 } } });
  suggestTmdb({
    1: { title: 'Knives Out', genres: [80, 35], cert: 'PG-13', recs: [[10], [11], [13, { release_date: isoDay(now - 30 * DAY) }],
      [14, { release_date: '2999-01-01' }], [15, { release_date: isoDay(now - 30 * DAY) }], [16, { release_date: '' }], [4], [6], [17, { release_date: isoDay(now - 30 * DAY), vote_count: 50 }]] },
    2: { title: 'Zathura', genres: [10751, 878], cert: 'PG', recs: [[20], [21], [22], [23]] },
    3: { title: 'Alvin', genres: [16], cert: 'G', recs: [[30]] }, // played through, not graded
    4: { title: 'Given up', genres: [27], cert: 'R', recs: [[12]] }, // stopped early on two evenings
    5: { title: 'Good one', genres: [18], cert: 'PG-13', recs: [[12]] },
  }, { 13: [3], 15: [4] });
  played(e, 'movie_3', now - 3 * DAY, 95);
  played(e, 'movie_4', now - 3 * DAY, 10);
  played(e, 'movie_4', now - 3 * DAY + 7 * 3600e3, 5);
  for (const h of [0, 1, 2]) played(e, 'movie_6', now - DAY + h * 600e3, 3); // three releases tried one evening: one sitting
  await hourly(e);
  const row = (who) => JSON.parse(e.DB.raw.prepare('SELECT cards FROM foryou WHERE who = ?').get(who).cards);
  assert.deepEqual(row('42:7').map((c) => c[0]), [10, 11, 15, 6],
    'no kids\' picks; 13 only in cinemas, 14 not out, 16 no date, 4 given up on, 12 cancelled by it');
  assert.deepEqual(row('kids'), [[20, 'movie'], [21, 'movie'], [22, 'movie'], [23, 'movie'], [30, 'movie']]);
  assert.deepEqual(e.DB.raw.prepare('SELECT key, kids FROM recs ORDER BY key').all().map((r) => [r.key, r.kids]),
    [['movie_1', 0], ['movie_2', 1], ['movie_3', 1], ['movie_4', 0], ['movie_5', 0]]);
  assert.deepEqual(e.DB.raw.prepare('SELECT id, out FROM digital ORDER BY id').all().map((r) => [r.id, r.out]), [[13, 0], [15, 1]]);
  assert.equal(asked.filter((p) => p.endsWith('/release_dates')).length, 2, 'only the films out in cinemas lately are asked, and only those For you would take (17: 50 votes)');
  asked.length = 0;
  await hourly(e);
  assert.equal(asked.filter((p) => p.endsWith('/release_dates')).length, 0, 'not again within 3 days');
  // Kids mode's Home: their For you first, held to its rules (21 isn't rated for kids), not repeated below
  const put = e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, bg, ru, t) VALUES ('movie', ?, ?, ' ', ?, ?, 1, 0, 1)");
  for (const [id, ok] of [[20, 1], [21, 0], [22, 1], [23, 1], [30, 1], [40, 1]]) put.run(id, JSON.stringify([id, 'movie', `K${id}`, '', '', 0, '']), 100 - id, ok);
  const home = await (await worker.fetch(new Request('https://w/kids/home?langs=BG', { headers: tv }), e)).json();
  assert.deepEqual(home.rows.map(([t, l]) => [t, l.map((c) => c[0])]), [['For you', [20, 22, 23, 30]], ['In Bulgarian', [40]]]);
});

test('For you: one genre at most a third of the row as it fills (two while short); the rest wait at the end', async () => {
  const e = gradedEnv({ '42:7': { movie_1: { g: 2, t: 1 } } });
  const thriller = (id) => [id, { genre_ids: [53] }], comedy = (id) => [id, { genre_ids: [35] }];
  suggestTmdb({ 1: { genres: [53], cert: 'R', recs: [101, 102, 103, 104, 105, 106].map(thriller).concat([107, 108, 109].map(comedy)) } });
  await hourly(e);
  assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT cards FROM foryou WHERE who = ?').get('42:7').cards).map((c) => c[0]),
    [101, 102, 107, 108, 103, 104, 105, 106, 109]);
});

// The curator: candidates from the worker's own data, the model's rows checked, Because you loved X.
function curatorEnv(extra = {}) {
  const grades = { '42:7': {} };
  const film = (id, name) => ({ title: name, original_title: name });
  [[1, 'Knives Out'], [2, 'Heat'], [3, 'Up There'], [4, 'Four'], [5, 'Five'], [6, 'Six'], [8, 'Seen Lately'], [9, 'Kids Film']]
    .forEach(([id, name], i) => { grades['42:7'][`movie_${id}`] = { g: 2, t: 10 - i, card: film(id, name) }; });
  const e = { ...gradedEnv(grades), ...extra };
  const names = { 200: 'Saga', 201: 'Saga 2', 202: 'Saga 3', 203: 'Saga: Rise' };
  const title = e.DB.raw.prepare("INSERT INTO titles (type, id, card, votes, seen, en) VALUES ('movie', ?, ?, 1, 1, ' ')");
  for (let id = 1; id <= 260; id++) title.run(id, JSON.stringify([id, 'movie', names[id] || `T${id}`, '2020', '/p.jpg', 70, '']));
  const list = (ids, votes) => JSON.stringify(ids.map((id) => ['movie', id, votes, 75, 0, 18, '2020-01-01']));
  const recs = e.DB.raw.prepare('INSERT INTO recs (key, list, t, name, kids) VALUES (?, ?, ?, ?, 0)');
  recs.run('movie_1', list([100, 101, 102, 103, 104, 105, 106, 107], 3000), Date.now(), 'Knives Out');
  recs.run('movie_2', list([110, 111, 112, 113, 114, 115], 90000), Date.now(), 'Heat');
  e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, t) VALUES ('movie', 9, '[]', ' ', 1, 1, 1)").run();
  e.DB.raw.prepare('INSERT INTO foryou (who, cards, t, why) VALUES (?, ?, 1, ?)').run('42:7',
    JSON.stringify(Array.from({ length: 16 }, (_, i) => [200 + i, 'movie', names[200 + i] || `T${200 + i}`, '2020', '/p.jpg', 70, ''])), '{}');
  e.DB.raw.prepare('INSERT INTO timeline (hash, time, duration, percent, updated) VALUES (?, 10, 100, 10, ?)').run(lampaHashOf('Seen Lately'), Date.now());
  return e;
}
const curate = (e, t = Date.UTC(2026, 11, 28, 2, 23)) => worker.fetch(new Request(`https://w/curate/refresh?t=${t}`, { headers: tv }), e);
const MODEL_ROWS = { rows: [
  { title: 'Clever crime', ids: ['m100', 'm101', 'm999', 'm100', 'm210', 'm211', 'm1'] }, // m999, m1 (graded): not candidates
  { title: 'Saga night', ids: ['m200', 'm201', 'm202', 'm203', 'm212', 'm213'] }, // two of a franchise
  { title: 'Too short', ids: ['m214', 'm999'] },
] };

test('curator: the model chooses from the candidates only; each once, 2 a franchise, 30 % less known; Home shows its rows and Because you loved; no Watch again', async () => {
  const e = curatorEnv({ AI: { calls: [], async run(model, input) { this.calls.push([model, input]); return { response: JSON.stringify(MODEL_ROWS) }; } } });
  globalThis.fetch = async () => new Response('down', { status: 500 });
  assert.equal((await worker.fetch(new Request('https://w/curate/refresh', { headers: {} }), e)).status, 403);
  assert.equal((await curate(e)).status, 204);
  const row = e.DB.raw.prepare('SELECT * FROM curated WHERE who = ?').get('42:7');
  assert.deepEqual(JSON.parse(row.rows).map(([t, l]) => [t, l.map((c) => c[0])]), [
    ['Clever crime', [100, 101, 210, 211]],
    ['Saga night', [200, 201, 212, 102]], // Saga 3 and Saga: Rise left out; 213 gave way to a gem (8 picks, 2 gems: 3 wanted)
  ], 'Too short: dropped');
  assert.equal(row.by, 'workers-ai');
  const [model, input] = e.AI.calls[0];
  assert.equal(model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  const told = input.messages[1].content;
  assert.match(told, /^Loved: Knives Out; Heat; Up There/);
  assert.ok(told.includes('m100 | T100 (2020) | 3000 votes (gem)') && told.includes('m200 | Saga (2020) | votes unknown'));
  assert.ok(!/\bm1 \||\bm9 \|/.test(told), 'graded and kids\' titles are no candidates');
  // not again the same night; the rows kept
  await curate(e, Date.UTC(2026, 11, 28, 5, 23));
  assert.equal(e.AI.calls.length, 1);
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([bm(1, 'history', 'movie', 1, { id: 215, title: 'Seen' }),
    bm(2, 'history', 'movie', Date.now(), { id: 5, title: 'Five' })]) });
  const { rows } = await (await getMine(e)).json();
  const shown = Object.fromEntries(rows.map(([t, l]) => [t, l.map((c) => c[0])]));
  assert.deepEqual(rows.map(([t]) => t), ['Clever crime', 'Saga night', 'For you', 'Because you loved Knives Out', 'Because you loved Heat'],
    'two Because you loved (BECAUSE_ROWS), the newest Loved first: Home\'s cards kept to 48 more');
  assert.deepEqual(shown['For you'], [202, 203, 204, 205, 206, 207, 208, 209, 213, 214], 'without the curator\'s and what was played');
  assert.deepEqual(shown['Because you loved Knives Out'], [103, 104, 105, 106, 107], 'each card once on Home');
});

test('curator: a model giving no rows fails the run (job() records it) after the rows of every account are written', async () => {
  const e = curatorEnv({ AI: { async run() { return { response: '{}' }; } } });
  globalThis.fetch = async () => new Response('down', { status: 500 });
  const res = await curate(e);
  assert.deepEqual([res.status, await res.text()], [500, 'no rows for 1: 42:7 (workers-ai: 2 chars)']);
  const row = e.DB.raw.prepare('SELECT rows, pool FROM curated WHERE who = ?').get('42:7');
  assert.ok(row.rows === null && JSON.parse(row.pool).length > 0, 'its candidates kept, no rows');
});

test('curator: Anthropic\'s Messages API when the worker has ANTHROPIC_API_KEY (Haiku), else or on its failure Workers AI', async () => {
  const sent = [];
  let status = 200;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'https://api.anthropic.com/v1/messages') return new Response('down', { status: 500 });
    sent.push([new Headers(init.headers), JSON.parse(init.body)]);
    return status === 200 ? Response.json({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' },
      { type: 'text', text: JSON.stringify(MODEL_ROWS) }] }) : new Response('{}', { status });
  };
  const ai = { calls: [], async run(model, input) { this.calls.push([model, input]); return { response: MODEL_ROWS }; } };
  const e = curatorEnv({ ANTHROPIC_API_KEY: 'sk-test', AI: ai });
  await curate(e);
  const [h, body] = sent[0];
  assert.deepEqual([h.get('x-api-key'), h.get('anthropic-version'), body.model], ['sk-test', '2023-06-01', 'claude-haiku-5-5']);
  assert.ok(body.system.includes('ONLY from the candidates'));
  assert.equal(e.DB.raw.prepare('SELECT by FROM curated').get().by, 'claude');
  assert.equal(ai.calls.length, 0);
  status = 529;
  const f = curatorEnv({ ANTHROPIC_API_KEY: 'sk-test', AI: ai });
  await curate(f);
  assert.equal(f.DB.raw.prepare('SELECT by FROM curated').get().by, 'workers-ai', 'Anthropic down: the free model (its answer parsed)');
});

test('Tonight: a theme without the home server is chosen from the account\'s candidates (never a graded one); With the kids from theirs; On my services as before', async () => {
  const e = curatorEnv();
  const pool = [1, 2, 3, 4, 5, 6].map((id) => [`m${id}`, [id, 'movie', `P${id}`, '2020', '/p.jpg', 70, ''], id * 1000]);
  e.DB.raw.prepare('INSERT INTO curated (who, pool, t) VALUES (?, ?, 1)').run('42:7', JSON.stringify(pool));
  e.DB.raw.prepare('INSERT INTO grades (who, card, t, v) VALUES (?, ?, 1, ?)').run('42:7', 'movie_2', JSON.stringify({ g: 1, t: 1 }));
  const answers = [];
  e.AI = { calls: [], async run(model, input) { this.calls.push(input); return { response: answers.shift() }; } };
  const find = (body, h = { ...tv, ...lampa }) => worker.fetch(new Request('https://w/voice/find', { method: 'POST',
    headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), e).then((r) => r.json());
  cub({ 'users/get': { user: { id: 42 } } });
  answers.push(JSON.stringify({ ids: ['m2', 'm9', 'm3', 'm1', 'm3', 'm4', 'm6'] }));
  const light = await find({ text: 'Something light. Not: P5', theme: 'Something light', taste: 'Loved: Up' });
  assert.deepEqual([light.intent, light.open, light.results.map((c) => [c[0], c[7]])], ['recommend', false, [[3, -1], [1, -1], [4, -1], [6, -1]]]);
  const lines = e.AI.calls[0].messages[1].content;
  assert.ok(lines.startsWith('Something light. Not: P5\n\nAbout the viewer:\nLoved: Up'));
  assert.ok(lines.includes('m1 | P1 (2020) | 1000 votes (gem)') && !lines.includes('m2 |') && !lines.includes('m5 |'), 'graded and shown: out');
  // the kids': their For you first, then Kids mode's popular titles with a dub
  e.DB.raw.prepare("INSERT INTO foryou (who, cards, t) VALUES ('kids', ?, 1)").run(JSON.stringify([[31, 'movie']]));
  const put = e.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, bg, ru, t) VALUES ('movie', ?, ?, ' ', ?, 1, 1, 0, 1)");
  for (const id of [30, 31, 32, 33]) put.run(id, JSON.stringify([id, 'movie', `K${id}`, '2019', '/k.jpg', 80, '']), 100 - id);
  answers.push(JSON.stringify({ ids: ['m31', 'm1', 'm33', 'm30', 'm32'] }));
  const kids = await find({ text: 'A film the whole family will enjoy', theme: 'With the kids' });
  assert.deepEqual(kids.results.map((c) => c[0]), [31, 33, 30, 32], 'only the kids\' candidates');
  // under a row's worth of picks: the free-form way, whose TMDB discover adds to them
  answers.push(JSON.stringify({ ids: ['m1', 'm3'] }), '{"intent": "recommend", "candidates": []}');
  await find({ text: 'Scare me', theme: 'Scare me' });
  assert.ok(!e.AI.calls.at(-1).messages[1].content.includes('Candidates:'), 'two picks: asked free-form after');
  assert.ok(e.AI.calls[1].messages[1].content.includes('Candidates:\nm31 | K31 (2019)'));
  // On my services, no theme, or no CUB sign-in: the model reads the request as before (voice-prompt.json)
  for (const [body, h] of [[{ text: 'Popular on my services', theme: 'On my services' }], [{ text: 'Something light' }],
    [{ text: 'New Year and Christmas films', theme: 'New Year and Christmas films' }],
    [{ text: 'Something light', theme: 'Something light' }, tv]]) {
    answers.push('{"intent": "recommend", "candidates": []}');
    await find(body, h);
    assert.ok(!e.AI.calls.at(-1).messages[1].content.includes('Candidates:'), JSON.stringify(body));
  }
});

// Review 1 (2026-12-28)
test('play log: a play with no report (percent null: a failed start, a lost report) is no stop; two evenings under 40 % are', async () => {
  const now = Date.now();
  const e = gradedEnv({ '42:7': { movie_1: { g: 2, t: 1 } } });
  suggestTmdb({ 1: { genres: [18], cert: 'R', recs: [[7], [8], [9], [11]] } });
  // 15 % one evening, 35 % the next: watched in short sittings, moving on, not given up on
  played(e, 'movie_11', now - 3 * DAY, 15);
  played(e, 'movie_11', now - DAY, 35);
  for (const [card, percent] of [['movie_7', null], ['movie_8', 5]]) {
    played(e, card, now - 3 * DAY, percent);
    played(e, card, now - DAY, percent);
  }
  // a failed start, then the next release stopped at 5 % minutes later, on two evenings: given up on
  for (const at of [now - 3 * DAY, now - DAY]) {
    played(e, 'movie_9', at, null);
    played(e, 'movie_9', at + 600e3, 5);
  }
  await hourly(e);
  assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT cards FROM foryou WHERE who = ?').get('42:7').cards).map((c) => c[0]), [7, 11]);
});

test('curator: Because you loved X from the newest Loved with 4 usable films; one with fewer takes none of them; Home never shows a row under 4', async () => {
  const e = curatorEnv({ AI: { async run() { return { response: JSON.stringify(MODEL_ROWS) }; } } });
  const list = (ids) => JSON.stringify(ids.map((id) => ['movie', id, 3000, 75, 0, 18, '2020-01-01']));
  e.DB.raw.prepare("UPDATE recs SET list = ? WHERE key = 'movie_1'").run(list([120, 121, 122])); // Knives Out: 3
  e.DB.raw.prepare("UPDATE recs SET list = ? WHERE key = 'movie_2'").run(list([120, 121, 122, 123, 124])); // Heat: shares them
  globalThis.fetch = async () => new Response('down', { status: 500 });
  await curate(e);
  const extra = JSON.parse(e.DB.raw.prepare('SELECT extra FROM curated').get().extra);
  assert.deepEqual(extra.map(([t, l]) => [t, l.map((c) => c[0])]).filter(([t]) => t.startsWith('Because')),
    [['Because you loved Heat', [120, 121, 122, 123, 124]]], 'Knives Out\'s 3: no row, and Heat keeps them');
  // rows overlapping the curator's on Home: what an earlier row shows leaves, then the 4 are counted
  const card = (id) => [id, 'movie', `T${id}`, '2020', '/p.jpg', 70, ''];
  e.DB.raw.prepare('UPDATE curated SET extra = ?').run(JSON.stringify([['Because you loved A', [200, 201, 140, 141].map(card)],
    ['Watch again', [1, 2, 3, 4, 6].map(card)]])); // an older night's row: hidden
  cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([]) });
  const { rows } = await (await getMine(e)).json();
  assert.ok(rows.every(([, l]) => l.length >= 4), JSON.stringify(rows.map(([t, l]) => [t, l.length])));
  assert.ok(!rows.some(([t]) => t === 'Because you loved A'), '200 and 201 are the curator\'s (Saga night): 2 left');
  assert.ok(!rows.some(([t]) => t === 'Watch again'), 'Watch again is hidden, an older row too');
});

test('curator: a row named as one of Home\'s own, as a Because you loved row, or twice, is dropped', async () => {
  const answer = { rows: [{ title: 'For you', ids: ['m100', 'm101', 'm210', 'm211'] },
    { title: 'Because you loved Heat', ids: ['m202', 'm203', 'm204', 'm205'] },
    { title: 'Saga night', ids: ['m212', 'm213', 'm214', 'm206'] }, { title: ' saga NIGHT ', ids: ['m207', 'm208', 'm209', 'm215'] }] };
  const e = curatorEnv({ AI: { calls: [], async run(model, input) { this.calls.push(input); return { response: JSON.stringify(answer) }; } } });
  globalThis.fetch = async () => new Response('down', { status: 500 });
  await curate(e);
  assert.deepEqual(JSON.parse(e.DB.raw.prepare('SELECT rows FROM curated').get().rows).map(([t]) => t), ['Saga night']);
  assert.ok(!e.AI.calls[0].messages[0].content.includes('"Because you loved Knives Out"'), 'the prompt no longer offers that title');
});

test('Tonight: whatever is slow (CUB, Anthropic, the free model), a theme answers within 26 s; the last reading gets only what is left', async () => {
  const run = async ({ ai, cubMs = 0 }) => {
    const e = curatorEnv({ ANTHROPIC_API_KEY: 'sk-test' });
    const pool = [1, 2, 3, 4, 5, 6].map((id) => [`m${id}`, [id, 'movie', `P${id}`, '2020', '/p.jpg', 70, ''], 1000]);
    e.DB.raw.prepare('INSERT INTO curated (who, pool, t) VALUES (?, ?, 1)').run('42:7', JSON.stringify(pool));
    e.AI = { calls: [], run(model, input) { this.calls.push(input); return ai(this.calls.length); } };
    globalThis.fetch = (url, init) => {
      const u = new URL(url);
      if (u.hostname === 'api.anthropic.com') { // hangs until its signal gives up
        return new Promise((_, fail) => init.signal.addEventListener('abort', () => fail(new Error('aborted'))));
      }
      const answer = u.pathname === '/api/users/get' ? Response.json({ user: { id: 42 } }) : new Response('{}', { status: 500 });
      return new Promise((ok) => setTimeout(() => ok(answer), cubMs));
    };
    const timeout = AbortSignal.timeout; // within(): a signal that aborts on the mocked clock
    AbortSignal.timeout = (ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    };
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 28, 20) });
    try {
      const start = Date.now();
      let done = null;
      worker.fetch(new Request('https://w/voice/find', { method: 'POST', headers: { ...tv, ...lampa, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Scare me', theme: 'Scare me' }) }), e).then((r) => { done = r; });
      for (let i = 0; i < 400 && !done; i++) {
        mock.timers.tick(100);
        await new Promise((ok) => setImmediate(ok));
      }
      return { done, ms: Date.now() - start, calls: e.AI.calls.length };
    } finally {
      mock.timers.reset();
      AbortSignal.timeout = timeout;
    }
  };
  const never = () => new Promise(() => {});
  // Anthropic hangs 8 s, the free model hangs 8 s on the pool, then the reading gets the 10 s left, not 20
  let r = await run({ ai: never });
  assert.ok(r.done && r.done.status === 502 && r.ms <= 26100, `${r.ms} ms`);
  assert.equal(r.calls, 2);
  // Anthropic hangs, the free model answers at once without usable ids, the reading hangs: 26 s, not 8 + 20
  r = await run({ ai: (n) => (n === 1 ? Promise.resolve({ response: '{"ids": ["m99"]}' }) : never()) });
  assert.ok(r.done && r.ms <= 26100 && r.ms >= 25000, `${r.ms} ms`);
  // CUB's mirrors take 8 s each (the theme's whole time and more): no reading that can't finish
  r = await run({ ai: never, cubMs: 7900 });
  assert.ok(r.done && r.done.status === 502 && r.ms <= 26100, `${r.ms} ms`);
});

test('Tonight: D1 failing (or no curated table) is the free-form way; "With the kids" after a slow CUB still ends by 26 s', async () => {
  const e = curatorEnv();
  e.DB.raw.exec('DROP TABLE curated');
  e.AI = { calls: [], async run(model, input) { this.calls.push(input); return { response: '{"intent": "recommend", "candidates": []}' }; } };
  cub({ 'users/get': { user: { id: 42 } } });
  const res = await worker.fetch(new Request('https://w/voice/find', { method: 'POST', headers: { ...tv, ...lampa, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Scare me', theme: 'Scare me' }) }), e);
  assert.equal(res.status, 200, 'not a 500');
  assert.ok(!e.AI.calls[0].messages[1].content.includes('Candidates:'));
  // CUB's three mirrors each time out (4 s), Anthropic and the free model hang: the pool's models get what is left
  const k = curatorEnv({ ANTHROPIC_API_KEY: 'sk-test' });
  k.DB.raw.prepare("INSERT INTO foryou (who, cards, t) VALUES ('kids', '[]', 1)").run();
  const put = k.DB.raw.prepare("INSERT INTO kids_titles (type, id, card, words, pop, ok, bg, ru, t) VALUES ('movie', ?, ?, ' ', 1, 1, 1, 0, 1)");
  for (const id of [30, 31, 32, 33, 34]) put.run(id, JSON.stringify([id, 'movie', `K${id}`, '2019', '/k.jpg', 80, '']));
  k.AI = { run: () => new Promise(() => {}) };
  globalThis.fetch = (url, init) => new Promise((_, fail) => init?.signal?.addEventListener('abort', () => fail(new Error('aborted'))));
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(), ms);
    return c.signal;
  };
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 28, 20) });
  try {
    const start = Date.now();
    let done = null;
    worker.fetch(new Request('https://w/voice/find', { method: 'POST', headers: { ...tv, ...lampa, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'A family film', theme: 'With the kids' }) }), k).then((r) => { done = r; });
    for (let i = 0; i < 400 && !done; i++) {
      mock.timers.tick(100);
      await new Promise((ok) => setImmediate(ok));
    }
    assert.ok(done && done.status === 502 && Date.now() - start <= 26100, `${Date.now() - start} ms`);
  } finally {
    mock.timers.reset();
    AbortSignal.timeout = timeout;
  }
});

// Merged review (2026-12-28)
test('play a series\' episode: a disc file (.m2ts) ends the playlist before it; samples by isSample', async () => {
  const files = [
    { id: 4, name: 'Show S01/Show.S01E09.mkv', short_name: 'Show.S01E09.mkv', size: 3e9 },
    { id: 5, name: 'Show S01/Show.S01E10.m2ts', short_name: 'Show.S01E10.m2ts', size: 3e9 },
    { id: 6, name: 'Show S01/Show.S01E11.mkv', short_name: 'Show.S01E11.mkv', size: 3e9 },
    { id: 7, name: 'Show S01/Sample/Show.S01E09.sample.mkv', short_name: 'Show.S01E09.sample.mkv', size: 1e7 },
  ];
  torbox({ ...ready, 'mylist?id': { success: true, data: { ...season, files } } });
  const res = await series(seasonEnv(), 'file=1&name=Show.S01E09.mkv&tl=1&series=Show');
  assert.deepEqual(res.playlist.map(([s, ep, , name]) => [s, ep, name]), [[1, 9, 'Show.S01E09.mkv']]);
});

test('curator: nightly, or each hour until rows are made; no Watch again', async () => {
  const e = curatorEnv({ AI: { calls: 0, async run() { this.calls++; return { response: JSON.stringify(MODEL_ROWS) }; } } });
  globalThis.fetch = async () => new Response('down', { status: 500 });
  await curate(e, Date.UTC(2026, 11, 28, 5, 23)); // not the night's hour, but no rows yet: made
  const row = () => e.DB.raw.prepare('SELECT extra, t FROM curated').get();
  assert.ok(!JSON.parse(row().extra).some(([t]) => t === 'Watch again'));
  const t = row().t;
  await curate(e, Date.UTC(2026, 11, 28, 6, 23));
  assert.equal(row().t, t, 'rows made: the other hours skip the rebuild');
  await curate(e, Date.UTC(2026, 11, 29, 2, 23));
  assert.ok(row().t > t, 'the night\'s hour rebuilds');
});

// health.sql: each scheduled job's last good run or its failures, one row a name; /play, addon and TorBox failures.
test('health: a job\'s last good run or its failures counted on one row, with the text; /play, addon, TorBox; read in /plays', async () => {
  const e = { ...playEnv, DB: d1() };
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 1)").run(); // not New in 4K's run
  const row = (name) => ({ ...e.DB.raw.prepare('SELECT ok > 0 AS ok, error, errors FROM health WHERE name = ?').get(name) });
  const run = () => worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  e.SELF = { fetch: async (url) => (String(url).includes('curate') ? new Response('Worker exceeded CPU', { status: 503 })
    : new Response(null, { status: 204 })) };
  tmdbAnswers({});
  await run();
  await run();
  assert.deepEqual(row('curate'), { ok: null, error: '503 Worker exceeded CPU', errors: 2 }, 'one row, counted');
  for (const name of ['foryou', 'top10', 'kids', 'follows']) assert.deepEqual(row(name), { ok: 1, error: null, errors: 0 }, name);
  // the worker's own call failing in itself: its own text
  e.SELF = { fetch: (url, init) => worker.fetch(new Request(url, init), e) };
  e.DB.raw.exec('DROP TABLE kids_titles');
  await run();
  assert.match(row('kids').error, /^500 .*no such table: kids_titles/);
  assert.equal(row('kids').ok, 1, 'the last good run stays');

  torbox({}); // TorBox down
  const play = () => worker.fetch(new Request(`https://w/play/${H}?file=1`, { headers: stick }), e);
  assert.equal((await play()).status, 502);
  assert.deepEqual(row('torbox'), { ok: null, error: '500 createtorrent', errors: 1 });
  assert.deepEqual(row('play'), { ok: null, error: 'TorBox 500', errors: 1 });
  torbox({ createtorrent: { success: false, detail: 'Your plan allows 10 active.' }, mylist: { success: true, data: [] } });
  assert.equal((await play()).status, 502);
  assert.deepEqual(row('play'), { ok: null, error: 'Your plan allows 10 active.', errors: 2 }, 'a refusal');
  globalThis.fetch = async () => new Response('slow down', { status: 429 });
  assert.equal((await worker.fetch(new Request('https://w/streams/movie/tt1', { headers: stick }), e)).status, 502);
  assert.deepEqual(row('addon'), { ok: null, error: '429', errors: 1 });

  const { health } = await (await worker.fetch(new Request('https://w/plays', { headers: stick }), e)).json();
  assert.deepEqual(health.map((h) => h.name), ['addon', 'curate', 'follows', 'foryou', 'kids', 'play', 'top10', 'torbox']);
});

// The jobs that go on past a failed TMDB or CUB answer still record it (failedJob), after their writes.
test('health: TMDB down → titles, For you and follows failed, not a good run; CUB down → New in 4K', async () => {
  const e = { ...playEnv, DB: d1() };
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 1)").run(); // not New in 4K's run
  e.DB.raw.prepare("INSERT INTO grades (who, card, t, v) VALUES ('42:7', 'movie_2', 1, '{\"g\":2}')").run();
  e.DB.raw.prepare("INSERT INTO follows (who, person, name, coming, known, t) VALUES ('42:7', 5, 'Ann', '[]', '[]', 1)").run();
  const row = (name) => ({ ...e.DB.raw.prepare('SELECT ok > 0 AS ok, error, errors FROM health WHERE name = ?').get(name) });
  globalThis.fetch = async () => new Response('down', { status: 500 });
  const hour = Date.UTC(2026, 9, 31, 5, 23);
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: hour }, e);
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  await worker.scheduled({ cron: '37 3 * * *' }, e);
  assert.deepEqual(row('foryou'), { ok: null, error: '1 failed: movie_2 TMDB 500', errors: 1 });
  assert.deepEqual(row('follows'), { ok: null, error: '1 failed: person 5 TMDB 500', errors: 1 });
  assert.equal(e.DB.raw.prepare('SELECT t FROM follows').get().t, hour, 'its writes done: asked again tomorrow');
  assert.deepEqual(row('titles en-US'), { ok: null, error: '45 failed: discover/movie TMDB 500', errors: 1 });
  assert.deepEqual(row('titles ru-RU'), { ok: null, error: '45 failed: discover/movie TMDB 500', errors: 1 });
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 4, 23) }, e); // New in 4K's hour
  assert.deepEqual(row('uhd'), { ok: null, error: '5 failed: CUB movie page 1: 500', errors: 1 });
});

test('health: TorBox\'s plan read each night and by Settings; /mine says the days left, a week or fewer', async () => {
  const e = { ...mineEnv(), TORBOX_API_KEY: 'k', PLAY_TOKEN: 'stick-token' };
  let me = { plan: 2, premium_expires_at: new Date(Date.now() + 2.5 * 86400e3).toISOString() };
  const tb = () => {
    globalThis.fetch = async (url) => (String(url).includes('/user/me') ? Response.json({ data: me })
      : String(url).includes('mylist') ? Response.json({ data: [] }) : new Response('{}', { status: 404 }));
  };
  const days = async () => {
    cub({ 'users/get': { user: { id: 42 } }, 'bookmarks/dump': cubDump([]) });
    return (await (await getMine(e)).json()).torbox_days;
  };
  assert.equal(await days(), undefined, 'not read yet');
  tb();
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  assert.equal(e.DB.raw.prepare("SELECT ok > 0 AS ok FROM health WHERE name = 'plan'").get().ok, 1);
  assert.equal(await days(), 3);
  me = { ...me, premium_expires_at: new Date(Date.now() + 20 * 86400e3).toISOString() }; // renewed: Settings reads it
  tb();
  assert.equal((await worker.fetch(new Request('https://w/torbox', { headers: stick }), e)).status, 200);
  assert.equal(await days(), undefined, 'three weeks off');
  me = { ...me, premium_expires_at: new Date(Date.now() - 86400e3).toISOString() };
  tb();
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  assert.equal(await days(), 0, 'ended');
  me = { plan: 0 }; // free: no end
  tb();
  await worker.scheduled({ cron: '7 3 * * *' }, e);
  assert.equal(await days(), undefined);
});

// Cloudflare allows a request 32 Worker invocations (the cron's, its whole tree: each SELF call and the ones under it;
// calls past 32 throw). The hourly run at its fullest (Kids mode's table filling: KIDS_FILL titles) stays at 30 or fewer.
test('hourly cron: its whole tree\'s Worker invocations, counted, 30 at most of the 32 allowed', async () => {
  const e = kidsEnv();
  e.DB.raw.prepare("INSERT INTO uhd (type, id, t, pos) VALUES ('movie', 1, 1, 1)").run(); // not New in 4K's run
  const own = [];
  e.SELF = { fetch: (url, init) => (own.push(new URL(url).pathname), worker.fetch(new Request(url, init), e)) };
  let id = 1;
  globalThis.fetch = async (url) => (new URL(url).pathname.startsWith('/3/discover/')
    ? Response.json({ results: Array.from({ length: 20 }, () => listedFilm(id++, 'Film')) }) : new Response('{}', { status: 404 }));
  await worker.scheduled({ cron: '23 * * * *', scheduledTime: Date.UTC(2026, 9, 31, 5, 23) }, e);
  assert.equal(own.filter((p) => p.startsWith('/kids/refresh/')).length, 24, 'the fullest run: the table filling');
  assert.ok(1 + own.length <= 30, `${1 + own.length} invocations: the cron, ${own.join(', ')}`);
});

// Story so far's recap: Wikipedia's summaries (the season's page; the series' page under its "Season 1" heading, not
// Reception's), TMDB's overview where it has none, nothing after the last episode watched; a name the summaries don't
// have asked once more, then refused (a sentence's first word too); a namesake's season page ("Show series 2", not
// linking to the article) left out; the English recap kept as soon as it passes, so a failed translation or another
// language costs one model call; the translation kept in D1 and read from there; a language's name in any letters.
// a recap long enough (RECAP_MIN: 300 characters) from a short one
const tale = (s, more = ' and so on') => s + more.repeat(34);
test('recap: written from the episodes up to the last one watched, names checked, translated and kept', async () => {
  const list = (eps) => `{{Episode table|episodes=${eps.map(([n, title, sum]) => `
{{Episode list
 |EpisodeNumber = ${n + 10}
 |EpisodeNumber2 = ${n}
 |Title = [[Link|${title}]]
 |ShortSummary = ${sum}<ref>{{cite web|url=x}}</ref>
}}`).join('')}}}`;
  const pages = {
    'Show season 2': 'The second season of [[Show (TV series)|Show]].\n== Episodes ==\n' + list([[1, 'Two', "Ana meets '''Bo''' on [[Mars]]."], [2, 'Three', 'Bo{{nbsp}}lies.'], [3, 'Four', 'Bo dies.']]),
    'Show series 2': 'The second series of the British [[Show (British TV series)|Show]].\n'
      + list([[1, 'Kit', 'Kit meets Lu.'], [2, 'Lu', 'Lu leaves.']]),
    'Show (TV series)': `== Episodes ==\n=== Season 1 (2020) ===\n${list([[2, 'One b', 'Ana finds the ship.']])}
== Reception ==\n=== Season 1 ===\nCritics liked it.`,
  };
  const wiki = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/5') return Response.json({ name: 'Show', first_air_date: '2020-01-01', external_ids: { wikidata_id: 'Q9' } });
    if (u.pathname === '/3/tv/5/season/1') return Response.json({ episodes: [{ episode_number: 1, name: 'One', overview: 'TMDB: Ana wakes up.' }, { episode_number: 2, name: 'One b', overview: 'TMDB two' }] });
    if (u.pathname === '/3/tv/5/season/2') return Response.json({ episodes: [] });
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q9: { sitelinks: { enwiki: { title: 'Show (TV series)' } } } } });
    const titles = u.searchParams.get('titles').split('|');
    wiki.push(titles);
    // in an order of its own: the namesake first
    return Response.json({ query: { pages: titles.filter((t) => pages[t]).reverse().map((title) => ({ title, revisions: [{ slots: { main: { content: pages[title] } } }] })) } });
  };
  let says = ['Zed kills Bo.', 'Ana and Zed again.'];
  const e = { ...env, DB: d1(), AI: { calls: [], async run(model, input) { this.calls.push([model, input]); return { choices: [{ message: { content: says.shift() } }] }; } } };
  const get = () => worker.fetch(new Request('https://w/recap/5/2/2?lang=Russian', { headers: tv }), e);
  assert.equal((await get()).status, 502, 'Zed is in no summary, twice');
  assert.equal(e.AI.calls.length, 2, 'refused after the second, nothing translated');
  const [[model, first], [, again]] = e.AI.calls;
  assert.equal(model, '@cf/openai/gpt-oss-120b');
  assert.match(again.messages[0].content, /leave them out: Zed\./);
  assert.equal(first.messages[1].content, 'Show (2020), up to season 2, episode 2.\n\n'
    + 'Season 1, episode 1 "One": TMDB: Ana wakes up.\nSeason 1, episode 2 "One b": Ana finds the ship.\n'
    + 'Season 2, episode 1 "Two": Ana meets Bo on Mars.\nSeason 2, episode 2 "Three": Bo lies.', 'nothing of episode 3');
  assert.deepEqual(wiki, [['Show (TV series) season 1', 'Show season 1', 'Show series 1', 'Show (TV series) season 2', 'Show season 2',
    'Show series 2'], ['Show (TV series)', 'List of Show (TV series) episodes', 'List of Show episodes']]);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n, 0, 'a refused one is not kept');
  const en = tale('Previously: Ana met Bo on Mars, and Bo lied.');
  says = [en]; // the translation fails
  assert.equal((await get()).status, 502);
  assert.deepEqual(e.DB.raw.prepare('SELECT lang, text FROM recaps').all().map((r) => ({ ...r })),
    [{ lang: 'English', text: en }], 'the English one kept');
  let calls = e.AI.calls.length;
  globalThis.fetch = async () => assert.fail('kept: nothing fetched');
  const ru = tale('Ранее: Ана встретила Бо на Марсе.', ' и так далее');
  says = ['Ранее: Ана встретила Бо на Марсе.']; // too short a translation: none, not kept
  assert.equal((await get()).status, 502);
  calls = e.AI.calls.length;
  says = [ru];
  const res = await get();
  assert.deepEqual(await res.json(), { text: ru });
  assert.equal(e.AI.calls.length, calls + 1, 'a translation only');
  assert.match(e.AI.calls.at(-1)[1].messages[0].content, /into Russian/);
  assert.equal(e.AI.calls.at(-1)[1].messages[1].content, en);
  calls = e.AI.calls.length;
  assert.deepEqual(await (await get()).json(), { text: ru });
  assert.equal(e.AI.calls.length, calls);
  says = [tale('Tidligere: Ana møtte Bo på Mars.', ' og så videre')];
  const nb = await worker.fetch(new Request(`https://w/recap/5/2/2?lang=${encodeURIComponent('Norwegian Bokmål')}`, { headers: tv }), e);
  assert.deepEqual(await nb.json(), { text: tale('Tidligere: Ana møtte Bo på Mars.', ' og så videre') }, 'Bokmål is letters too');
  assert.equal(e.AI.calls.length, calls + 1);
  assert.equal((await worker.fetch(new Request('https://w/recap/5/2/2'), e)).status, 403, 'the stick only');
});

// Wikipedia's titles followed: normalized, then redirected ("Show (TV series) season 1" to the series' page, its own);
// a title redirected to a namesake's page left out; "List of Show episodes", not named after the "(TV series)" article,
// taken when its lead links there; the oldest summaries dropped past RECAP_SOURCE_MAX; a sentence's first word that
// only starts as a source word does ("Tensions", "Determined"), after a closing quote too, not taken for a name.
test('recap: redirects, a parenthesised article\'s list of episodes, the source trimmed, openers', async () => {
  const ep = (n, sum) => `{{Episode list\n |EpisodeNumber2 = ${n}\n |ShortSummary = ${sum}\n}}`;
  const long = `Ana waits${' and waits'.repeat(3100)}.`;
  const pages = {
    'Show (TV series)': `The series.\n== Episodes ==\n=== Season 1 ===\n${ep(1, long)}${ep(2, 'Ana feels the tension.')}`,
    'Show (British TV series)': `The British one.\n== Series 2 ==\n${ep(1, 'Kit meets Lu.')}`,
    'List of Show episodes': `Episodes of [[Show (TV series)|Show]].\n== Season 2 ==\n${ep(1, 'Ana determines to go.')}`,
  };
  const wiki = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/8') return Response.json({ name: 'Show', first_air_date: '2020-01-01', external_ids: { wikidata_id: 'Q9' } });
    if (u.pathname.startsWith('/3/tv/8/season/')) return Response.json({ episodes: [] });
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q9: { sitelinks: { enwiki: { title: 'Show (TV series)' } } } } });
    const titles = u.searchParams.get('titles').split('|');
    wiki.push(titles);
    const normalized = [{ from: 'Show (TV series) season 1', to: 'Show (TV series) Season 1' }];
    const redirects = [{ from: 'Show (TV series) Season 1', to: 'Show (TV series)' }, { from: 'Show series 2', to: 'Show (British TV series)' }];
    const shown = new Set(titles.map((t) => { for (const r of [...normalized, ...redirects]) if (r.from === t) t = r.to; return t; }));
    return Response.json({ query: { normalized: normalized.filter((r) => titles.includes(r.from)), redirects,
      pages: [...shown].filter((t) => pages[t]).map((title) => ({ title, revisions: [{ slots: { main: { content: pages[title] } } }] })) } });
  };
  const e = { ...env, DB: d1(), AI: { calls: [], async run(model, input) { this.calls.push(input); return { choices: [{ message: { content: tale('Tensions rise. "Ana waits." Determined, Ana goes.') } }] }; } } };
  const res = await worker.fetch(new Request('https://w/recap/8/2/1', { headers: tv }), e);
  assert.deepEqual(await res.json(), { text: tale('Tensions rise. "Ana waits." Determined, Ana goes.') });
  assert.equal(e.AI.calls.length, 1, 'no word taken for a name');
  assert.equal(e.AI.calls[0].messages[1].content, 'Show (2020), up to season 2, episode 1.\n\n'
    + 'Season 1, episode 2: Ana feels the tension.\nSeason 2, episode 1: Ana determines to go.', 'episode 1 past the limit, no Kit');
  assert.equal(wiki.length, 2, 'season 2 from the list');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n, 1);
});

// Words written with capitals that are no new name pass (seen refused live: Loki S2 E3 "God Mischief Lokis", then
// "Keeper"; "Cleons", "Tensions", "Rescued"): a plural or possessive of a source word, one in another case, a
// sentence's first word that is a common opener or starts as a lower-case source word does, a title and what follows
// it and "of"/"in"/"from", an acronym of a source phrase and the other way. Each loosening still refuses what is a new
// name: Emily/Kelly/Alfred opening a sentence, a place after an ordinary noun ("his brother in Asgard"), a stem of a
// source word mid-sentence (Maria for Marian), an acronym from chance initials ("FBI" for "finds brutal intruders"),
// a name after "Dr." (no sentence end there), names spelling a 2-letter acronym ("Emily Rose" for "ER") or split by a
// comma or an "and" the source doesn't have ("Thor, Vision and Alfred" for "TVA"), a place after a title opening the
// sentence ("Father from Boston"), a name made of a plural's letters ("Jon" for "Jones"), an opener's capital in a spelt
// acronym ("Then Victor Adams" for "TVA").
test('recap: plurals, possessives, epithets, common nouns and acronyms are no made-up names; new names still are', async () => {
  const ep = (n, sum) => `{{Episode list\n |EpisodeNumber2 = ${n}\n |ShortSummary = ${sum}\n}}`;
  const page = `== Season 1 ==\n${ep(1, 'Loki escapes the Time-Keepers and the void. The TVA arrests him, and he joins the Bureau '
    + 'of Lost Time with Marian, Martin and Carol. Ana is rushed to the ER. Cleon determines to win a victory. '
    + 'Ana finds Bo in an investigation. The Time Variance Authority watches. Bo finds brutal intruders. Valkyries hunt '
    + 'the witches of the Salt and Sand Society. The CIA watches Elm St and Bo. Jones calls.')}`;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/7') return Response.json({ name: 'Show', first_air_date: '2021-01-01', number_of_seasons: 1, external_ids: { wikidata_id: 'Q7' } });
    if (u.pathname.startsWith('/3/tv/7/season/')) return Response.json({ episodes: [{ episode_number: 1, overview: 'TMDB' }] });
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q7: { sitelinks: { enwiki: { title: 'Show' } } } } });
    const titles = u.searchParams.get('titles').split('|');
    return Response.json({ query: { pages: titles.filter((x) => x === 'Show').map((title) => ({ title, revisions: [{ slots: { main: { content: page } } }] })) } });
  };
  let says;
  const e = { ...env, AI: { calls: [], async run(model, input) { this.calls.push(input); return { choices: [{ message: { content: says.shift() } }] }; } } };
  const ask = (said) => {
    e.DB = d1();
    e.AI.calls = [];
    says = [tale(said), tale(said)];
    return worker.fetch(new Request('https://w/recap/7/1/1', { headers: tv }), e);
  };
  for (const fine of ['Tensions grow as the God of Mischief meets other Lokis.', 'Rescued, Loki’s ally faces the Keeper in the Void.',
    'Along the way the Cleons fall.', 'Determined, Ana goes.', 'The TVA agents hold him, the BLT watches.',
    'Agents of the Time Variance Authority wait.', 'The King in the North and the Queen from the South wait.',
    'Ana meets Dr. Martin.', 'The TVA arrests the Lord of Time.', 'The SSS hunts a Valkyrie and a Witch.',
    'The Central Intelligence Agency watches.', 'Ana reaches Elm St. They wait.']) {
    const res = await ask(fine);
    assert.deepEqual(await res.json(), { text: tale(fine) }, fine);
    assert.equal(e.AI.calls.length, 1, `nothing taken for a made-up name: ${fine}`);
  }
  for (const [made, left] of [['Zed kills Bo.', 'Zed'], ['Emily kills Bo.', 'Emily'], ['Kelly meets Ana.', 'Kelly'],
    ['Alfred meets Ana.', 'Alfred'], ['Loki meets his brother in Asgard.', 'Asgard'],
    ['Ana and her father from Boston wait.', 'Boston'], ['Ana thanks Maria, Victoria, Martinez and Caroline.', 'Maria, Victoria, Martinez, Caroline'],
    ['The FBI and the AI wait for Ana.', 'FBI, AI'], ['Ana meets Dr. Kelly.', 'Kelly'], ['Mr. Zed meets Ana.', 'Zed'],
    ['Emily Rose kills Bo.', 'Emily, Rose'], ['Thor, Vision and Alfred arrive.', 'Thor, Vision, Alfred'],
    ['Thor Vision and Alfred arrive.', 'Thor, Vision, Alfred'], ['Father from Boston waits.', 'Boston'],
    ['Ana and the FBI wait.', 'FBI'], ['The Witchers wait.', 'Witchers'],
    ['Ana reaches Elm St. Zed waits.', 'Zed'], ['Jon waits for Ana.', 'Jon'], ['Then Victor Adams arrives.', 'Victor, Adams']]) {
    assert.equal((await ask(made)).status, 502, made);
    assert.equal(e.AI.calls[1].messages[0].content.split('leave them out: ')[1], `${left}.`, made);
  }
});

// Fail closed on the season: a season's title redirected to a subtitled page ("Show season 2" -> "Show: Rise") is
// that season's, its number from the title asked, and taken for no other season; a multi-season page whose sections
// aren't "Season N" ("Part 1", "Season One") or whose numbers repeat gives nothing, TMDB's overviews stand in; a
// level-1 "= Season 1 =" heading is read, not thrown on.
test('recap: a season only when certain: subtitled redirects, no season headings, repeated numbers, level-1 headings', async () => {
  const ep = (n, sum) => `{{Episode list\n |EpisodeNumber2 = ${n}\n |ShortSummary = ${sum}\n}}`;
  let pages, redirects, seasons;
  const wiki = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/9') {
      return Response.json({ name: 'Show', first_air_date: '2020-01-01', number_of_seasons: seasons, external_ids: { wikidata_id: 'Q9' } });
    }
    if (u.pathname.startsWith('/3/tv/9/season/')) {
      const k = u.pathname.split('/').at(-1);
      return Response.json({ episodes: [1, 2].map((n) => ({ episode_number: n, overview: `TMDB ${k}.${n}.` })) });
    }
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q9: { sitelinks: { enwiki: { title: 'Show' } } } } });
    const titles = u.searchParams.get('titles').split('|');
    wiki.push(titles);
    const shown = new Set(titles.map((t) => redirects.find((r) => r.from === t)?.to ?? t));
    return Response.json({ query: { redirects: redirects.filter((r) => titles.includes(r.from)),
      pages: [...shown].filter((t) => pages[t]).map((title) => ({ title, revisions: [{ slots: { main: { content: pages[title] } } }] })) } });
  };
  const e = { ...env, DB: d1(), AI: { calls: [], async run(model, input) { this.calls.push(input); return { choices: [{ message: { content: tale('the story goes on.') } }] }; } } };
  const source = async (s, n) => {
    e.AI.calls = [];
    assert.equal((await worker.fetch(new Request(`https://w/recap/9/${s}/${n}`, { headers: tv }), e)).status, 200);
    e.DB.raw.prepare('DELETE FROM recaps').run();
    return e.AI.calls[0].messages[1].content.split('\n\n')[1];
  };
  // "Show season 2" -> "Show: Rise" (no section, no headings): season 2's; "Show season 1" has no page
  seasons = 3;
  pages = { 'Show: Rise': `The second season of [[Show]].\n== Episodes ==\n${ep(1, 'Ana rises.')}${ep(2, 'Ana falls.')}` };
  redirects = [{ from: 'Show season 2', to: 'Show: Rise' }];
  assert.equal(await source(2, 1), 'Season 1, episode 1: TMDB 1.1.\nSeason 1, episode 2: TMDB 1.2.\nSeason 2, episode 1: Ana rises.');
  // both seasons' titles lead to it, or season 2's to a section of it: not certain, TMDB's
  redirects = [{ from: 'Show season 1', to: 'Show: Rise' }, { from: 'Show season 2', to: 'Show: Rise' }];
  assert.equal(await source(2, 1), 'Season 1, episode 1: TMDB 1.1.\nSeason 1, episode 2: TMDB 1.2.\nSeason 2, episode 1: TMDB 2.1.');
  redirects = [{ from: 'Show season 2', to: 'Show: Rise', tofragment: 'Part 2' }];
  assert.equal(await source(2, 1), 'Season 1, episode 1: TMDB 1.1.\nSeason 1, episode 2: TMDB 1.2.\nSeason 2, episode 1: TMDB 2.1.');
  // the series' page, sections not "Season N": the last one's E1 is not season 1's
  redirects = [];
  pages = { Show: `== Episodes ==\n=== Part 1 ===\n${ep(1, 'Ana wakes.')}\n=== Season Two ===\n${ep(1, 'Ana dies.')}` };
  assert.equal(await source(1, 1), 'Season 1, episode 1: TMDB 1.1.', 'no Ana dies');
  pages = { Show: `== Episodes ==\n${ep(1, 'Ana wakes.')}${ep(2, 'Ana sleeps.')}\n` };
  assert.equal(await source(1, 1), 'Season 1, episode 1: TMDB 1.1.', 'one section, but more seasons');
  seasons = 1;
  assert.equal(await source(1, 1), 'Season 1, episode 1: Ana wakes.', 'a one-season show: its page is season 1');
  pages = { Show: `== Episodes ==\n${ep(1, 'Ana wakes.')}\n=== Part 2 ===\n${ep(1, 'Ana dies.')}` };
  assert.equal(await source(1, 1), 'Season 1, episode 1: TMDB 1.1.', 'a number repeated: none');
  // a level-1 heading, its section up to the next level-1 one
  seasons = 2;
  pages = { Show: `= Season 1 =\n${ep(1, 'Ana wakes.')}${ep(2, 'Ana sleeps.')}\n== Cast ==\n= Season 2 =\n${ep(1, 'Ana dies.')}${ep(2, 'Ana lives.')}` };
  assert.equal(await source(1, 1), 'Season 1, episode 1: Ana wakes.');
  assert.equal(await source(2, 1), 'Season 1, episode 1: Ana wakes.\nSeason 1, episode 2: Ana sleeps.\nSeason 2, episode 1: Ana dies.');
});

// An episode's number: a double one's ("1–2", "5{{hr}}6") and NumParts' (EpisodeNumber2_1, _2) its last, so it is told
// only once all of it is watched; one with no number (and an empty summary before it) left out, TMDB's overview in its
// place. A Wikipedia read that fails keeps what the others gave, and the recap is sent but not kept.
test('recap: double and NumParts episodes under their last number, a failed read not kept', async () => {
  const entry = (params, sum) => `
{{Episode list
${Object.entries(params).map(([k, v]) => ` |${k} = ${v}`).join('\n')}
 |ShortSummary = ${sum}
}}`;
  const page = 'The second season of [[Show (TV series)|Show]].\n== Episodes ==\n{{Episode table|episodes='
    + entry({ EpisodeNumber2: '1–2', Title: 'E1 and E2' }, 'Ana and Bo wed.')
    + entry({ NumParts: 2, EpisodeNumber2_1: 3, EpisodeNumber2_2: 4, Title_1: 'E3', Title_2: 'E4' }, 'Cy arrives.')
    + entry({ EpisodeNumber2: 5 }, '')
    + entry({ EpisodeNumber2: 'TBA' }, 'Dee leaves.')
    + entry({ EpisodeNumber2: '5{{hr}}6' }, 'Eve returns.') + '}}';
  let wikiDown = true, tmdbDown = true;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (tmdbDown && u.pathname === '/3/tv/7/season/2') return new Response('down', { status: 500 });
    if (u.pathname === '/3/tv/7') return Response.json({ name: 'Show', first_air_date: '2020-01-01', external_ids: { wikidata_id: 'Q9' } });
    if (u.pathname === '/3/tv/7/season/1') return Response.json({ episodes: [{ episode_number: 1, name: 'A', overview: 'TMDB a.' }] });
    if (u.pathname === '/3/tv/7/season/2') {
      return Response.json({ episodes: [1, 2, 3, 4, 5, 6].map((n) => ({ episode_number: n, name: `E${n}`, overview: `TMDB ${n}.` })) });
    }
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q9: { sitelinks: { enwiki: { title: 'Show (TV series)' } } } } });
    const titles = u.searchParams.get('titles').split('|');
    if (titles.includes('Show season 2')) {
      return Response.json({ query: { pages: [{ title: 'Show season 2', revisions: [{ slots: { main: { content: page } } }] }] } });
    }
    if (wikiDown) throw new Error('timed out'); // the series' page, for season 1
    return Response.json({ query: { pages: [] } });
  };
  const e = { ...env, DB: d1(), AI: { calls: [], async run(model, input) { this.calls.push(input); return { choices: [{ message: { content: tale('Ana and Bo wed.') } }] }; } } };
  const get = (ep) => worker.fetch(new Request(`https://w/recap/7/2/${ep}`, { headers: tv }), e);
  assert.equal((await get(1)).status, 502, 'TMDB\'s season 2 failed and Wikipedia has no E1: no season 1 recap for it');
  assert.equal(e.AI.calls.length, 0);
  assert.equal((await get(2)).status, 502, 'its E2 from Wikipedia, numbers unchecked without TMDB\'s: none');
  assert.equal(e.AI.calls.length, 0);
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n, 0, 'TMDB failed: not kept');
  tmdbDown = false;
  e.AI.calls = [];
  assert.deepEqual(await (await get(3)).json(), { text: tale('Ana and Bo wed.') }, 'sent');
  assert.equal(e.AI.calls[0].messages[1].content, 'Show (2020), up to season 2, episode 3.\n\n'
    + 'Season 1, episode 1 "A": TMDB a.\nSeason 2, episode 1 "E1": TMDB 1.\nSeason 2, episode 2 "E2": Ana and Bo wed.\n'
    + 'Season 2, episode 3 "E3": TMDB 3.', 'the season page read though the next read failed; nothing of the 3–4 part');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n, 0, 'a read failed: not kept');
  wikiDown = false;
  e.AI.calls = [];
  await get(5);
  assert.equal(e.AI.calls[0].messages[1].content.split('\n').slice(5).join('\n'), 'Season 2, episode 3 "E3": TMDB 3.\n'
    + 'Season 2, episode 4 "E4": Cy arrives.\nSeason 2, episode 5 "E5": TMDB 5.', 'no Dee (no number), no Eve (5–6)');
  assert.equal(e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n, 1, 'every read came: kept');
});

// Workers AI's daily free allowance used up (seen live 2026-12-28 on Loki S2 E3, tv 84958: a day of tests spent the 10,000
// neurons, and every recap not kept answered "No recap." 502 in a second): 503 with Retry-After until 00:00 UTC, one call
// only (not asked again for names), nothing kept; a kept English one still costs nothing, its translation 503 too.
test('recap: the model\'s daily allowance used up: 503 until midnight UTC, no second call, nothing kept', async () => {
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/84958') return Response.json({ name: 'Loki', first_air_date: '2021-06-09', number_of_seasons: 2, external_ids: { wikidata_id: 'Q65080404' } });
    if (u.pathname === '/3/tv/84958/season/1') return Response.json({ episodes: [1, 2, 3, 4, 5, 6].map((n) => ({ episode_number: n, name: `S1 ${n}`, overview: `Loki and the TVA, part ${n}.` })) });
    if (u.pathname === '/3/tv/84958/season/2') return Response.json({ episodes: [1, 2, 3, 4, 5, 6].map((n) => ({ episode_number: n, name: `S2 ${n}`, overview: `Loki and Mobius, part ${n}.` })) });
    if (u.hostname === 'www.wikidata.org') return Response.json({ entities: { Q65080404: { sitelinks: { enwiki: { title: 'Loki (TV series)' } } } } });
    return Response.json({ query: { pages: [] } });
  };
  const spent = () => { throw new Error('AiError: 4006: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan if you would like to continue usage.'); };
  let says = spent;
  const e = { ...env, DB: d1(), AI: { calls: 0, async run() { this.calls++; return says(); } } };
  const get = (q = '') => worker.fetch(new Request(`https://w/recap/84958/2/3${q}`, { headers: tv }), e);
  const kept = () => e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n;
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 28, 17, 43, 20) }); // 6 h 16 min 40 s before 00:00 UTC
  try {
    const res = await get('?lang=English');
    assert.equal(res.status, 503);
    assert.equal(await res.text(), 'Recaps are used up for today.');
    assert.equal(Number(res.headers.get('Retry-After')), 22600, 'until 00:00 UTC');
    assert.equal(e.AI.calls, 1, 'not asked again');
    assert.equal(kept(), 0);
    // the English one written (allowance left), then spent: its translation says so too, the English one still served
    says = () => ({ choices: [{ message: { content: tale('Loki and Mobius go on.') }, finish_reason: 'stop' }] });
    assert.equal((await get()).status, 200);
    says = spent;
    e.AI.calls = 0;
    assert.equal((await get('?lang=Russian')).status, 503);
    assert.equal(e.AI.calls, 1);
    assert.equal((await get()).status, 200);
    assert.equal(kept(), 1);
    // any other model error is still "No recap." (502)
    says = () => { throw new Error('AiError: 3040: Capacity temporarily exceeded (request 4006, 4006 tokens)'); };
    assert.equal((await get('?lang=German')).status, 502);
  } finally {
    mock.timers.reset();
  }
});

// None kept that may be wrong: a refusal or an answer cut off (finish_reason length) is none; a MediaWiki or Wikidata
// {"error"} at HTTP 200 is a failed read (sent, not kept); no recap when the season watched has no summary yet, and one
// written without the last episode's summary not kept; Wikipedia's summary only where its title and numbering agree
// with TMDB's; a kept recap expires after 30 days.
test('recap: refusals, cut-off answers, API errors, missing summaries, shifted numbers, expiry', async () => {
  let tmdbEps, page, wikiError, wikidataError;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/3/tv/6') return Response.json({ name: 'Show', first_air_date: '2020-01-01', number_of_seasons: 2, external_ids: { wikidata_id: 'Q9' } });
    if (u.pathname === '/3/tv/6/season/1') return Response.json({ episodes: [{ episode_number: 1, name: 'A', overview: 'TMDB a.' }] });
    if (u.pathname === '/3/tv/6/season/2') return Response.json({ episodes: tmdbEps });
    if (u.hostname === 'www.wikidata.org') {
      return Response.json(wikidataError ? { error: { code: 'maxlag' } } : { entities: { Q9: { sitelinks: { enwiki: { title: 'Show' } } } } });
    }
    if (wikiError) return Response.json({ error: { code: 'internal_api_error_DBQueryError' } });
    const titles = u.searchParams.get('titles').split('|');
    return Response.json({ query: { pages: titles.includes('Show season 2') && page
      ? [{ title: 'Show season 2', revisions: [{ slots: { main: { content: page } } }] }] : [] } });
  };
  let says;
  const e = { ...env, DB: d1(), AI: { calls: [], async run(model, input) { this.calls.push(input); return says(); } } };
  const said = (content, finish = 'stop') => () => ({ choices: [{ message: { content }, finish_reason: finish }] });
  const kept = () => e.DB.raw.prepare('SELECT COUNT(*) AS n FROM recaps').get().n;
  const get = (ep) => worker.fetch(new Request(`https://w/recap/6/2/${ep}`, { headers: tv }), e);
  const ep = (n, title, sum) => `{{Episode list\n |EpisodeNumber2 = ${n}\n |Title = ${title}\n |ShortSummary = ${sum}\n}}`;
  const source = () => e.AI.calls.at(-1).messages[1].content.split('\n\n')[1];
  tmdbEps = [1, 2].map((n) => ({ episode_number: n, name: `E${n}`, overview: `TMDB ${n}.` }));
  page = null;
  // a refusal passes the name check ("I" is an opener): too short, none
  says = said("I'm sorry, but I can't help with that.");
  assert.equal((await get(2)).status, 502, 'a refusal');
  assert.equal(kept(), 0);
  // cut off: none, and not asked again for names
  e.AI.calls = [];
  says = said(tale('Ana and'), 'length');
  assert.equal((await get(2)).status, 502, 'cut off');
  assert.equal(e.AI.calls.length, 1);
  assert.equal(kept(), 0);
  // an API error at HTTP 200: a failed read, the recap (TMDB's) sent, not kept
  says = said(tale('the story goes on.'));
  for (const [wd, wp] of [[true, false], [false, true]]) {
    [wikidataError, wikiError] = [wd, wp];
    assert.equal((await get(2)).status, 200);
    assert.equal(kept(), 0, wd ? 'Wikidata maxlag' : 'MediaWiki internal_api_error');
  }
  [wikidataError, wikiError] = [false, false];
  // the season watched has no summary yet (E1 on the night it airs): none, not a recap of season 1
  e.AI.calls = [];
  tmdbEps = [{ episode_number: 1, name: 'E1', overview: '' }];
  assert.equal((await get(1)).status, 404);
  assert.equal(e.AI.calls.length, 0);
  // the last episode watched has none: sent, not kept
  tmdbEps = [1, 2].map((n) => ({ episode_number: n, name: `E${n}`, overview: n === 1 ? 'TMDB 1.' : '' }));
  assert.equal((await get(2)).status, 200);
  assert.equal(kept(), 0, 'E2 has no summary');
  // Wikipedia's E2 titled otherwise than TMDB's: TMDB's overview; a title only part of the other's agrees
  tmdbEps = [1, 2].map((n) => ({ episode_number: n, name: ['The Wedding', 'Episode 2'][n - 1], overview: `TMDB ${n}.` }));
  page = `The second season of [[Show]].\n${ep(1, 'Wedding', 'Ana weds.')}${ep(2, 'Cy', 'Cy arrives.')}`;
  await get(2);
  assert.equal(source(), 'Season 1, episode 1 "A": TMDB a.\nSeason 2, episode 1 "The Wedding": Ana weds.\n'
    + 'Season 2, episode 2 "Episode 2": Cy arrives.', 'a placeholder name tells nothing');
  e.DB.raw.prepare('DELETE FROM recaps').run();
  tmdbEps[1].name = 'Dee';
  await get(2);
  assert.match(source(), /episode 1 "The Wedding": Ana weds\.\nSeason 2, episode 2 "Dee": TMDB 2\.$/, 'Cy is not Dee');
  e.DB.raw.prepare('DELETE FROM recaps').run();
  // TMDB's season one episode longer (a double one split): Wikipedia's numbers can't be trusted, TMDB's for all
  tmdbEps = [1, 2, 3].map((n) => ({ episode_number: n, overview: `TMDB ${n}.` }));
  await get(2);
  assert.match(source(), /Season 2, episode 1: TMDB 1\.\nSeason 2, episode 2: TMDB 2\.$/);
  assert.equal(kept(), 1);
  // kept 30 days: then written again, and the expired rows dropped
  e.AI.calls = [];
  await get(2);
  assert.equal(e.AI.calls.length, 0, 'kept');
  e.DB.raw.prepare('UPDATE recaps SET t = ?').run(Date.now() - 31 * 86400000);
  e.DB.raw.prepare("INSERT INTO recaps VALUES (6, 1, 1, 'English', 'old', 0)").run();
  await get(2);
  assert.equal(e.AI.calls.length, 1, 'expired: written again');
  assert.deepEqual(e.DB.raw.prepare('SELECT season, episode FROM recaps').all().map((r) => ({ ...r })), [{ season: 2, episode: 2 }]);
  // D1 refusing the write (an error, its daily limit): the recap still sent, nothing half-written
  e.DB.raw.prepare('DELETE FROM recaps').run();
  e.DB.batch = async () => { throw new Error('D1_ERROR: too many writes'); };
  const res = await get(2);
  assert.equal(res.status, 200);
  assert.ok((await res.json()).text.length >= 300);
  assert.equal(kept(), 0);
});

// Home's best-reviewed rows (bestRows): TMDB's candidates ranked by the film page's verdict, critics required
async function bestHome(now, { mdbFails = false, mdbError200 = false, yearFew = false, mdbSlow = null, home = (e) => worker.fetch(new Request('https://w/home', { headers: tv }), e, { waitUntil: () => {} }) } = {}) {
  const film = (id) => ({ id, title: `F${id}`, release_date: '2026-05-01', poster_path: `/${id}.jpg`, vote_count: 500 });
  const ratings = (id, r) => ({ ids: { tmdb: id }, ratings: Object.entries(r).map(([source, value]) => ({ source, value })) });
  const shows = [11, 12, 13, 14, 15, 16].map((id) => ({ id, name: `S${id}`, first_air_date: '2026-03-01', poster_path: '/s.jpg' }));
  const good = { tomatoes: 90, metacritic: 80, imdb: 8 }; // verdict 84
  const answer = (path, query) => {
    if (path === '/3/discover/movie') return { results: (yearFew && query.get('vote_count.gte') === '100' ? [1, 2, 3] : [1, 2, 3, 4, 5, 6, 7]).map(film) };
    if (path === '/3/discover/tv') return { results: shows };
    if (path === '/3/movie/popular') return { results: [] }; // a TMDB row: without one Home is a 502
    if (mdbFails) return null;
    if (path === '/tmdb/movie') return [ratings(1, { ...good, tomatoes: 60 }), ratings(2, good), ratings(3, { ...good, imdb: 9.5 }),
      ratings(4, good), ratings(5, good), ratings(6, { imdb: 9, tmdb: 90, trakt: 90 }), ratings(7, { tomatoes: 20, metacritic: 30, imdb: 4 })];
    if (path === '/tmdb/show') return shows.map((s) => ratings(s.id, s.id === 16 ? { tomatoes: 100, imdb: 9, tmdb: 90 } : good));
    return null;
  };
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(new URL(url));
    if (mdbSlow && new URL(url).hostname === 'api.mdblist.com') await mdbSlow;
    if (mdbError200 && new URL(url).hostname === 'api.mdblist.com') return new Response(JSON.stringify({ error: 'Invalid API key' }));
    const body = answer(new URL(url).pathname, new URL(url).searchParams);
    return body ? new Response(JSON.stringify(body)) : new Response('down', { status: 500 });
  };
  mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  try {
    const res = await home({ ...env, MDBLIST_API_KEY: 'k', BEST_WAIT: '20' });
    const best = (await res.json()).rows.filter(([t]) => t.startsWith('Best')).map(([t, cards]) => [t, cards.map((c) => [c[0], c[5]])]);
    return { best, asked: asked.filter((u) => u.pathname.startsWith('/3/discover/')), cache: res.headers.get('Cache-Control') };
  } finally {
    mock.timers.reset();
  }
}

test('best rows: ranked by the verdict, critics required, a film once, short rows left out, a failed MDBList not shown', async () => {
  // 3 first (IMDb 9.5), 1 kept at 72 (RT 60), 6 has no critics, 7 is under 70; the new-at-home row would repeat them
  // all, so it's left out (under 5 cards); series: 16 has only RT (a series needs Metacritic)
  assert.deepEqual((await bestHome('2026-12-28T10:00:00Z')).best, [
    ['Best of 2026', [[3, 89], [2, 84], [4, 84], [5, 84], [1, 72]]],
    ['Best new series', [[11, 84], [12, 84], [13, 84], [14, 84], [15, 84]]],
  ]);
  assert.deepEqual((await bestHome('2026-12-28T10:00:00Z', { mdbFails: true })).best, []); // Home still drawn, without them
});

test('best rows: last year in January and February; out at home; the new rows look back 60 days and a year', async () => {
  assert.equal((await bestHome('2027-02-28T12:00:00Z')).best[0][0], 'Best of 2026');
  assert.equal((await bestHome('2027-03-01T00:00:00Z')).best[0][0], 'Best of 2027');
  const { asked } = await bestHome('2026-12-28T10:00:00Z');
  assert.equal(asked.length, 6); // 3 rows × 2 pages
  const [year, , fresh, , series] = asked.map((u) => u.searchParams);
  assert.equal(year.get('primary_release_date.gte'), '2026-01-01');
  assert.equal(year.get('with_release_type'), '4|5'); // digital or disc: something to play
  assert.equal(fresh.get('release_date.gte'), '2026-10-29');
  assert.equal(fresh.get('with_release_type'), '4'); // digital: a disc months later isn't new
  assert.equal(fresh.get('primary_release_date.gte'), '2025-12-28');
  assert.equal(fresh.get('release_date.lte'), '2026-12-28');
  assert.equal(series.get('first_air_date.gte'), '2025-12-28');
});

test('best rows: a dropped year row hides none of its films from the new-at-home row', async () => {
  assert.deepEqual((await bestHome('2026-12-28T10:00:00Z', { yearFew: true })).best, [ // the year's 3: under 5, dropped
    ['Best new at home', [[3, 89], [2, 84], [4, 84], [5, 84], [1, 72]]],
    ['Best new series', [[11, 84], [12, 84], [13, 84], [14, 84], [15, 84]]],
  ]);
});

test('best rows: built once a day, a failure kept as none for an hour, the build going on past Home\'s wait', async () => {
  const kept = new Map();
  globalThis.caches = { default: {
    match: async (r) => kept.get(r.url)?.clone(),
    put: async (r, res) => { kept.set(r.url, res); },
  } };
  try {
    const pending = [];
    const home = (e) => worker.fetch(new Request('https://w/home', { headers: tv }), e, { waitUntil: (p) => pending.push(p) });
    const first = await bestHome('2026-12-28T10:00:00Z', { home });
    await Promise.all(pending);
    assert.equal(first.asked.length, 6);
    const again = await bestHome('2026-12-28T20:00:00Z', { home, mdbFails: true }); // the day's rows, nothing asked
    assert.deepEqual([again.asked.length, again.best.map(([t]) => t)], [0, ['Best of 2026', 'Best new series']]);
    const failed = await bestHome('2026-12-29T10:00:00Z', { home, mdbFails: true });
    await Promise.all(pending);
    assert.equal(failed.asked.length, 6);
    assert.equal(kept.get('https://best.cache/v5/2026-12-29').headers.get('Cache-Control'), 'max-age=3600');
    assert.equal((await bestHome('2026-12-29T10:05:00Z', { home, mdbFails: true })).asked.length, 0); // not again
  } finally {
    delete globalThis.caches;
  }
});

test('best rows: slower than BEST_WAIT → Home without them, not kept; built on, the next Home has them and is kept', async () => {
  cacheStub();
  const pending = [];
  const home = (e) => worker.fetch(new Request('https://w/home', { headers: tv }), e, { waitUntil: (p) => pending.push(p) });
  try {
    let release;
    const mdbSlow = new Promise((ok) => { release = ok; });
    const first = await bestHome('2026-12-28T10:00:00Z', { home, mdbSlow });
    assert.deepEqual([first.best, first.cache], [[], 'no-store']);
    release();
    await Promise.all(pending);
    const next = await bestHome('2026-12-28T10:01:00Z', { home });
    assert.deepEqual([next.best.length, next.asked.length, next.cache], [2, 0, 'max-age=3600']);
    // a failed build is no rows for an hour, and Home is kept meanwhile
    const failed = await bestHome('2026-12-30T10:00:00Z', { home, mdbFails: true });
    await Promise.all(pending);
    assert.deepEqual([failed.best, failed.cache], [[], 'max-age=3600']);
  } finally {
    delete globalThis.caches;
  }
});

test('an MDBList error sent as a 200: /mdblist answers 502 and keeps nothing; the best rows try again in an hour', async () => {
  const kept = cacheStub();
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: 'Invalid API key' })); };
  try {
    const on = { ...env, PASS_THROUGH: '1', MDBLIST_API_KEY: 'k' };
    const batch = () => worker.fetch(new Request('https://w/mdblist/movie', { method: 'POST', body: JSON.stringify({ ids: [1] }) }), on);
    assert.equal((await batch()).status, 502);
    assert.equal((await batch()).status, 502);
    assert.equal(calls, 2, 'not kept: the second ask reached MDBList again');
    const pending = [];
    const home = (e) => worker.fetch(new Request('https://w/home', { headers: tv }), e, { waitUntil: (p) => pending.push(p) });
    const failed = await bestHome('2026-12-31T10:00:00Z', { home, mdbError200: true });
    await Promise.all(pending);
    assert.deepEqual(failed.best, []);
    assert.equal(kept.get('https://best.cache/v5/2026-12-31').headers.get('Cache-Control'), 'max-age=3600');
  } finally {
    delete globalThis.caches;
  }
});
