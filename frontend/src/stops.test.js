import stops from "./stops.json";
import { suggestStops } from "./stops";

const names = (text) => suggestStops(text, stops).map((stop) => stop.name);

test("finds a stop by the beginning of its name, whatever the case and the accents", () => {
  expect(names("karlspl")[0]).toBe("Karlsplatz");
  expect(names("STEPHANSPL")[0]).toBe("Stephansplatz");
  expect(names("schönbrunn")).toEqual(names("Schonbrunn"));
  expect(names("schönbrunn").length).toBeGreaterThan(0);
});

test("finds it by a later word too, but the names that begin with the text come first", () => {
  const found = names("meidling");
  expect(found[0]).toBe("Meidling Bahnhof");
  expect(names("franz josef str")).toContain("Kaiser-Franz-Josef-Straße");
});

test("the city in front of the name does not matter", () => {
  expect(names("Wien Praterstern")[0]).toBe("Praterstern");
});

test("knows the stations just outside Vienna", () => {
  expect(names("mödling")[0]).toBe("Mödling Bahnhof");
  expect(names("flughafen")[0]).toBe("Flughafen Wien");
});

test("stays silent for addresses, sentences and too little text", () => {
  expect(names("Karlsplatz 1")).toEqual([]);
  expect(names("Mariahilfer Straße 45/3")).toEqual([]);
  expect(names("Karlsplatz by 18:00")).toEqual([]);
  expect(names("Karlsplatz tomorrow evening")).toEqual([]);
  expect(names("k")).toEqual([]);
  expect(names("  ")).toEqual([]);
  expect(names("Їдемо в кіно")).toEqual([]);
});

test("offers four at most, each with a place in or around Vienna", () => {
  const found = suggestStops("st", stops);
  expect(found).toHaveLength(4);
  for (const [name, lat, lon] of stops) {
    expect(name).toBe(name.trim());
    // "(AST)..." are places an on-call taxi stops at
    expect(name).not.toMatch(/^\(/);
    expect(lat > 47.7 && lat < 48.45 && lon > 16 && lon < 16.8).toBe(true);
  }
});
