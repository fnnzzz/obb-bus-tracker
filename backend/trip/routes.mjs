// Journeys come from the Wiener Linien routing engine; nothing here is computed by a model.
import { nextDay, viennaDateTime, viennaInstant } from './when.mjs';

const BASE = 'https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2';
const WGS84 = 'WGS84[dd.ddddd]';
const KINDS = { 0: 'train', 1: 'sbahn', 2: 'ubahn', 3: 'tram', 4: 'tram', 5: 'bus', 6: 'bus', 7: 'bus' };
const MINUTE = 60000;

export class RoutingError extends Error {
  constructor() {
    super('routing');
  }
}

export function tripUrl(from, to, instant, mode) {
  const { date, time } = viennaDateTime(instant);
  const point = ({ lat, lon }) => `${lon}:${lat}:${WGS84}`;
  const query = new URLSearchParams({
    outputFormat: 'rapidJSON',
    coordOutputFormat: WGS84,
    useRealtime: '1',
    type_origin: 'coord',
    name_origin: point(from),
    type_destination: 'coord',
    name_destination: point(to),
    itdDate: date.replaceAll('-', ''),
    itdTime: time.replace(':', ''),
    itdTripDateTimeDepArr: mode === 'arrive' ? 'arr' : 'dep',
  });
  return `${BASE}?${query}`;
}

const cleanName = (name = '') => name.split(',').pop().replace(/^\s*Wien\s+/, '').trim();
const timeOf = (point, side) => point?.[`${side}TimeEstimated`] ?? point?.[`${side}TimePlanned`];
const isWalk = (ride) => !ride?.product || ride.product.name === 'footpath' || [99, 100].includes(ride.product.class);
const isCancelled = (leg) => leg.isCancelled === true || [leg.realtimeStatus ?? []].flat().some((status) => /CANCEL/i.test(status));

export function normalise(journey) {
  const legs = (journey.legs ?? []).map((leg) => {
    const walk = isWalk(leg.transportation);
    const departAt = timeOf(leg.origin, 'departure');
    const planned = leg.origin?.departureTimePlanned;
    return {
      kind: walk ? 'walk' : KINDS[leg.transportation.product.class] ?? 'other',
      line: walk ? null : leg.transportation.number ?? null,
      from: cleanName(leg.origin?.name),
      to: cleanName(leg.destination?.name),
      departAt,
      arriveAt: timeOf(leg.destination, 'arrival'),
      minutes: Math.round((leg.duration ?? 0) / 60),
      delayMin: walk || !planned ? 0 : Math.round((Date.parse(departAt) - Date.parse(planned)) / MINUTE),
    };
  });
  const departAt = legs[0]?.departAt;
  const arriveAt = legs[legs.length - 1]?.arriveAt;
  if (!departAt || !arriveAt) return null;
  const rides = legs.filter((leg) => leg.kind !== 'walk').length;
  return {
    departAt,
    arriveAt,
    minutes: Math.round((Date.parse(arriveAt) - Date.parse(departAt)) / MINUTE),
    changes: journey.interchanges ?? Math.max(0, rides - 1),
    walkMinutes: legs.filter((leg) => leg.kind === 'walk').reduce((sum, leg) => sum + leg.minutes, 0),
    cancelled: journey.legs.some(isCancelled),
    legs,
  };
}

const leaves = (journey) => Date.parse(journey.departAt);
const arrives = (journey) => Date.parse(journey.arriveAt);
const soonestArrival = (a, b) => arrives(a) - arrives(b) || leaves(b) - leaves(a) || a.changes - b.changes;
const latestDeparture = (a, b) => leaves(b) - leaves(a) || arrives(a) - arrives(b) || a.changes - b.changes;
const identity = (journey) => [journey.departAt, journey.arriveAt, ...journey.legs.map((leg) => leg.line)].join('|');

const SAME_ARRIVAL_MS = 3 * MINUTE;
const lasts = (journey) => arrives(journey) - leaves(journey);

// The earliest arrival wins, unless another gets there at most 3 minutes later with less time on the way (less waiting).
function quickest(journeys) {
  const limit = Math.min(...journeys.map(arrives)) + SAME_ARRIVAL_MS;
  const close = (journey) => arrives(journey) <= limit;
  return [
    ...journeys.filter(close).sort((a, b) => lasts(a) - lasts(b) || arrives(a) - arrives(b) || a.changes - b.changes),
    ...journeys.filter((journey) => !close(journey)).sort(soonestArrival),
  ];
}
const latest = (journeys) => [...journeys].sort(latestDeparture);

// Two running journeys, the best one marked, shown in departure order. A cancelled one only when nothing else is left.
function pick(journeys, rank) {
  const unique = [...new Map(journeys.map((journey) => [identity(journey), journey])).values()];
  const running = unique.filter((journey) => !journey.cancelled);
  const [best, second] = rank(running.length ? running : unique);
  if (!best) return [];
  const chosen = [{ ...best, best: true }, ...(running.length && second ? [second] : [])];
  return chosen.sort((a, b) => leaves(a) - leaves(b));
}

function dayLabel(date, now) {
  const today = viennaDateTime(now).date;
  if (date === today) return 'today';
  if (date === nextDay(today)) return 'tomorrow';
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T12:00:00Z`));
}

export async function planBlocks({ fetch, from, to, when, now }) {
  // null marks a failed query, so that "nothing found" and "could not ask" stay different
  const ask = async (instant, mode) => {
    try {
      const response = await fetch(tripUrl(from, to, new Date(instant), mode), { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return null;
      const data = await response.json();
      return (data.journeys ?? []).map(normalise).filter(Boolean);
    } catch {
      return null;
    }
  };
  const notBefore = (instant) => (journey) => leaves(journey) >= instant - MINUTE;
  const block = (label, journeys, failed = false) => ({ label, journeys, failed });

  if (!when) {
    const blocks = await Promise.all(
      [[0, 'Now'], [30, 'In 30 min'], [60, 'In 1 h']].map(async ([offset, label]) => {
        const instant = now.getTime() + offset * MINUTE;
        const found = await ask(instant, 'depart');
        return block(label, found ? pick(found.filter(notBefore(instant)), quickest) : [], !found);
      }),
    );
    if (blocks.every((each) => each.failed)) throw new RoutingError();
    return blocks;
  }

  const target = viennaInstant(when.date, when.time).getTime();
  const day = dayLabel(when.date, now);

  if (when.mode === 'depart') {
    const found = await ask(target, 'depart');
    if (!found) throw new RoutingError();
    return [block(`Leave at ${when.time}, ${day}`, pick(found.filter(notBefore(target)), quickest))];
  }

  const today = day === 'today';
  const [onTime, earlier, leavingNow] = await Promise.all([
    ask(target, 'arrive'),
    ask(target - 30 * MINUTE, 'arrive'),
    today ? ask(now.getTime(), 'depart') : null,
  ]);
  if (!onTime && !earlier && !leavingNow) throw new RoutingError();

  // the engine also returns journeys that arrive after the asked time
  const inTime = [onTime, earlier, leavingNow]
    .flatMap((found) => found ?? [])
    .filter((journey) => arrives(journey) <= target && notBefore(now.getTime())(journey));
  if (inTime.length) return [block(`Arrive by ${when.time}, ${day}`, pick(inTime, latest))];

  const running = (leavingNow ?? []).filter((journey) => !journey.cancelled && notBefore(now.getTime())(journey));
  const soonest = Math.min(...running.map(arrives));
  if (running.length && soonest > target) {
    const label = `Cannot make ${when.time}, leaving now you arrive ${viennaDateTime(new Date(soonest)).time}`;
    return [block(label, pick(running, quickest))];
  }
  return [block(`No journey found arriving by ${when.time}${today ? '' : `, ${day}`}`, [])];
}
