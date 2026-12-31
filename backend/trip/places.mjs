// Venue names are searched on OpenStreetMap; the Wiener Linien stop finder is the fallback.
const BOX = { minLat: 48.0, maxLat: 48.35, minLon: 16.1, maxLon: 16.65 }; // Vienna and the towns around it
const inBox = (lat, lon) => lat >= BOX.minLat && lat <= BOX.maxLat && lon >= BOX.minLon && lon <= BOX.maxLon;
const FILLER = new Set(['am', 'at', 'an', 'bei', 'near', 'beim', 'біля', 'на', 'у', 'в']);
const SEARCH_DEADLINE_MS = 9000; // for all requests of one search together
const politePause = () => new Promise((resolve) => setTimeout(resolve, 1100)); // Nominatim allows one request a second

const around = ({ lat, lon }) => ({ minLat: lat - 0.008, maxLat: lat + 0.008, minLon: lon - 0.012, maxLon: lon + 0.012 });
const distance = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos((a.lat * Math.PI) / 180));

const plain = (value) => value.toLowerCase().replaceAll('ß', 'ss').normalize('NFKD').replace(/[^a-z0-9а-яіїєґ]+/g, '');
const covers = (candidate, text) => {
  const known = plain(`${candidate.name} ${candidate.detail}`);
  return text
    .split(/\s+/)
    .map((word) => plain(word.replace(/['’]s$/i, '')))
    .filter((word) => word.length >= 3)
    .every((word) => known.includes(word));
};

async function getJson(fetch, url, headers, signal) {
  const response = await fetch(url, { headers, signal });
  if (!response.ok) throw new Error('search');
  return response.json();
}

async function searchMap(fetch, text, signal, box = BOX, limit = 3) {
  const query = new URLSearchParams({
    q: text,
    format: 'jsonv2',
    limit: String(limit),
    countrycodes: 'at',
    viewbox: `${box.minLon},${box.maxLat},${box.maxLon},${box.minLat}`,
    bounded: '1',
    addressdetails: '1',
  });
  const found = await getJson(
    fetch,
    `https://nominatim.openstreetmap.org/search?${query}`,
    { 'user-agent': 'obb-trip-planner', 'accept-language': 'de' },
    signal,
  );
  return found.map((place) => {
    const address = place.address ?? {};
    const street = [address.road, address.house_number].filter(Boolean).join(' ');
    const area = address.suburb ?? address.city_district ?? address.town ?? address.village ?? address.city;
    return {
      name: place.name || street || place.display_name.split(',')[0], // a plain address has no name, and starts with its number
      detail: [place.name && street, area?.replace(/^Katastralgemeinde\s+/, '')].filter(Boolean).join(', '),
      lat: Number(place.lat),
      lon: Number(place.lon),
    };
  });
}

async function searchStops(fetch, text, signal) {
  const query = new URLSearchParams({ outputFormat: 'rapidJSON', coordOutputFormat: 'WGS84[dd.ddddd]', type_sf: 'any', name_sf: text });
  const data = await getJson(fetch, `https://www.wienerlinien.at/ogd_routing/XML_STOPFINDER_REQUEST?${query}`, undefined, signal);
  return (data.locations ?? [])
    .filter((stop) => stop.coord && inBox(stop.coord[0], stop.coord[1]))
    .sort((a, b) => (b.matchQuality ?? 0) - (a.matchQuality ?? 0))
    .map((stop) => ({ name: stop.disassembledName || stop.name, detail: stop.name, lat: stop.coord[0], lon: stop.coord[1] }))
    .filter((stop) => covers(stop, text)) // it happily returns any "McDonald" for "McDonald's Karlsplatz"
    .slice(0, 3);
}

// "McDonald's Karlsplatz": find the landmark in the last word or two, then the rest around it.
async function searchNear(fetch, text, signal, pause) {
  const words = text.split(/\s+/);
  for (const size of [1, 2]) {
    if (words.length <= size) break;
    const head = words.slice(0, -size);
    while (head.length && FILLER.has(head[head.length - 1].toLowerCase())) head.pop();
    if (!head.length) continue;
    await pause();
    const [landmark] = await searchMap(fetch, words.slice(-size).join(' '), signal);
    if (!landmark) continue;
    await pause();
    const found = await searchMap(fetch, head.join(' '), signal, around(landmark), 8);
    if (found.length) return found.sort((a, b) => distance(a, landmark) - distance(b, landmark)).slice(0, 3);
  }
  return [];
}

// Up to three candidates, best first. Throws only when neither service could be asked.
export async function findPlaces(fetch, text, options) {
  const found = await search(fetch, text, options);
  // the app sends a chosen candidate back, and a request takes names up to 100 characters
  return found.map((place) => ({ ...place, name: place.name.slice(0, 100) }));
}

async function search(fetch, text, { pause = politePause, deadlineMs = SEARCH_DEADLINE_MS } = {}) {
  const signal = AbortSignal.timeout(deadlineMs);
  const mapped = await searchMap(fetch, text, signal).catch(() => null);
  if (mapped?.length) return mapped;
  const stops = await searchStops(fetch, text, signal).catch(() => null);
  if (stops?.length) return stops;
  const near = await searchNear(fetch, text, signal, pause).catch(() => []);
  if (near.length) return near;
  if (!mapped && !stops) throw new Error('search');
  return [];
}
