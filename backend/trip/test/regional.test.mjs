import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, loadBuses, stopsNear } from '../regional.mjs';

const rodaun = { lat: 48.1328, lon: 16.2627 };
const vienna = (time, date = '2026-12-31') => Date.parse(`${date}T${time}:00+01:00`);
const run = (id, line, ti, ati, extra = {}) => ({ id, pr: `Bus ${line}`, ti, ati, da: '31.12.2026', rt: false, lastStop: 'Wien Liesing Bahnhof (Liesinger Platz)', ...extra });
const late = (minutes, dlt, dld = '31.12.2026') => ({ rt: { status: null, dlm: String(minutes), dlt, dld } });
const board = (...journey) => async () => ({ ok: true, text: async () => `\njourneysObj = ${JSON.stringify({ stationName: 'Wien Rodaun', journey })}\n` });

const [stop] = stopsNear(rodaun);
const load = (...journey) => loadBuses(board(...journey), stop, new Date(vienna('09:25')));

test('both stops are near home, none is near the city centre', () => {
  const near = stopsNear(rodaun);
  assert.deepEqual(near.map((s) => s.name), ['Rodaun', 'Kaiser-Franz-Josef-Straße']);
  assert.ok(near[0].walkMinutes <= 3, `${near[0].walkMinutes} min to Rodaun`);
  assert.ok(near[1].walkMinutes >= 8 && near[1].walkMinutes <= 10, `${near[1].walkMinutes} min to Kaiser-Franz-Josef-Straße`);
  assert.deepEqual(stopsNear({ lat: 48.2085, lon: 16.3721 }), []);
});

test('asks the board of the stop for buses to Liesing, in Vienna time', async () => {
  let asked;
  await loadBuses(async (url) => { asked = new URL(url); return board()(); }, stop, new Date('2026-12-31T08:25:00Z'));
  const q = asked.searchParams;
  assert.equal(asked.host, 'fahrplan.oebb.at');
  assert.deepEqual([q.get('evaId'), q.get('dirInput'), q.get('time'), q.get('dateBegin')], ['001392389', '001192301', '09:25', '31.12.2026']);
  // in the morning 40 are used up in under two hours, and an arrival is asked for two and a half hours ahead
  assert.ok(Number(q.get('maxJourneys')) >= 100);
});

test('keeps the regional buses only: the routing engine knows the others itself', async () => {
  const buses = await load(run('1', '60A', '09:43', '09:50'), run('2', '259', '09:57', '10:06'), run('3', 'N61', '10:00', '10:05'));
  assert.deepEqual(buses.map((bus) => bus.line), ['259']);
});

test('a bus that goes on beyond Liesing does not tell when it gets there', async () => {
  assert.deepEqual(await load(run('1', '259', '09:57', '10:20', { lastStop: 'Wien Alterlaa' })), []);
});

test('a delay moves both the departure and the arrival', async () => {
  const [bus] = await load(run('1', '259', '09:57', '10:06', late(1, '09:58')));
  assert.deepEqual([bus.departAt, bus.arriveAt, bus.delayMin], [vienna('09:58'), vienna('10:07'), 1]);
});

test('cancelled runs are left out, however the board says it', async () => {
  const buses = await load(
    run('1', '259', '09:57', '10:06', { status: 'Ausfall' }),
    run('2', '255', '10:02', '10:08', { rt: { status: 'Ausfall' } }),
    run('3', '253', '10:33', '10:41'),
  );
  assert.deepEqual(buses.map((bus) => bus.line), ['253']);
});

test('a run over midnight arrives on the next day', async () => {
  const [bus] = await load(run('1', '259', '23:55', '00:04'));
  assert.equal(bus.arriveAt, vienna('00:04', '2027-01-01'));
  const [delayed] = await load(run('1', '259', '23:55', '00:04', late(8, '00:03', '01.01.2027')));
  assert.deepEqual([delayed.departAt, delayed.arriveAt], [vienna('00:03', '2027-01-01'), vienna('00:12', '2027-01-01')]);
});

test('no departures at all is an empty list, an unreadable answer an error', async () => {
  assert.deepEqual(await loadBuses(async () => ({ ok: true, text: async () => 'journeysObj = {"maxJ":40}' }), stop, new Date()), []);
  await assert.rejects(loadBuses(async () => ({ ok: true, text: async () => '<html>Wartung</html>' }), stop, new Date()));
  await assert.rejects(loadBuses(async () => ({ ok: false, text: async () => '' }), stop, new Date()));
});

// what `normalise` makes of a journey from the station
const iso = (time) => new Date(vienna(time)).toISOString();
const onward = (depart, arrive, extra = {}) => ({
  departAt: iso(depart), arriveAt: iso(arrive), minutes: 0, changes: 1, walkMinutes: 6, cancelled: false,
  legs: [{ kind: 'sbahn', line: 'S3', from: 'Liesing', to: 'Stadlau', departAt: iso(depart), arriveAt: iso(arrive), minutes: 30, delayMin: 0 }],
  ...extra,
});
const bus = (line, depart, arrive, delayMin = 0) => ({ line, departAt: vienna(depart), arriveAt: vienna(arrive), delayMin });
const at = (name, walkMinutes, ...buses) => ({ stop: { name, walkMinutes }, buses });
const anytime = vienna('00:00');

test('the reported trip: bus 259, one minute late, for the S3 at 10:11', () => {
  const [trip] = join([onward('10:11', '10:57')], [at('Rodaun', 3, bus('259', '09:58', '10:07', 1))], vienna('09:54'));
  assert.deepEqual(trip.legs.map((leg) => [leg.kind, leg.line, leg.from, leg.to]), [
    ['walk', null, '', 'Rodaun'],
    ['bus', '259', 'Rodaun', 'Liesing'],
    ['sbahn', 'S3', 'Liesing', 'Stadlau'],
  ]);
  assert.deepEqual([trip.departAt, trip.arriveAt], [iso('09:55'), iso('10:57')]);
  assert.deepEqual([trip.minutes, trip.changes, trip.walkMinutes, trip.cancelled], [62, 2, 9, false]);
  assert.deepEqual([trip.legs[1].minutes, trip.legs[1].delayMin], [9, 1]);
});

const buses = (trips) => trips.map((trip) => trip.legs[1].line);

test('a train that leaves before the bus arrives is not a connection', () => {
  const change = (arrive) => join([onward('10:11', '10:57')], [at('Rodaun', 3, bus('255', '10:02', arrive))], anytime).length;
  assert.equal(change('10:12'), 0);
  assert.equal(change('10:11'), 1);
});

test('next to a risky change the last safe bus is offered too', () => {
  const boards = [at('Rodaun', 3, bus('259', '09:57', '10:06'), bus('253', '10:01', '10:09'), bus('255', '10:04', '10:10'))];
  assert.deepEqual(buses(join([onward('10:11', '10:57')], boards, anytime)), ['255', '253']);
});

test('of two buses to leave home for at the same time, the one with more time to change is taken', () => {
  const boards = [at('Rodaun', 3, bus('253', '10:02', '10:11'), bus('255', '10:02', '10:08'))];
  assert.deepEqual(buses(join([onward('10:11', '10:57')], boards, anytime)), ['255']);
});

test('a risky change is not looked for when a later bus is safe', () => {
  const boards = [at('Rodaun', 3, bus('255', '10:00', '10:10'), bus('259', '10:01', '10:08'))];
  assert.deepEqual(buses(join([onward('10:11', '10:57')], boards, anytime)), ['259']);
});

test('takes the bus that lets one leave home latest, and shows a run on both boards once', () => {
  const trips = join(
    [onward('10:41', '11:27')],
    [
      at('Rodaun', 3, bus('259', '09:57', '10:06'), bus('259', '10:27', '10:36')),
      at('Kaiser-Franz-Josef-Straße', 9, bus('259', '09:59', '10:06'), bus('259', '10:29', '10:36')),
    ],
    anytime,
  );
  assert.equal(trips.length, 1);
  assert.deepEqual([trips[0].legs[1].from, trips[0].departAt], ['Rodaun', iso('10:24')]);
});

test('a bus that has to be left for too early is not offered', () => {
  const boards = [at('Rodaun', 3, bus('259', '09:57', '10:06'))];
  assert.equal(join([onward('10:11', '10:57')], boards, vienna('09:55')).length, 0);
  assert.equal(join([onward('10:11', '10:57')], boards, vienna('09:54')).length, 1);
});

test('a cancelled train stays cancelled, and a mere walk from Liesing is not a journey to join', () => {
  const boards = [at('Rodaun', 3, bus('259', '09:57', '10:06'))];
  assert.equal(join([onward('10:11', '10:57', { cancelled: true })], boards, anytime)[0].cancelled, true);
  assert.deepEqual(join([onward('10:11', '10:20', { legs: [{ kind: 'walk', line: null }] })], boards, anytime), []);
});
