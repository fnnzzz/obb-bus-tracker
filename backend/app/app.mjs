import { parse } from "date-fns";
import { formatInTimeZone, zonedTimeToUtc } from "date-fns-tz";
import oebb from "oebb-api";

const retrieveStationId = (term) => {
  var options = oebb.getStationSearchOptions();
  options.S = term;
  oebb.searchStations(options).then(console.log);
};

const stationsHashMap = {
  rodaun_tram: "001192303",
  rodaun_bus: "001392389",
  kaiser: "000923019",
  liesing: "001192301",
  hietzing: "001391367",
  spitalskirche: "000317092",
  westbahnhof: "001291501",
  liesing_bhf: "001192301",
  hauptbahnhof: "001290401",
  prater_bhf: "001290201",
  perchtoldsdorf_bhf: "001131719",
  pdorf: "001131719",
  meidling_bhf: "001191201",
  meidling: "001191201",
  atzgersdorf_bhf: "001192304",
  atzgersdorf: "001192304",
  atzgesdorf: "001192304",
};

const VIENNA_TZ = "Europe/Vienna";
const MAX_PAST_MIN = 10;
// The station board selects by timetable time, so ask from further back to catch
// late ones; the limit leaves room for those that turn out to have left already.
const LOOKBACK_MIN = 30;
const MAX_JOURNEYS = 40;

// Computed per request: a warm Lambda must not keep the time it started with.
export const boardTime = (now, past) => {
  const since = new Date(now.getTime() - past * 60000);
  return {
    time: formatInTimeZone(since, VIENNA_TZ, "HH:mm"),
    date: formatInTimeZone(since, VIENNA_TZ, "dd.MM.yyyy"),
  };
};

const departureTime = (j) => {
  // `rt` exists if is delayed; a cancelled one has no real-time value
  const dateTime = j.rt?.dlt ? `${j.rt.dld} ${j.rt.dlt}` : `${j.da} ${j.ti}`;
  return zonedTimeToUtc(
    parse(dateTime, "dd.MM.yyyy HH:mm", new Date()),
    VIENNA_TZ,
  ).getTime();
};

// `diff` is minutes since departure by the clock, so a bus leaving this minute is 0.
export const toDepartures = (journeys, now, { count = 5, past = 0 } = {}) => {
  const list = journeys
    .map((j) => {
      const at = departureTime(j);
      return { ...j, at, diff: Math.floor(now.getTime() / 60000) - at / 60000 };
    })
    .filter((j) => j.diff <= past)
    .sort((a, b) => b.diff - a.diff);

  return [
    ...list.filter((j) => j.diff > 0),
    ...list.filter((j) => j.diff <= 0).slice(0, count),
  ];
};

// A board gives the arrival at the last stop, and trains to Liesing go on beyond it.
const GOES_ON = new Set([
  "hauptbahnhof-liesing_bhf",
  "prater_bhf-liesing_bhf",
  "atzgersdorf-liesing",
]);
const ARRIVALS_TIMEOUT_MS = 6000; // the boards take up to 5 s at times, and the app waits 10

// `there`: when a journey gets to the route's own destination, taken from what arrives there.
export const withArrivals = (journeys, arrivals) => {
  const times = new Map(
    arrivals
      .filter((j) => ![j.status, j.rt?.status].includes("Ausfall"))
      .map((j) => [j.id, j.rt?.dlt || j.ti]),
  );
  return journeys.map((j) =>
    times.has(j.id) ? { ...j, there: times.get(j.id) } : j,
  );
};

// Never worth failing or holding up the departures for. Not through the library: when the network fails
// it throws outside of its promise, which ends the whole function, and it cannot be cancelled.
const arrivalsAt = async (options) => {
  try {
    const response = await fetch(
      `https://fahrplan.oebb.at/bin/stboard.exe/dn?${new URLSearchParams({ ...options, boardType: "arr" })}`,
      { signal: AbortSignal.timeout(ARRIVALS_TIMEOUT_MS) },
    );
    // the answer is a script: journeysObj = {...}
    const [, data] = (await response.text())
      .replace(/[\r\n]/g, "")
      .split(/ = (.+)/);
    return JSON.parse(data).journey ?? [];
  } catch {
    return [];
  }
};

const getProcessedResponse = async (from, to, count, past) => {
  const fromId = stationsHashMap[from];
  const toId = stationsHashMap[to];

  if (!fromId || !toId) throw "Incorrect `from` or `to`";

  const now = new Date();
  const { time, date } = boardTime(now, Math.max(past, LOOKBACK_MIN));
  const options = oebb.getStationBoardDataOptions();
  options.evaId = fromId;
  options.dirInput = toId;
  options.time = time;
  options.dateBegin = date;
  options.dateEnd = date;
  options.maxJourneys = MAX_JOURNEYS;

  const [board, arrivals] = await Promise.all([
    oebb.getStationBoardData(options),
    GOES_ON.has(`${from}-${to}`)
      ? arrivalsAt({ ...options, evaId: toId, dirInput: fromId })
      : [],
  ]);
  // no `journey` at all means nothing leaves from here
  return withArrivals(toDepartures(board.journey ?? [], now, { count, past }), arrivals);
};

export const defaultHandler = async (event, context) => {
  let responseBody = "";
  let responseCode = 0;

  const [from, to] = event?.queryStringParameters?.route.split("-");
  const count = parseInt(event?.queryStringParameters?.count) || 5;
  const past = Math.min(
    Math.max(parseInt(event?.queryStringParameters?.past) || 0, 0),
    MAX_PAST_MIN,
  );

  try {
    const processedResponse = await getProcessedResponse(from, to, count, past);
    responseBody = JSON.stringify(processedResponse);
    responseCode = 200;
  } catch (e) {
    responseBody = JSON.stringify({ error: e });
    responseCode = 404;
  }

  const response = {
    statusCode: responseCode,
    body: responseBody,
  };

  return response;
};

// console.log(
//   await defaultHandler({
//     queryStringParameters: { route: "liesingBhf-meidlingBhf" },
//   })
// );

// console.log(retrieveStationId("atzgersdorf bhf"));
