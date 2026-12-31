// Time rules live in code: the model only reports what was said.
export const ZONE = 'Europe/Vienna';
const GRACE_MS = 5 * 60000;
const wallClock = new Intl.DateTimeFormat('sv-SE', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export function viennaDateTime(instant) {
  const [date, time] = wallClock.format(instant).split(' ');
  return { date, time };
}

export function viennaInstant(date, time) {
  const asUtc = Date.parse(`${date}T${time}:00Z`);
  const offsetAt = (ms) => {
    const shown = viennaDateTime(new Date(ms));
    return Date.parse(`${shown.date}T${shown.time}:00Z`) - ms;
  };
  // the second pass corrects the hours around a daylight saving change
  return new Date(asUtc - offsetAt(asUtc - offsetAt(asUtc)));
}

export const nextDay = (date) => new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const isTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value ?? '');

const WAKING_HOUR = 5; // nobody means the hours before

// "at seven": the reading that comes next, of the morning and the evening one
function nextReading(time, now) {
  const [hour, minute] = time.split(':');
  const clock = viennaDateTime(now).time;
  const readings = [hour % 12, (hour % 12) + 12].filter((h) => h >= WAKING_HOUR).map((h) => `${String(h).padStart(2, '0')}:${minute}`);
  return readings.find((reading) => reading > clock) ?? readings[0]; // all past: the first one tomorrow
}

// `when: null` means "leaving now": the answer then shows now, +30 and +60.
export function resolveWhen(said, now) {
  const date = isDate(said?.date) ? said.date : null;
  const mode = said?.mode === 'depart' ? 'depart' : 'arrive';
  const today = viennaDateTime(now).date;
  let time = isTime(said?.time) ? said.time : null;
  if (time && said.dayHalf === 'unsaid' && (!date || date === today)) time = nextReading(time, now);

  if (!time) {
    if (!date || date === today) return { when: null };
    if (date < today) return { when: null, passed: true };
    return { when: { date, time: '12:00', mode: 'depart' } };
  }

  const msPast = (day) => now.getTime() - viennaInstant(day, time).getTime();
  if (mode === 'depart' && (date === null || date === today)) {
    const past = msPast(today);
    if (past >= 0 && past <= GRACE_MS) return { when: null };
  }
  if (date === null) return { when: { date: msPast(today) > 0 ? nextDay(today) : today, time, mode } };
  if (msPast(date) > GRACE_MS) return { when: null, passed: true };
  return { when: { date, time, mode } };
}
