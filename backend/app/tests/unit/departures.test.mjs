import assert from "node:assert/strict";
import oebb from "oebb-api";
import { boardTime, defaultHandler, toDepartures } from "../../app.mjs";

// 13:10:30 in Vienna
const now = new Date("2026-12-30T12:10:30Z");
const journey = (id, ti, rt = false) => ({ id, ti, da: "30.12.2026", rt });
const ids = (list) => list.map((j) => j.id);

describe("boardTime", () => {
  it("is Vienna time and date, including just after midnight", () => {
    assert.deepEqual(boardTime(new Date("2026-12-30T23:02:00Z"), 0), { time: "00:02", date: "31.12.2026" });
  });

  it("looks back by the requested minutes", () => {
    assert.deepEqual(boardTime(new Date("2026-12-30T23:02:00Z"), 5), { time: "23:57", date: "30.12.2026" });
  });
});

describe("toDepartures", () => {
  const journeys = [journey("later", "13:20"), journey("gone", "13:08"), journey("now", "13:10"), journey("soon", "13:12")];

  it("drops departed buses but keeps one leaving this minute", () => {
    assert.deepEqual(ids(toDepartures(journeys, now, { count: 5 })), ["now", "soon", "later"]);
  });

  it("keeps recently departed ones on request without spending the count on them", () => {
    assert.deepEqual(ids(toDepartures(journeys, now, { count: 2, past: 5 })), ["gone", "now", "soon"]);
  });

  it("uses the real-time departure and reports its epoch time", () => {
    const [j] = toDepartures([journey("d", "13:08", { dld: "30.12.2026", dlt: "13:11", dlm: "3" })], now, { count: 5 });
    assert.equal(j.at, Date.parse("2026-12-30T12:11:00Z"));
    assert.equal(j.diff, -1);
  });

  it("keeps a cancelled bus that has no real-time value", () => {
    assert.deepEqual(ids(toDepartures([journey("x", "13:15", { status: "Ausfall" })], now, { count: 5 })), ["x"]);
  });
});

describe("defaultHandler", () => {
  const original = oebb.getStationBoardData;
  afterEach(() => {
    oebb.getStationBoardData = original;
  });

  const call = async (board) => {
    let asked;
    oebb.getStationBoardData = async (options) => {
      asked = options;
      return board;
    };
    const response = await defaultHandler({ queryStringParameters: { route: "rodaun_bus-liesing" } });
    return { asked, response };
  };

  it("asks the board from half an hour back, so late buses are not missed", async () => {
    const before = boardTime(new Date(), 30).time;
    const { asked } = await call({ journey: [] });
    assert.ok([before, boardTime(new Date(), 30).time].includes(asked.time), asked.time);
    assert.equal(asked.maxJourneys, 40);
  });

  it("treats a board without journeys as empty, not as a failure", async () => {
    const { response } = await call({ stationName: "Wien Praterstern Bahnhof (U)" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, "[]");
  });
});

// A board gives the arrival at the last stop. These trains go on beyond Liesing, where one changes to the bus.
describe("arrival at Liesing of trains that go on", () => {
  const original = oebb.getStationBoardData;
  const { fetch } = globalThis;
  let asked;
  const boards = (departures, arrivals) => {
    asked = [];
    oebb.getStationBoardData = async () => ({ journey: departures });
    // not through the library: it throws outside of its promise when the network fails
    globalThis.fetch = async (url, { signal }) => {
      asked.push(new URL(url).searchParams);
      if (arrivals instanceof Error) throw arrivals;
      if (arrivals === "hangs") return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      const body = typeof arrivals === "string" ? arrivals : `\njourneysObj = ${JSON.stringify({ journey: arrivals })}\n`;
      return { ok: true, text: async () => body };
    };
  };
  afterEach(() => {
    oebb.getStationBoardData = original;
    globalThis.fetch = fetch;
  });
  const soon = (id, extra = {}) => {
    const { time, date } = boardTime(new Date(Date.now() + 10 * 60000), 0);
    return { id, ti: time, da: date, rt: false, lastStop: "Wr.Neustadt Hbf", ati: "16:19", ...extra };
  };
  const ask = async (route) => JSON.parse((await defaultHandler({ queryStringParameters: { route } })).body);

  it("comes from the arrivals of Liesing, matched by journey, in real time", async () => {
    boards([soon("rex"), soon("s2"), soon("other")], [{ id: "rex", ti: "15:43", rt: false }, { id: "s2", ti: "15:57", rt: { dlt: "15:59", dlm: "2" } }]);
    const list = await ask("hauptbahnhof-liesing_bhf");
    assert.deepEqual(list.map((j) => [j.id, j.there]), [["rex", "15:43"], ["s2", "15:59"], ["other", undefined]]);
    const [q] = asked;
    assert.deepEqual([q.get("boardType"), q.get("evaId"), q.get("dirInput")], ["arr", "001192301", "001290401"]);
    assert.equal(q.get("dateBegin"), boardTime(new Date(), 30).date);
  });

  it("is not given for a train that does not get there", async () => {
    boards([soon("rex")], [{ id: "rex", ti: "15:43", rt: { status: "Ausfall" } }]);
    assert.equal((await ask("prater_bhf-liesing_bhf"))[0].there, undefined);
  });

  it("does not hold the departures up when the arrivals fail or hang", async () => {
    boards([soon("rex")], new Error("down"));
    assert.deepEqual((await ask("hauptbahnhof-liesing_bhf")).map((j) => j.id), ["rex"]);
    boards([soon("rex")], "<html>Wartung</html>");
    assert.deepEqual((await ask("hauptbahnhof-liesing_bhf")).map((j) => j.id), ["rex"]);
    boards([soon("rex")], "hangs");
    assert.deepEqual((await ask("atzgersdorf-liesing")).map((j) => j.id), ["rex"]);
  }).timeout(9000);

  it("is not asked for on other routes", async () => {
    boards([soon("tram")], []);
    await ask("rodaun_tram-hietzing");
    assert.equal(asked.length, 0);
  });
});
