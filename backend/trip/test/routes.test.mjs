import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalise, planBlocks, tripUrl } from '../routes.mjs';
import { viennaDateTime } from '../when.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/trip.json', import.meta.url)));
const from = { lat: 48.20849, lon: 16.37208 };
const to = { lat: 48.24208, lon: 16.43321 };
// 15:00 in Vienna
const now = new Date('2026-12-30T14:00:00Z');
const at = (minutes) => new Date(now.getTime() + minutes * 60000).toISOString();

// One tram ride leaving and arriving at the given minutes from now.
const ride = (depart, arrive, { line = '60', cancelled = false } = {}) => ({
  interchanges: 0,
  legs: [
    {
      origin: { name: 'Wien A', departureTimePlanned: at(depart) },
      destination: { name: 'Wien B', arrivalTimePlanned: at(arrive) },
      duration: (arrive - depart) * 60,
      transportation: { number: line, product: { class: 4, name: 'Straßenbahn' } },
      ...(cancelled ? { realtimeStatus: ['TRIP_CANCELLED'] } : {}),
    },
  ],
});

// Answers each routing request by looking at the asked time and direction.
const engine = (answer) => {
  const asked = [];
  const fetch = async (url) => {
    const q = new URL(url).searchParams;
    const request = { time: q.get('itdTime'), date: q.get('itdDate'), mode: q.get('itdTripDateTimeDepArr') };
    asked.push(request);
    const journeys = answer(request);
    if (journeys instanceof Error) throw journeys;
    return { ok: true, json: async () => ({ journeys }) };
  };
  return { fetch, asked };
};

test('builds a coordinate to coordinate request in Vienna time', () => {
  const q = new URL(tripUrl(from, to, now, 'arrive')).searchParams;
  assert.equal(q.get('name_origin'), '16.37208:48.20849:WGS84[dd.ddddd]');
  assert.equal(q.get('name_destination'), '16.43321:48.24208:WGS84[dd.ddddd]');
  assert.equal(q.get('itdDate'), '20261230');
  assert.equal(q.get('itdTime'), '1500');
  assert.equal(q.get('itdTripDateTimeDepArr'), 'arr');
  assert.equal(q.get('outputFormat'), 'rapidJSON');
});

test('turns a real response into walking and line legs', () => {
  const trip = normalise(fixture.journeys[0]);
  assert.deepEqual(trip.legs.map((leg) => [leg.kind, leg.line]), [['walk', null], ['ubahn', 'U1'], ['walk', null]]);
  assert.equal(trip.departAt, '2026-12-30T14:05:00Z');
  assert.equal(trip.arriveAt, '2026-12-30T14:27:00Z');
  assert.equal(trip.minutes, 22);
  assert.equal(trip.changes, 0);
  assert.equal(trip.walkMinutes, 12);
  assert.equal(trip.cancelled, false);
  assert.equal(trip.legs[1].from, 'Stephansplatz');
});

test('without a time asks for now, in 30 minutes and in an hour, keeping two per block', async () => {
  const { fetch, asked } = engine(({ time }) => {
    const offset = { 1500: 0, 1530: 30, 1600: 60 }[time];
    return [ride(offset - 5, offset + 10), ride(offset + 2, offset + 30), ride(offset + 4, offset + 25), ride(offset + 9, offset + 45)];
  });
  const blocks = await planBlocks({ fetch, from, to, when: null, now });
  assert.deepEqual(asked.map((r) => [r.time, r.mode]).sort(), [['1500', 'dep'], ['1530', 'dep'], ['1600', 'dep']]);
  assert.deepEqual(blocks.map((b) => b.label), ['Now', 'In 30 min', 'In 1 h']);
  // the two earliest arrivals, shown in departure order; the one that already left is dropped
  assert.deepEqual(blocks[0].journeys.map((j) => j.departAt), [at(2), at(4)]);
});

const bestOf = async (...rides) => {
  const { fetch } = engine(() => rides);
  const [first] = await planBlocks({ fetch, from, to, when: null, now });
  return { shown: first.journeys.map((j) => j.departAt), best: first.journeys.filter((j) => j.best).map((j) => j.departAt) };
};

test('of two that arrive together, the one with less time on the way is best', async () => {
  const { best } = await bestOf(ride(2, 30), ride(9, 30));
  assert.deepEqual(best, [at(9)]);
});

test('arriving up to 3 minutes later is worth a shorter trip', async () => {
  // 28 minutes arriving first, 18 minutes arriving 2 later, 40 minutes arriving last
  const { shown, best } = await bestOf(ride(2, 30), ride(14, 32), ride(3, 43));
  assert.deepEqual(best, [at(14)]);
  assert.deepEqual(shown, [at(2), at(14)]);
});

test('but not arriving more than 3 minutes later', async () => {
  const { best } = await bestOf(ride(2, 30), ride(20, 34));
  assert.deepEqual(best, [at(2)]);
});

test('a cancelled journey does not set the arrival the others are measured against', async () => {
  const { best } = await bestOf(ride(1, 10, { cancelled: true }), ride(2, 30), ride(14, 32));
  assert.deepEqual(best, [at(14)]);
});

test('a cancelled journey does not take one of the two places', async () => {
  const { fetch } = engine(() => [ride(1, 10, { cancelled: true }), ride(2, 20), ride(3, 21)]);
  const [first] = await planBlocks({ fetch, from, to, when: null, now });
  assert.deepEqual(first.journeys.map((j) => j.cancelled), [false, false]);
});

test('one failing query only empties its own block', async () => {
  const { fetch } = engine(({ time }) => (time === '1530' ? new Error('boom') : [ride(90, 100)]));
  const blocks = await planBlocks({ fetch, from, to, when: null, now });
  assert.deepEqual(blocks.map((b) => b.failed), [false, true, false]);
});

test('all queries failing is an error', async () => {
  const { fetch } = engine(() => new Error('boom'));
  await assert.rejects(planBlocks({ fetch, from, to, when: null, now }), /routing/);
});

const tonight = { date: '2026-12-30', time: '19:00', mode: 'arrive' }; // 240 minutes from now

test('arrive by: latest departures that still make it', async () => {
  const { fetch, asked } = engine(({ time, mode }) => {
    if (mode === 'dep') return [ride(1, 30)];
    if (time === '1900') return [ride(200, 238), ride(210, 248)];
    return [ride(170, 208), ride(180, 215)];
  });
  const [block] = await planBlocks({ fetch, from, to, when: tonight, now });
  assert.deepEqual(asked.map((r) => [r.time, r.mode]).sort(), [['1500', 'dep'], ['1830', 'arr'], ['1900', 'arr']]);
  assert.equal(block.label, 'Arrive by 19:00, today');
  assert.deepEqual(block.journeys.map((j) => j.departAt), [at(180), at(200)]);
});

test('arrive by: says it cannot be made only when leaving now proves it', async () => {
  const soon = { date: '2026-12-30', time: '15:20', mode: 'arrive' };
  const { fetch } = engine(({ mode }) => (mode === 'dep' ? [ride(2, 40)] : [ride(-30, 18)]));
  const [block] = await planBlocks({ fetch, from, to, when: soon, now });
  assert.equal(block.label, 'Cannot make 15:20, leaving now you arrive 15:40');
  assert.equal(block.journeys.length, 1);
});

test('arrive by: an empty result is not called "cannot make"', async () => {
  const { fetch } = engine(({ mode }) => (mode === 'dep' ? new Error('boom') : [ride(210, 248)]));
  const [block] = await planBlocks({ fetch, from, to, when: tonight, now });
  assert.equal(block.label, 'No journey found arriving by 19:00');
  assert.deepEqual(block.journeys, []);
});

test('arrive by on another day does not ask about leaving now', async () => {
  const { fetch, asked } = engine(() => []);
  const [block] = await planBlocks({ fetch, from, to, when: { ...tonight, date: '2026-12-31' }, now });
  assert.equal(asked.length, 2);
  assert.equal(block.label, 'No journey found arriving by 19:00, tomorrow');
});

test('leave at: one block at that time', async () => {
  const { fetch, asked } = engine(() => [ride(100, 130), ride(246, 280)]);
  const [block, ...rest] = await planBlocks({ fetch, from, to, when: { date: '2026-12-30', time: '19:00', mode: 'depart' }, now });
  assert.equal(rest.length, 0);
  assert.equal(asked[0].time, viennaDateTime(new Date(at(240))).time.replace(':', ''));
  assert.equal(block.label, 'Leave at 19:00, today');
  assert.deepEqual(block.journeys.map((j) => j.departAt), [at(246)]);
});

// Home is next to Rodaun, where regional buses go to the station Liesing; only the ÖBB board knows them.
const home = { lat: 48.1328, lon: 16.2627 };
const LIESING = 'at:49:788';
const clock = (minutes) => viennaDateTime(new Date(at(minutes))).time;
const regionalBus = (line, depart, arrive) => ({ id: `${line}-${depart}`, pr: `Bus ${line}`, ti: clock(depart), ati: clock(arrive), da: '30.12.2026', rt: false, lastStop: 'Wien Liesing Bahnhof (Liesinger Platz)' });

// `direct` answers for home, `fromLiesing` for the station, `buses` are on the board of Rodaun
const network = ({ direct, fromLiesing = () => [], buses = [] }) => {
  const asked = [];
  const fetch = async (url) => {
    const { host, searchParams: q } = new URL(url);
    if (host === 'fahrplan.oebb.at') {
      asked.push({ board: q.get('evaId'), time: q.get('time') });
      if (buses instanceof Error) throw buses;
      return { ok: true, text: async () => `journeysObj = ${JSON.stringify({ journey: q.get('evaId') === '001392389' ? buses : [] })}` };
    }
    const request = { origin: q.get('name_origin'), time: q.get('itdTime'), mode: q.get('itdTripDateTimeDepArr') };
    asked.push(request);
    const journeys = (request.origin === LIESING ? fromLiesing : direct)(request);
    if (journeys instanceof Error) throw journeys;
    return { ok: true, json: async () => ({ journeys }) };
  };
  return { fetch, asked };
};
const lines = (journey) => journey.legs.map((leg) => leg.line).filter(Boolean);

test('from home, a regional bus and a train win when they arrive first', async () => {
  const { fetch, asked } = network({
    direct: () => [ride(4, 77)],
    fromLiesing: () => [ride(16, 62, { line: 'S3' })],
    buses: [regionalBus('259', 4, 12)],
  });
  const [first] = await planBlocks({ fetch, from: home, to, when: null, now });
  assert.deepEqual(first.journeys.filter((j) => j.best).map(lines), [['259', 'S3']]);
  assert.equal(first.journeys.length, 2);
  // one look at each board for all three blocks, from half an hour back for late buses
  assert.deepEqual(asked.filter((r) => r.board).map((r) => r.time), ['14:30', '14:30']);
  assert.deepEqual(asked.filter((r) => r.origin === LIESING).map((r) => r.time).sort(), ['1510', '1540', '1610']);
});

test('away from Rodaun nothing more is asked', async () => {
  const { fetch, asked } = network({ direct: () => [ride(4, 30)] });
  await planBlocks({ fetch, from, to, when: null, now });
  assert.equal(asked.length, 3);
});

test('without the board or the way on from Liesing the answer is the usual one', async () => {
  const direct = () => [ride(65, 90)];
  const usual = await planBlocks({ fetch: network({ direct }).fetch, from: home, to, when: null, now });
  assert.deepEqual(usual[0].journeys.map(lines), [['60']]);
  for (const broken of [{ buses: new Error('down') }, { buses: [regionalBus('259', 4, 12)], fromLiesing: () => new Error('down') }]) {
    assert.deepEqual(await planBlocks({ fetch: network({ direct, ...broken }).fetch, from: home, to, when: null, now }), usual);
  }
});

test('a block is saved by a regional bus when only the direct query fails', async () => {
  const { fetch } = network({ direct: () => new Error('down'), fromLiesing: () => [ride(16, 62, { line: 'S3' })], buses: [regionalBus('259', 4, 12)] });
  const [first] = await planBlocks({ fetch, from: home, to, when: null, now });
  assert.deepEqual([first.failed, first.journeys.map(lines)], [false, [['259', 'S3']]]);
});

test('leave at: regional buses of that time count', async () => {
  const { fetch, asked } = network({
    direct: () => [ride(246, 320)],
    fromLiesing: () => [ride(256, 300, { line: 'S3' })],
    buses: [regionalBus('259', 244, 252)],
  });
  const [block] = await planBlocks({ fetch, from: home, to, when: { ...tonight, mode: 'depart' }, now });
  assert.deepEqual(block.journeys.filter((j) => j.best).map(lines), [['259', 'S3']]);
  assert.deepEqual(asked.filter((r) => r.board).map((r) => r.time), ['18:30', '18:30']);
});

test('arrive by: a later start by regional bus is offered', async () => {
  const { fetch, asked } = network({
    direct: ({ mode }) => (mode === 'dep' ? [ride(1, 70)] : [ride(160, 235)]),
    fromLiesing: ({ mode }) => (mode === 'dep' ? [] : [ride(191, 237, { line: 'S3' })]),
    buses: [regionalBus('259', 177, 186)],
  });
  const [block] = await planBlocks({ fetch, from: home, to, when: tonight, now });
  assert.deepEqual(block.journeys.filter((j) => j.best).map(lines), [['259', 'S3']]);
  // 150 minutes before 19:00, and half an hour back from now for the question about leaving now
  assert.deepEqual([...new Set(asked.filter((r) => r.board).map((r) => r.time))].sort(), ['14:30', '16:30']);
});

test('arrive by: a regional bus that makes it is not called "cannot make"', async () => {
  const soon = { date: '2026-12-30', time: '16:05', mode: 'arrive' };
  const { fetch } = network({
    direct: ({ mode }) => (mode === 'dep' ? [ride(4, 77)] : []),
    fromLiesing: ({ mode }) => (mode === 'dep' ? [ride(16, 62, { line: 'S3' })] : []),
    buses: [regionalBus('259', 4, 12)],
  });
  const [block] = await planBlocks({ fetch, from: home, to, when: soon, now });
  assert.equal(block.label, 'Arrive by 16:05, today');
  assert.deepEqual(block.journeys.map(lines), [['259', 'S3']]);
});

// two rides with the given minutes in between
const changing = (depart, change, arrive) => {
  const [first, second] = [ride(depart, depart + 10, { line: '60' }), ride(depart + 10 + change, arrive, { line: 'U4' })];
  return { interchanges: 1, legs: [...first.legs, ...second.legs] };
};
const marked = (journey) => journey.legs.map((leg) => [leg.changeMin, leg.risky]);

test('every ride after the first says how long there is to change, and up to one minute is a risk', () => {
  assert.deepEqual(marked(normalise(changing(2, 1, 40))), [[undefined, undefined], [1, true]]);
  assert.deepEqual(marked(normalise(changing(2, 2, 40))), [[undefined, undefined], [2, false]]);
  // the connection is already lost: nothing better than no time at all
  assert.deepEqual(marked(normalise(changing(2, -3, 40))), [[undefined, undefined], [0, true]]);
});

test('a walk between two rides is not time to change', () => {
  const journey = changing(2, 6, 40);
  const walk = { origin: { name: 'Wien B', departureTimePlanned: at(12) }, destination: { name: 'Wien C', arrivalTimePlanned: at(17) }, duration: 300, transportation: { product: { class: 99, name: 'footpath' } } };
  journey.legs.splice(1, 0, walk);
  assert.deepEqual(marked(normalise(journey))[2], [1, true]);
});

const chosen = async (...journeys) => {
  const { fetch } = engine(() => journeys);
  const [{ journeys: shown }] = await planBlocks({ fetch, from, to, when: null, now });
  return shown.map((j) => [j.departAt, Boolean(j.best), j.legs.some((leg) => leg.risky)]);
};

test('a risky journey is never the best one, but is shown next to it when it would arrive earlier', async () => {
  assert.deepEqual(await chosen(changing(3, 1, 40), ride(2, 50), ride(4, 55)), [[at(2), true, false], [at(3), false, true]]);
});

test('a risky journey that gains nothing gives its place to a safe one', async () => {
  assert.deepEqual(await chosen(changing(1, 1, 52), ride(2, 50), ride(4, 55)), [[at(2), true, false], [at(4), false, false]]);
});

test('a risky journey with the very same times is not shown next to the safe one', async () => {
  const same = { ...changing(2, 1, 50), interchanges: 0 };
  assert.deepEqual(await chosen(same, ride(2, 50), ride(4, 55)), [[at(2), true, false], [at(4), false, false]]);
});

test('when every journey is risky, the best of them is still marked', async () => {
  assert.deepEqual(await chosen(changing(3, 1, 40), changing(5, 0, 60)), [[at(3), true, true], [at(5), false, true]]);
});

test('the change from a regional bus to the train is marked like any other', async () => {
  const { fetch } = network({ direct: () => [ride(4, 77)], fromLiesing: () => [ride(13, 62, { line: 'S3' })], buses: [regionalBus('255', 4, 12)] });
  const [first] = await planBlocks({ fetch, from: home, to, when: null, now });
  const over = first.journeys.find((j) => lines(j)[0] === '255');
  assert.deepEqual(marked(over), [[undefined, undefined], [undefined, undefined], [1, true]]);
  assert.equal(Boolean(over.best), false);
});

test('a risky journey does not set the arrival the safe ones are measured against', async () => {
  assert.deepEqual((await chosen(ride(2, 50), ride(24, 52))).filter(([, best]) => best), [[at(24), true, false]]);
  assert.deepEqual((await chosen(ride(2, 50), ride(24, 52), changing(3, 1, 40))).filter(([, best]) => best), [[at(24), true, false]]);
});

test('arrive by: buses alone do not prove that it cannot be made', async () => {
  const { fetch } = network({
    direct: ({ mode }) => (mode === 'dep' ? new Error('down') : []),
    fromLiesing: ({ mode }) => (mode === 'dep' ? [ride(16, 62, { line: 'S3' })] : []),
    buses: [regionalBus('259', 4, 12)],
  });
  const [block] = await planBlocks({ fetch, from: home, to, when: { date: '2026-12-30', time: '15:50', mode: 'arrive' }, now });
  assert.equal(block.label, 'No journey found arriving by 15:50');
});

test('a ride without an arrival time says nothing about the change after it', () => {
  const journey = changing(2, 5, 40);
  delete journey.legs[0].destination.arrivalTimePlanned;
  assert.deepEqual(marked(normalise(journey))[1], [undefined, undefined]);
});
