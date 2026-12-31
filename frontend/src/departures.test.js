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
