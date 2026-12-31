// Writes src/stops.json, the stops the Trip tab suggests: [name, lat, lon].
// Run it when the network changes: node scripts/stops.mjs
// Source: Stadt Wien, data.wien.gv.at (Wiener Linien stops, CC BY 4.0).
import { writeFileSync } from "node:fs";

const SOURCE = "https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-haltestellen.csv";

// not on that list: stations around the city
const AROUND = [
  ["Perchtoldsdorf Bahnhof", 48.123, 16.2856],
  ["Brunn-Maria Enzersdorf Bahnhof", 48.1051, 16.2881],
  ["Mödling Bahnhof", 48.0856, 16.2955],
  ["Baden Bahnhof", 48.0041, 16.2427],
  ["Wiener Neustadt Hauptbahnhof", 47.8113, 16.2336],
  ["Flughafen Wien", 48.1206, 16.5637],
  ["Klosterneuburg-Kierling Bahnhof", 48.3097, 16.3263],
];

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`stop list: ${response.status}`);
const [, ...lines] = (await response.text()).trim().split(/\r?\n/);

const stops = new Map(AROUND.map((stop) => [stop[0], stop]));
for (const line of lines) {
  const [, text, , , lon, lat] = line.split(";");
  const name = text.trim().replace(/^Bhf\. ([^,]+)/, "$1 Bahnhof");
  const [y, x] = [lat, lon].map((value) => Math.round(Number(value) * 10000) / 10000);
  // "(AST)..." are places an on-call taxi stops at
  if (name.startsWith("(")) continue;
  // a few have a position far away from the city
  if (y > 47.9 && y < 48.45 && x > 16 && x < 16.8 && !stops.has(name)) stops.set(name, [name, y, x]);
}
if (stops.size < 1500) throw new Error(`only ${stops.size} stops, the source has changed`);

const sorted = [...stops.values()].sort((a, b) => a[0].localeCompare(b[0], "de"));
writeFileSync(new URL("../src/stops.json", import.meta.url), `[\n${sorted.map((stop) => JSON.stringify(stop)).join(",\n")}\n]\n`);
console.log(`${stops.size} stops`);
