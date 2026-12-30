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
