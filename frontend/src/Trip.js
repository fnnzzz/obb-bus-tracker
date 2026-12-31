import {
  ArrowPathIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  HomeIcon,
  LockClosedIcon,
  MapPinIcon,
  MicrophoneIcon,
  StarIcon,
  XMarkIcon,
} from "@heroicons/react/20/solid";
import { useCallback, useEffect, useRef, useState } from "react";
import { suggestStops } from "./stops";
import { useResume } from "./useResume";
import TimeSheet, { whenLabel } from "./TimeSheet";

const PASS_KEY = "obb.trip.pass";
// the places last listed by the server, to show before it answers
const PLACES_KEY = "obb.trip.chips";
const REQUEST_TIMEOUT_MS = 45000;
const LOCATE_TIMEOUT_MS = 5000;
// how long a found position is good for: asking again may bring the permission question back
const POSITION_TTL_MS = 60000;
// after a tap on Here somebody is reading the permission question
const PERMISSION_WAIT_MS = 30000;
const TAP_MS = 400;
const MIN_CLIP_MS = 500;
const MAX_CLIP_MS = 30000;
// what a request header can carry
const PASSPHRASE = /^[\x20-\x7e]+$/;
// the area the server accepts as a starting point
const inArea = ({ latitude, longitude }) => latitude >= 46.5 && latitude <= 49.1 && longitude >= 14.5 && longitude <= 17.2;

const GENERIC_ERROR = "Something went wrong, try again.";
const ERRORS = {
  auth: "Wrong passphrase, enter it again.",
  no_place: "Couldn't find that place, try another name.",
  budget: "This month's AI budget is used up. The places above still work.",
  busy: "The service is busy, try again.",
  routing: "Couldn't get journeys, try again.",
  not_configured: "Voice isn't set up yet. The places above still work.",
};
const UBAHN = { U1: "bg-red-600", U2: "bg-purple-600", U3: "bg-orange-600", U4: "bg-green-600", U6: "bg-yellow-800" };
// a line the app has no colour for still shows what kind of vehicle it is
const VEHICLE = { tram: "Tram", bus: "Bus", sbahn: "Train", ubahn: "Train", train: "Train" };
const KIND = { tram: "bg-red-600", bus: "bg-blue-800", sbahn: "bg-blue-600", train: "bg-slate-700" };
// how often "leave in N min" is brought up to date
const TICK_MS = 20000;
// further away than this, the clock time says more than a countdown
const COUNTDOWN_MAX_MIN = 90;
// once some have left and this few are to choose from, the question is asked again
const FEW_JOURNEYS = 3;
// an answer younger than this is not asked for again by itself
const ANSWER_AGE_MS = 30000;
// the page runs under the status bar of the phone
const BELOW_STATUS_BAR = { scrollMarginTop: "calc(0.75rem + env(safe-area-inset-top))" };

const clock = new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" });
// a leg without a time shows none, rather than breaking the card
const time = (iso) => (Number.isNaN(Date.parse(iso)) ? "" : clock.format(new Date(iso)));
const samePoint = (a, b) => a.lat === b.lat && a.lon === b.lon;
const sameTime = (a, b) => a?.date === b?.date && a?.time === b?.time && a?.mode === b?.mode;
const duration = (minutes) =>
  minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
const changesText = (changes) => (changes ? `${changes} ${changes === 1 ? "change" : "changes"}` : "direct");
// whole wall-clock minutes until then, negative once it has passed
const minutesUntil = (iso, now) => Math.floor(Date.parse(iso) / 60000) - Math.floor(now / 60000);
const firstRide = (journey) => journey.legs.find((leg) => leg.kind !== "walk");
// not when one leaves the door, but when the first bus or train does: until then it can be caught
const goesAt = (journey) => firstRide(journey)?.departAt ?? journey.departAt;
const hasLeft = (journey, now) => minutesUntil(goesAt(journey), now) < 0;

function stored(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // not remembered, nothing else breaks
  }
}

function storedPlaces() {
  try {
    const places = JSON.parse(stored(PLACES_KEY));
    return Array.isArray(places) ? places : [];
  } catch {
    return [];
  }
}

// null when there is no position to be had; also when the permission prompt is ignored
function currentPosition(wait = LOCATE_TIMEOUT_MS + 1000) {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => resolve(null), wait);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => done(inArea(coords) ? { lat: coords.latitude, lon: coords.longitude } : null),
      () => done(null),
      { enableHighAccuracy: false, maximumAge: 60000, timeout: LOCATE_TIMEOUT_MS },
    );
  });
}

// Press and hold records and sends on release. A short tap records until the next tap.
function useRecorder(onClip) {
  const [state, setState] = useState("idle");
  const [note, setNote] = useState(null);
  // "hold" sends on release, "tap" on the next tap; the button says which
  const [mode, setMode] = useState("hold");
  const session = useRef(null);
  const deliver = useRef(onClip);
  deliver.current = onClip;

  const finish = useCallback((send) => {
    const current = session.current;
    if (!current) return;
    session.current = null;
    clearTimeout(current.timer);
    setState("idle");
    // still waiting for the microphone: it is released as soon as it arrives
    if (!current.recorder) return;
    current.send = send && Date.now() - current.startedAt >= MIN_CLIP_MS;
    if (send && !current.send) setNote("Too short");
    current.recorder.stop();
  }, []);

  const start = useCallback(async () => {
    const current = { pressedAt: Date.now(), held: true };
    session.current = current;
    setNote(null);
    setMode("hold");
    setState("requesting");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (session.current === current) {
        session.current = null;
        setState("idle");
        setNote("Microphone blocked, type instead.");
      }
      return;
    }
    const release = () => stream.getTracks().forEach((track) => track.stop());
    if (session.current !== current) {
      release();
      return;
    }
    try {
      const chunks = [];
      const type = ["audio/webm", "audio/mp4"].find((name) => window.MediaRecorder.isTypeSupported?.(name));
      const recorder = new window.MediaRecorder(stream, type ? { mimeType: type } : undefined);
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onstop = () => {
        release();
        // not stopped from here: a call or another app took the microphone
        if (session.current === current) {
          clearTimeout(current.timer);
          session.current = null;
          setState("idle");
          setNote("Recording stopped, try again.");
          return;
        }
        if (current.send) deliver.current(new Blob(chunks, { type: recorder.mimeType }), recorder.mimeType);
      };
      recorder.start();
      current.recorder = recorder;
      current.startedAt = Date.now();
      current.timer = setTimeout(() => finish(true), MAX_CLIP_MS);
      setState("recording");
      navigator.vibrate?.(15);
    } catch {
      release();
      session.current = null;
      setState("idle");
      setNote("Couldn't record, type instead.");
    }
  }, [finish]);

  const press = useCallback(() => {
    if (session.current) finish(true); // the second tap: stop, or give up waiting
    else start();
  }, [finish, start]);

  const lift = useCallback(() => {
    const current = session.current;
    if (!current?.held) return;
    current.held = false;
    if (Date.now() - current.pressedAt < TAP_MS) {
      setMode("tap"); // keeps going
      return;
    }
    if (current.recorder) finish(true);
    else {
      finish(false);
      setNote("Hold again");
    }
  }, [finish]);

  // the browser took the pointer away; after a normal release there is nothing held
  const lost = useCallback(() => {
    if (session.current?.held) finish(false);
  }, [finish]);

  const toggle = useCallback(() => {
    press();
    if (session.current) {
      session.current.held = false;
      setMode("tap");
    }
  }, [press]);

  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState !== "visible") finish(false);
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      finish(false);
    };
  }, [finish]);

  const discard = useCallback(() => finish(false), [finish]);

  return { state, note, mode, press, lift, lost, toggle, discard };
}

// re-renders while there is something on screen that counts down
function useNow(watched) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!watched) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [watched]);
  return [now, setNow];
}

function LineBadge({ leg, colors }) {
  return (
    <span
      className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-bold text-white ${
        colors[leg.line] || UBAHN[leg.line] || KIND[leg.kind] || colors.DEFAULT
      }`}
    >
      {leg.line || leg.kind}
    </span>
  );
}

// what the family asks at the door: how long until we have to go
function Countdown({ journey, now }) {
  if (journey.cancelled) {
    return <span className="rounded bg-red-100 px-1.5 py-0.5 text-xs font-bold text-red-700">Cancelled</span>;
  }
  const left = minutesUntil(journey.departAt, now);
  if (Math.abs(left) > COUNTDOWN_MAX_MIN) return null;
  if (left < 0) {
    const goes = minutesUntil(goesAt(journey), now);
    if (goes < 0) return <span className="text-xs font-semibold text-gray-500">{`Left ${-goes} min ago`}</span>;
    const vehicle = VEHICLE[firstRide(journey)?.kind] ?? "It";
    return (
      <span className="whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-xs font-bold text-amber-800">
        {goes === 0 ? `${vehicle} leaves now` : `${vehicle} leaves in ${goes} min`}
      </span>
    );
  }
  return (
    <span
      className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-bold ${
        left <= 2 ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"
      }`}
    >
      {left === 0 ? "Leave now" : `Leave in ${left} min`}
    </span>
  );
}

function Journey({ journey, colors, now, open, onToggle }) {
  const rides = journey.legs.filter((leg) => leg.kind !== "walk");
  const late = Math.max(0, ...rides.map((leg) => leg.delayMin || 0));
  const wait = waiting(journey.legs);
  const risky = rides.find((leg) => leg.risky);
  const faded = journey.cancelled || hasLeft(journey, now);
  return (
    <div className={`rounded-lg bg-white text-gray-900 shadow ${faded ? "opacity-70" : ""}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="block w-full rounded-lg px-4 py-3 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        <span className="flex items-baseline justify-between gap-2">
          <span className={`text-xl font-semibold tabular-nums ${journey.cancelled ? "line-through" : ""}`}>
            {time(journey.departAt)} → {time(journey.arriveAt)}
          </span>
          <span className="whitespace-nowrap text-base font-semibold">{duration(journey.minutes)}</span>
        </span>
        <span className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <span className="flex min-w-0 flex-wrap items-center gap-0.5">
            {rides.length === 0 && <span className="text-xs font-semibold text-gray-600">On foot</span>}
            {rides.map((leg, index) => (
              <span key={index} className="flex items-center gap-0.5">
                {index > 0 && <ChevronRightIcon className="h-3.5 w-3.5 text-gray-400" aria-hidden="true" />}
                <LineBadge leg={leg} colors={colors} />
              </span>
            ))}
          </span>
          <Countdown journey={journey} now={now} />
        </span>
        <span className="mt-1.5 flex items-center justify-between gap-2 text-xs text-gray-500">
          <span>
            {changesText(journey.changes)} <span className="whitespace-nowrap">· walk {journey.walkMinutes} min</span>
            {wait > 0 && (
              <>
                {" "}
                <span className="whitespace-nowrap">· wait {wait} min</span>
              </>
            )}
            {late > 0 && (
              <>
                {" "}
                <span className="whitespace-nowrap font-semibold text-red-600">· {late} min late</span>
              </>
            )}
          </span>
          <ChevronDownIcon
            className={`h-5 w-5 flex-shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
        {risky && (
          <span className="mt-1.5 flex items-center gap-1.5 rounded bg-amber-100 px-2 py-1 text-xs font-bold text-amber-800">
            <ExclamationTriangleIcon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{`Risky change: ${risky.changeMin} min at ${risky.from}`}</span>
          </span>
        )}
      </button>
      {open && (
        <ol className="space-y-2.5 border-t border-gray-100 px-4 py-3 text-sm">
          {journey.legs.map((leg, index) =>
            leg.kind === "walk" ? (
              <li key={index} className="flex gap-3 text-gray-500">
                <span className="w-11 flex-shrink-0 tabular-nums">{time(leg.departAt)}</span>
                <span className="min-w-0 break-words">{`Walk ${leg.minutes} min to ${leg.to}`}</span>
              </li>
            ) : (
              <li key={index} className="flex gap-3">
                <span className="w-11 flex-shrink-0 font-semibold tabular-nums">{time(leg.departAt)}</span>
                <span className="min-w-0 flex-1">
                  {leg.changeMin !== undefined && (
                    <span className={`mb-0.5 block text-xs ${leg.risky ? "font-bold text-amber-700" : "text-gray-500"}`}>
                      {`Change: ${leg.changeMin} min${leg.risky ? ", risky" : ""}`}
                    </span>
                  )}
                  <span className="flex items-baseline gap-2">
                    <LineBadge leg={leg} colors={colors} />
                    <span className="min-w-0 break-words">
                      {leg.from} → {leg.to}
                    </span>
                  </span>
                  <span className="mt-0.5 block text-xs text-gray-500">
                    {`arrives ${time(leg.arriveAt)} · ${duration(leg.minutes)}`}
                    {leg.delayMin > 0 && (
                      <span className="text-red-600">
                        {" · "}
                        <span className="font-semibold">+{leg.delayMin}</span>
                        {" min late"}
                      </span>
                    )}
                  </span>
                </span>
              </li>
            ),
          )}
          <li className="flex gap-3 font-semibold">
            <span className="w-11 flex-shrink-0 tabular-nums">{time(journey.arriveAt)}</span>
            <span>Arrive</span>
          </li>
        </ol>
      )}
    </div>
  );
}

// two lines can run at the very same times
const journeyKey = (journey) =>
  [journey.departAt, journey.arriveAt, ...journey.legs.map((leg) => leg.line)].join("|");

// the journey a block is judged by: the server marks it
const best = (block) => block.journeys.find((journey) => journey.best) ?? block.journeys[0];

// the server marks a change that may not work out
const isRisky = (journey) => journey.legs.some((leg) => leg.risky);

// minutes spent standing between one leg and the next
const waiting = (legs) =>
  Math.round(
    legs.slice(1).reduce((sum, leg, index) => sum + (Math.max(0, Date.parse(leg.departAt) - Date.parse(legs[index].arriveAt)) || 0), 0) / 60000,
  );

// leave now, in 30 min or in an hour, side by side: the whole decision without scrolling
function Glance({ blocks, onPick }) {
  const picks = blocks.map(best);
  const times = picks.filter((journey) => journey && !journey.cancelled).map((journey) => journey.minutes);
  const quickest = Math.min(...times);
  const differ = times.some((minutes) => minutes !== quickest);
  return (
    <div role="group" aria-label="Compare" className="mb-5 grid grid-cols-3 gap-2">
      {blocks.map((block, index) => {
        const journey = picks[index];
        return (
          <button
            key={block.label}
            type="button"
            onClick={() => onPick(index)}
            className="flex min-w-0 flex-col rounded-xl bg-gray-800 px-2 py-2 text-left hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{block.label}</span>
            {journey ? (
              <>
                <span
                  className={`text-lg font-semibold leading-tight text-white tabular-nums ${
                    journey.cancelled ? "line-through" : ""
                  }`}
                >
                  {time(journey.departAt)}
                </span>
                <span
                  className={`text-sm font-semibold ${
                    differ && !journey.cancelled && journey.minutes === quickest ? "text-emerald-400" : "text-gray-200"
                  }`}
                >
                  {duration(journey.minutes)}
                </span>
                <span
                  className={`text-xs ${
                    journey.cancelled ? "font-semibold text-red-300" : isRisky(journey) ? "font-semibold text-amber-300" : "text-gray-400"
                  }`}
                >
                  {journey.cancelled ? "cancelled" : isRisky(journey) ? "risky change" : changesText(journey.changes)}
                </span>
              </>
            ) : (
              <>
                <span className="text-lg font-semibold leading-tight text-gray-500">—</span>
                <span className="text-xs text-gray-400">{block.failed ? "not loaded" : block.allLeft ? "all left" : "nothing"}</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

// a card is known by its block as well: the same journey can be in two of them
const cardKey = (block, journey) => `${block.label}|${journeyKey(journey)}`;

function Blocks({ blocks, colors, now, openCards, onToggle }) {
  const sections = useRef([]);
  const signature = (journeys) => journeys.map(journeyKey).join();
  return (
    <>
      {blocks.length > 1 && (
        <Glance
          blocks={blocks}
          onPick={(index) => sections.current[index]?.scrollIntoView?.({ behavior: "smooth", block: "start" })}
        />
      )}
      {blocks.map((block, index) => {
        const previous = blocks[index - 1];
        const repeated =
          previous && block.journeys.length > 0 && signature(previous.journeys) === signature(block.journeys);
        return (
          <section
            key={block.label}
            ref={(element) => {
              sections.current[index] = element;
            }}
            className="mb-5"
            style={BELOW_STATUS_BAR}
          >
            <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-gray-200">
              <span className="min-w-0 break-words">{block.label}</span>
              <span className="h-px min-w-[1rem] flex-1 bg-gray-700" aria-hidden="true" />
            </h4>
            {block.failed && <p className="text-sm text-red-300">Couldn't load this one</p>}
            {!block.failed && block.journeys.length === 0 && (
              <p className="text-sm text-gray-400">{block.allLeft ? "All of these have left" : "No connection found"}</p>
            )}
            {repeated && <p className="mb-1.5 text-xs text-gray-400">Same as above</p>}
            <div className="grid grid-cols-1 gap-2">
              {(repeated ? [best(block)] : block.journeys).map((journey) => (
                <Journey
                  key={journeyKey(journey)}
                  journey={journey}
                  colors={colors}
                  now={now}
                  open={openCards.has(cardKey(block, journey))}
                  onToggle={() => onToggle(cardKey(block, journey))}
                />
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}

// the shape of an answer, so that nothing jumps when the real one lands
function Loading() {
  return (
    <div role="status" aria-label="Loading" className="animate-pulse">
      <div className="mb-2 h-7 w-40 rounded bg-white/10" />
      <div className="mb-4 h-4 w-56 max-w-full rounded bg-white/10" />
      <div className="mb-5 grid grid-cols-3 gap-2">
        {[0, 1, 2].map((index) => (
          <div key={index} className="h-[5.5rem] rounded-xl bg-white/10" />
        ))}
      </div>
      {[0, 1, 2].map((index) => (
        <div key={index} className="mb-2 h-24 rounded-lg bg-white/10" />
      ))}
    </div>
  );
}

function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="tabular-nums">{`0:${String(seconds).padStart(2, "0")}`}</span>;
}

const focus = "focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400";
// what cannot be pressed while a request runs looks it
const off = "disabled:opacity-50 disabled:hover:bg-transparent";
const chip = `inline-flex min-h-[2.5rem] max-w-full items-center gap-1.5 rounded-full border border-gray-600 px-3.5 py-1.5 text-left text-sm font-medium text-white hover:bg-gray-700 ${off} ${focus}`;
const field = "min-w-0 flex-1 rounded-lg border border-gray-600 bg-gray-900 px-3 py-2.5 text-white placeholder-gray-500";
const action = `rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-gray-900 disabled:opacity-50 ${focus}`;
// a place tile: Home across, then the latest and the most visited side by side
const tile = `flex min-h-[2.75rem] min-w-0 items-center gap-2 rounded-xl border border-gray-600 px-3 py-2 text-left text-sm font-medium leading-tight text-white hover:bg-gray-700 ${off} ${focus}`;
const round = `flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full border border-gray-600 text-white hover:bg-gray-700 ${off} ${focus}`;
const cross = `absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-lg text-gray-400 hover:text-white ${focus}`;
const rowLabel = "w-10 flex-shrink-0 text-xs font-semibold uppercase tracking-wide text-gray-400";
const notice = "mb-3 flex items-start gap-2 rounded-lg px-3 py-2 text-sm";

function Notice({ tone, children }) {
  const alert = tone === "error";
  return (
    <p role={alert ? "alert" : undefined} className={`${notice} ${alert ? "bg-red-950 text-red-200" : "bg-amber-950 text-amber-200"}`}>
      <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

export default function Trip({ url, home, colors, active = true }) {
  const [pass, setPass] = useState(() => {
    const value = stored(PASS_KEY) || "";
    return PASSPHRASE.test(value) ? value : "";
  });
  const [draft, setDraft] = useState("");
  const [text, setText] = useState("");
  // the list of stops is loaded with the first touch of the field; until then, or without it, nothing is suggested
  const [stops, setStops] = useState(null);
  const [typing, setTyping] = useState(false);
  const input = useRef(null);
  const [places, setPlaces] = useState(storedPlaces);
  const [fromHere, setFromHere] = useState(false);
  const [locating, setLocating] = useState(false);
  const [lost, setLost] = useState(false);
  // the time chosen on the wheels; null is now
  const [chosen, setChosen] = useState(null);
  const [choosing, setChoosing] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [choices, setChoices] = useState([]);
  const latest = useRef(0);
  // how many answers have been shown, so that a slow list of places does not undo a newer one
  const answered = useRef(0);
  const answer = useRef(null);
  const reveal = useRef(false);
  const timeButton = useRef(null);
  const position = useRef(null);
  const searching = useRef(null);
  // the last tap on From: an older search for the position no longer matters
  const origin = useRef(0);
  const [now, setNow] = useNow(active ? result : null);
  // the cards somebody reads, maybe on the way: they stay whatever happens
  const [openCards, setOpenCards] = useState(() => new Set());
  const answeredAt = useRef(0);
  const refreshing = useRef(false);
  // the answer is older than the phone's last lock
  const outdated = useRef(false);

  // the answer to a new question is brought into view; a refreshed one stays where it is being read
  useEffect(() => {
    if (!result || !reveal.current) return;
    reveal.current = false;
    answer.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [result]);

  // the server remembers where the family asks to go; the list is the same on every phone
  const keepPlaces = useCallback((next) => {
    if (!Array.isArray(next)) return;
    setPlaces(next);
    store(PLACES_KEY, JSON.stringify(next));
  }, []);

  useEffect(() => {
    if (!pass || !active) return undefined;
    const controller = new AbortController();
    const before = answered.current;
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-passphrase": pass },
      body: JSON.stringify({ list: true, places: [home] }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 401) {
          store(PASS_KEY, null);
          setPass("");
          setError(ERRORS.auth);
        } else if (response.ok) {
          const { places: next } = await response.json();
          if (answered.current === before) keepPlaces(next);
        }
      })
      // the places shown last time stay
      .catch(() => {});
    return () => controller.abort();
  }, [url, home, pass, active, keepPlaces]);

  const locate = async (wait) => {
    if (position.current && Date.now() - position.current.at < POSITION_TTL_MS) return position.current.point;
    // a question asked while Here is still looking waits for the same answer
    searching.current ??= currentPosition(wait);
    const point = await searching.current;
    searching.current = null;
    position.current = point && { point, at: Date.now() };
    return point;
  };

  // a new question; a refresh, another origin or another time is not one
  const ask = (what) => {
    reveal.current = true;
    return send({ ...what, ...(chosen && { when: chosen }) }, fromHere, { remember: true });
  };

  const post = (body, signal) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-passphrase": pass },
      body: JSON.stringify(body),
      signal,
    });

  const keepAnswer = (next) => {
    answeredAt.current = Date.now();
    outdated.current = false;
    setResult(next);
    const there = new Set(next.blocks.flatMap((block) => block.journeys.map((journey) => cardKey(block, journey))));
    setOpenCards((cards) => new Set([...cards].filter((key) => there.has(key))));
    // another time was said, or this one has passed: the row must not promise it
    setChosen((current) => (current && !sameTime(current, next.when) ? null : current));
  };

  const send = async (what, here = fromHere, extra = {}) => {
    // asking another way: whatever is being recorded is no longer the question
    if (what.audio === undefined) discard();
    latest.current += 1;
    const turn = latest.current;
    setSending(true);
    setError(null);
    setLost(false);
    const controller = new AbortController();
    let timeout;
    let status;
    try {
      const found = here ? await locate() : null;
      timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const response = await post(
        { ...what, from: found ?? { lat: home.lat, lon: home.lon }, places: [home], ...extra },
        controller.signal,
      );
      status = response.status;
      const data = await response.json();
      if (turn !== latest.current) return;
      if (data.heard) {
        setText(data.heard);
        setTyping(false);
      }
      if (!response.ok) {
        if (data.error === "auth") {
          store(PASS_KEY, null);
          setPass("");
        }
        setError(ERRORS[data.error] || `${GENERIC_ERROR} (${status})`);
        return;
      }
      // kept with the answer: it must not change when the switch above does
      keepAnswer({ ...data, fromHere: Boolean(found) });
      if (here && !found) {
        setFromHere(false);
        setLost(true);
      }
      answered.current += 1;
      keepPlaces(data.places);
      const candidates = [data.destination, ...data.others];
      // picking another candidate keeps the list; a new search replaces it
      setChoices((previous) =>
        what.to && previous.some((place) => samePoint(place, data.destination)) ? previous : candidates,
      );
    } catch {
      // what to do about it differs: wait, check the network, or report the number
      const reason = controller.signal.aborted
        ? "It took too long, try again."
        : status
          ? `${GENERIC_ERROR} (${status})`
          : "No connection, try again.";
      if (turn === latest.current) setError(reason);
    } finally {
      clearTimeout(timeout);
      if (turn === latest.current) setSending(false);
    }
  };

  const sendClip = (blob, mime) => {
    const reader = new FileReader();
    reader.onload = () => ask({ audio: String(reader.result).split(",")[1], mime });
    reader.readAsDataURL(blob);
  };

  const mic = useRecorder(sendClip);
  const { discard } = mic;
  // nothing keeps recording once the tab is left
  useEffect(() => {
    if (!active) discard();
  }, [active, discard]);
  const canRecord = Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);

  // what has left is not shown any more, except on an open card
  const blocks = (result?.blocks ?? []).map((block) => {
    const journeys = block.journeys.filter((journey) => !hasLeft(journey, now) || openCards.has(cardKey(block, journey)));
    return { ...block, journeys, allLeft: block.journeys.length > 0 && journeys.length === 0 };
  });
  const shown = blocks.flatMap((block) => block.journeys);
  const gone = (result?.blocks ?? []).flatMap((block) => block.journeys).length - shown.length;

  // Nobody is in the middle of anything, so the answer may be replaced. A trip from here would need a new
  // position, and with it maybe the permission question.
  const calm = useRef();
  calm.current = () =>
    active &&
    result &&
    !result.fromHere &&
    // a chosen time that could not be asked for yet would be lost
    (!chosen || sameTime(chosen, result.when)) &&
    !sending &&
    !typing &&
    !choosing &&
    mic.state === "idle" &&
    openCards.size === 0 &&
    // somebody may be walking to the stop
    !shown.some((journey) => minutesUntil(journey.departAt, Date.now()) <= 0 && !hasLeft(journey, Date.now()));

  // The same question once more, without a sign of it: no grey answer, no error, nothing interrupted.
  const refreshQuietly = async () => {
    if (refreshing.current || !calm.current()) return;
    refreshing.current = true;
    const turn = latest.current;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await post(
        { to: result.destination, when: result.when ?? undefined, from: { lat: home.lat, lon: home.lon }, places: [home] },
        controller.signal,
      );
      if (!response.ok) return;
      const data = await response.json();
      if (turn !== latest.current || !calm.current()) return;
      // a question that failed has left this set
      reveal.current = false;
      const before = (label) => result.blocks.find((block) => block.label === label);
      keepAnswer({
        ...data,
        fromHere: false,
        blocks: data.blocks.map((block) => (block.failed ? before(block.label) ?? block : block)),
      });
    } catch {
      // the next tick tries again
    } finally {
      clearTimeout(timeout);
      refreshing.current = false;
    }
  };
  const keepFresh = useRef();
  keepFresh.current = () => {
    const few = gone > 0 && shown.length <= FEW_JOURNEYS;
    if (outdated.current || (few && Date.now() - answeredAt.current > ANSWER_AGE_MS)) refreshQuietly();
  };
  // with every tick of the countdowns
  useEffect(() => keepFresh.current(), [now]);

  useResume(() => {
    if (result && Date.now() - answeredAt.current > ANSWER_AGE_MS) outdated.current = true;
    setNow(Date.now());
    keepFresh.current();
  });

  if (!pass) {
    return (
      <form
        className="mt-6 rounded-2xl bg-gray-800 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          const value = draft.trim();
          if (!value) return;
          if (!PASSPHRASE.test(value)) {
            setError("Only Latin letters, digits and signs. Check the keyboard.");
            return;
          }
          store(PASS_KEY, value);
          setPass(value);
          setDraft("");
          setError(null);
        }}
      >
        <div className="mb-3 flex items-center gap-3">
          <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-gray-700">
            <LockClosedIcon className="h-5 w-5 text-white" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h3 className="font-semibold text-white">Family passphrase</h3>
            <p className="text-sm text-gray-400">Asked once, then kept on this phone.</p>
          </div>
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        <input
          type="password"
          aria-label="Passphrase"
          placeholder="Passphrase"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className={`${field} mb-3 block w-full`}
        />
        <button type="submit" className={`${action} w-full py-3`}>
          Save passphrase
        </button>
      </form>
    );
  }

  const suggestions = typing && !sending && stops ? suggestStops(text, stops) : [];
  const loadStops = () => {
    if (!stops) import("./stops.json").then((list) => setStops(list.default)).catch(() => {});
  };

  const destination = result?.destination;
  const recording = mic.state === "recording";
  // two branches of one chain are told apart by their street
  const label = (place) =>
    place.detail && places.some((other) => other !== place && other.name === place.name)
      ? `${place.name}, ${place.detail.split(",")[0]}`
      : place.name;

  const again = (here = fromHere, when = chosen ?? result.when) =>
    send({ to: result.destination, when: when ?? undefined }, here);

  const startFrom = async (here) => {
    if (here === fromHere) return;
    origin.current += 1;
    const tap = origin.current;
    setFromHere(here);
    setLost(false);
    setLocating(here);
    if (here) {
      const question = latest.current;
      const found = await locate(PERMISSION_WAIT_MS);
      if (tap !== origin.current) return;
      setLocating(false);
      // a question asked in the meantime has waited for the position itself
      if (question !== latest.current) return;
      if (!found) {
        setFromHere(false);
        setLost(true);
        return;
      }
    }
    if (result && result.fromHere !== here) again(here);
  };

  const chooseTime = (when) => {
    setChoosing(false);
    setChosen(when);
    if (result && !sameTime(when, result.when)) again(fromHere, when);
  };

  return (
    <div className={canRecord ? "pb-36" : "pb-2"}>
      <div className="mb-3 rounded-2xl bg-gray-800 p-3">
        <div className="flex items-center gap-2">
          <span className={rowLabel}>From</span>
          <div role="group" aria-label="Start from" className="grid min-w-0 flex-1 grid-cols-2 gap-1 rounded-lg bg-gray-900 p-1">
            {[
              [true, "Here", "From here"],
              [false, "Home", "From home"],
            ].map(([here, label, name]) => (
              <button
                key={label}
                type="button"
                aria-label={name}
                aria-pressed={fromHere === here}
                disabled={sending}
                onClick={() => startFrom(here)}
                className={`rounded-md py-2 text-sm font-medium ${focus} ${
                  fromHere === here ? "bg-white text-gray-900 shadow-sm" : "text-gray-400 hover:text-white"
                }`}
              >
                {here && locating ? "Locating…" : label}
              </button>
            ))}
          </div>
        </div>
        <form
          className="relative mt-2 flex items-center gap-2"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setTyping(false);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            setTyping(false);
            if (text.trim()) ask({ text: text.trim() });
          }}
        >
          <span className={rowLabel}>To</span>
          <div className="relative flex min-w-0 flex-1">
            <input
              ref={input}
              aria-label="Where to"
              placeholder="Where to?"
              enterKeyHint="go"
              maxLength={300}
              value={text}
              autoComplete="off"
              onFocus={loadStops}
              onChange={(event) => {
                setText(event.target.value);
                setTyping(true);
              }}
              onKeyDown={(event) => event.key === "Escape" && setTyping(false)}
              className={`${field} ${text ? "pr-11" : ""}`}
            />
            {text && (
              <button
                type="button"
                aria-label="Clear"
                // the keyboard stays as it was: up while typing, down after speaking
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setText("")}
                className={cross}
              >
                <XMarkIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
          </div>
          <button type="submit" disabled={sending} aria-label="Go" className={`${action} flex-shrink-0 px-3`}>
            <ArrowRightIcon className="h-5 w-5" aria-hidden="true" />
          </button>
          {suggestions.length > 0 && (
            // over what is below, so that nothing moves while typing
            <ul
              aria-label="Stops"
              className="absolute inset-x-0 top-full z-20 mt-1 divide-y divide-gray-700 overflow-hidden rounded-lg border border-gray-600 bg-gray-900 shadow-xl"
            >
              {suggestions.map((stop) => (
                <li key={`${stop.name}${stop.lat}`}>
                  <button
                    type="button"
                    // the field must not lose the focus before the tap counts
                    onPointerDown={(event) => event.preventDefault()}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setText(stop.name);
                      setTyping(false);
                      input.current?.blur();
                      ask({ to: { ...stop, detail: "Stop" } });
                    }}
                    className={`flex min-h-[2.75rem] w-full items-center gap-2 px-3 py-2 text-left text-sm text-white active:bg-gray-700 ${focus}`}
                  >
                    <MapPinIcon className="h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden="true" />
                    <span className="min-w-0 break-words">{stop.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </form>
        <div className="mt-2 flex items-center gap-2">
          <span className={rowLabel}>When</span>
          <div className="relative flex min-w-0 flex-1">
            <button
              ref={timeButton}
              type="button"
              aria-label={`When: ${chosen ? whenLabel(chosen) : "Now"}`}
              aria-haspopup="dialog"
              disabled={sending}
              onClick={() => setChoosing(true)}
              className={`flex min-h-[2.75rem] min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-gray-600 bg-gray-900 px-3 text-left text-white ${off} ${focus}`}
            >
              <span className="min-w-0 truncate">{chosen ? whenLabel(chosen) : "Now"}</span>
              {!chosen && <ChevronDownIcon className="h-5 w-5 flex-shrink-0 text-gray-400" aria-hidden="true" />}
            </button>
            {chosen && (
              <button type="button" aria-label="Clear time" disabled={sending} onClick={() => chooseTime(null)} className={`${cross} ${off}`}>
                <XMarkIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
      {choosing && (
        <TimeSheet
          value={chosen ?? result?.when}
          onDone={chooseTime}
          onClose={() => {
            setChoosing(false);
            timeButton.current?.focus();
          }}
        />
      )}

      <div role="group" aria-label="Places" className="mb-4 grid grid-cols-2 gap-2">
        {[home, ...places].map((place) => {
          const Icon = place === home ? HomeIcon : place.kind === "frequent" ? StarIcon : ClockIcon;
          const { name, detail, lat, lon } = place;
          return (
            <button key={`${name}${lat}${lon}`} type="button" className={place === home ? `${tile} col-span-2` : tile}
              // a second tap would count a second visit
              disabled={sending}
              onClick={() => {
                // what was typed or heard before is not what is being asked now
                setText("");
                ask({ to: place === home ? home : { name, detail, lat, lon } });
              }}
            >
              <Icon className="h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden="true" />
              <span className="min-w-0 break-words">{label(place)}</span>
            </button>
          );
        })}
      </div>

      {error && <Notice tone="error">{error}</Notice>}
      {lost && <Notice>Couldn't get your position, starting from home. Allow location for this app, then tap Here again.</Notice>}
      {sending && !canRecord && <p className="mb-3 text-sm text-gray-400">Working…</p>}

      {!result && sending && <Loading />}

      {!result && !sending && !error && (
        <div className="px-2 py-8 text-center">
          <p className="text-lg font-semibold text-white">Where are we going?</p>
          <p className="mt-1 text-sm text-gray-400">
            {canRecord ? "Say the place, and a time if it matters." : "Type the place, and a time if it matters."}
          </p>
          <ul className="mt-4 space-y-1.5 text-sm text-gray-300">
            <li>“Hofburg”</li>
            <li>“Donauzentrum by 18:00”</li>
            <li>“Karlsplatz, leaving in 20 minutes”</li>
          </ul>
        </div>
      )}

      {result && (
        <div
          ref={answer}
          aria-busy={sending}
          className={`transition-opacity ${sending ? "opacity-50" : ""}`}
          style={BELOW_STATUS_BAR}
        >
          <div className="mb-3">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
                  {result.fromHere ? "From where you are to" : "From home to"}
                </p>
                <h3 className="break-words text-xl font-semibold leading-tight text-white">{destination.name}</h3>
                {destination.detail && <p className="break-words text-sm text-gray-400">{destination.detail}</p>}
              </div>
              <button
                type="button"
                aria-label="Refresh"
                className={round}
                // it would ask for this destination again and throw away the answer on its way
                disabled={sending}
                onClick={() => again()}
              >
                <ArrowPathIcon className={`h-5 w-5 ${sending ? "animate-spin" : ""}`} aria-hidden="true" />
              </button>
            </div>
            {choices.length > 1 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <span className="text-xs text-gray-400">Not this one?</span>
                {choices
                  .filter((place) => !samePoint(place, destination))
                  .map((place) => (
                    <button
                      key={`${place.lat}${place.lon}`}
                      type="button"
                      className={chip}
                      disabled={sending}
                      onClick={() =>
                        send({ to: place, when: chosen ?? result.when }, fromHere, {
                          remember: true,
                          // the one shown first was not meant
                          instead: { name: destination.name, lat: destination.lat, lon: destination.lon },
                        })
                      }
                    >
                      <span className="min-w-0 break-words">{place.name}</span>
                    </button>
                  ))}
              </div>
            )}
          </div>
          {!result.timeUnderstood && <Notice>Time not understood, showing from now.</Notice>}
          {result.notice === "time_passed" && <Notice>That time has passed, showing from now.</Notice>}
          <Blocks
            blocks={blocks}
            colors={colors}
            now={now}
            openCards={openCards}
            onToggle={(key) =>
              setOpenCards((cards) => {
                const next = new Set(cards);
                if (!next.delete(key)) next.add(key);
                return next;
              })
            }
          />
          <p className="text-center text-xs text-gray-500">Routes: Wiener Linien, ÖBB · Places: © OpenStreetMap · Stops: Stadt Wien, data.wien.gv.at</p>
        </div>
      )}

      {canRecord && (
        // under the thumb, whatever the page is scrolled to
        <div className="pointer-events-none fixed inset-x-0 bottom-0 z-10 bg-gradient-to-t from-gray-900 via-gray-900 to-transparent pt-6">
          <div
            className="pointer-events-auto mx-auto px-3"
            style={{ maxWidth: 400, paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}
          >
            <div className="flex min-h-[1.75rem] items-center justify-center pb-1 text-center text-sm text-gray-300">
              {recording && mic.mode === "tap" ? (
                <button type="button" className={`rounded px-2 underline ${focus}`} onClick={mic.discard}>
                  Cancel
                </button>
              ) : (
                mic.note
              )}
            </div>
            <button
              type="button"
              data-testid="mic"
              disabled={sending}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture?.(event.pointerId);
                mic.press();
              }}
              onPointerUp={mic.lift}
              onPointerCancel={mic.lost}
              onLostPointerCapture={mic.lost}
              onContextMenu={(event) => event.preventDefault()}
              // keyboard only: pointer presses are handled above
              onClick={(event) => event.detail === 0 && mic.toggle()}
              style={{ WebkitTouchCallout: "none" }}
              className={`flex h-[4.5rem] w-full select-none touch-none items-center justify-center gap-3 rounded-2xl px-4 shadow-lg transition-colors ${focus} ${
                sending
                  ? "bg-gray-700 text-gray-300"
                  : recording
                    ? "bg-red-600 text-white"
                    : "bg-white text-gray-900"
              }`}
            >
              {sending ? (
                <>
                  <ArrowPathIcon className="h-6 w-6 animate-spin" aria-hidden="true" />
                  <span className="text-lg font-semibold">Working…</span>
                </>
              ) : recording ? (
                <>
                  <span className="relative flex h-3 w-3 flex-shrink-0" aria-hidden="true">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75 motion-reduce:animate-none" />
                    <span className="relative inline-flex h-3 w-3 rounded-full bg-white" />
                  </span>
                  <span className="flex flex-col text-left leading-tight">
                    <span className="text-lg font-semibold">
                      Speak now <Elapsed />
                    </span>
                    <span className="text-xs text-red-100">{mic.mode === "tap" ? "Tap to send" : "Release to send"}</span>
                  </span>
                </>
              ) : mic.state === "requesting" ? (
                <span className="text-lg font-semibold">Starting…</span>
              ) : (
                <>
                  <MicrophoneIcon className="h-7 w-7 flex-shrink-0" aria-hidden="true" />
                  <span className="flex flex-col text-left leading-tight">
                    <span className="text-lg font-semibold">Hold to talk</span>
                    <span className="text-xs text-gray-500">or tap, and tap again to send</span>
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
