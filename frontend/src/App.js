import { ArrowPathIcon } from "@heroicons/react/20/solid";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Trip from "./Trip";
import { useResume } from "./useResume";

const API_URL =
  "https://hlokjrpqnkak7sdugd2qajqnvu0nbnas.lambda-url.eu-central-1.on.aws/";
// const API_URL = "http://localhost:3000/";

const TRAINS_ROUTE = "liesing_bhf-hauptbahnhof";
const BUSES_ROUTE = "liesing-rodaun_bus";
// Connections are picked from these boards, from this many departures whatever their own cards show:
// each has to reach past the last arrival on the cards that use it.
const CONNECTIONS = {
  [TRAINS_ROUTE]: { count: 15, noun: "train" },
  [BUSES_ROUTE]: { count: 30, noun: "bus" },
};
const EAGER_CARDS = 3;
const PAGE_SIZE = 5;
// a bus gone from Rodaun can still be caught further on, so ask for recent departures
const PAST_MIN = 5;
const STALE_AFTER_MS = 30000;
const TICK_MS = 15000;
// a card with this few rows left is filled up without waiting for its data to get old
const LOW_ROWS = 3;
// right after an unlock the network is often not up yet
const RETRY_AFTER_RESUME_MS = 3000;
const REQUEST_TIMEOUT_MS = 10000;
// how long cards stay blank while we find out which tab is the right one
const LOCATION_WAIT_MS = 1000;
// a position older than this may be somewhere else by now
const RELOCATE_AFTER_MS = 10 * 60000;
// a position the phone already has may be this old: longer is several stations by train
const POSITION_MAX_AGE_MS = 2 * 60000;
// the page follows the card of the nearest station no longer than this
const FOLLOW_MS = 20000;
const TAB_KEY = "obb.tab";

const fromHomeRoutes = [
  {
    name: "🚍 Rodaun · Franz-Josef →\u00a0Liesing",
    value: "rodaun_bus-liesing",
    second: "kaiser-liesing",
    stops: ["Rodaun", "Franz-Josef"],
    kind: "bus",
    onward: TRAINS_ROUTE,
  },
  { name: "🚉 Rodaun → Hietzing", value: "rodaun_tram-hietzing", kind: "tram" },
  {
    name: "🚆 Liesing Bhf → Hauptbahnhof",
    value: "liesing_bhf-hauptbahnhof",
    kind: "train",
  },
  {
    name: "🚆 Pdorf Bhf → Hauptbahnhof",
    value: "perchtoldsdorf_bhf-hauptbahnhof",
    kind: "train",
  },
  {
    name: "🚍 Rodaun → Spitalskirche",
    value: "rodaun_bus-spitalskirche",
    kind: "bus",
  },
  {
    name: "🚍 Rodaun → Atzgersdorf",
    value: "rodaun_bus-atzgersdorf",
    kind: "bus",
  },
];

// where one gets on: on the way home the page opens at the nearest of them
const LIESING = [48.1347, 16.2843];
const WESTBAHNHOF = [48.1969, 16.3376];
const SPITALSKIRCHE = [48.1218, 16.2679];
const HAUPTBAHNHOF = [48.185, 16.378];
const PRATERSTERN = [48.2191, 16.3922];
const MEIDLING = [48.1745, 16.334];
const HIETZING = [48.1876, 16.3046];
const ATZGERSDORF = [48.147, 16.2885];

const toHomeRoutes = [
  { name: "🚍 Liesing → Rodaun", value: BUSES_ROUTE, kind: "bus", at: LIESING },
  {
    name: "🚉 Westbahnhof → Rodaun",
    value: "westbahnhof-rodaun_tram",
    kind: "tram",
    at: WESTBAHNHOF,
  },
  {
    name: "🚍 Spitalskirche → Liesing",
    value: "spitalskirche-liesing",
    kind: "bus",
    at: SPITALSKIRCHE,
    onward: BUSES_ROUTE,
  },
  {
    name: "🚆 Hauptbahnhof → Liesing Bhf",
    value: "hauptbahnhof-liesing_bhf",
    kind: "train",
    at: HAUPTBAHNHOF,
    onward: BUSES_ROUTE,
  },
  {
    name: "🚆 Prater Bhf → Liesing Bhf",
    value: "prater_bhf-liesing_bhf",
    kind: "train",
    at: PRATERSTERN,
    onward: BUSES_ROUTE,
  },
  {
    name: "🚆 Meidling Bhf → Pdorf Bhf",
    value: "meidling-pdorf",
    kind: "train",
    at: MEIDLING,
  },
  {
    name: "🚆 Meidling Bhf → Atzgersdorf Bhf",
    value: "meidling-atzgesdorf",
    kind: "train",
    at: MEIDLING,
  },
  {
    name: "🚉 Hietzing → Rodaun",
    value: "hietzing-rodaun_tram",
    kind: "tram",
    at: HIETZING,
  },
  {
    name: "🚍 Liesing → Spitalskirche",
    value: "liesing-spitalskirche",
    kind: "bus",
    at: LIESING,
  },
  {
    name: "🚍 Atzgersdorf → Rodaun",
    value: "atzgersdorf-rodaun_bus",
    kind: "bus",
    at: ATZGERSDORF,
  },
  {
    name: "🚍 Atzgersdorf → Liesing",
    value: "atzgersdorf-liesing",
    kind: "bus",
    at: ATZGERSDORF,
    onward: BUSES_ROUTE,
  },
];

// the switch at the bottom: which kind of transport the tab shows
const kinds = [
  { key: "all", name: "All", icon: "🧭" },
  { key: "bus", name: "Buses", icon: "🚍" },
  { key: "tram", name: "Trams", icon: "🚉" },
  { key: "train", name: "Trains", icon: "🚆" },
];

const mainTabs = [
  { name: "From Home", key: "from-home", routes: fromHomeRoutes },
  { name: "To Home", key: "to-home", routes: toHomeRoutes },
];

const colorMap = {
  "60A": "bg-rose-500",
  60: "bg-red-500",
  5: "bg-red-500",
  253: "bg-emerald-500",
  255: "bg-orange-500",
  256: "bg-teal-500",
  259: "bg-green-500",
  S1: "bg-blue-600",
  S2: "bg-sky-600",
  S3: "bg-indigo-600",
  S4: "bg-indigo-700",
  REX1: "bg-amber-500",
  REX2: "bg-amber-500",
  REX3: "bg-amber-500",
  DEFAULT: "bg-cyan-500",
};

function classNames(...classes) {
  return classes.filter(Boolean).join(" ");
}

// Add helper function to remove text in brackets
function removeTextInBrackets(text) {
  return text.replace(/\([^()]*\)/g, "").trim();
}

// Parse HH:mm time string into total minutes
function parseTime(timeStr) {
  if (!timeStr) return null;
  const [hours, minutes] = timeStr.split(":").map(Number);
  return hours * 60 + minutes;
}

function formatTime(totalMinutes) {
  const day = 24 * 60;
  const minutes = ((totalMinutes % day) + day) % day;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

// `ati` is the timetable arrival; a late bus arrives that much later
function arrivalTime(item) {
  const planned = parseTime(item.ati);
  if (planned === null) return "";
  return formatTime(planned + (parseInt(item.rt?.dlm, 10) || 0));
}

// When it gets to Liesing, where one changes. `ati` is the arrival at the last stop, so for a train that
// goes on the server adds `there`; without it nothing is known, and no connection is offered.
const arrivalInLiesing = (item) =>
  item.there || (/Liesing/.test(item.lastStop) ? arrivalTime(item) : "");

function stopName(item) {
  const stop = removeTextInBrackets(item.lastStop.replace("Wien ", ""));
  return stop.length > 20 ? stop.slice(0, 20) + "…" : stop;
}

const isCanceled = (item) =>
  item.status === "Ausfall" || item.rt?.status === "Ausfall";

// the entry to describe a journey by: a stop it still serves, if there is one
const runningItem = (row) =>
  [row.first, row.second].find((item) => item && !isCanceled(item)) ??
  row.first ??
  row.second;

// wall-clock minutes until departure, negative once it has left
const minutesLeft = (item) =>
  Math.floor(item.at / 60000) - Math.floor(Date.now() / 60000);

function countdownLabel(item) {
  if (isCanceled(item)) return "Canceled";
  const left = minutesLeft(item);
  if (left < 0) return "gone";
  return left === 0 ? "Soon" : `${left} min`;
}

// Get departures within 0–15 min after the arrival (handles midnight rollover)
function getConnections(arrival, departures) {
  const arrivalMinutes = parseTime(arrival);
  if (arrivalMinutes === null) return [];
  return departures.flatMap((item) => {
    const departure = parseTime(item.rt?.dlt || item.ti);
    // a board kept from earlier can hold departures that have left since
    if (departure === null || isCanceled(item) || minutesLeft(item) < 0) {
      return [];
    }
    const wait = (departure - arrivalMinutes + 24 * 60) % (24 * 60);
    return wait <= 15 ? [{ item, wait }] : [];
  });
}

// One row per journey; `first` and `second` are its entries at the two stops.
// A row stays while the bus can still be caught at either of them.
function mergeBoards(first, second = []) {
  const rows = new Map();
  first.forEach((item) => rows.set(item.id, { id: item.id, first: item }));
  second.forEach((item) =>
    rows.set(item.id, { ...rows.get(item.id), id: item.id, second: item }),
  );
  return [...rows.values()]
    .filter((row) =>
      [row.first, row.second].some((item) => item && minutesLeft(item) >= 0),
    )
    .sort((a, b) => (a.first ?? a.second).at - (b.first ?? b.second).at);
}

// Extract transport name from raw pr field
function extractTransportName(pr) {
  return pr.replace("Bus", "").replace("Tram", "").trim().replace(/\s+/g, "");
}

const boardKeys = (route) => [route.value, route.second].filter(Boolean);

// with the board its connections come from
const allKeys = (route) => [...boardKeys(route), route.onward].filter(Boolean);

const busyFrom = (inFlight) =>
  Object.fromEntries(Array.from(inFlight.keys(), (key) => [key, true]));

function failureText(board, subject) {
  if (!board.items) return `Couldn't load${subject}. Tap to retry`;
  const at = new Date(board.fetchedAt);
  const time = formatTime(at.getHours() * 60 + at.getMinutes());
  return `Couldn't update${subject}, showing ${time}. Tap to retry`;
}

function readTab() {
  try {
    const saved = window.localStorage.getItem(TAB_KEY);
    if (mainTabs.some((tab) => tab.key === saved)) return saved;
  } catch {
    // storage can be blocked; the default is fine
  }
  return "from-home";
}

function saveTab(key) {
  try {
    window.localStorage.setItem(TAB_KEY, key);
  } catch {
    // not remembered, nothing else breaks
  }
}

// Calculate distance between two coordinates using Haversine formula
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth's radius in kilometers
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c; // Distance in kilometers
}

// Home coordinates
const HOME_COORDINATES = {
  lat: 48.1322819,
  lon: 16.2630222,
};

// the trip planner offers it as a ready destination
// Trips start a few steps further west: the routing engine puts the point above on
// a street without a way to the stop next to it, and makes one walk 8 minutes.
const HOME_PLACE = { name: "Home", lat: HOME_COORDINATES.lat, lon: 16.2626 };
const TRIP_TAB = { name: "Trip", key: "trip" };

// Distance threshold in kilometers
const DISTANCE_THRESHOLD_KM = 1;
// a station counts as near up to here; the circles overlap, and the nearest one wins
const STATION_RADIUS_KM = 2;

const kmFromHome = ({ lat, lon }) =>
  calculateDistance(HOME_COORDINATES.lat, HOME_COORDINATES.lon, lat, lon);

// The card of the station we are at. At home there is none, though two stations are within reach.
function nearestRoute(routes, place) {
  if (!place || kmFromHome(place) <= DISTANCE_THRESHOLD_KM) return null;
  let nearest = null;
  let shortest = STATION_RADIUS_KM;
  routes.forEach((route) => {
    if (!route.at) return;
    const distance = calculateDistance(...route.at, place.lat, place.lon);
    if (distance < shortest) {
      nearest = route;
      shortest = distance;
    }
  });
  return nearest;
}

function Skeletons({ tall }) {
  return (
    <div
      role="status"
      aria-label="Loading"
      className="divide-y divide-gray-700/60 overflow-hidden rounded-2xl bg-gray-800"
    >
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className={classNames(
            "flex animate-pulse items-center gap-3 px-3",
            tall ? "h-32" : "h-[4.25rem]",
          )}
        >
          <div className="h-10 w-11 rounded-lg bg-white/10" />
          <div className="h-4 flex-1 rounded bg-white/10" />
          <div className="h-6 w-16 rounded bg-white/10" />
        </div>
      ))}
    </div>
  );
}

function LineBadge({ item, dim }) {
  const name = extractTransportName(item.pr);
  return (
    <span
      className={classNames(
        "flex h-10 min-w-[2.75rem] flex-shrink-0 items-center justify-center rounded-lg px-1 text-base font-bold tabular-nums text-white whitespace-nowrap",
        colorMap[name] ?? colorMap["DEFAULT"],
        dim && "opacity-40",
      )}
    >
      {name}
    </span>
  );
}

// how soon it leaves: the number a glance is for
function Countdown({ item }) {
  const canceled = isCanceled(item);
  const left = minutesLeft(item);
  return (
    <p
      className={classNames(
        "whitespace-nowrap font-bold tabular-nums",
        canceled
          ? "text-sm leading-6 text-red-400"
          : left < 0
            ? "text-lg leading-6 min-[360px]:text-xl text-gray-500"
            : left === 0
              ? "text-lg leading-6 min-[360px]:text-xl text-amber-300"
              : "text-lg leading-6 min-[360px]:text-xl text-white",
      )}
    >
      {countdownLabel(item)}
    </p>
  );
}

// the clock time it really leaves at; `planned` adds the timetable one when late
function Clock({ item, planned }) {
  const canceled = isCanceled(item);
  const gone = !canceled && minutesLeft(item) < 0;
  const time = item.rt?.dlt || item.ti;
  const late = time !== item.ti;
  return (
    <p className="whitespace-nowrap text-sm font-medium tabular-nums leading-5">
      {planned && late && !canceled && (
        <span className="pr-1.5 text-gray-500 line-through">{item.ti}</span>
      )}
      <span
        className={classNames(
          canceled && "line-through",
          canceled || gone
            ? "text-gray-500"
            : late
              ? "text-red-400"
              : "text-gray-300",
        )}
      >
        {time}
      </span>
      {item.rt?.dlm && !canceled ? (
        <span
          aria-label={`${item.rt.dlm} min late`}
          className={classNames(
            "pl-1 text-xs font-bold",
            gone ? "text-gray-500" : "text-red-400",
          )}
        >
          +{item.rt.dlm}
        </span>
      ) : null}
    </p>
  );
}

function Platform({ item }) {
  if (!item.tr) return null;
  return (
    <span className="flex-shrink-0 rounded bg-gray-600 px-1.5 py-px text-[11px] font-bold text-gray-100">
      Pl. {item.tr}
    </span>
  );
}

// the row for a journey from a single stop
function SingleStop({ item }) {
  const canceled = isCanceled(item);
  const arrival = canceled ? "" : arrivalTime(item);
  return (
    <div className="flex items-center gap-3">
      <LineBadge item={item} dim={canceled} />
      <div className="min-w-0 flex-1">
        {item.lastStop && (
          <p
            className={classNames(
              "truncate text-[15px] font-medium",
              canceled ? "text-gray-500" : "text-gray-100",
            )}
          >
            {stopName(item)}
          </p>
        )}
        {(item.tr || arrival) && (
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-gray-400">
            <Platform item={item} />
            {arrival && (
              <span className="truncate">
                {item.there ? `Liesing ${item.there}` : `arrives ${arrival}`}
              </span>
            )}
          </p>
        )}
      </div>
      <div className="flex-shrink-0 text-right">
        <Countdown item={item} />
        <Clock item={item} planned />
      </div>
    </div>
  );
}

// one point of a journey: where, how soon, at what time
function StopCell({ label, item }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-xs text-gray-400">{label}</p>
      <Countdown item={item} />
      <Clock item={item} />
    </div>
  );
}

// The same journey seen from two stops, then where it arrives. Every stop keeps
// its column, so a stop the bus does not serve is just an empty place.
function TwoStops({ row, stops }) {
  const main = runningItem(row);
  const canceled = isCanceled(main);
  return (
    <div className="flex items-center gap-2.5">
      <LineBadge item={main} dim={canceled} />
      <div className="grid min-w-0 flex-1 grid-cols-3 gap-x-1.5">
        {[row.first, row.second].map((item, index) =>
          item ? (
            <StopCell key={stops[index]} label={stops[index]} item={item} />
          ) : (
            <div key={stops[index]} />
          ),
        )}
        {!canceled && main.lastStop && (
          <div className="min-w-0">
            <p className="truncate text-xs text-gray-400">
              → {stopName(main).replace(" Bahnhof", "")}
            </p>
            <p className="whitespace-nowrap text-lg font-medium leading-6 tabular-nums text-gray-300 min-[360px]:text-xl">
              {arrivalTime(main)}
            </p>
            {main.tr && (
              <p className="flex leading-5">
                <Platform item={main} />
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Connections({ arriving, departures, noun, onSelect }) {
  const matching = getConnections(arrivalInLiesing(arriving), departures);
  // the line stays even when empty, so rows do not jump as connections arrive
  return (
    <div
      data-testid="connections"
      className="mt-2 grid min-h-[44px] grid-cols-3 gap-1.5"
    >
      {matching.map(({ item, wait }) => {
        const name = extractTransportName(item.pr);
        const time = item.rt?.dlt || item.ti;
        // the same limit as in the trip planner (backend/trip/changes.mjs)
        const tight = wait <= 1;
        return (
          <button
            key={item.id}
            type="button"
            onClick={onSelect}
            aria-label={`Show ${noun} ${name} at ${time}${tight ? ", tight connection" : ""}`}
            className={classNames(
              "flex min-h-[44px] min-w-0 flex-col justify-center rounded-lg px-1.5 text-white active:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/70",
              colorMap[name] ?? colorMap["DEFAULT"],
              tight && "opacity-50",
            )}
          >
            <span className="flex items-baseline justify-between gap-0.5 text-xs font-bold leading-5 tabular-nums min-[360px]:text-[13px]">
              <span>{name}</span>
              <span>{time}</span>
            </span>
            <span className="flex items-center justify-between gap-1 text-[11px] font-medium leading-4 tabular-nums">
              <span className="truncate">
                {item.tr ? `Pl. ${item.tr}` : ""}
              </span>
              {item.rt?.dlm && (
                <span className="rounded-sm bg-white/90 px-1 text-[10px] font-extrabold text-red-600">
                  +{item.rt.dlm}
                </span>
              )}
              <span className="whitespace-nowrap opacity-90">
                {wait} min
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default function ScheduleList() {
  // the tab exists only once the planner has an address to talk to
  const tripUrl = process.env.REACT_APP_TRIP_URL;
  const tabs = tripUrl ? [...mainTabs, TRIP_TAB] : mainTabs;
  const [activeTab, setActiveTab] = useState(readTab);
  const [kind, setKind] = useState("all");
  const [tripOpened, setTripOpened] = useState(false);
  const [located, setLocated] = useState(false);
  const [boards, setBoards] = useState({});
  const [busy, setBusy] = useState({});
  const [routeCounts, setRouteCounts] = useState({});
  const [revealed, setRevealed] = useState({});
  const [, setTick] = useState(0);
  const routeSectionRefs = useRef({});
  const sequence = useRef(0);
  const latest = useRef(new Map());
  // for the timers, which must not start anew with every board
  const boardsNow = useRef(boards);
  boardsNow.current = boards;
  const inFlight = useRef(new Map());
  const wanted = useRef(new Map());
  const requestedAt = useRef(new Map());
  const touched = useRef(false);
  // where we are; the page moves to the nearest station's card while `aimedAt` is set
  const [place, setPlace] = useState(null);
  const [aims, setAims] = useState(0);
  const aimedAt = useRef(0);
  // another list has come up by itself: it is read from its beginning
  const toTop = useRef(false);
  const placeRequest = useRef(0);
  const placeAskedAt = useRef(0);

  // the cards of the tab that the switch at the bottom lets through
  const currentRoutes = useMemo(() => {
    const routes = mainTabs.find((tab) => tab.key === activeTab)?.routes || [];
    return kind === "all" ? routes : routes.filter((route) => route.kind === kind);
  }, [activeTab, kind]);

  // resolves to what came back for the board, and never rejects
  const request = useCallback((key, count, past) => {
    const size = Math.max(count, wanted.current.get(key) || 0);
    wanted.current.set(key, size);
    const earlier = inFlight.current.get(key);
    if (earlier && earlier.size >= size) return earlier.result;

    sequence.current += 1;
    const seq = sequence.current;
    latest.current.set(key, seq);
    requestedAt.current.set(key, Date.now());
    const controller = new AbortController();
    const running = { seq, size, controller, dropped: false };
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    running.result = fetch(`${API_URL}?route=${key}&count=${size}&past=${past}`, {
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((items) => {
        if (!Array.isArray(items)) throw new Error("Unexpected response");
        return { key, seq, items };
      })
      .catch(() => ({ key, seq, items: null, dropped: running.dropped }))
      .finally(() => {
        clearTimeout(timeout);
        if (inFlight.current.get(key)?.seq === seq) {
          inFlight.current.delete(key);
        }
      });
    inFlight.current.set(key, running);
    return running.result;
  }, []);

  // A request that was running when the phone was locked is dead, but looks alive until its timeout.
  const dropRunning = useCallback(() => {
    inFlight.current.forEach((running, key) => {
      running.dropped = true;
      running.controller.abort();
      requestedAt.current.delete(key);
    });
    inFlight.current.clear();
  }, []);

  // boards passed together land together; an older answer never replaces a newer one
  const apply = useCallback((results) => {
    const now = Date.now();
    setBoards((prev) => {
      const next = { ...prev };
      results.forEach(({ key, seq, items, dropped }) => {
        if (items) {
          if (seq >= (next[key]?.seq ?? 0)) {
            // an answer can come without the arrivals in Liesing: what was known of a train stays
            const known = new Map(
              (next[key]?.items || []).map((item) => [item.id, item.there]),
            );
            next[key] = {
              items: items.map((item) =>
                !item.there && known.get(item.id)
                  ? { ...item, there: known.get(item.id) }
                  : item,
              ),
              seq,
              fetchedAt: now,
              error: false,
            };
          }
        } else if (!dropped && seq === latest.current.get(key)) {
          next[key] = { ...next[key], error: true };
        }
      });
      return next;
    });
    setBusy(busyFrom(inFlight.current));
  }, []);

  const loadRoute = useCallback(
    (route, shown = PAGE_SIZE) => {
      const own = [];
      if (route.second) {
        // a few spare ones: the two boards do not start and end on the same journey
        own.push(
          request(route.value, shown + 3, PAST_MIN),
          request(route.second, shown + 3, PAST_MIN),
        );
      } else if (!CONNECTIONS[route.value]) {
        own.push(request(route.value, shown, 0));
      }
      allKeys(route)
        .filter((key) => CONNECTIONS[key])
        .forEach((key) =>
          request(key, CONNECTIONS[key].count, 0).then((result) =>
            apply([result]),
          ),
        );
      if (own.length > 0) Promise.all(own).then(apply);
      setBusy(busyFrom(inFlight.current));
    },
    [request, apply],
  );

  // few rows left, though the server had more to give
  const runsLow = useCallback((route) => {
    const board = boardsNow.current[route.value];
    if (!board?.items || board.items.length < wanted.current.get(route.value)) {
      return false;
    }
    const second = boardsNow.current[route.second]?.items;
    return mergeBoards(board.items, second).length <= LOW_ROWS;
  }, []);

  // (Re)loads the cards on screen that have nothing or nothing recent; `everything` whatever its age,
  // `topUp` also what has failed or runs low.
  const loadShown = useCallback(
    ({ everything = false, topUp = false } = {}) => {
      currentRoutes.forEach((route, index) => {
        const onScreen =
          index < EAGER_CARDS ||
          revealed[route.value] ||
          !window.IntersectionObserver;
        if (!onScreen) return;
        const keys = allKeys(route);
        const stale = keys.some(
          (key) =>
            !requestedAt.current.has(key) ||
            Date.now() - requestedAt.current.get(key) > STALE_AFTER_MS,
        );
        const lacking =
          topUp &&
          (keys.some((key) => boardsNow.current[key]?.error) || runsLow(route));
        if (everything || stale || lacking) {
          loadRoute(route, routeCounts[route.value] || PAGE_SIZE);
        }
      });
    },
    [currentRoutes, revealed, routeCounts, loadRoute, runsLow],
  );

  // from now on the page may move to the nearest station's card
  const aim = useCallback(() => {
    aimedAt.current = Date.now();
    setAims((count) => count + 1);
  }, []);

  const locate = useCallback(
    ({ mayChangeTab, maximumAge = POSITION_MAX_AGE_MS }) => {
      if (!navigator.geolocation) {
        setLocated(true);
        return;
      }
      touched.current = false;
      placeAskedAt.current = Date.now();
      placeRequest.current += 1;
      const turn = placeRequest.current;
      navigator.geolocation.getCurrentPosition(
        (position) => {
          setLocated(true);
          // a later question knows better, also about what may change
          if (turn !== placeRequest.current) return;
          const here = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
          };
          setPlace(here);
          // never move a page somebody is already using
          if (touched.current) return;
          if (mayChangeTab) {
            const near =
              kmFromHome(here) > DISTANCE_THRESHOLD_KM ? "to-home" : "from-home";
            setActiveTab((current) => {
              if (current === TRIP_TAB.key) return current;
              toTop.current = current !== near;
              return near;
            });
          }
          aim();
        },
        (error) => {
          // keep the tab we are on
          console.log("Geolocation permission denied or error:", error.message);
          setLocated(true);
        },
        {
          enableHighAccuracy: false,
          timeout: 10000,
          maximumAge,
        },
      );
    },
    [aim],
  );

  // Brings the nearest station's card up, and keeps it there while the cards above it get their height.
  const target = useMemo(
    () => (activeTab === "to-home" ? nearestRoute(currentRoutes, place) : null),
    [activeTab, currentRoutes, place],
  );
  useLayoutEffect(() => {
    if (toTop.current) window.scrollTo(0, 0);
    toTop.current = false;
  }, [activeTab]);
  useLayoutEffect(() => {
    if (!aimedAt.current) return;
    const index = currentRoutes.indexOf(target);
    if (index <= 0) {
      // after the ride the page is still at the station where it began
      if (index === 0) window.scrollTo(0, 0);
      aimedAt.current = 0;
      return;
    }
    const down = currentRoutes.slice(0, index + 1);
    setRevealed((prev) =>
      down.every((route) => prev[route.value])
        ? prev
        : { ...prev, ...Object.fromEntries(down.map((route) => [route.value, true])) },
    );
    routeSectionRefs.current[target.value]?.scrollIntoView?.({ block: "start" });
    const settled = down.flatMap(allKeys).every((key) => {
      const board = boards[key];
      return (
        board &&
        !board.error &&
        !busy[key] &&
        Date.now() - board.fetchedAt < STALE_AFTER_MS
      );
    });
    if (settled || Date.now() - aimedAt.current > FOLLOW_MS) aimedAt.current = 0;
  }, [aims, target, currentRoutes, boards, busy]);

  const handleLoadMore = (route, shown) => {
    setRouteCounts((prev) => ({ ...prev, [route.value]: shown + PAGE_SIZE }));
    loadRoute(route, shown + PAGE_SIZE);
  };

  const handleRefreshRoute = (route) => {
    loadRoute(route, routeCounts[route.value] || PAGE_SIZE);
  };

  const chooseTab = (key) => {
    touched.current = true;
    setLocated(true);
    setActiveTab(key);
    if (key === TRIP_TAB.key) setTripOpened(true);
    if (key === "to-home") {
      // where we were last, and then where we are now
      aim();
      locate({ mayChangeTab: false, maximumAge: 0 });
    }
  };

  const scrollToRoute = (routeValue) => {
    const routeSection = routeSectionRefs.current[routeValue];
    if (routeSection) {
      routeSection.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  // the card of a board that connections come from
  const showBoard = (key) => {
    const home = mainTabs.find((tab) =>
      tab.routes.some((route) => route.value === key),
    );
    const { kind: own } = home.routes.find((route) => route.value === key);
    if (activeTab === home.key && (kind === "all" || kind === own)) {
      scrollToRoute(key);
      return;
    }
    // it is on the other tab or switched off: bring it up first
    if (activeTab !== home.key) chooseTab(home.key);
    if (kind !== "all" && kind !== own) setKind("all");
    setTimeout(() => scrollToRoute(key), 100);
  };

  useEffect(() => {
    const waited = setTimeout(() => setLocated(true), LOCATION_WAIT_MS);
    locate({ mayChangeTab: true });
    return () => clearTimeout(waited);
  }, [locate]);

  useEffect(() => {
    const touch = () => {
      touched.current = true;
      aimedAt.current = 0;
    };
    const events = ["pointerdown", "touchstart", "wheel", "keydown"];
    events.forEach((name) =>
      window.addEventListener(name, touch, { passive: true }),
    );
    return () =>
      events.forEach((name) => window.removeEventListener(name, touch));
  }, []);

  useEffect(() => {
    if (activeTab !== TRIP_TAB.key) saveTab(activeTab);
  }, [activeTab]);

  // the first cards load right away, the rest once scrolled to
  useEffect(() => {
    loadShown();
  }, [loadShown]);

  // watch only once the first cards have their height, or everything looks visible
  const eagerLoaded = currentRoutes
    .slice(0, EAGER_CARDS)
    .every((route) => boardKeys(route).every((key) => boards[key]));

  useEffect(() => {
    if (!eagerLoaded || !window.IntersectionObserver) return undefined;
    const observer = new window.IntersectionObserver(
      (entries) => {
        entries
          .filter((entry) => entry.isIntersecting)
          .forEach((entry) => {
            observer.unobserve(entry.target);
            setRevealed((prev) => ({
              ...prev,
              [entry.target.dataset.route]: true,
            }));
          });
      },
      { rootMargin: "100px" },
    );
    currentRoutes.slice(EAGER_CARDS).forEach((route) => {
      const element = routeSectionRefs.current[route.value];
      if (element) observer.observe(element);
    });
    return () => observer.disconnect();
  }, [currentRoutes, eagerLoaded]);

  const live = useRef();
  live.current = loadShown;

  // keep the countdowns moving, and the timetable fresh while somebody is looking
  useEffect(() => {
    const timer = setInterval(() => {
      setTick((tick) => tick + 1);
      if (document.visibilityState === "visible") live.current({ topUp: true });
    }, TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // the phone was unlocked, or the app is in front again
  useResume(() => {
    // what has left meanwhile goes at once
    setTick((tick) => tick + 1);
    dropRunning();
    loadShown({ everything: true });
    setTimeout(() => live.current({ topUp: true }), RETRY_AFTER_RESUME_MS);
    if (Date.now() - placeAskedAt.current > RELOCATE_AFTER_MS) {
      locate({ mayChangeTab: true });
    }
  });

  const onTrip = activeTab === TRIP_TAB.key;

  return (
    <div
      className="my-0 mx-auto p-3"
      // the insets keep clear of the status bar and of what is fixed to the bottom
      style={{
        maxWidth: 400,
        paddingTop: "calc(0.75rem + env(safe-area-inset-top))",
        paddingBottom: `calc(${onTrip ? "0.75rem" : "6rem"} + env(safe-area-inset-bottom))`,
      }}
    >
      {/* Tab Navigation */}
      <div className="mb-3">
        <nav
          aria-label="Tabs"
          className="flex space-x-1 bg-gray-800 rounded-xl p-1"
        >
          {tabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => chooseTab(tab.key)}
              aria-current={activeTab === tab.key ? "page" : undefined}
              className={classNames(
                activeTab === tab.key
                  ? "bg-white text-gray-900 shadow-sm"
                  : "text-gray-400 hover:text-white hover:bg-gray-700",
                // three tabs on a 320 px phone: any wider padding breaks "From Home" in two
                "rounded-lg px-1 py-3 text-sm font-semibold transition-all duration-200 flex-1 text-center",
              )}
            >
              {tab.name}
            </button>
          ))}
        </nav>
      </div>

      {/* kept mounted so that results survive a look at the timetables */}
      {tripOpened && (
        <div hidden={!onTrip}>
          <Trip
            url={tripUrl}
            home={HOME_PLACE}
            colors={colorMap}
            active={onTrip}
          />
        </div>
      )}

      {/* Route Sections */}
      {currentRoutes.map((route) => {
        const keys = boardKeys(route);
        const failed = keys.filter((key) => boards[key]?.error);
        const shown = routeCounts[route.value] || PAGE_SIZE;
        const items = boards[route.value]?.items || [];
        const rows = mergeBoards(items, boards[route.second]?.items);
        const refreshing = keys.some((key) => busy[key]);
        const loading =
          !located ||
          keys.some((key) => !boards[key]) ||
          (rows.length === 0 && refreshing);
        const hasMore =
          CONNECTIONS[route.value]
            ? rows.length > shown
            : items.length >= shown;

        let failure = null;
        if (failed.length > 0) {
          const stop =
            route.second && failed.length === 1
              ? ` ${route.stops[keys.indexOf(failed[0])]}`
              : "";
          failure = failureText(boards[failed[0]], stop);
        } else if (route.onward && boards[route.onward]?.error) {
          failure = failureText(
            boards[route.onward],
            route.onward === TRAINS_ROUTE ? " trains" : " buses",
          );
        }

        return (
          <section
            key={route.value}
            data-route={route.value}
            ref={(element) => {
              if (element) {
                routeSectionRefs.current[route.value] = element;
              } else {
                delete routeSectionRefs.current[route.value];
              }
            }}
            className="mb-4"
            // the page runs under the status bar of the phone
            style={{ scrollMarginTop: "calc(0.5rem + env(safe-area-inset-top))" }}
          >
            {/* Route Header */}
            <div className="flex items-center justify-between gap-2 pl-1">
              <h3 className="min-w-0 text-[15px] font-semibold leading-5 text-gray-200">
                {route.name}
              </h3>
              <button
                type="button"
                aria-label={`Refresh ${route.name}`}
                onClick={() => handleRefreshRoute(route)}
                className="-mr-1 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-gray-400 active:bg-gray-800 active:text-white"
              >
                <ArrowPathIcon
                  className={classNames(
                    "h-5 w-5",
                    refreshing && "animate-spin",
                  )}
                />
              </button>
            </div>

            {loading && <Skeletons tall={Boolean(route.second)} />}

            {!loading && (
              <>
                {failure && (
                  <button
                    type="button"
                    onClick={() => handleRefreshRoute(route)}
                    className="mb-2 min-h-[44px] w-full rounded-xl border border-red-400/40 bg-red-950/40 px-4 py-2.5 text-sm font-medium text-red-300"
                  >
                    {failure}
                  </button>
                )}
                {failed.length === 0 && rows.length === 0 && (
                  <p className="rounded-2xl bg-gray-800 py-4 text-center text-sm text-gray-400">
                    No departures
                  </p>
                )}
                {rows.length > 0 && (
                  <ul className="divide-y divide-gray-700/60 overflow-hidden rounded-2xl bg-gray-800">
                    {rows.slice(0, shown).map((row) => {
                      const item = runningItem(row);
                      return (
                        <li
                          key={row.id}
                          data-testid={`departure-${row.id}`}
                          className="px-3 py-2.5"
                        >
                          {route.second ? (
                            <TwoStops row={row} stops={route.stops} />
                          ) : (
                            <SingleStop item={item} />
                          )}
                          {route.onward && item.ati && !isCanceled(item) && (
                            <Connections
                              arriving={item}
                              departures={boards[route.onward]?.items || []}
                              noun={CONNECTIONS[route.onward].noun}
                              onSelect={() => showBoard(route.onward)}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {/* Load More Button */}
                {shown < 15 && hasMore && (
                  <button
                    onClick={() => handleLoadMore(route, shown)}
                    className="mt-2 min-h-[44px] w-full rounded-xl bg-gray-800/60 px-6 py-2.5 text-sm font-semibold text-gray-200 active:bg-gray-700"
                  >
                    More
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}

      {/* under the thumb: which kind of transport the tab shows */}
      {!onTrip && (
        <nav
          aria-label="Transport"
          className="fixed inset-x-0 bottom-0 z-10 border-t border-gray-700/70 bg-gray-900/95 backdrop-blur"
        >
          {/* side space and pill shape keep the end buttons out of rounded screen corners */}
          <div
            className="mx-auto flex gap-1 px-5 pt-2"
            style={{ maxWidth: 400, paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
          >
            {kinds.map((option) => (
              <button
                key={option.key}
                type="button"
                aria-pressed={kind === option.key}
                onClick={() => {
                  setKind(option.key);
                  // another list: start reading it from its first card
                  window.scrollTo(0, 0);
                }}
                className={classNames(
                  "flex min-h-[48px] flex-1 flex-col items-center justify-center rounded-full text-xs font-semibold transition-colors duration-150",
                  kind === option.key
                    ? "bg-white text-gray-900"
                    : "text-gray-400 active:bg-gray-800",
                )}
              >
                <span aria-hidden="true" className="text-base leading-5">
                  {option.icon}
                </span>
                {option.name}
              </button>
            ))}
          </div>
        </nav>
      )}
    </div>
  );
}
