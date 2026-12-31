import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";

const minute = () => Math.floor(Date.now() / 60000);

function departure(id, inMinutes, extra = {}) {
  return {
    id,
    pr: "Bus 60A",
    ti: "13:09",
    ati: "13:14",
    lastStop: "Wien Liesing Bahnhof",
    tr: "",
    rt: false,
    diff: -inMinutes,
    at: (minute() + inMinutes) * 60000,
    ...extra,
  };
}

function mockBoards(boards) {
  global.fetch = jest.fn((url) => {
    const route = new URL(url).searchParams.get("route");
    if (boards[route] instanceof Error) return Promise.reject(boards[route]);
    return Promise.resolve({ json: () => Promise.resolve(boards[route] || []) });
  });
}

const requested = () => global.fetch.mock.calls.map(([url]) => new URL(url));

beforeEach(() => {
  localStorage.clear();
  window.scrollTo = jest.fn();
});

afterEach(() => {
  delete window.IntersectionObserver;
  delete global.navigator.geolocation;
  delete document.visibilityState;
  jest.useRealTimers();
});

// captures the callbacks so a test decides when and what location answers
function mockGeolocation() {
  const getCurrentPosition = jest.fn();
  Object.defineProperty(global.navigator, "geolocation", {
    configurable: true,
    value: { getCurrentPosition },
  });
  const answer = (latitude, longitude) =>
    act(() => {
      getCurrentPosition.mock.lastCall[0]({ coords: { latitude, longitude } });
    });
  return {
    getCurrentPosition,
    at: answer,
    // the answer to the request made that many times ago
    late: (back, latitude, longitude) =>
      act(() => {
        getCurrentPosition.mock.calls[getCurrentPosition.mock.calls.length - 1 - back][0]({ coords: { latitude, longitude } });
      }),
    atHome: () => answer(48.1322819, 16.2630222),
    inTown: () => answer(48.2, 16.37),
  };
}

// every request waits until the test answers it
function deferBoards() {
  const calls = [];
  global.fetch = jest.fn(
    (url, options) =>
      new Promise((resolve, reject) => {
        const params = new URL(url).searchParams;
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        calls.push({
          route: params.get("route"),
          count: Number(params.get("count")),
          answer: (items) =>
            act(async () => resolve({ json: () => Promise.resolve(items) })),
        });
      }),
  );
  return calls;
}

const tab = (name) => screen.getByRole("button", { name });

// moves the fake clock and lets pending promises settle (jest 27 has no async advance)
const advance = (ms) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });

test("one card shows both Rodaun and Franz-Josef times", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("a", 17)],
    "kaiser-liesing": [departure("a", 19)],
  });
  render(<App />);
  const row = await screen.findByTestId("departure-a");
  expect(within(row).getByText("Rodaun")).toBeInTheDocument();
  expect(within(row).getByText("17 min")).toBeInTheDocument();
  expect(within(row).getByText("Franz-Josef")).toBeInTheDocument();
  expect(within(row).getByText("19 min")).toBeInTheDocument();
  expect(screen.queryByText(/Kaiser → Liesing/)).not.toBeInTheDocument();
});

test("a bus that only stops at Rodaun has just that one stop row", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("b255", 24, { pr: "Bus 255" })],
    "kaiser-liesing": [],
  });
  render(<App />);
  const row = await screen.findByTestId("departure-b255");
  expect(within(row).getByText("24 min")).toBeInTheDocument();
  expect(within(row).queryByText("Franz-Josef")).not.toBeInTheDocument();
  expect(within(row).queryByText(/no stop/i)).not.toBeInTheDocument();
});

test("gone from Rodaun but still coming to Franz-Josef", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("c", -1), departure("old", -4)],
    "kaiser-liesing": [departure("c", 1), departure("old", -2)],
  });
  render(<App />);
  const row = await screen.findByTestId("departure-c");
  expect(within(row).getByText("gone")).toBeInTheDocument();
  expect(within(row).getByText("1 min")).toBeInTheDocument();
  expect(screen.queryByTestId("departure-old")).not.toBeInTheDocument();
});

test("a failed request is not shown as an empty timetable", async () => {
  mockBoards({ "rodaun_tram-hietzing": new Error("offline") });
  render(<App />);
  expect(await screen.findByText(/Couldn't load/)).toBeInTheDocument();
});

test("train connections are picked from 15 trains, not 5", async () => {
  mockBoards({});
  render(<App />);
  await waitFor(() => {
    const trains = requested().filter((u) => u.searchParams.get("route") === "liesing_bhf-hauptbahnhof");
    expect(trains.map((u) => u.searchParams.get("count"))).toEqual(["15"]);
  });
});

test("only the first three cards load until you scroll", async () => {
  window.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  mockBoards({});
  render(<App />);
  await waitFor(() => expect(screen.getAllByText("No departures").length).toBeGreaterThanOrEqual(3));
  const routes = new Set(requested().map((u) => u.searchParams.get("route")));
  expect([...routes].sort()).toEqual(
    ["kaiser-liesing", "liesing_bhf-hauptbahnhof", "rodaun_bus-liesing", "rodaun_tram-hietzing"].sort(),
  );
});

test("connections count from the real arrival of a late bus", async () => {
  const train = (id, ti) => departure(id, 20, { pr: "S 1", ti });
  mockBoards({
    "rodaun_bus-liesing": [departure("a", 5, { ati: "13:14", rt: { dlt: "13:12", dlm: "3" } })],
    "liesing_bhf-hauptbahnhof": [train("s1", "13:16"), train("s2", "13:18"), train("s3", "13:19")],
  });
  render(<App />);
  const row = within(await screen.findByTestId("departure-a"));
  expect(row.getByText("13:17")).toBeInTheDocument();
  expect(row.queryByLabelText(/at 13:16/)).not.toBeInTheDocument();
  // one minute to change is a risk, two are fine
  expect(row.getByLabelText("Show train S1 at 13:18, tight connection")).toBeInTheDocument();
  expect(row.getByLabelText("Show train S1 at 13:19")).toBeInTheDocument();
});

test("coming back after a while reloads the timetable", async () => {
  mockBoards({ "rodaun_bus-liesing": [departure("a", 17)] });
  render(<App />);
  await screen.findByTestId("departure-a");
  const before = requested().length;
  const later = Date.now() + 5 * 60000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(later);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await waitFor(() => expect(requested().length).toBeGreaterThan(before));
  clock.mockRestore();
});

test("a canceled bus offers no arrival or connections", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("x", 6, { status: "Ausfall" })],
    "liesing_bhf-hauptbahnhof": [departure("s1", 20, { pr: "S 1", ti: "13:19" })],
  });
  render(<App />);
  const row = within(await screen.findByTestId("departure-x"));
  expect(row.getByText("Canceled")).toBeInTheDocument();
  expect(row.queryByText(/Liesing Bahnhof/)).not.toBeInTheDocument();
  expect(row.queryByRole("button")).not.toBeInTheDocument();
  expect(row.queryByTestId("connections")).not.toBeInTheDocument();
});

test("the title names both stops", () => {
  mockBoards({});
  render(<App />);
  expect(screen.getByRole("heading", { name: /Rodaun · Franz-Josef →\s+Liesing/ })).toBeInTheDocument();
});

test("a grouped card shows only the time the bus will really leave", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("a", 5, { ti: "13:25", rt: { dlt: "13:28", dlm: "3" } })],
  });
  render(<App />);
  const row = within(await screen.findByTestId("departure-a"));
  expect(row.getByText("13:28")).toBeInTheDocument();
  expect(row.queryByText("13:25")).not.toBeInTheDocument();
});

test("the connections line is kept even when no train matches", async () => {
  mockBoards({ "rodaun_bus-liesing": [departure("a", 5)] });
  render(<App />);
  const row = within(await screen.findByTestId("departure-a"));
  expect(row.getByTestId("connections")).toBeEmptyDOMElement();
});

test("a train that already left is not offered", async () => {
  mockBoards({
    "rodaun_bus-liesing": [departure("a", 5)],
    "liesing_bhf-hauptbahnhof": [departure("s1", -2, { pr: "S 1", ti: "13:19" })],
  });
  render(<App />);
  const row = within(await screen.findByTestId("departure-a"));
  expect(row.queryByRole("button")).not.toBeInTheDocument();
});

test("the remembered tab is requested at once, and being at home switches back", async () => {
  localStorage.setItem("obb.tab", "to-home");
  const location = mockGeolocation();
  mockBoards({});
  render(<App />);
  expect(requested().map((u) => u.searchParams.get("route"))).toContain("liesing-rodaun_bus");
  location.atHome();
  expect(tab("From Home")).toHaveAttribute("aria-current", "page");
  await waitFor(() => expect(localStorage.getItem("obb.tab")).toBe("from-home"));
});

test("a location answer does not move a page the user has touched", () => {
  const location = mockGeolocation();
  mockBoards({});
  render(<App />);
  fireEvent.pointerDown(document.body);
  location.inTown();
  expect(tab("From Home")).toHaveAttribute("aria-current", "page");
});

test("cards wait a second for the location before they are shown", async () => {
  jest.useFakeTimers();
  mockGeolocation();
  mockBoards({ "rodaun_bus-liesing": [departure("a", 17)] });
  render(<App />);
  await advance(500);
  expect(screen.queryByTestId("departure-a")).not.toBeInTheDocument();
  await advance(600);
  expect(screen.getByTestId("departure-a")).toBeInTheDocument();
});

test("switching tabs back shows the rows at once without asking again", async () => {
  mockBoards({ "rodaun_bus-liesing": [departure("a", 17)] });
  render(<App />);
  await screen.findByTestId("departure-a");
  const asked = () => requested().filter((u) => u.searchParams.get("route") === "rodaun_bus-liesing").length;
  const before = asked();
  fireEvent.click(tab("To Home"));
  fireEvent.click(tab("From Home"));
  expect(screen.getByTestId("departure-a")).toBeInTheDocument();
  expect(asked()).toBe(before);
});

test("a failed refresh keeps the old rows and says how old they are", async () => {
  mockBoards({ "rodaun_bus-liesing": [departure("a", 17)] });
  render(<App />);
  await screen.findByTestId("departure-a");
  mockBoards({ "rodaun_bus-liesing": new Error("offline"), "kaiser-liesing": new Error("offline") });
  fireEvent.click(screen.getByRole("button", { name: /Refresh .*Franz-Josef/ }));
  expect(await screen.findByText(/Couldn't update.*showing \d\d:\d\d/)).toBeInTheDocument();
  expect(screen.getByTestId("departure-a")).toBeInTheDocument();
});

test("a slow older answer does not replace a newer one", async () => {
  const calls = deferBoards();
  const board = (ids) => ids.map((id, i) => departure(id, 5 + i));
  const mine = () => calls.filter((c) => c.route === "rodaun_tram-hietzing");
  render(<App />);
  await mine()[0].answer(board(["1", "2", "3", "4", "5"]));
  fireEvent.click(screen.getByRole("button", { name: /Refresh .*Hietzing/ }));
  fireEvent.click(screen.getByRole("button", { name: "More" }));
  const [, older, newer] = mine();
  await newer.answer(board(["1", "2", "3", "4", "5", "6"]));
  await older.answer(board(["1", "2", "3", "4", "5"]));
  expect(screen.getByTestId("departure-6")).toBeInTheDocument();
});

test("a request that hangs is given up after ten seconds", async () => {
  jest.useFakeTimers();
  deferBoards();
  render(<App />);
  await advance(10500);
  expect(screen.getAllByText(/Couldn't load/).length).toBeGreaterThan(0);
});

test("coming back after half an hour asks for the location again", async () => {
  const location = mockGeolocation();
  mockBoards({});
  render(<App />);
  location.atHome();
  const visibility = (value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  visibility("hidden");
  const later = Date.now() + 31 * 60000;
  const clock = jest.spyOn(Date, "now").mockReturnValue(later);
  visibility("visible");
  expect(location.getCurrentPosition).toHaveBeenCalledTimes(2);
  clock.mockRestore();
});

test("an open page keeps the timetable fresh, a hidden one leaves it alone", async () => {
  jest.useFakeTimers();
  mockBoards({ "rodaun_bus-liesing": [departure("a", 17)] });
  render(<App />);
  await advance(100);
  const first = requested().length;
  await advance(46000);
  expect(requested().length).toBeGreaterThan(first);
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  const whenHidden = requested().length;
  await advance(120000);
  expect(requested().length).toBe(whenHidden);
});

describe("the transport switch at the bottom", () => {
  const filter = (name) =>
    within(screen.getByRole("navigation", { name: "Transport" })).getByRole("button", { name });
  const headings = () => screen.getAllByRole("heading").map((h) => h.textContent);

  test("shows everything until a kind is chosen", () => {
    mockBoards({});
    render(<App />);
    expect(filter("All")).toHaveAttribute("aria-pressed", "true");
    expect(headings()).toHaveLength(6);
  });

  test("Buses leaves only the bus cards, without asking the server again", async () => {
    mockBoards({
      "rodaun_bus-liesing": [departure("a", 17)],
      "rodaun_tram-hietzing": [departure("t", 4, { pr: "Tram 60" })],
    });
    render(<App />);
    await screen.findByTestId("departure-t");
    const before = requested().length;
    fireEvent.click(filter("Buses"));
    expect(filter("Buses")).toHaveAttribute("aria-pressed", "true");
    expect(filter("All")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("departure-a")).toBeInTheDocument();
    expect(screen.queryByTestId("departure-t")).not.toBeInTheDocument();
    expect(headings()).toHaveLength(3);
    expect(headings().every((name) => /Rodaun/.test(name))).toBe(true);
    expect(requested().length).toBe(before);
  });

  test("Trams and Trains show their own cards, All brings everything back", async () => {
    mockBoards({ "rodaun_tram-hietzing": [departure("t", 4, { pr: "Tram 60" })] });
    render(<App />);
    await screen.findByTestId("departure-t");
    fireEvent.click(filter("Trams"));
    expect(headings()).toEqual([expect.stringMatching(/Rodaun → Hietzing/)]);
    expect(screen.getByTestId("departure-t")).toBeInTheDocument();
    fireEvent.click(filter("Trains"));
    expect(headings()).toEqual([
      expect.stringMatching(/Liesing Bhf → Hauptbahnhof/),
      expect.stringMatching(/Pdorf Bhf → Hauptbahnhof/),
    ]);
    fireEvent.click(filter("All"));
    expect(headings()).toHaveLength(6);
    expect(screen.getByTestId("departure-t")).toBeInTheDocument();
  });

  test("every choice starts from the top of the list", () => {
    mockBoards({});
    render(<App />);
    expect(window.scrollTo).not.toHaveBeenCalled();
    fireEvent.click(filter("Trains"));
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
    fireEvent.click(filter("All"));
    expect(window.scrollTo).toHaveBeenCalledTimes(2);
  });

  test("the choice stays when the tab changes", () => {
    mockBoards({});
    render(<App />);
    fireEvent.click(filter("Trams"));
    fireEvent.click(tab("To Home"));
    expect(filter("Trams")).toHaveAttribute("aria-pressed", "true");
    expect(headings()).toEqual([
      expect.stringMatching(/Westbahnhof → Rodaun/),
      expect.stringMatching(/Hietzing → Rodaun/),
    ]);
  });

  test("a card that was off screen loads once the switch brings it up", async () => {
    window.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    mockBoards({});
    render(<App />);
    const asked = () => requested().map((u) => u.searchParams.get("route"));
    await waitFor(() => expect(asked()).toContain("rodaun_tram-hietzing"));
    expect(asked()).not.toContain("perchtoldsdorf_bhf-hauptbahnhof");
    fireEvent.click(filter("Trains"));
    await waitFor(() => expect(asked()).toContain("perchtoldsdorf_bhf-hauptbahnhof"));
  });

  test("tapping a train connection shows the trains even when they were filtered out", async () => {
    const scrolled = jest.fn();
    Element.prototype.scrollIntoView = scrolled;
    jest.useFakeTimers();
    mockBoards({
      "rodaun_bus-liesing": [departure("a", 5)],
      "liesing_bhf-hauptbahnhof": [departure("s1", 20, { pr: "S 1", ti: "13:19" })],
    });
    render(<App />);
    await advance(1100);
    fireEvent.click(filter("Buses"));
    expect(screen.queryByRole("heading", { name: /Liesing Bhf → Hauptbahnhof/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Show train S1 at 13:19"));
    await advance(200);
    expect(filter("All")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("heading", { name: /Liesing Bhf → Hauptbahnhof/ })).toBeInTheDocument();
    expect(scrolled).toHaveBeenCalled();
    delete Element.prototype.scrollIntoView;
  });

  test("is not there on the Trip tab", () => {
    process.env.REACT_APP_TRIP_URL = "https://trip.example/";
    mockBoards({});
    render(<App />);
    expect(screen.getByRole("navigation", { name: "Transport" })).toBeInTheDocument();
    fireEvent.click(tab("Trip"));
    expect(screen.queryByRole("navigation", { name: "Transport" })).not.toBeInTheDocument();
    delete process.env.REACT_APP_TRIP_URL;
  });
});

describe("on the way home the page opens at the nearest station", () => {
  const HAUPTBAHNHOF = [48.185, 16.378];
  let shown;

  beforeEach(() => {
    shown = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this.dataset.route);
    };
    // nothing further down is ever seen on its own
    window.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });
  afterEach(() => {
    delete Element.prototype.scrollIntoView;
    jest.restoreAllMocks();
  });

  const open = () => {
    const location = mockGeolocation();
    mockBoards({});
    render(<App />);
    return location;
  };
  const settle = () => act(async () => {});
  // one after the other: React cannot be tested with two at a time
  const answerAll = async (calls) => {
    for (const call of calls) await call.answer([]);
  };
  const last = () => shown[shown.length - 1];

  test("at Hauptbahnhof its card is loaded and brought up", async () => {
    const location = open();
    location.at(...HAUPTBAHNHOF);
    expect(tab("To Home")).toHaveAttribute("aria-current", "page");
    expect(last()).toBe("hauptbahnhof-liesing_bhf");
    expect(requested().map((u) => u.searchParams.get("route"))).toContain("hauptbahnhof-liesing_bhf");
    await settle();
    expect(new Set(shown)).toEqual(new Set(["hauptbahnhof-liesing_bhf"]));
  });

  test("a station is found from a good walk away, and the nearest one wins", async () => {
    const location = open();
    location.at(48.186, 16.322); // between Meidling, Hietzing and Westbahnhof
    expect(last()).toBe("hietzing-rodaun_tram");
    await settle();
  });

  test("after the ride the page goes back up to the bus from Liesing", async () => {
    const location = open();
    location.at(...HAUPTBAHNHOF);
    await settle();
    const count = shown.length;
    window.scrollTo.mockClear();
    fireEvent.click(tab("To Home"));
    location.at(48.1347, 16.2843); // Liesing
    await settle();
    expect(shown.slice(count).every((route) => route === "hauptbahnhof-liesing_bhf")).toBe(true); // the place known before
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
  });

  test("unlocked at home after the ride, From Home opens at its top", async () => {
    const clock = jest.spyOn(Date, "now");
    const start = Date.now();
    const location = open();
    location.at(...HAUPTBAHNHOF);
    await settle();
    window.scrollTo.mockClear();
    const unlock = () => {
      for (const value of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { configurable: true, value });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
      }
    };
    clock.mockReturnValue(start + 11 * 60000);
    unlock();
    location.atHome();
    await settle();
    expect(tab("From Home")).toHaveAttribute("aria-current", "page");
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    // a list that was there already is left where it is
    window.scrollTo.mockClear();
    clock.mockReturnValue(start + 22 * 60000);
    unlock();
    location.atHome();
    await settle();
    expect(location.getCurrentPosition).toHaveBeenCalledTimes(3);
    expect(window.scrollTo).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  test("the page stays where it is when no station is near", async () => {
    localStorage.setItem("obb.tab", "to-home");
    const location = open();
    location.at(48.2418, 16.4346); // Donauzentrum
    await settle();
    expect(tab("To Home")).toHaveAttribute("aria-current", "page");
    expect(shown).toEqual([]);
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  test("it follows the card while those above it load, then leaves the page alone", async () => {
    const location = mockGeolocation();
    const calls = deferBoards();
    render(<App />);
    location.at(48.1745, 16.334); // Meidling, the sixth card
    const answer = (route) => answerAll(calls.filter((call) => call.route === route));
    // every card above it is asked for at once, or it would grow later
    const above = ["liesing-rodaun_bus", "westbahnhof-rodaun_tram", "spitalskirche-liesing", "hauptbahnhof-liesing_bhf", "prater_bhf-liesing_bhf"];
    expect(calls.map((call) => call.route)).toEqual(expect.arrayContaining([...above, "meidling-pdorf"]));
    await answer("meidling-pdorf");
    for (const route of above) {
      const before = shown.length;
      await answer(route);
      expect(shown.length).toBeGreaterThan(before);
    }
    expect(last()).toBe("meidling-pdorf");
    const done = shown.length;
    fireEvent.click(screen.getByLabelText(/Refresh .*Hauptbahnhof/));
    await answer("hauptbahnhof-liesing_bhf");
    expect(shown).toHaveLength(done);
  });

  test("boards from earlier do not end the following", async () => {
    const clock = jest.spyOn(Date, "now");
    const start = Date.now();
    localStorage.setItem("obb.tab", "to-home");
    const location = mockGeolocation();
    const calls = deferBoards();
    render(<App />);
    location.at(48.2418, 16.4346); // no station
    await answerAll([...calls]);
    clock.mockReturnValue(start + 5 * 60000);
    const old = calls.length;
    fireEvent.click(tab("To Home"));
    location.at(...HAUPTBAHNHOF);
    const before = shown.length;
    expect(before).toBeGreaterThan(0);
    await answerAll(calls.slice(old));
    expect(shown.length).toBeGreaterThan(before);
    clock.mockRestore();
  });

  test("a page somebody is using is not moved, but a tap on To Home asks again where we are", async () => {
    const location = open();
    fireEvent.pointerDown(document.body);
    location.at(...HAUPTBAHNHOF);
    await settle();
    expect(shown).toEqual([]);
    fireEvent.pointerDown(tab("To Home"));
    fireEvent.click(tab("To Home"));
    expect(location.getCurrentPosition).toHaveBeenCalledTimes(2);
    // not one the phone remembers from the station before
    expect(location.getCurrentPosition.mock.calls[1][2].maximumAge).toBe(0);
    location.late(1, 48.1322819, 16.2630222); // the first request answers at last: we were at home
    expect(tab("To Home")).toHaveAttribute("aria-current", "page");
    expect(last()).toBe("hauptbahnhof-liesing_bhf");
    location.at(48.1745, 16.334); // Meidling by now
    expect(last()).toBe("meidling-pdorf");
    expect(tab("To Home")).toHaveAttribute("aria-current", "page");
    await settle();
  });

  test("a tap on To Home at home stays on To Home", async () => {
    const location = open();
    location.atHome();
    fireEvent.click(tab("To Home"));
    location.atHome();
    await settle();
    expect(tab("To Home")).toHaveAttribute("aria-current", "page");
    expect(shown).toEqual([]);
  });
});

describe("buses from Liesing under what arrives there", () => {
  const bus = (id, ti, inMinutes = 40) => departure(id, inMinutes, { pr: "Bus 255", ti, lastStop: "Wien Rodaun", ati: "" });
  const train = departure("t", 20, { pr: "S 3", ti: "13:00", ati: "13:14", lastStop: "Wien Liesing Bahnhof" });
  const open = (route) => {
    localStorage.setItem("obb.tab", "to-home");
    mockBoards({
      [route]: [train],
      "liesing-rodaun_bus": [bus("b0", "13:13"), bus("b1", "13:15"), bus("b2", "13:18"), bus("b3", "13:40")],
      "liesing_bhf-hauptbahnhof": [departure("s", 40, { pr: "S 1", ti: "13:19" })],
    });
    render(<App />);
  };

  test.each(["hauptbahnhof-liesing_bhf", "prater_bhf-liesing_bhf", "spitalskirche-liesing", "atzgersdorf-liesing"])(
    "%s shows the ones to catch, the ones that may be missed are marked, and no trains into town",
    async (route) => {
      open(route);
      const row = within(await screen.findByTestId("departure-t"));
      expect(row.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
        "Show bus 255 at 13:15, tight connection",
        "Show bus 255 at 13:18",
      ]);
      // enough of them for the last train on the card
      const asked = requested().filter((u) => u.searchParams.get("route") === "liesing-rodaun_bus");
      expect(asked.map((u) => u.searchParams.get("count"))).toEqual(["30"]);
    },
  );

  test("a train that goes on is met in Liesing, not at its last stop", async () => {
    localStorage.setItem("obb.tab", "to-home");
    const through = (id, extra) => departure(id, 20, { pr: "REX 1", ti: "12:49", ati: "13:39", lastStop: "Wr.Neustadt Hbf", ...extra });
    mockBoards({
      "hauptbahnhof-liesing_bhf": [through("known", { there: "13:14" }), through("unknown")],
      "liesing-rodaun_bus": [bus("b1", "13:15"), bus("b2", "13:18"), bus("b3", "13:40")],
    });
    render(<App />);
    const known = within(await screen.findByTestId("departure-known"));
    expect(known.getByText("Liesing 13:14")).toBeInTheDocument();
    expect(known.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "Show bus 255 at 13:15, tight connection",
      "Show bus 255 at 13:18",
    ]);
    // the arrivals can be missing from a later answer: what was known stays
    mockBoards({ "hauptbahnhof-liesing_bhf": [through("known")] });
    fireEvent.click(screen.getByLabelText(/Refresh .*Hauptbahnhof/));
    await waitFor(() => expect(screen.queryByTestId("departure-unknown")).not.toBeInTheDocument());
    expect(known.getByText("Liesing 13:14")).toBeInTheDocument();
  });

  test("without the arrival in Liesing no bus is offered: better none than wrong ones", async () => {
    localStorage.setItem("obb.tab", "to-home");
    mockBoards({
      "hauptbahnhof-liesing_bhf": [departure("unknown", 20, { pr: "REX 1", ti: "12:49", ati: "13:39", lastStop: "Wr.Neustadt Hbf" })],
      "liesing-rodaun_bus": [bus("b3", "13:40")],
    });
    render(<App />);
    await screen.findByTestId("departure-unknown");
    const unknown = within(screen.getByTestId("departure-unknown"));
    expect(unknown.queryByRole("button")).not.toBeInTheDocument();
    expect(unknown.getByText("arrives 13:39")).toBeInTheDocument();
  });

  test("a tap on one shows the card of the buses", async () => {
    const shown = [];
    Element.prototype.scrollIntoView = function () {
      shown.push(this.dataset.route);
    };
    open("hauptbahnhof-liesing_bhf");
    const row = within(await screen.findByTestId("departure-t"));
    fireEvent.click(row.getByLabelText("Show bus 255 at 13:18"));
    expect(shown).toEqual(["liesing-rodaun_bus"]);
    delete Element.prototype.scrollIntoView;
  });

  test("a route that ends elsewhere has none", async () => {
    open("meidling-pdorf");
    const row = within(await screen.findByTestId("departure-t"));
    expect(row.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("nothing old stays on the screen", () => {
  const asks = (route) => requested().filter((u) => u.searchParams.get("route") === route).length;
  const visibility = (value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };

  test("departures that have left go, and a card down to three is filled up early", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-30T14:00:48Z"));
    const tram = (id, inMinutes) => departure(id, inMinutes, { pr: "Tram 60" });
    mockBoards({
      "rodaun_tram-hietzing": [tram("now", 0), tram("too", 0), tram("a", 10), tram("b", 20), tram("c", 30)],
      "rodaun_bus-liesing": [1, 2, 3, 4, 5, 6, 7, 8].map((n) => departure(`bus${n}`, n * 5)),
    });
    render(<App />);
    await advance(1100);
    expect(screen.getByTestId("departure-now")).toBeInTheDocument();
    const [trams, buses] = [asks("rodaun_tram-hietzing"), asks("rodaun_bus-liesing")];
    await advance(15000); // 14:01:04, the data is a quarter of a minute old
    expect(screen.queryByTestId("departure-now")).not.toBeInTheDocument();
    expect(screen.queryByTestId("departure-too")).not.toBeInTheDocument();
    expect(screen.getByTestId("departure-a")).toBeInTheDocument();
    expect(asks("rodaun_tram-hietzing")).toBe(trams + 1);
    expect(asks("rodaun_bus-liesing")).toBe(buses);
  });

  test("a card is not asked for again early when the server had no more", async () => {
    jest.useFakeTimers();
    mockBoards({ "rodaun_tram-hietzing": [departure("last", 30, { pr: "Tram 60" })] });
    render(<App />);
    await advance(1100);
    const before = asks("rodaun_tram-hietzing");
    await advance(15000);
    expect(asks("rodaun_tram-hietzing")).toBe(before);
  });

  test("a board that failed is asked for again on the next tick", async () => {
    jest.useFakeTimers();
    mockBoards({ "rodaun_tram-hietzing": new Error("offline") });
    render(<App />);
    await advance(1100);
    expect(screen.getByText(/Couldn't load/)).toBeInTheDocument();
    const before = asks("rodaun_tram-hietzing");
    await advance(15000);
    expect(asks("rodaun_tram-hietzing")).toBe(before + 1);
  });

  test("unlocking the phone asks for everything on screen at once, past the request that died with the lock", async () => {
    jest.useFakeTimers();
    const calls = deferBoards();
    render(<App />);
    await advance(1100);
    const before = calls.length;
    expect(before).toBeGreaterThan(0);
    visibility("hidden");
    visibility("visible");
    const again = calls.slice(before).map((call) => call.route);
    expect(again.sort()).toEqual(calls.slice(0, before).map((call) => call.route).sort());
    await advance(0);
    expect(screen.queryByText(/Couldn't/)).not.toBeInTheDocument();
    // the browser reports one unlock in several ways
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    visibility("hidden");
    visibility("visible");
    expect(calls).toHaveLength(before + again.length);
  });

  test("a first load, a shown page and a focused window ask nothing twice", async () => {
    jest.useFakeTimers();
    const calls = deferBoards();
    render(<App />);
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("focus"));
    });
    await advance(1100);
    const routes = calls.map((call) => call.route);
    expect(new Set(routes).size).toBe(routes.length);
  });
});
