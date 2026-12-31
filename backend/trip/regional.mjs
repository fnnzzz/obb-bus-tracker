// The Wiener Linien engine does not know the regional buses 253, 255 and 259 from Rodaun to the station Liesing.
// Their times come from the ÖBB board, the way on from Liesing from the engine, and `join` puts the two together.
import { isRiskyChange, markChanges } from './changes.mjs';
import { nextDay, viennaDateTime, viennaInstant } from './when.mjs';

const BOARD = 'https://fahrplan.oebb.at/bin/stboard.exe/dn';
const BOARD_TIMEOUT_MS = 4000;
const MINUTE = 60000;

export const LIESING = 'at:49:788'; // the station, as the engine calls it
const LIESING_OEBB = '001192301';
const STOPS = [
  { name: 'Rodaun', board: '001392389', lat: 48.133546, lon: 16.261708 },
  { name: 'Kaiser-Franz-Josef-Straße', board: '000923019', lat: 48.13586, lon: 16.267115 },
];

const MAX_WALK_MIN = 10;
const METRES_PER_MIN = 65;
const DETOUR = 1.2; // streets are longer than the straight line; both as the engine reckons at these stops

const REGIONAL = /^Bus (\d{3})$/;
// `ati` is the arrival at the last stop, so only a bus that ends in Liesing tells when it gets there
const isUsable = (run) => REGIONAL.test(run.pr) && run.ati && /Liesing/.test(run.lastStop) && !isCancelled(run);
const isCancelled = (run) => [run.status, run.rt?.status].includes('Ausfall');

const metres = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos((a.lat * Math.PI) / 180)) * 111195;

export const stopsNear = (from) =>
  STOPS.map((stop) => ({ ...stop, walkMinutes: Math.max(1, Math.ceil((metres(from, stop) * DETOUR) / METRES_PER_MIN)) })).filter(
    (stop) => stop.walkMinutes <= MAX_WALK_MIN,
  );

const isoDate = (date) => date.split('.').reverse().join('-');

function readRun(run) {
  const date = isoDate(run.da);
  const planned = viennaInstant(date, run.ti).getTime();
  const departAt = run.rt?.dlt ? viennaInstant(isoDate(run.rt.dld), run.rt.dlt).getTime() : planned;
  // the board gives the planned arrival without a date
  const arrival = viennaInstant(run.ati < run.ti ? nextDay(date) : date, run.ati).getTime();
  const delay = departAt - planned;
  return { line: run.pr.match(REGIONAL)[1], departAt, arriveAt: arrival + delay, delayMin: Math.round(delay / MINUTE) };
}

// Regional buses from the stop to Liesing, by timetable from `since` on.
export async function loadBuses(fetch, stop, since) {
  const { date, time } = viennaDateTime(since);
  const day = date.split('-').reverse().join('.');
  const query = new URLSearchParams({
    L: 'vs_scotty.vs_liveticker',
    evaId: stop.board,
    dirInput: LIESING_OEBB,
    boardType: 'dep',
    time,
    dateBegin: day,
    dateEnd: day,
    selectDate: 'period',
    productsFilter: '1111111111111111',
    additionalTime: '0',
    maxJourneys: '120', // the answer is as quick as with 40, which last under two hours in the morning
    outputMode: 'tickerDataOnly',
    start: 'yes',
  });
  const response = await fetch(`${BOARD}?${query}`, { signal: AbortSignal.timeout(BOARD_TIMEOUT_MS) });
  if (!response.ok) throw new Error('board');
  // the answer is a script: journeysObj = {...}
  const [, data] = (await response.text()).replace(/[\r\n]/g, '').split(/ = (.+)/);
  return (JSON.parse(data).journey ?? []).filter(isUsable).map(readRun);
}

const iso = (ms) => new Date(ms).toISOString();

function through({ stop, bus, leaveAt }, onward) {
  const walk = { kind: 'walk', line: null, from: '', to: stop.name, departAt: iso(leaveAt), arriveAt: iso(bus.departAt), minutes: stop.walkMinutes, delayMin: 0 };
  const ride = {
    kind: 'bus',
    line: bus.line,
    from: stop.name,
    to: 'Liesing',
    departAt: iso(bus.departAt),
    arriveAt: iso(bus.arriveAt),
    minutes: Math.round((bus.arriveAt - bus.departAt) / MINUTE),
    delayMin: bus.delayMin,
  };
  return {
    departAt: walk.departAt,
    arriveAt: onward.arriveAt,
    minutes: Math.round((Date.parse(onward.arriveAt) - leaveAt) / MINUTE),
    changes: onward.changes + 1,
    walkMinutes: stop.walkMinutes + onward.walkMinutes,
    cancelled: onward.cancelled,
    legs: markChanges([walk, ride, ...onward.legs]),
  };
}

// For each way on from Liesing the bus that lets one leave latest, but not before `earliest`. When the change is a
// risky one, the last safe bus is offered as well.
// `boards` holds { stop, buses } for each stop; a run is on the boards of both stops.
export function join(onwards, boards, earliest) {
  const options = boards
    .flatMap(({ stop, buses }) => buses.map((bus) => ({ stop, bus, leaveAt: bus.departAt - stop.walkMinutes * MINUTE })))
    .filter((option) => option.leaveAt >= earliest)
    .sort((a, b) => b.leaveAt - a.leaveAt || a.bus.arriveAt - b.bus.arriveAt);
  return onwards
    .filter((onward) => onward.legs.some((leg) => leg.kind !== 'walk'))
    .flatMap((onward) => {
      const change = ({ bus }) => (Date.parse(onward.departAt) - bus.arriveAt) / MINUTE;
      const latest = options.find((option) => change(option) >= 0);
      const safe = options.find((option) => change(option) >= 0 && !isRiskyChange(change(option)));
      return [...new Set([latest, safe])].filter(Boolean).map((option) => through(option, onward));
    });
}
