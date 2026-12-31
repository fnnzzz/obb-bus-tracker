import { useEffect, useLayoutEffect, useRef, useState } from "react";

const ROW = 40; // px, the height of one line of a wheel
const STEP_MIN = 15;
const DAYS = 7;
const DAY_MS = 86400000;
// the family travels in Vienna, whatever the phone's clock is set to
const wallClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Vienna",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

const viennaTime = (ms) => {
  const [date, time] = wallClock.format(ms).split(" ");
  return { date, time };
};
const noon = (date) => Date.parse(`${date}T12:00:00Z`);
const addDays = (date, days) => new Date(noon(date) + days * DAY_MS).toISOString().slice(0, 10);
const two = (number) => String(number).padStart(2, "0");
const range = (count, make) => Array.from({ length: count }, (_, index) => make(index));

const HOURS = range(24, (hour) => ({ value: two(hour), label: two(hour) }));
const MINUTES = range(60 / STEP_MIN, (index) => ({ value: two(index * STEP_MIN), label: two(index * STEP_MIN) }));
export const MODES = [
  ["depart", "Leave at"],
  ["arrive", "Arrive by"],
];

function dayLabel(date) {
  const { date: today } = viennaTime(Date.now());
  if (date === today) return "Today";
  if (date === addDays(today, 1)) return "Tomorrow";
  return weekday.format(noon(date)).replace(",", "");
}

export function whenLabel({ date, time, mode }) {
  const day = dayLabel(date);
  const said = day === "Today" || day === "Tomorrow" ? day.toLowerCase() : day;
  return `${MODES.find(([key]) => key === mode)[1]} ${time}, ${said}`;
}

const isPast = (date, time) => {
  const now = viennaTime(Date.now());
  return `${date} ${time}` < `${now.date} ${now.time}`;
};

// where the wheels stand when they open: the time in use, or the next quarter of an hour
function starting(when) {
  if (when && !isPast(when.date, when.time) && when.date <= addDays(viennaTime(Date.now()).date, DAYS - 1)) {
    const [hour, minute] = when.time.split(":").map(Number);
    const total = Math.min(Math.ceil((hour * 60 + minute) / STEP_MIN) * STEP_MIN, 24 * 60 - STEP_MIN);
    return { date: when.date, hour: two(Math.floor(total / 60)), minute: two(total % 60), mode: when.mode };
  }
  const quarter = STEP_MIN * 60000;
  const { date, time } = viennaTime(Math.ceil(Date.now() / quarter) * quarter);
  const [hour, minute] = time.split(":");
  return { date, hour, minute, mode: when?.mode ?? "depart" };
}

// A drum like the one on an iPhone: it snaps, and the row in the middle is the choice.
function Wheel({ label, options, value, onChange, className = "" }) {
  const box = useRef(null);
  const index = Math.max(0, options.findIndex((option) => option.value === value));

  // a choice made without a finger moves the drum; one made by scrolling is there already
  useLayoutEffect(() => {
    const element = box.current;
    if (Math.round(element.scrollTop / ROW) !== index) element.scrollTop = index * ROW;
  }, [index]);

  const choose = (next) => {
    const held = Math.min(options.length - 1, Math.max(0, next));
    if (held !== index) onChange(options[held].value);
  };

  return (
    <div
      ref={box}
      role="spinbutton"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={options.length - 1}
      aria-valuenow={index}
      aria-valuetext={options[index].label}
      onScroll={(event) => choose(Math.round(event.currentTarget.scrollTop / ROW))}
      onKeyDown={(event) => {
        const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
        if (!by) return;
        event.preventDefault();
        choose(index + by);
      }}
      className={`relative snap-y snap-mandatory touch-pan-y overflow-y-auto overscroll-contain rounded-lg [scrollbar-width:none] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 [&::-webkit-scrollbar]:hidden ${className}`}
      style={{ height: ROW * 5, paddingTop: ROW * 2, paddingBottom: ROW * 2 }}
    >
      {options.map((option, position) => {
        const away = position - index;
        const far = Math.min(2, Math.abs(away));
        return (
          <div
            key={option.value}
            onClick={() => choose(position)}
            className={`flex cursor-pointer select-none snap-center items-center justify-center whitespace-nowrap text-xl tabular-nums transition-[transform,opacity] duration-100 ${
              away === 0 ? "font-semibold text-white" : "text-gray-300"
            }`}
            style={{
              height: ROW,
              opacity: [1, 0.55, 0.25][far],
              transform: `perspective(240px) rotateX(${Math.sign(away) * far * -24}deg)`,
            }}
          >
            {option.label}
          </div>
        );
      })}
    </div>
  );
}

const focus = "focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400";

export default function TimeSheet({ value, onDone, onClose }) {
  const [picked, setPicked] = useState(() => starting(value));
  const sheet = useRef(null);
  const today = viennaTime(Date.now()).date;
  const days = range(DAYS, (index) => addDays(today, index)).map((date) => ({ value: date, label: dayLabel(date) }));
  const time = `${picked.hour}:${picked.minute}`;
  const past = isPast(picked.date, time);
  const set = (field) => (next) => setPicked((current) => ({ ...current, [field]: next }));

  useEffect(() => {
    sheet.current.focus();
    // the page behind must not move with the drums
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
    };
  }, []);

  return (
    <div className="fixed inset-0 z-20 flex items-end justify-center">
      <div className="absolute inset-0 bg-black/60" aria-hidden="true" onClick={onClose} />
      <div
        ref={sheet}
        role="dialog"
        aria-modal="true"
        aria-label="Choose a time"
        tabIndex={-1}
        onKeyDown={(event) => event.key === "Escape" && onClose()}
        className="relative w-full rounded-t-3xl bg-gray-800 px-4 pt-4 shadow-2xl focus:outline-none"
        style={{ maxWidth: 430, paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
      >
        <div role="group" aria-label="Leave or arrive" className="grid grid-cols-2 gap-1 rounded-lg bg-gray-900 p-1">
          {MODES.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={picked.mode === mode}
              onClick={() => set("mode")(mode)}
              className={`min-h-[2.75rem] rounded-md text-sm font-medium ${focus} ${
                picked.mode === mode ? "bg-white text-gray-900 shadow-sm" : "text-gray-400"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative my-3 flex gap-1">
          <div
            className="pointer-events-none absolute inset-x-0 rounded-xl bg-gray-700/70"
            style={{ top: ROW * 2, height: ROW }}
            aria-hidden="true"
          />
          <Wheel label="Day" options={days} value={picked.date} onChange={set("date")} className="flex-[2]" />
          <Wheel label="Hour" options={HOURS} value={picked.hour} onChange={set("hour")} className="flex-1" />
          <Wheel label="Minute" options={MINUTES} value={picked.minute} onChange={set("minute")} className="flex-1" />
        </div>

        <p role="status" className="min-h-[1.25rem] pb-2 text-center text-sm text-amber-200">
          {past && "That time has passed"}
        </p>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onClose}
            className={`min-h-[3rem] rounded-xl border border-gray-600 font-semibold text-white ${focus}`}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={past}
            onClick={() => onDone({ date: picked.date, time, mode: picked.mode })}
            className={`min-h-[3rem] rounded-xl bg-white font-semibold text-gray-900 disabled:opacity-50 ${focus}`}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
