import { ArrowPathIcon, ClockIcon } from "@heroicons/react/20/solid";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Trip from "./Trip";

const API_URL =
  "https://hlokjrpqnkak7sdugd2qajqnvu0nbnas.lambda-url.eu-central-1.on.aws/";
// const API_URL = "http://localhost:3000/";

const TRAINS_ROUTE = "liesing_bhf-hauptbahnhof";
// connections are picked from this many trains, whatever the trains card shows
const TRAINS_COUNT = 15;
const EAGER_CARDS = 3;
const PAGE_SIZE = 5;
// a bus gone from Rodaun can still be caught further on, so ask for recent departures
const PAST_MIN = 5;
const STALE_AFTER_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;
// how long cards stay blank while we find out which tab is the right one
const LOCATION_WAIT_MS = 1000;
// after this long in the background we may be somewhere else
const RELOCATE_AFTER_MS = 30 * 60000;
const TAB_KEY = "obb.tab";

const fromHomeRoutes = [
  {
    name: "🚍 Rodaun · Franz-Josef →\u00a0Liesing",
    value: "rodaun_bus-liesing",
    second: "kaiser-liesing",
    stops: ["Rodaun", "Franz-Josef"],
  },
  { name: "🚉 Rodaun → Hietzing", value: "rodaun_tram-hietzing" },
  { name: "🚆 Liesing Bhf → Hauptbahnhof", value: "liesing_bhf-hauptbahnhof" },
  {
    name: "🚆 Pdorf Bhf → Hauptbahnhof",
    value: "perchtoldsdorf_bhf-hauptbahnhof",
  },
  { name: "🚍 Rodaun → Spitalskirche", value: "rodaun_bus-spitalskirche" },
  { name: "🚍 Rodaun → Atzgersdorf", value: "rodaun_bus-atzgersdorf" },
];

const toHomeRoutes = [
  { name: "🚍 Liesing → Rodaun", value: "liesing-rodaun_bus" },
  { name: "🚉 Westbahnhof → Rodaun", value: "westbahnhof-rodaun_tram" },
  { name: "🚍 Spitalskirche → Liesing", value: "spitalskirche-liesing" },
  { name: "🚆 Hauptbahnhof → Liesing Bhf", value: "hauptbahnhof-liesing_bhf" },
  { name: "🚆 Prater Bhf → Liesing Bhf", value: "prater_bhf-liesing_bhf" },
  { name: "🚆 Meidling Bhf → Pdorf Bhf", value: "meidling-pdorf" },
  { name: "🚆 Meidling Bhf → Atzgersdorf Bhf", value: "meidling-atzgesdorf" },
  { name: "🚉 Hietzing → Rodaun", value: "hietzing-rodaun_tram" },
  { name: "🚍 Liesing → Spitalskirche", value: "liesing-spitalskirche" },
  { name: "🚍 Atzgersdorf → Rodaun", value: "atzgersdorf-rodaun_bus" },
  { name: "🚍 Atzgersdorf → Liesing", value: "atzgersdorf-liesing" },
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

// Get trains departing within 0–15 min after the arrival (handles midnight rollover)
function getMatchingTrains(arrival, trainData) {
  const arrivalMinutes = parseTime(arrival);
  if (arrivalMinutes === null) return [];
  return trainData.flatMap((train) => {
    const departure = parseTime(train.rt?.dlt || train.ti);
    // a board kept from earlier can hold trains that have left since
    if (departure === null || isCanceled(train) || minutesLeft(train) < 0) {
      return [];
    }
    const wait = (departure - arrivalMinutes + 24 * 60) % (24 * 60);
    return wait <= 15 ? [{ train, wait }] : [];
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

const usesTrains = (route) =>
  route.value === TRAINS_ROUTE || route.value.endsWith("-liesing");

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
const HOME_PLACE = { name: "Home", ...HOME_COORDINATES };
const TRIP_TAB = { name: "Trip", key: "trip" };

// Distance threshold in kilometers
const DISTANCE_THRESHOLD_KM = 1;

function Skeletons({ tall }) {
  return (
    <div role="status" aria-label="Loading" className="grid grid-cols-1 gap-3">
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className={classNames(
            "animate-pulse rounded-lg bg-white/10",
            tall ? "h-32" : "h-24",
          )}
        />
      ))}
    </div>
  );
}

function TransportBadge({ item, className }) {
  const name = extractTransportName(item.pr);
  return (
    <dt
      className={classNames(
        "rounded font-bold py-3 text-center text-white text-lg whitespace-nowrap",
        colorMap[name] ?? colorMap["DEFAULT"],
        className,
      )}
    >
      {name}
    </dt>
  );
}

function DepartureTime({ item }) {
  const actual = item.rt?.dlt;
  return (
    <span
      className={classNames(
        "whitespace-nowrap font-medium text-gray-700",
        isCanceled(item) && "line-through",
      )}
    >
      {actual && actual !== item.ti && (
        <span className="line-through pr-1.5 text-gray-400">{item.ti}</span>
      )}
      <span>{actual || item.ti}</span>
    </span>
  );
}

function Platform({ item }) {
  if (!item.tr) return null;
  return (
    <span className="ml-1.5 inline-block px-1 py-px rounded-sm text-[8px] uppercase tracking-wider font-bold text-white align-middle bg-gray-400">
      Pl.{item.tr}
    </span>
  );
}

// the card for a journey from a single stop
function SingleStop({ item }) {
  const canceled = isCanceled(item);
  return (
    <div className="flex justify-between items-center">
      <TransportBadge item={item} className="w-[70px]" />
      <dd className="text-right">
        <span className="text-2xl font-semibold text-gray-800">
          {canceled ? "—" : countdownLabel(item)}
        </span>
        <p>
          <span className="text-xl">
            <DepartureTime item={item} />
          </span>
          {item.rt?.dlm ? (
            <span className="text-red-600 flex justify-end items-baseline text-sm text-right font-semibold">
              <ClockIcon
                className="mr-1 h-5 w-5 flex-shrink-0 self-center text-red-500"
                aria-hidden="true"
              />
              {item.rt.dlm + " min delay"}
            </span>
          ) : null}
          {canceled && (
            <span className="text-red-600 flex justify-end items-baseline text-sm text-right font-semibold">
              Canceled
            </span>
          )}
          {!canceled && item.lastStop && (
            <span className="block text-sm text-gray-600 mt-1">
              → at {arrivalTime(item)} {stopName(item)}
              <Platform item={item} />
            </span>
          )}
        </p>
      </dd>
    </div>
  );
}

// one stop of a merged card: name, countdown, clock time
function StopRow({ label, item }) {
  const canceled = isCanceled(item);
  const gone = !canceled && minutesLeft(item) < 0;
  const time = item.rt?.dlt || item.ti;
  return (
    <>
      <span className="min-w-0 truncate text-xs text-gray-500">{label}</span>
      <span
        className={classNames(
          "whitespace-nowrap text-right font-semibold tabular-nums",
          canceled
            ? "text-sm text-red-600"
            : gone
              ? "text-xl text-gray-400"
              : "text-xl text-gray-800",
        )}
      >
        {countdownLabel(item)}
      </span>
      <span
        className={classNames(
          "text-right text-sm font-medium tabular-nums",
          canceled && "line-through",
          canceled || gone
            ? "text-gray-400"
            : time !== item.ti
              ? "text-red-600"
              : "text-gray-700",
        )}
      >
        {time}
      </span>
    </>
  );
}

// the same journey seen from two stops; a stop it does not serve has no row
function TwoStops({ row, stops }) {
  const main = runningItem(row);
  const canceled = isCanceled(main);
  return (
    <div className="flex items-start gap-2">
      <div className="w-16 flex-shrink-0">
        <TransportBadge
          item={main}
          className={classNames("w-16", canceled && "opacity-40")}
        />
        {main.rt?.dlm ? (
          <span className="block text-center text-sm font-semibold text-red-600">
            +{main.rt.dlm} min
          </span>
        ) : null}
      </div>
      <dd className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(4.5rem,auto)_2.75rem] items-baseline gap-x-1.5 gap-y-0.5">
        {[row.first, row.second].map(
          (item, index) =>
            item && (
              <StopRow key={stops[index]} label={stops[index]} item={item} />
            ),
        )}
        {!canceled && main.lastStop && (
          <>
            <span className="col-span-2 min-w-0 truncate text-sm text-gray-600">
              → {stopName(main)}
              <Platform item={main} />
            </span>
            <span className="text-right text-sm text-gray-600 tabular-nums">
              {arrivalTime(main)}
            </span>
          </>
        )}
      </dd>
    </div>
  );
}

function TrainChips({ item, trains, onSelect }) {
  const matching = getMatchingTrains(arrivalTime(item), trains);
  // the line stays even when empty, so cards do not jump as trains arrive
  return (
    <div
      data-testid="connections"
      className="mt-2 flex min-h-[24px] flex-wrap gap-1"
    >
      {matching.map(({ train, wait }) => {
        const name = extractTransportName(train.pr);
        const time = train.rt?.dlt || train.ti;
        // under 3 minutes to change platforms is a gamble
        const tight = wait < 3;
        return (
          <button
            key={train.id}
            type="button"
            onClick={onSelect}
            aria-label={`Show train ${name} at ${time}${tight ? ", tight connection" : ""}`}
            className={classNames(
              "flex items-center gap-1 rounded px-2 py-1 text-white text-xs font-semibold hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-white/70 cursor-pointer",
              colorMap[name] ?? colorMap["DEFAULT"],
              tight && "opacity-40",
            )}
          >
            <span>{name}</span>
            <span>
              {time}
              {train.rt?.dlm && (
                <span className="ml-1 px-1 py-[1px] rounded-sm bg-white/90 text-red-600 text-[9px] font-extrabold shadow-sm">
                  +{train.rt.dlm}
                </span>
              )}
            </span>
            {train.tr && (
              <span className="ml-0.5 px-1 rounded-sm text-[8px] uppercase tracking-wider bg-black/20">
                Pl.{train.tr}
              </span>
            )}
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
  const inFlight = useRef(new Map());
  const wanted = useRef(new Map());
  const requestedAt = useRef(new Map());
  const touched = useRef(false);
  const hiddenAt = useRef(null);

  const currentRoutes = useMemo(
    () => mainTabs.find((tab) => tab.key === activeTab)?.routes || [],
    [activeTab],
  );

  // resolves to what came back for the board, and never rejects
  const request = useCallback((key, count, past) => {
    const size = Math.max(count, wanted.current.get(key) || 0);
    wanted.current.set(key, size);
    const running = inFlight.current.get(key);
    if (running && running.size >= size) return running.result;

    sequence.current += 1;
    const seq = sequence.current;
    latest.current.set(key, seq);
    requestedAt.current.set(key, Date.now());
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const result = fetch(`${API_URL}?route=${key}&count=${size}&past=${past}`, {
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((items) => {
        if (!Array.isArray(items)) throw new Error("Unexpected response");
        return { key, seq, items };
      })
      .catch(() => ({ key, seq, items: null }))
      .finally(() => {
        clearTimeout(timeout);
        if (inFlight.current.get(key)?.seq === seq) {
          inFlight.current.delete(key);
        }
      });
    inFlight.current.set(key, { seq, size, result });
    return result;
  }, []);

  // boards passed together land together; an older answer never replaces a newer one
  const apply = useCallback((results) => {
    const now = Date.now();
    setBoards((prev) => {
      const next = { ...prev };
      results.forEach(({ key, seq, items }) => {
        if (items) {
          if (seq >= (next[key]?.seq ?? 0)) {
            next[key] = { items, seq, fetchedAt: now, error: false };
          }
        } else if (seq === latest.current.get(key)) {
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
      } else if (route.value !== TRAINS_ROUTE) {
        own.push(request(route.value, shown, 0));
      }
      if (usesTrains(route)) {
        request(TRAINS_ROUTE, TRAINS_COUNT, 0).then((result) =>
          apply([result]),
        );
      }
      if (own.length > 0) Promise.all(own).then(apply);
      setBusy(busyFrom(inFlight.current));
    },
    [request, apply],
  );

  // (re)loads the cards on screen that have nothing or nothing recent
  const loadShown = useCallback(() => {
    currentRoutes.forEach((route, index) => {
      const onScreen =
        index < EAGER_CARDS ||
        revealed[route.value] ||
        !window.IntersectionObserver;
      if (!onScreen) return;
      const keys = usesTrains(route)
        ? [...boardKeys(route), TRAINS_ROUTE]
        : boardKeys(route);
      const stale = keys.some(
        (key) =>
          !requestedAt.current.has(key) ||
          Date.now() - requestedAt.current.get(key) > STALE_AFTER_MS,
      );
      if (stale) loadRoute(route, routeCounts[route.value] || PAGE_SIZE);
    });
  }, [currentRoutes, revealed, routeCounts, loadRoute]);

  const locate = useCallback(() => {
    if (!navigator.geolocation) {
      setLocated(true);
      return;
    }
    touched.current = false;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocated(true);
        // never move a page somebody is already using
        if (touched.current) return;
        const { latitude, longitude } = position.coords;
        const distanceFromHome = calculateDistance(
          HOME_COORDINATES.lat,
          HOME_COORDINATES.lon,
          latitude,
          longitude,
        );
        const near = distanceFromHome > DISTANCE_THRESHOLD_KM ? "to-home" : "from-home";
        setActiveTab((current) => (current === TRIP_TAB.key ? current : near));
      },
      (error) => {
        // keep the tab we are on
        console.log("Geolocation permission denied or error:", error.message);
        setLocated(true);
      },
      {
        enableHighAccuracy: false,
        timeout: 10000,
        maximumAge: 600000, // 10 minutes cache
      },
    );
  }, []);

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
  };

  const scrollToRoute = (routeValue) => {
    const routeSection = routeSectionRefs.current[routeValue];
    if (routeSection) {
      routeSection.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const showTrains = () => {
    if (activeTab !== "from-home") {
      chooseTab("from-home");
      setTimeout(() => scrollToRoute(TRAINS_ROUTE), 100);
    } else {
      scrollToRoute(TRAINS_ROUTE);
    }
  };

  useEffect(() => {
    const waited = setTimeout(() => setLocated(true), LOCATION_WAIT_MS);
    locate();
    return () => clearTimeout(waited);
  }, [locate]);

  useEffect(() => {
    const touch = () => {
      touched.current = true;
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

  // keep the countdowns moving, and the timetable fresh while somebody is looking
  useEffect(() => {
    const timer = setInterval(() => {
      setTick((tick) => tick + 1);
      if (document.visibilityState === "visible") loadShown();
    }, 15000);
    return () => clearInterval(timer);
  }, [loadShown]);

  // coming back to the page (phone unlocked, tab restored) refreshes it
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") {
        hiddenAt.current = Date.now();
        return;
      }
      const away = hiddenAt.current ? Date.now() - hiddenAt.current : 0;
      hiddenAt.current = null;
      if (away > RELOCATE_AFTER_MS) locate();
      loadShown();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [locate, loadShown]);

  return (
    <div className="my-0 mx-auto p-3" style={{ maxWidth: 400 }}>
      {/* Tab Navigation */}
      <div className="mb-4">
        <nav
          aria-label="Tabs"
          className="flex space-x-2 bg-gray-800 rounded-lg p-1"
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
                "rounded-md px-1 py-2.5 text-sm font-medium transition-all duration-200 flex-1 text-center",
              )}
            >
              {tab.name}
            </button>
          ))}
        </nav>
      </div>

      {/* kept mounted so that results survive a look at the timetables */}
      {tripOpened && (
        <div hidden={activeTab !== TRIP_TAB.key}>
          <Trip
            url={tripUrl}
            home={HOME_PLACE}
            colors={colorMap}
            active={activeTab === TRIP_TAB.key}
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
        const trains = boards[TRAINS_ROUTE]?.items || [];
        const refreshing = keys.some((key) => busy[key]);
        const loading =
          !located ||
          keys.some((key) => !boards[key]) ||
          (rows.length === 0 && refreshing);
        const hasMore =
          route.value === TRAINS_ROUTE
            ? rows.length > shown
            : items.length >= shown;

        let failure = null;
        if (failed.length > 0) {
          const stop =
            route.second && failed.length === 1
              ? ` ${route.stops[keys.indexOf(failed[0])]}`
              : "";
          failure = failureText(boards[failed[0]], stop);
        } else if (usesTrains(route) && boards[TRAINS_ROUTE]?.error) {
          failure = failureText(boards[TRAINS_ROUTE], " trains");
        }

        return (
          <div
            key={route.value}
            data-route={route.value}
            ref={(element) => {
              if (element) {
                routeSectionRefs.current[route.value] = element;
              }
            }}
            className="mb-8"
          >
            {/* Route Header */}
            <div className="flex justify-between items-center gap-2 mb-3">
              <h3 className="text-lg font-semibold text-white py-2 bg-transparent">
                {route.name}
              </h3>
              <button
                type="button"
                aria-label={`Refresh ${route.name}`}
                onClick={() => handleRefreshRoute(route)}
                className="flex-shrink-0 text-gray-400 hover:text-white transition-colors duration-200"
              >
                <ArrowPathIcon
                  className={classNames(
                    "h-6 w-6",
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
                    className="mb-3 w-full rounded-lg bg-gray-800 px-4 py-3 text-sm font-medium text-red-300 border border-gray-600"
                  >
                    {failure}
                  </button>
                )}
                {failed.length === 0 && rows.length === 0 && (
                  <p className="py-3 text-center text-sm text-gray-400">
                    No departures
                  </p>
                )}
                <dl className="grid grid-cols-1 gap-3">
                  {rows.slice(0, shown).map((row) => {
                    const item = runningItem(row);
                    return (
                      <div
                        key={row.id}
                        data-testid={`departure-${row.id}`}
                        className={classNames(
                          "relative overflow-hidden rounded-lg bg-white py-2 shadow",
                          route.second ? "px-3" : "px-4",
                        )}
                      >
                        {route.second ? (
                          <TwoStops row={row} stops={route.stops} />
                        ) : (
                          <SingleStop item={item} />
                        )}
                        {route.value.endsWith("-liesing") &&
                          item.ati &&
                          !isCanceled(item) && (
                            <TrainChips
                              item={item}
                              trains={trains}
                              onSelect={showTrains}
                            />
                          )}
                      </div>
                    );
                  })}
                </dl>

                {/* Load More Button */}
                {shown < 15 && hasMore && (
                  <div className="mt-4">
                    <button
                      onClick={() => handleLoadMore(route, shown)}
                      className="w-full px-6 py-3 bg-gray-800 hover:bg-gray-700 text-white rounded-lg font-medium transition-all duration-200 border border-gray-600 hover:border-gray-500 shadow-sm"
                    >
                      More
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
