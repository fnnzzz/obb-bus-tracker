// Stops to suggest while a destination is typed. Addresses are never suggested: a number in the text means one.
const MOST = 4;
const LEAST_LETTERS = 2;

const words = (value) =>
  value
    .toLowerCase()
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const index = new WeakMap();
const indexed = (stops) => {
  if (!index.has(stops)) index.set(stops, stops.map(([name, lat, lon]) => ({ name, lat, lon, words: words(name) })));
  return index.get(stops);
};

export function suggestStops(text, stops) {
  if (/\d/.test(text)) return [];
  const [first, ...rest] = words(text);
  const typed = first === "wien" && rest.length ? rest : [first, ...rest].filter(Boolean);
  if (typed.join("").length < LEAST_LETTERS) return [];
  const begins = (stop) => typed.every((word, at) => stop.words[at]?.startsWith(word));
  return indexed(stops)
    .filter((stop) => typed.every((word) => stop.words.some((known) => known.startsWith(word))))
    .map((stop) => ({ stop, rank: begins(stop) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.stop.name.length - b.stop.name.length)
    .slice(0, MOST)
    .map(({ stop: { name, lat, lon } }) => ({ name, lat, lon }));
}
