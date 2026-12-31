import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../app.mjs';

const now = new Date('2026-12-30T14:00:00Z'); // 15:00 in Vienna
const from = { lat: 48.2, lon: 16.37 };
const cinema = { name: 'Apollo Kino', lat: 48.197, lon: 16.354 };
const secrets = { passphrase: 'right-passphrase-1234567', openaiKey: 'sk-test', groqKey: 'gsk-test' };

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const modelSays = (fields) =>
  json({ output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ place: 'Apollo Kino', savedPlace: null, date: null, time: null, mode: 'arrive', ...fields }) }] }] });
const journey = {
  interchanges: 0,
  legs: [{ origin: { name: 'Wien A', departureTimePlanned: '2026-12-30T14:05:00Z' }, destination: { name: 'Wien B', arrivalTimePlanned: '2026-12-30T14:25:00Z' }, duration: 1200, transportation: { number: '60', product: { class: 4 } } }],
};

// A stand-in for the internet: one answer per service, every call recorded.
const world = (overrides = {}) => {
  const calls = [];
  const services = {
    transcriptions: () => json({ text: 'Ми їдемо в кіно Аполло' }),
    responses: () => modelSays(),
    nominatim: () => json([{ name: 'Apollo', display_name: 'Apollo, 63, Gumpendorfer Straße', lat: '48.197', lon: '16.354', address: { road: 'Gumpendorfer Straße', house_number: '63', suburb: 'Mariahilf' } }]),
    STOPFINDER: () => json({ locations: [] }),
    TRIP_REQUEST: () => json({ journeys: [journey] }),
    ...overrides,
  };
  const fetch = async (url, init) => {
    const name = Object.keys(services).find((key) => String(url).includes(key));
    calls.push({ name, url: String(url), init });
    return services[name](url, init);
  };
  return { fetch, calls, names: () => calls.map((c) => c.name) };
};

const call = async (body, { net = world(), keys = secrets, passphrase = secrets.passphrase, method = 'POST', raw, store, storeTimeoutMs, onlineBeforeMs } = {}) => {
  const handler = createHandler({ fetch: net.fetch, readSecrets: async () => keys, now: () => now, store, storeTimeoutMs, onlineBeforeMs });
  const response = await handler({ requestContext: { http: { method } }, headers: { 'x-passphrase': passphrase }, body: raw ?? JSON.stringify(body) });
  return { status: response.statusCode, body: JSON.parse(response.body), net };
};

// what is written to the log while `run` runs
const logged = async (run) => {
  const lines = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...args) => lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  try {
    await run();
  } finally {
    Object.assign(console, { log, warn, error });
  }
  return lines.join('\n');
};

test('a refused question leaves a trace of why, without what was said or where', async () => {
  const net = world({ nominatim: () => json([]), STOPFINDER: () => json({ locations: [] }) });
  const log = await logged(() => call({ from, text: 'кіно Аполло' }, { net }));
  assert.match(log, /"code":"no_place"/);
  assert.match(log, /"input":"text"/);
  assert.doesNotMatch(log, /Аполло|Apollo|48\.2|16\.3/);
});

test('a model that cannot be used is visible in the log', async () => {
  const net = world({ responses: () => json({ error: { code: 'server_error' } }, 500) });
  const log = await logged(() => call({ from, text: 'кіно Аполло' }, { net }));
  assert.match(log, /model unusable/);
  assert.match(log, /http 500/);
  assert.doesNotMatch(log, /Аполло|Apollo/);
});

test('a wrong passphrase is refused before anything else happens', async () => {
  const { status, body, net } = await call({ from, text: 'kino' }, { passphrase: 'nope', raw: 'not even json' });
  assert.equal(status, 401);
  assert.equal(body.error, 'auth');
  assert.equal(net.calls.length, 0);
});

test('a missing passphrase on the server fails closed', async () => {
  const { body } = await call({ from, text: 'kino' }, { keys: { passphrase: null }, passphrase: '' });
  assert.equal(body.error, 'not_configured');
});

test('refuses bad requests without calling anything', async () => {
  const bad = [
    { text: 'kino' },
    { from: { lat: 0, lon: 0 }, text: 'kino' },
    { from, text: 'x'.repeat(301) },
    { from, audio: 'AAAA', mime: 'video/mp4' },
    { from },
    { from, text: 'kino', places: Array.from({ length: 21 }, () => cinema) },
    { from, to: { name: 'x', lat: 'a', lon: 1 } },
  ];
  for (const body of bad) {
    const result = await call(body);
    assert.equal(result.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(result.net.calls.length, 0);
  }
  assert.equal((await call(null, { raw: 'x'.repeat(2 * 1024 * 1024 + 1) })).status, 400);
});

test('a chosen destination is routed without the model', async () => {
  const { status, body, net } = await call({ from, to: cinema });
  assert.equal(status, 200);
  assert.deepEqual([...new Set(net.names())], ['TRIP_REQUEST']);
  assert.equal(body.destination.name, 'Apollo Kino');
  assert.equal(body.blocks.length, 3);
  assert.equal(body.when, null);
});

test('speech is transcribed, understood and routed', async () => {
  const net = world({ responses: () => modelSays({ time: '19:00' }) });
  const { body } = await call({ from, audio: Buffer.from('sound').toString('base64'), mime: 'audio/webm;codecs=opus' }, { net });
  assert.equal(body.heard, 'Ми їдемо в кіно Аполло');
  assert.equal(body.destination.name, 'Apollo');
  assert.equal(body.destination.detail, 'Gumpendorfer Straße 63, Mariahilf');
  assert.deepEqual(body.when, { date: '2026-12-30', time: '19:00', mode: 'arrive' });
  assert.equal(body.blocks[0].label, 'Arrive by 19:00, today');
  assert.equal(body.timeUnderstood, true);
  assert.equal(net.calls[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(net.calls[0].init.headers.authorization, 'Bearer gsk-test');
  const upload = net.calls[0].init.body;
  assert.equal(upload.get('model'), 'whisper-large-v3');
  // the family speaks Ukrainian: guessing the language turns short requests into another one
  assert.equal(upload.get('language'), 'uk');
  // German names in Ukrainian speech: the hint shows how they are written
  assert.match(upload.get('prompt'), /Донауцентрум/);
  assert.equal(upload.get('file').name, 'speech.webm');
  const asked = JSON.parse(net.calls[1].init.body);
  assert.equal(asked.model, 'gpt-5.6-luna');
  assert.equal(asked.text.format.type, 'json_schema');
  assert.equal(asked.store, false);
});

test('a time said once is kept when the destination is changed', async () => {
  const when = { date: '2026-12-30', time: '19:00', mode: 'arrive' };
  const { body } = await call({ from, to: cinema, when });
  assert.deepEqual(body.when, when);
  assert.equal(body.blocks.length, 1);
});

test('a time chosen in the app counts for a sentence that names none', async () => {
  const when = { date: '2026-12-31', time: '18:15', mode: 'depart' };
  const { body } = await call({ from, text: 'Apollo Kino', when });
  assert.deepEqual(body.when, when);
  assert.equal(body.timeUnderstood, true);
});

test('a time said in the sentence wins over the chosen one', async () => {
  const net = world({ responses: () => modelSays({ time: '19:00' }) });
  const { body } = await call({ from, text: 'Apollo Kino at 19:00', when: { date: '2026-12-31', time: '18:15', mode: 'depart' } }, { net });
  assert.deepEqual(body.when, { date: '2026-12-30', time: '19:00', mode: 'arrive' });
});

test('the chosen time holds even when the model cannot be used', async () => {
  const when = { date: '2026-12-30', time: '18:15', mode: 'arrive' };
  const net = world({ responses: () => json({ error: {} }, 500) });
  const { body } = await call({ from, text: 'Apollo Kino', when }, { net });
  assert.deepEqual(body.when, when);
  assert.equal(body.timeUnderstood, true);
});

test('a time that has passed is reported', async () => {
  const { body } = await call({ from, to: cinema, when: { date: '2026-12-30', time: '09:00', mode: 'arrive' } });
  assert.equal(body.notice, 'time_passed');
  assert.equal(body.blocks.length, 3);
});

test('a saved place named in speech wins over the search; only names reach the model', async () => {
  const mum = { name: 'Мама', lat: 48.21, lon: 16.4 };
  const net = world({ responses: () => modelSays({ place: 'Mama', savedPlace: 'Мама' }) });
  const { body } = await call({ from, text: 'до мами', places: [mum] }, { net });
  assert.equal(body.destination.name, 'Мама');
  assert.ok(!net.names().includes('nominatim'));
  const sent = net.calls.find((c) => c.name === 'responses').init.body;
  assert.ok(sent.includes('Мама'));
  assert.ok(!sent.includes('48.21'));
});

test('without a usable model answer the whole sentence is searched and said so', async () => {
  for (const responses of [() => json({ output: [] }), () => json({ error: {} }, 500), () => { throw new Error('timeout'); }]) {
    const net = world({ responses });
    const { body } = await call({ from, text: 'Apollo Kino' }, { net });
    assert.equal(body.timeUnderstood, false);
    assert.equal(new URL(net.calls.find((c) => c.name === 'nominatim').url).searchParams.get('q'), 'Apollo Kino');
  }
});

test('typed text still works before the keys exist, speech needs both', async () => {
  const none = { passphrase: secrets.passphrase, openaiKey: null, groqKey: null };
  const typed = await call({ from, text: 'Apollo Kino' }, { keys: none });
  assert.equal(typed.status, 200);
  assert.ok(!typed.net.names().includes('responses'));
  for (const keys of [none, { ...secrets, groqKey: null }, { ...secrets, openaiKey: null }]) {
    const spoken = await call({ from, audio: 'AAAA', mime: 'audio/mp4' }, { keys });
    assert.equal(spoken.body.error, 'not_configured');
    assert.equal(spoken.net.calls.length, 0);
  }
});

test('transcription limits: a spending block is budget, a rate limit is busy', async () => {
  const spoken = { from, audio: 'AAAA', mime: 'audio/mp4' };
  const blocked = world({ transcriptions: () => json({ error: { code: 'blocked_api_access' } }, 400) });
  assert.equal((await call(spoken, { net: blocked })).body.error, 'budget');
  const limited = world({ transcriptions: () => json({ error: { type: 'invalid_request_error' } }, 429) });
  assert.equal((await call(spoken, { net: limited })).body.error, 'busy');
});

test('a venue name longer than the request allows back is cut', async () => {
  const net = world({
    responses: () => modelSays({ place: 'Haus' }),
    nominatim: () => json([{ name: 'Haus '.repeat(40), display_name: 'x', lat: '48.2', lon: '16.37', address: {} }]),
  });
  const { body } = await call({ from, text: 'Haus' }, { net });
  assert.equal(body.destination.name.length, 100);
});

// what the table would hold, without the table
const memory = (failing = false) => {
  const calls = [];
  const records = [];
  return {
    calls,
    records,
    list: async () => {
      if (failing) throw new Error('down');
      return records.filter((r) => r.visits > 0);
    },
    visit: async (place, at) => {
      calls.push(['visit', place.name]);
      records.push({ name: place.name, detail: place.detail, lat: place.lat, lon: place.lon, visits: 1, at });
    },
    forget: async (place) => calls.push(['forget', place.name]),
  };
};
const home = { name: 'Home', lat: 48.13, lon: 16.26 };
const hofburg = { name: 'Hofburg', detail: 'Burgring', lat: 48.2063, lon: 16.3626 };

test('the app can ask for the places alone, behind the passphrase', async () => {
  const store = memory();
  await store.visit(hofburg, 1);
  const listed = await call({ list: true, places: [home] }, { store });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { places: [{ ...hofburg, kind: 'recent' }] });
  assert.equal(listed.net.calls.length, 0);
  const stranger = await call({ list: true }, { store, passphrase: 'wrong' });
  assert.equal(stranger.status, 401);
});

test('a new question is remembered, a refresh is not', async () => {
  const store = memory();
  const asked = await call({ from, to: hofburg, remember: true, places: [home] }, { store });
  assert.deepEqual(store.calls, [['visit', 'Hofburg']]);
  assert.deepEqual(asked.body.places.map((p) => p.name), ['Hofburg']);
  const refreshed = await call({ from, to: hofburg, places: [home] }, { store });
  assert.equal(store.calls.length, 1);
  assert.deepEqual(refreshed.body.places.map((p) => p.name), ['Hofburg']);
});

test('Home is not remembered, and a candidate picked instead takes the first one back', async () => {
  const store = memory();
  await call({ from, to: home, remember: true, places: [home] }, { store });
  assert.deepEqual(store.calls, []);
  await call({ from, to: hofburg, remember: true, instead: { name: 'Hofburgkapelle', lat: 48.207, lon: 16.366 }, places: [home] }, { store });
  assert.deepEqual(store.calls, [['forget', 'Hofburgkapelle'], ['visit', 'Hofburg']]);
});

test('a broken place store does not break the answer', async () => {
  const { status, body } = await call({ from, to: hofburg, remember: true }, { store: memory(true) });
  assert.equal(status, 200);
  assert.equal(body.places, null);
  assert.ok(body.blocks.length);
});

test('a place store that hangs does not hold the answer up', async () => {
  const hanging = { list: () => new Promise(() => {}), visit: async () => {}, forget: async () => {} };
  const { status, body } = await call({ from, to: hofburg, remember: true }, { store: hanging, storeTimeoutMs: 20 });
  assert.equal(status, 200);
  assert.equal(body.places, null);
});

test('quota errors are told apart from rate limits', async () => {
  for (const code of ['project_spend_limit_exceeded', 'credit_balance_exhausted', 'organization_usage_limit_exceeded']) {
    const net = world({ responses: () => json({ error: { code } }, 429) });
    const { status, body } = await call({ from, text: 'кіно' }, { net });
    assert.deepEqual([status, body.error, body.heard], [402, 'budget', 'кіно'], code);
  }
  const busy = await call({ from, text: 'кіно' }, { net: world({ responses: () => json({ error: { code: 'rate_limit_exceeded' } }, 429) }) });
  assert.equal(busy.body.error, 'busy');
});

test('the stop finder is used when the map search finds nothing', async () => {
  const net = world({
    responses: () => modelSays({ place: 'Donauzentrum' }),
    nominatim: () => json([]),
    STOPFINDER: () => json({ locations: [{ name: 'Wien, Donauzentrum', disassembledName: 'Donauzentrum', coord: [48.241803, 16.434606], matchQuality: 1000 }, { name: 'Far away', coord: [47.0, 15.4], matchQuality: 1000 }] }),
  });
  const { body } = await call({ from, text: 'Donauzentrum' }, { net });
  assert.equal(body.destination.name, 'Donauzentrum');
  assert.deepEqual(body.others, []);
});

test('nothing found keeps what was heard', async () => {
  const net = world({ nominatim: () => json([]) });
  const { status, body } = await call({ from, audio: 'AAAA', mime: 'audio/mp4' }, { net });
  assert.equal(status, 404);
  assert.deepEqual(body, { error: 'no_place', heard: 'Ми їдемо в кіно Аполло' });
});

const poi = (name, lat, lon, road) => ({ name, display_name: name, lat: String(lat), lon: String(lon), address: road ? { road } : {} });

test('a venue next to a landmark is found when the whole phrase is not', async () => {
  const net = world({
    responses: () => modelSays({ place: "McDonald's am Karlsplatz" }),
    nominatim: (url) => {
      const q = new URL(url).searchParams.get('q');
      if (q === 'Karlsplatz') return json([poi('Karlsplatz', 48.2016, 16.3691)]);
      if (q === "McDonald's") return json([poi("McDonald's", 48.2052, 16.3717, 'Johannesgasse'), poi("McDonald's", 48.201, 16.3687, 'Rechte Wienzeile')]);
      return json([]);
    },
  });
  const { body } = await call({ from, text: "McDonald's am Karlsplatz" }, { net });
  assert.equal(body.destination.detail, 'Rechte Wienzeile');
  assert.equal(body.others.length, 1);
  const searches = net.calls.filter((c) => c.name === 'nominatim').map((c) => new URL(c.url).searchParams);
  const brand = searches.find((q) => q.get('q') === "McDonald's");
  const [west, north, east, south] = brand.get('viewbox').split(',').map(Number);
  assert.ok(west < 16.3691 && east > 16.3691 && south < 48.2016 && north > 48.2016 && east - west < 0.05);
});

test('a stop finder match that ignores half of the request is not taken', async () => {
  const net = world({
    responses: () => modelSays({ place: "McDonald's Karlsplatz" }),
    nominatim: () => json([]),
    STOPFINDER: () => json({ locations: [{ name: 'Klosterneuburg, Wiener Straße 64 (McDonald)', coord: [48.305, 16.325], matchQuality: 900 }] }),
  });
  const { body } = await call({ from, text: "McDonald's Karlsplatz" }, { net });
  assert.equal(body.error, 'no_place');
});

test('an address without a name of its own is called by its street, not by its number', async () => {
  const house = { name: '', display_name: '1, Stella-Klein-Löw-Weg, Viertel Zwei, Wien', lat: '48.2124', lon: '16.4174', address: { road: 'Stella-Klein-Löw-Weg', house_number: '1', suburb: 'Leopoldstadt' } };
  const { body } = await call({ from, text: 'Stella-Klein-Löw-Weg 1' }, { net: world({ nominatim: () => json([house]) }) });
  assert.equal(body.destination.name, 'Stella-Klein-Löw-Weg 1');
  assert.equal(body.destination.detail, 'Leopoldstadt');
});

// The map knows neither the event nor its name; the model finds the venue on the web, and the map its address.
const onMap = (known) => (url) => json(Object.entries(known).filter(([text]) => new URL(url).searchParams.get('q') === text).map(([, place]) => place));
const raimund = poi('Raimund Theater', 48.1926, 16.3432, 'Wallgasse');
const found = (fields) => json({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(fields) }] }] });
const isOnline = (init) => Boolean(JSON.parse(init.body).tools);
const musical = (answer, known = { 'Wallgasse 18, 1060 Wien': raimund }) =>
  world({ nominatim: onMap(known), responses: (url, init) => (isOnline(init) ? answer() : modelSays({ place: 'Phantom der Oper', time: '19:00' })) });
const asksOnline = (net) => net.calls.filter((c) => c.name === 'responses' && isOnline(c.init));

test('a place the map does not know is looked up on the web', async () => {
  const net = musical(() => found({ name: 'Raimund Theater', address: 'Wallgasse 18, 1060 Wien' }));
  const { status, body } = await call({ from, text: 'на мюзикл Фантом опери о сьомій' }, { net });
  assert.equal(status, 200);
  assert.deepEqual([body.destination.name, body.destination.detail, body.destination.lat], ['Raimund Theater', 'Wallgasse 18, 1060 Wien', 48.1926]);
  assert.deepEqual(body.when, { date: '2026-12-30', time: '19:00', mode: 'arrive' });
  const [{ init }] = asksOnline(net);
  const asked = JSON.parse(init.body);
  assert.equal(asked.tools[0].type, 'web_search');
  assert.equal(asked.store, false);
  assert.ok(init.body.includes('Фантом опери'));
  assert.ok(!init.body.includes('48.2'), 'no coordinates leave');
});

test('the web is not asked when the map knows the place', async () => {
  const net = world();
  await call({ from, text: 'Apollo Kino' }, { net });
  assert.equal(asksOnline(net).length, 0);
});

test('a web search that fails, or is not sure, leaves the place not found', async () => {
  const answers = [
    () => found({ name: null, address: null }),
    () => json({ output: [] }),
    () => json({ error: { code: 'project_spend_limit_exceeded' } }, 429),
    () => { throw new Error('timeout'); },
    () => found({ name: 'Raimund Theater', address: 'Nowhere 1' }),
  ];
  for (const answer of answers) {
    const { status, body } = await call({ from, text: 'на мюзикл' }, { net: musical(answer) });
    assert.deepEqual([status, body.error, body.heard], [404, 'no_place', 'на мюзикл']);
  }
});

test('without a model answer there is nothing to look up', async () => {
  const net = world({ nominatim: () => json([]), responses: () => json({ error: {} }, 500) });
  const { status } = await call({ from, text: 'на мюзикл' }, { net });
  assert.equal(status, 404);
  assert.equal(asksOnline(net).length, 0);
});

test('the web is not asked when too little time is left for it', async () => {
  const net = musical(() => found({ name: 'Raimund Theater', address: 'Wallgasse 18, 1060 Wien' }));
  let status;
  const log = await logged(async () => { ({ status } = await call({ from, text: 'на мюзикл' }, { net, onlineBeforeMs: -1 })); });
  assert.equal(status, 404);
  assert.equal(asksOnline(net).length, 0);
  assert.match(log, /web search skipped/);
  assert.ok(!log.includes('мюзикл'));
});
