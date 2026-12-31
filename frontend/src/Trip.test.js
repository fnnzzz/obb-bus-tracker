import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App from "./App";
import Trip from "./Trip";

const URL_ = "https://trip.example/";
const home = { name: "Home", lat: 48.13, lon: 16.26 };

const ride = (departAt, arriveAt, extra = {}) => ({
  departAt,
  arriveAt,
  minutes: 22,
  changes: 0,
  walkMinutes: 12,
  cancelled: false,
  legs: [
    { kind: "walk", line: null, from: "Here", to: "Stephansplatz", departAt, arriveAt: departAt, minutes: 7, delayMin: 0 },
    { kind: "ubahn", line: "U1", from: "Stephansplatz", to: "Kagran", departAt, arriveAt, minutes: 10, delayMin: 2 },
  ],
  ...extra,
});

// 15:12 -> 15:34 in Vienna
const first = ride("2026-12-30T14:12:00Z", "2026-12-30T14:34:00Z");
const later = ride("2026-12-30T14:42:00Z", "2026-12-30T15:04:00Z");
const answer = (extra = {}) => ({
  heard: null,
  destination: { name: "Apollo", detail: "Gumpendorfer Straße 63", lat: 48.197, lon: 16.354 },
  others: [],
  when: null,
  timeUnderstood: true,
  notice: null,
  blocks: [
    { label: "Now", journeys: [first], failed: false },
    { label: "In 30 min", journeys: [later], failed: false },
    { label: "In 1 h", journeys: [], failed: false },
  ],
  ...extra,
});

const respond = (status, body) => Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
// the request for the places is answered apart, so that the tests count questions only
let asked;
let listed;
function route(questions, list = () => respond(200, { places: [] })) {
  asked = questions;
  listed = jest.fn(list);
  global.fetch = (url, init) => (JSON.parse(init.body).list ? listed(url, init) : asked(url, init));
}
function server(...replies) {
  route(jest.fn(() => respond(...(replies.length > 1 ? replies.shift() : replies[0]))));
}
const sent = (index = 0) => JSON.parse(asked.mock.calls[index][1].body);
const show = () => render(<Trip url={URL_} home={home} colors={{ U1: "bg-red-600", DEFAULT: "bg-cyan-500" }} />);
const signIn = () => localStorage.setItem("obb.trip.pass", "right-passphrase");
const flush = () => act(async () => {});

beforeEach(() => {
  localStorage.clear();
  // shortly before the journeys above: one that has left is not shown
  jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-30T14:05:00Z"));
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  delete global.navigator.mediaDevices;
  delete global.MediaRecorder;
  delete process.env.REACT_APP_TRIP_URL;
});

test("asks for the passphrase once and remembers it", async () => {
  server([200, answer()]);
  show();
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: " right-passphrase " } });
  fireEvent.click(screen.getByRole("button", { name: "Save passphrase" }));
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Apollo");
  expect(asked.mock.calls[0][1].headers["x-passphrase"]).toBe("right-passphrase");
});

test("a saved place is sent as the destination, starting from home without geolocation", async () => {
  signIn();
  server([200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Gumpendorfer Straße 63");
  expect(sent()).toEqual({ to: home, from: { lat: home.lat, lon: home.lon }, places: [home], remember: true });
  expect(screen.getByText("15:12 → 15:34")).toBeInTheDocument();
  expect(screen.getByText("15:42 → 16:04")).toBeInTheDocument();
  expect(screen.getByText("No connection found")).toBeInTheDocument();
});

test("shows the legs of a journey when tapped", async () => {
  signIn();
  server([200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  const card = await screen.findByRole("button", { name: /15:12 → 15:34/ });
  expect(screen.queryByText(/Stephansplatz/)).not.toBeInTheDocument();
  fireEvent.click(card);
  expect(screen.getByText("Walk 7 min to Stephansplatz")).toBeInTheDocument();
  expect(screen.getByText(/Stephansplatz → Kagran/)).toBeInTheDocument();
  expect(screen.getByText("+2")).toBeInTheDocument();
});

test("typed text is sent; another candidate keeps the said time", async () => {
  signIn();
  const when = { date: "2026-12-30", time: "19:00", mode: "arrive" };
  const other = { name: "Apollogasse", detail: "Wien", lat: 48.2, lon: 16.34 };
  server([200, answer({ heard: "Apollo Kino at 19:00", when, others: [other] })], [200, answer({ destination: other, when })]);
  show();
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "Apollo Kino at 19:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  fireEvent.click(await screen.findByRole("button", { name: "Apollogasse" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  expect(sent(0).text).toBe("Apollo Kino at 19:00");
  expect(sent(1).to).toEqual(other);
  expect(sent(1).when).toEqual(when);
  // the first guess was wrong: it must not stay among the places
  expect(sent(1).remember).toBe(true);
  expect(sent(1).instead).toEqual({ name: "Apollo", lat: 48.197, lon: 16.354 });
  // the one left behind stays available, the one shown is not offered against itself
  expect(await screen.findByRole("button", { name: "Apollo" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Apollogasse" })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Apollogasse" })).toBeInTheDocument();
});

test("says so when the time was not understood or has passed", async () => {
  signIn();
  server([200, answer({ timeUnderstood: false })], [200, answer({ notice: "time_passed" })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Time not understood, showing from now.");
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("That time has passed, showing from now.");
});

test("a repeated block says same as above", async () => {
  signIn();
  server([200, answer({ blocks: [{ label: "Now", journeys: [first], failed: false }, { label: "In 30 min", journeys: [first], failed: false }, { label: "In 1 h", journeys: [], failed: true }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Same as above");
  expect(screen.getByText("Couldn't load this one")).toBeInTheDocument();
});

test("explains errors, keeps what was heard, and asks again for a wrong passphrase", async () => {
  signIn();
  server([402, { error: "budget", heard: "кіно" }], [401, { error: "auth" }]);
  show();
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("This month's AI budget is used up. The places above still work.");
  expect(screen.getByLabelText("Where to")).toHaveValue("кіно");
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("Wrong passphrase, enter it again.");
  expect(screen.getByLabelText("Passphrase")).toBeInTheDocument();
  expect(localStorage.getItem("obb.trip.pass")).toBeNull();
});

test("says how soon to leave, and keeps counting", async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-30T14:08:30Z"));
  signIn();
  server([200, answer({ blocks: [{ label: "Now", journeys: [first], failed: false }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Leave in 4 min");
  await wait(4 * 60000);
  expect(screen.getByText("Leave now")).toBeInTheDocument();
  // gone, unless somebody is reading it on the way
  fireEvent.click(screen.getByRole("button", { name: /15:12 → 15:34/ }));
  await wait(2 * 60000);
  expect(screen.getByText("Left 2 min ago")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /15:12 → 15:34/ }));
  expect(screen.queryByText("15:12 → 15:34")).not.toBeInTheDocument();
  expect(screen.getByText("All of these have left")).toBeInTheDocument();
});

test("a journey far ahead shows no countdown, a cancelled one says so", async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-29T14:00:00Z"));
  signIn();
  server([200, answer({ blocks: [{ label: "Arrive by 15:40, tomorrow", journeys: [first, { ...later, cancelled: true }], failed: false }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("15:12 → 15:34");
  expect(screen.queryByText(/Leave in|Leave now|Left/)).not.toBeInTheDocument();
  expect(screen.getByText("Cancelled")).toBeInTheDocument();
  expect(screen.getAllByText("· 2 min late")).toHaveLength(2);
  // one block needs no comparison
  expect(screen.queryByRole("group", { name: "Compare" })).not.toBeInTheDocument();
});

test("compares now, in 30 min and in an hour side by side", async () => {
  signIn();
  const slow = ride("2026-12-30T14:42:00Z", "2026-12-30T15:19:00Z", { minutes: 37, changes: 2 });
  server([200, answer({ blocks: [{ label: "Now", journeys: [first], failed: false }, { label: "In 30 min", journeys: [slow], failed: false }, { label: "In 1 h", journeys: [], failed: true }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  const cells = within(await screen.findByRole("group", { name: "Compare" })).getAllByRole("button");
  expect(cells).toHaveLength(3);
  expect(cells[0]).toHaveTextContent("Now");
  expect(cells[0]).toHaveTextContent("15:12");
  expect(cells[0]).toHaveTextContent("22 min");
  expect(cells[0]).toHaveTextContent("direct");
  expect(cells[1]).toHaveTextContent("37 min");
  expect(cells[1]).toHaveTextContent("2 changes");
  expect(cells[2]).toHaveTextContent("not loaded");
  // jumps to the block; nothing to scroll in the test browser, it only must not break
  const scrolled = jest.fn();
  window.HTMLElement.prototype.scrollIntoView = scrolled;
  fireEvent.click(cells[1]);
  expect(scrolled).toHaveBeenCalledTimes(1);
  delete window.HTMLElement.prototype.scrollIntoView;
});

test("starts from home without asking for the position, and from here once that is chosen", async () => {
  signIn();
  const when = { date: "2026-12-30", time: "19:00", mode: "arrive" };
  server([200, answer({ when })]);
  const getCurrentPosition = jest.fn((found) => found({ coords: { latitude: 48.2, longitude: 16.37 } }));
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
  show();
  expect(screen.getByRole("button", { name: "From home" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("From home to");
  expect(sent(0).from).toEqual({ lat: home.lat, lon: home.lon });
  expect(getCurrentPosition).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  await screen.findByText("From where you are to");
  // the same trip from another start: the said time stays
  expect(sent(1)).toEqual({ to: answer().destination, when, from: { lat: 48.2, lon: 16.37 }, places: [home] });
  fireEvent.click(screen.getByRole("button", { name: "From home" }));
  await screen.findByText("From home to");
  expect(sent(2).from).toEqual({ lat: home.lat, lon: home.lon });
  expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  delete global.navigator.geolocation;
});

test("Here asks for the position when it is tapped, and the next question uses it", async () => {
  signIn();
  server([200, answer()]);
  let found;
  const getCurrentPosition = jest.fn((done) => (found = done));
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
  show();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "From here" })).toHaveTextContent("Locating…");
  await act(async () => found({ coords: { latitude: 48.2, longitude: 16.37 } }));
  expect(screen.getByRole("button", { name: "From here" })).toHaveTextContent("Here");
  expect(asked).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("From where you are to");
  expect(sent().from).toEqual({ lat: 48.2, lon: 16.37 });
  // one tap, one permission question
  expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  delete global.navigator.geolocation;
});

test("a question asked while the position is being looked for waits for it, without a second search", async () => {
  signIn();
  server([200, answer()]);
  let found;
  const getCurrentPosition = jest.fn((done) => (found = done));
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
  show();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await flush();
  expect(asked).not.toHaveBeenCalled();
  await act(async () => found({ coords: { latitude: 48.2, longitude: 16.37 } }));
  await screen.findByText("From where you are to");
  expect(sent().from).toEqual({ lat: 48.2, lon: 16.37 });
  expect(asked).toHaveBeenCalledTimes(1);
  expect(getCurrentPosition).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "From here" })).toHaveTextContent("Here");
  delete global.navigator.geolocation;
});

test("without a position Here goes back to Home and says so, and can be tried again", async () => {
  signIn();
  server([200, answer()]);
  const getCurrentPosition = jest.fn((found, failed) => failed(new Error("denied")));
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
  show();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  await screen.findByText(/Couldn't get your position, starting from home/);
  expect(screen.getByRole("button", { name: "From home" })).toHaveAttribute("aria-pressed", "true");
  expect(asked).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  await flush();
  expect(getCurrentPosition).toHaveBeenCalledTimes(2);
  delete global.navigator.geolocation;
});

test("Home tapped while the position is being looked for stays chosen", async () => {
  signIn();
  server([200, answer()]);
  let found;
  Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition: (done) => (found = done) } });
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Apollo");
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  fireEvent.click(screen.getByRole("button", { name: "From home" }));
  await act(async () => found({ coords: { latitude: 48.2, longitude: 16.37 } }));
  expect(screen.getByRole("button", { name: "From home" })).toHaveAttribute("aria-pressed", "true");
  // these journeys start from home already
  expect(asked).toHaveBeenCalledTimes(1);
  delete global.navigator.geolocation;
});

test("the place field can be emptied with one tap", async () => {
  signIn();
  server([200, answer()]);
  show();
  expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "Hofburg" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(screen.getByLabelText("Where to")).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  expect(asked).not.toHaveBeenCalled();
});

// 15:08 in Vienna
const atQuarterPast = () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-30T14:08:00Z"));
};
const wheel = (name) => screen.getByRole("spinbutton", { name });
const turn = (name, key, times = 1) => {
  for (let i = 0; i < times; i += 1) fireEvent.keyDown(wheel(name), { key });
};

test("the time wheel starts at the next quarter and moves by 15 minutes", () => {
  atQuarterPast();
  signIn();
  server([200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  expect(wheel("Day")).toHaveAttribute("aria-valuetext", "Today");
  expect(wheel("Hour")).toHaveAttribute("aria-valuetext", "15");
  expect(wheel("Minute")).toHaveAttribute("aria-valuetext", "15");
  expect(within(wheel("Minute")).getAllByText(/^\d\d$/).map((item) => item.textContent)).toEqual(["00", "15", "30", "45"]);
  turn("Minute", "ArrowDown");
  expect(wheel("Minute")).toHaveAttribute("aria-valuetext", "30");
  // the ends hold
  turn("Minute", "ArrowDown", 5);
  expect(wheel("Minute")).toHaveAttribute("aria-valuetext", "45");
});

test("scrolling the wheel picks the row in the middle", () => {
  atQuarterPast();
  signIn();
  server([200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  const hours = wheel("Hour");
  expect(hours.scrollTop).toBe(15 * 40);
  hours.scrollTop = 18 * 40 + 6;
  fireEvent.scroll(hours);
  expect(hours).toHaveAttribute("aria-valuetext", "18");
});

test("a chosen time goes with every kind of question until it is cleared", async () => {
  atQuarterPast();
  signIn();
  const when = { date: "2026-12-31", time: "18:30", mode: "arrive" };
  server([200, answer({ when })], [200, answer({ when })], [200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  fireEvent.click(screen.getByRole("button", { name: "Arrive by" }));
  turn("Day", "ArrowDown");
  turn("Hour", "ArrowDown", 3);
  turn("Minute", "ArrowDown");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "When: Arrive by 18:30, tomorrow" })).toBeInTheDocument();
  expect(asked).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Apollo");
  expect(sent(0).when).toEqual(when);
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "Hofburg" } });
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  await flush();
  expect(sent(1)).toMatchObject({ text: "Hofburg", when });
  // back to now: the trip on screen follows
  await waitFor(() => expect(screen.getByRole("button", { name: "Clear time" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Clear time" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(3));
  await flush();
  expect(sent(2).to).toEqual(answer().destination);
  expect(sent(2).when).toBeUndefined();
  expect(screen.getByRole("button", { name: "When: Now" })).toBeInTheDocument();
});

test("choosing a time for the trip on screen asks for it again", async () => {
  atQuarterPast();
  signIn();
  const when = { date: "2026-12-30", time: "15:15", mode: "depart" };
  server([200, answer()], [200, answer({ when })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Apollo");
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  await flush();
  expect(sent(1)).toEqual({ to: answer().destination, when, from: { lat: home.lat, lon: home.lon }, places: [home] });
  expect(screen.getByRole("button", { name: "When: Leave at 15:15, today" })).toBeInTheDocument();
});

test("a time said aloud replaces the chosen one", async () => {
  atQuarterPast();
  signIn();
  server([200, answer({ heard: "Hofburg at 20:00", when: { date: "2026-12-30", time: "20:00", mode: "arrive" } })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "Hofburg at 20:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  await screen.findByText("Apollo");
  // the row must not promise a time the journeys were not looked up for
  expect(screen.getByRole("button", { name: "When: Now" })).toBeInTheDocument();
});

test("a time that has passed cannot be chosen, and closing changes nothing", () => {
  atQuarterPast();
  signIn();
  server([200, answer()]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "When: Now" }));
  turn("Hour", "ArrowUp");
  expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
  expect(screen.getByText("That time has passed")).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "When: Now" })).toBeInTheDocument();
});

test("holds the shape of an answer while the first one loads, and keeps the old one while the next loads", async () => {
  signIn();
  const replies = [];
  route(jest.fn(() => new Promise((resolve) => replies.push(() => resolve({ ok: true, status: 200, json: () => Promise.resolve(answer()) })))));
  show();
  expect(screen.getByText("Where are we going?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByRole("status", { name: "Loading" });
  expect(screen.queryByText("Where are we going?")).not.toBeInTheDocument();
  await act(async () => replies[0]());
  await screen.findByText("Apollo");
  expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  expect(screen.getByText("15:12 → 15:34")).toBeInTheDocument();
  expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  await act(async () => replies[1]());
});

test("brings the answer to a new question into view, and leaves a refreshed one where it is", async () => {
  signIn();
  server([200, answer()]);
  const scrolled = jest.fn();
  window.HTMLElement.prototype.scrollIntoView = scrolled;
  show();
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "old words" } });
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Apollo");
  expect(scrolled).toHaveBeenCalledTimes(1);
  // a saved place is not what was typed before
  expect(screen.getByLabelText("Where to")).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
  await flush();
  expect(scrolled).toHaveBeenCalledTimes(1);
  delete window.HTMLElement.prototype.scrollIntoView;
});

// the same journey times, ridden on another line
const on = (line, journey) => ({ ...journey, legs: [journey.legs[0], { ...journey.legs[1], line }] });
const deferred = () => {
  const replies = [];
  route(
    jest.fn(
      () =>
        new Promise((resolve) =>
          replies.push((status = 200, body = answer()) => resolve({ ok: status < 300, status, json: () => Promise.resolve(body) })),
        ),
    ),
  );
  return replies;
};
const locatedAt = (latitude, longitude) =>
  Object.defineProperty(global.navigator, "geolocation", {
    configurable: true,
    value: { getCurrentPosition: (found) => found({ coords: { latitude, longitude } }) },
  });

test("the origin cannot be switched mid-request, and a failed switch keeps the old label", async () => {
  signIn();
  const replies = deferred();
  locatedAt(48.2, 16.37);
  show();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  expect(screen.getByRole("button", { name: "From home" })).toBeDisabled();
  await waitFor(() => expect(replies).toHaveLength(1));
  await act(async () => replies[0]());
  await screen.findByText("From where you are to");
  fireEvent.click(screen.getByRole("button", { name: "From home" }));
  await waitFor(() => expect(replies).toHaveLength(2));
  await act(async () => replies[1](502, { error: "routing" }));
  await screen.findByText("Couldn't get journeys, try again.");
  // these journeys were still routed from the phone's position
  expect(screen.getByText("From where you are to")).toBeInTheDocument();
  delete global.navigator.geolocation;
});

test("journeys with equal times on different lines stay apart, and leave with their answer", async () => {
  signIn();
  server(
    [200, answer({ blocks: [{ label: "Now", journeys: [on("60", first), on("62", first)], failed: false }, { label: "In 30 min", journeys: [on("64", first)], failed: false }, { label: "In 1 h", journeys: [], failed: false }] })],
    [200, answer({ blocks: [{ label: "Now", journeys: [later], failed: false }, { label: "In 30 min", journeys: [], failed: false }, { label: "In 1 h", journeys: [], failed: false }] })],
  );
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("64");
  expect(screen.queryByText("Same as above")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByRole("button", { name: /15:42 → 16:04/ });
  expect(screen.queryByText("60")).not.toBeInTheDocument();
  expect(screen.queryByText("62")).not.toBeInTheDocument();
});

test("a passphrase the request cannot carry is refused, not remembered", async () => {
  server([200, answer()]);
  const { unmount } = show();
  // the р is Cyrillic
  fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: "pass-рhrase" } });
  fireEvent.click(screen.getByRole("button", { name: "Save passphrase" }));
  expect(screen.getByText("Only Latin letters, digits and signs. Check the keyboard.")).toBeInTheDocument();
  expect(localStorage.getItem("obb.trip.pass")).toBeNull();
  unmount();
  localStorage.setItem("obb.trip.pass", "pass-рhrase");
  show();
  expect(screen.getByLabelText("Passphrase")).toBeInTheDocument();
});

test("a position far from Vienna starts from home", async () => {
  signIn();
  server([200, answer()]);
  locatedAt(47.8, 13.04);
  show();
  fireEvent.click(screen.getByRole("button", { name: "From here" }));
  await screen.findByText(/Couldn't get your position, starting from home/);
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("From home to");
  expect(sent().from).toEqual({ lat: home.lat, lon: home.lon });
  delete global.navigator.geolocation;
});

test("the side by side view shows the journey the server calls best", async () => {
  signIn();
  server([200, answer({ blocks: [{ label: "Now", journeys: [first, { ...later, best: true }], failed: false }, { label: "In 30 min", journeys: [later], failed: false }, { label: "In 1 h", journeys: [], failed: false }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  const cells = within(await screen.findByRole("group", { name: "Compare" })).getAllByRole("button");
  expect(cells[0]).toHaveTextContent("15:42");
});

test("warns about a change that may not work out, and says how long each change is", async () => {
  signIn();
  const leg = (line, departAt, arriveAt, extra) => ({ kind: "sbahn", line, from: "Liesing", to: "Stadlau", departAt, arriveAt, minutes: 10, delayMin: 0, ...extra });
  const over = (changeMin, risky) =>
    ride("2026-12-30T14:12:00Z", `2026-12-30T14:4${changeMin}:00Z`, {
      legs: [leg("255", "2026-12-30T14:12:00Z", "2026-12-30T14:22:00Z"), leg("S3", "2026-12-30T14:23:00Z", "2026-12-30T14:40:00Z", { changeMin, risky })],
    });
  const block = (label, ...journeys) => ({ label, journeys, failed: false });
  server([200, answer({ blocks: [block("Now", over(1, true)), block("In 30 min", over(4, false))] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  const risky = await screen.findByRole("button", { name: /15:12 → 15:41/ });
  const safe = screen.getByRole("button", { name: /15:12 → 15:44/ });
  expect(risky).toHaveTextContent("Risky change: 1 min at Liesing");
  expect(safe).not.toHaveTextContent(/risky/i);
  const [nowCell, laterCell] = within(screen.getByRole("group", { name: "Compare" })).getAllByRole("button");
  expect(nowCell).toHaveTextContent("risky change");
  expect(laterCell).not.toHaveTextContent("risky");
  fireEvent.click(risky);
  expect(screen.getByText("Change: 1 min, risky")).toBeInTheDocument();
  fireEvent.click(safe);
  expect(screen.getByText("Change: 4 min")).toBeInTheDocument();
});

test("says how long is spent waiting on the way", async () => {
  signIn();
  const leg = (line, departAt, arriveAt) => ({ kind: "tram", line, from: "A", to: "B", departAt, arriveAt, minutes: 10, delayMin: 0 });
  const journey = ride("2026-12-30T14:12:00Z", "2026-12-30T14:40:00Z", {
    legs: [leg("60", "2026-12-30T14:12:00Z", "2026-12-30T14:22:00Z"), leg("62", "2026-12-30T14:28:00Z", "2026-12-30T14:40:00Z")],
  });
  server([200, answer({ blocks: [{ label: "Now", journeys: [journey], failed: false }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText(/wait 6 min/);
});

const spot = (name, kind, detail = `${name} street, Wien`, lat = 48.2) => ({ name, detail, lat, lon: 16.3, kind });
const chipNames = () => within(screen.getByRole("group", { name: "Places" })).getAllByRole("button").map((b) => b.textContent);

test("offers Home and the places the family goes to, as the server lists them", async () => {
  signIn();
  server([200, answer()]);
  const places = [spot("Hofburg", "recent"), spot("Apollo", "recent"), spot("Donauzentrum", "frequent"), spot("Prater", "frequent")];
  route(asked, () => respond(200, { places }));
  show();
  await screen.findByRole("button", { name: "Hofburg" });
  expect(chipNames()).toEqual(["Home", "Hofburg", "Apollo", "Donauzentrum", "Prater"]);
  expect(JSON.parse(listed.mock.calls[0][1].body)).toEqual({ list: true, places: [home] });
  expect(listed.mock.calls[0][1].headers["x-passphrase"]).toBe("right-passphrase");
  fireEvent.click(screen.getByRole("button", { name: "Prater" }));
  await screen.findByRole("heading", { name: "Apollo" });
  expect(sent().to).toEqual({ name: "Prater", detail: "Prater street, Wien", lat: 48.2, lon: 16.3 });
  expect(sent().remember).toBe(true);
});

test("an answer brings the new places, and they are there at once next time", async () => {
  signIn();
  server([200, answer({ places: [spot("Apollo", "recent")] })]);
  const { unmount } = show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByRole("button", { name: "Apollo" });
  unmount();
  route(asked, () => new Promise(() => {}));
  show();
  expect(chipNames()).toEqual(["Home", "Apollo"]);
});

test("a list that arrives late does not undo a newer answer", async () => {
  signIn();
  server([200, answer({ places: [spot("Apollo", "recent")] })]);
  let deliver;
  route(asked, () => new Promise((resolve) => (deliver = resolve)));
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByRole("button", { name: "Apollo" });
  await act(async () => deliver({ ok: true, status: 200, json: () => Promise.resolve({ places: [] }) }));
  expect(screen.getByRole("button", { name: "Apollo" })).toBeInTheDocument();
});

test("another candidate cannot be picked twice while the first pick is on its way", async () => {
  signIn();
  const replies = deferred();
  const others = [{ name: "Apollogasse", detail: "Wien", lat: 48.2, lon: 16.34 }];
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await waitFor(() => expect(replies).toHaveLength(1));
  await act(async () => replies[0](200, answer({ others })));
  fireEvent.click(screen.getByRole("button", { name: "Apollogasse" }));
  expect(screen.getByRole("button", { name: "Apollogasse" })).toBeDisabled();
  await waitFor(() => expect(replies).toHaveLength(2));
  await act(async () => replies[1](200, answer({ destination: others[0] })));
});

test("nothing that asks again works while an answer is on its way", async () => {
  signIn();
  const replies = deferred();
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await waitFor(() => expect(replies).toHaveLength(1));
  await act(async () => replies[0]());
  fireEvent.change(screen.getByLabelText("Where to"), { target: { value: "Hofburg" } });
  fireEvent.click(screen.getByRole("button", { name: "Go" }));
  // Refresh would ask for the old destination again and throw the new answer away
  expect(screen.getByRole("button", { name: "Refresh" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Home" })).toBeDisabled();
  await waitFor(() => expect(replies).toHaveLength(2));
  await act(async () => replies[1]());
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
});

test("a repeated block shows the best journey, as the side by side view does", async () => {
  signIn();
  const both = [first, { ...later, best: true }];
  server([200, answer({ blocks: [{ label: "Now", journeys: both, failed: false }, { label: "In 30 min", journeys: both, failed: false }, { label: "In 1 h", journeys: [], failed: false }] })]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await screen.findByText("Same as above");
  expect(screen.getAllByRole("button", { name: /15:42 → 16:04/ })).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: /15:12 → 15:34/ })).toHaveLength(1);
});

test("a failure says whether the service was reached at all", async () => {
  signIn();
  route(jest.fn(() => Promise.reject(new TypeError("Load failed"))));
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  expect(await screen.findByText("No connection, try again.")).toBeInTheDocument();
});

test("an answer the app does not know shows its status, so that it can be traced", async () => {
  signIn();
  server([429, { Reason: "ReservedFunctionConcurrentInvocationLimitExceeded" }]);
  show();
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  expect(await screen.findByText("Something went wrong, try again. (429)")).toBeInTheDocument();
});

test("two places with one name are told apart by the street", async () => {
  signIn();
  server([200, answer()]);
  route(asked, () => respond(200, { places: [spot("McDonald's", "recent", "Kärntner Straße, Innere Stadt"), spot("McDonald's", "frequent", "Wagramer Straße 81, Kagran", 48.23)] }));
  show();
  await screen.findByRole("button", { name: "McDonald's, Kärntner Straße" });
  expect(screen.getByRole("button", { name: "McDonald's, Wagramer Straße 81" })).toBeInTheDocument();
});

test("a wrong passphrase found while listing the places asks again", async () => {
  signIn();
  server([200, answer()]);
  route(asked, () => respond(401, { error: "auth" }));
  show();
  await screen.findByText("Wrong passphrase, enter it again.");
  expect(screen.getByLabelText("Passphrase")).toBeInTheDocument();
  expect(localStorage.getItem("obb.trip.pass")).toBeNull();
});

// getUserMedia answers when the test says so
function microphone() {
  const stop = jest.fn();
  let give;
  let deny;
  const getUserMedia = jest.fn(
    () =>
      new Promise((resolve, reject) => {
        give = () => resolve({ getTracks: () => [{ stop }] });
        deny = () => reject(new Error("NotAllowedError"));
      }),
  );
  Object.defineProperty(global.navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  const recorders = [];
  global.MediaRecorder = class {
    static isTypeSupported = () => true;
    constructor() {
      recorders.push(this);
      this.mimeType = "audio/webm;codecs=opus";
      this.state = "inactive";
    }
    start() {
      this.state = "recording";
      this.onstart?.();
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["sound"], { type: "audio/webm" }) });
      this.onstop?.();
    }
  };
  return {
    stop,
    getUserMedia,
    recorders,
    give: () => act(async () => give()),
    deny: () => act(async () => deny()),
  };
}

const wait = (ms) => act(async () => jest.advanceTimersByTime(ms));
const mic = () => screen.getByTestId("mic");

function startMic() {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-30T14:05:00Z"));
  signIn();
  server([200, answer({ heard: "кіно" })]);
  const device = microphone();
  show();
  return device;
}

test("hold to talk: releasing sends the recording and frees the microphone", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await device.give();
  expect(mic()).toHaveTextContent("Speak now");
  expect(mic()).toHaveTextContent("Release to send");
  expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  await wait(1200);
  expect(mic()).toHaveTextContent("0:01");
  fireEvent.pointerUp(mic());
  fireEvent.lostPointerCapture(mic());
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
  expect(sent().audio).toBe(Buffer.from("sound").toString("base64"));
  expect(sent().mime).toBe("audio/webm;codecs=opus");
  expect(device.stop).toHaveBeenCalled();
});

test("a short tap records until the next tap, even when the microphone is slow", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await wait(100);
  fireEvent.pointerUp(mic());
  fireEvent.lostPointerCapture(mic());
  await device.give();
  expect(mic()).toHaveTextContent("Speak now");
  expect(mic()).toHaveTextContent("Tap to send");
  await wait(2000);
  expect(asked).not.toHaveBeenCalled();
  fireEvent.pointerDown(mic());
  fireEvent.pointerUp(mic());
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
  expect(device.getUserMedia).toHaveBeenCalledTimes(1);
});

test("a tapped recording can be cancelled, and nothing is sent", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await wait(100);
  fireEvent.pointerUp(mic());
  await device.give();
  await wait(3000);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await flush();
  expect(mic()).toHaveTextContent("Hold to talk");
  expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  expect(device.stop).toHaveBeenCalled();
  expect(asked).not.toHaveBeenCalled();
});

test("a long press released before the microphone is ready asks to hold again", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await wait(900);
  fireEvent.pointerUp(mic());
  await device.give();
  expect(screen.getByText("Hold again")).toBeInTheDocument();
  expect(device.stop).toHaveBeenCalled();
  expect(asked).not.toHaveBeenCalled();
});

test("too short, cancelled or hidden recordings are thrown away", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await device.give();
  await wait(100);
  fireEvent.pointerUp(mic()); // a tap: keeps recording
  fireEvent.pointerDown(mic()); // stopped after 0.2 s in total
  await wait(100);
  expect(screen.getByText("Too short")).toBeInTheDocument();

  fireEvent.pointerUp(mic());
  fireEvent.pointerDown(mic());
  await device.give();
  await wait(1000);
  fireEvent.pointerCancel(mic());
  await flush();
  expect(asked).not.toHaveBeenCalled();
  expect(device.stop).toHaveBeenCalledTimes(2);
});

test("stops by itself after 30 seconds", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await device.give();
  await wait(30000);
  await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
});

test("says when the microphone is blocked, and hides the button where there is none", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await device.deny();
  expect(screen.getByText("Microphone blocked, type instead.")).toBeInTheDocument();
});

test("leaving the Trip tab throws the recording away", async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-30T14:05:00Z"));
  signIn();
  server([200, answer()]);
  const device = microphone();
  const props = { url: URL_, home, colors: { DEFAULT: "bg-cyan-500" } };
  const { rerender } = render(<Trip {...props} active />);
  fireEvent.pointerDown(mic());
  await device.give();
  await wait(2000);
  rerender(<Trip {...props} active={false} />);
  await flush();
  expect(device.stop).toHaveBeenCalled();
  expect(asked).not.toHaveBeenCalled();
});

test("a recorder that cannot start says so and frees the microphone", async () => {
  const device = startMic();
  global.MediaRecorder = class {
    static isTypeSupported = () => true;
    constructor() {
      throw new Error("NotSupportedError");
    }
  };
  fireEvent.pointerDown(mic());
  await device.give();
  expect(screen.getByText("Couldn't record, type instead.")).toBeInTheDocument();
  expect(mic()).toHaveTextContent("Hold to talk");
  expect(device.stop).toHaveBeenCalled();
});

test("asking another way drops the recording in progress", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await wait(100);
  fireEvent.pointerUp(mic());
  await device.give();
  await wait(2000);
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await flush();
  expect(device.stop).toHaveBeenCalled();
  await wait(30000);
  expect(asked).toHaveBeenCalledTimes(1);
  expect(sent().audio).toBeUndefined();
});

test("a recording the phone ends by itself is reported, not silently lost", async () => {
  const device = startMic();
  fireEvent.pointerDown(mic());
  await device.give();
  await wait(2000);
  await act(async () => device.recorders[0].stop()); // a call came in
  expect(screen.getByText("Recording stopped, try again.")).toBeInTheDocument();
  expect(mic()).toHaveTextContent("Hold to talk");
  expect(asked).not.toHaveBeenCalled();
});

test("no recorder, no mic button", () => {
  signIn();
  server([200, answer()]);
  show();
  expect(screen.queryByTestId("mic")).not.toBeInTheDocument();
});

describe("inside the app", () => {
  const boards = () => {
    global.fetch = jest.fn(() => Promise.resolve({ json: () => Promise.resolve([]) }));
  };

  test("there is no Trip tab until the planner is configured", () => {
    boards();
    render(<App />);
    expect(screen.queryByRole("button", { name: "Trip" })).not.toBeInTheDocument();
  });

  test("looking for the location again after a break does not move away from Trip", async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-30T14:05:00Z"));
    process.env.REACT_APP_TRIP_URL = URL_;
    const getCurrentPosition = jest.fn();
    Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
    boards();
    render(<App />);
    const tabs = screen.getByRole("navigation", { name: "Tabs" });
    fireEvent.click(within(tabs).getByRole("button", { name: "Trip" }));
    const visibility = (state) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    visibility("hidden");
    jest.setSystemTime(Date.now() + 31 * 60000);
    visibility("visible");
    expect(getCurrentPosition).toHaveBeenCalledTimes(2);
    act(() => getCurrentPosition.mock.lastCall[0]({ coords: { latitude: 48.2, longitude: 16.37 } }));
    await flush();
    expect(within(tabs).getByRole("button", { name: "Trip" })).toHaveAttribute("aria-current", "page");
    expect(localStorage.getItem("obb.tab")).not.toBe("trip");
    delete document.visibilityState;
    delete global.navigator.geolocation;
  });
});

const type = async (text) => {
  const input = screen.getByLabelText("Where to");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  await flush();
  return input;
};
const suggested = () => {
  const list = screen.queryByRole("list", { name: "Stops" });
  return list ? within(list).getAllByRole("button").map((button) => button.textContent) : [];
};

test("suggests stops while typing, and a tap on one asks for it right away", async () => {
  signIn();
  server([200, answer()]);
  show();
  await type("karlspl");
  await waitFor(() => expect(suggested()[0]).toBe("Karlsplatz"));
  fireEvent.click(screen.getByRole("button", { name: "Karlsplatz" }));
  expect(suggested()).toEqual([]);
  await screen.findByText("Apollo");
  expect(sent().text).toBeUndefined();
  expect(sent().to).toMatchObject({ name: "Karlsplatz", detail: "Stop" });
  expect(sent().to.lat).toBeCloseTo(48.2, 1);
  expect(sent().remember).toBe(true);
});

test("suggestions never replace what was typed", async () => {
  signIn();
  server([200, answer()]);
  show();
  const input = await type("Karlspl");
  await waitFor(() => expect(suggested()).not.toEqual([]));
  expect(input).toHaveValue("Karlspl");
  fireEvent.submit(input);
  expect(suggested()).toEqual([]);
  await screen.findByText("Apollo");
  expect(sent().text).toBe("Karlspl");
  expect(sent().to).toBeUndefined();
});

test("no suggestions for an address, after leaving the field, or for what was spoken", async () => {
  signIn();
  server([200, answer({ heard: "Karlsplatz" })]);
  show();
  await type("Karlspl");
  await waitFor(() => expect(suggested()).not.toEqual([]));
  const input = await type("Karlsplatz 1");
  expect(suggested()).toEqual([]);
  await type("Karlspl");
  expect(suggested()).not.toEqual([]);
  fireEvent.blur(input);
  expect(suggested()).toEqual([]);
  // the answer writes what was heard into the field
  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  await waitFor(() => expect(input).toHaveValue("Karlsplatz"));
  expect(suggested()).toEqual([]);
});

test("an answer that comes while typing does not open suggestions for what was heard", async () => {
  signIn();
  const replies = deferred();
  show();
  await type("Karlspl");
  await waitFor(() => expect(suggested()).not.toEqual([]));
  fireEvent.submit(screen.getByLabelText("Where to"));
  await waitFor(() => expect(replies).toHaveLength(1));
  await type("Stephanspl");
  await act(async () => replies[0](200, answer({ heard: "Karlsplatz" })));
  await waitFor(() => expect(screen.getByLabelText("Where to")).toHaveValue("Karlsplatz"));
  expect(suggested()).toEqual([]);
});

describe("an answer that is being looked at does not grow old", () => {
  const at = (minutes) => new Date(Date.parse("2026-12-30T14:00:00Z") + minutes * 60000).toISOString();
  // leaves the door at `door`, the bus goes four minutes later
  const trip = (door, line = "255") => ({
    departAt: at(door), arriveAt: at(door + 40), minutes: 40, changes: 0, walkMinutes: 4, cancelled: false,
    legs: [
      { kind: "walk", line: null, from: "", to: "Rodaun", departAt: at(door), arriveAt: at(door + 4), minutes: 4, delayMin: 0 },
      { kind: "bus", line, from: "Rodaun", to: "Liesing", departAt: at(door + 4), arriveAt: at(door + 40), minutes: 36, delayMin: 0 },
    ],
  });
  const block = (label, ...journeys) => ({ label, journeys, failed: false });
  const clock = (minutes) => new Intl.DateTimeFormat("de-AT", { timeZone: "Europe/Vienna", hour: "2-digit", minute: "2-digit" }).format(new Date(at(minutes)));
  const card = (door) => screen.queryByRole("button", { name: new RegExp(`${clock(door)} → `) });
  const NEW = answer({ blocks: [block("Now", trip(20, "259"), trip(25, "259"))] });
  const visibility = (value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  const unlock = async () => {
    visibility("hidden");
    visibility("visible");
    await flush();
  };

  // asked at 15:00 by the first tap; the later questions are the quiet ones
  const open = async (journeys, ...later) => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(at(0)));
    signIn();
    server([200, answer({ blocks: [block("Now", ...journeys)] })], ...later);
    show();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    await flush();
  };
  afterEach(() => delete document.visibilityState);

  test("a journey stays while one walks to its stop, and goes when the bus has left", async () => {
    await open([trip(1), trip(10), trip(12), trip(14), trip(16)], [200, NEW]);
    await wait(3 * 60000);
    expect(card(1)).toBeInTheDocument();
    expect(card(1)).toHaveTextContent("Bus leaves in 2 min");
    await wait(3 * 60000);
    expect(card(1)).not.toBeInTheDocument();
    expect(card(10)).toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(1); // four are left
  });

  test("with three left the same question is asked again, quietly", async () => {
    await open([trip(1), trip(10), trip(12), trip(14)], [200, NEW]);
    await wait(6 * 60000);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(sent(1)).toMatchObject({ to: { name: "Apollo" }, from: { lat: home.lat, lon: home.lon } });
    expect(sent(1).remember).toBeUndefined();
    expect(card(20)).toBeInTheDocument();
    expect(card(10)).not.toBeInTheDocument();
  });

  test("it is not asked while somebody may be walking to a stop, but afterwards", async () => {
    await open([trip(1), trip(5), trip(30)], [200, NEW]);
    await wait(6 * 60000 + 30000); // 15:06: the first has left, the second is walked to
    expect(card(1)).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(1);
    await wait(4 * 60000);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  test("an open card holds everything back", async () => {
    await open([trip(1), trip(10)], [200, NEW]);
    fireEvent.click(card(1));
    await wait(7 * 60000);
    await unlock();
    expect(card(1)).toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(1);
    fireEvent.click(card(1)); // closed: gone, and the question is due
    await wait(20000);
    expect(card(1)).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(2);
  });

  test("unlocking the phone brings the answer up to date, unless it is fresh", async () => {
    await open([trip(10), trip(12), trip(14), trip(16)], [200, NEW]);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(1);
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(card(20)).toBeInTheDocument();
  });

  test("nothing is asked while something is typed; words left from the question do not count", async () => {
    await open([trip(10), trip(12)], [200, NEW]);
    await type("Karls");
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(1);
    fireEvent.blur(screen.getByLabelText("Where to"));
    await wait(20000);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  test("a time that was chosen but could not be asked for is not thrown away", async () => {
    await open([trip(10), trip(12)], [502, { error: "routing" }], [200, NEW]);
    fireEvent.click(screen.getByRole("button", { name: /^When:/ }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await flush();
    const row = screen.getByRole("button", { name: /^When:/ }).getAttribute("aria-label");
    expect(row).not.toBe("When: Now");
    const count = asked.mock.calls.length;
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(count);
    expect(screen.getByRole("button", { name: /^When:/ })).toHaveAttribute("aria-label", row);
  });

  test("an answer that comes when a card has been opened meanwhile is not used", async () => {
    await open([trip(10), trip(12)]);
    const replies = deferred();
    await wait(60000);
    await unlock();
    expect(replies).toHaveLength(1);
    fireEvent.click(card(10));
    await act(async () => replies[0](200, NEW));
    expect(card(10)).toBeInTheDocument();
    expect(card(20)).not.toBeInTheDocument();
  });

  test("a refresh that fails changes nothing and says nothing, and is tried again", async () => {
    await open([trip(10), trip(12)], [502, { error: "routing" }], [200, NEW]);
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(card(10)).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't get journeys/)).not.toBeInTheDocument();
    await wait(20000);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(card(20)).toBeInTheDocument();
  });

  test("a quiet refresh does not move the page, not even after a question that failed", async () => {
    const scrolled = jest.fn();
    window.HTMLElement.prototype.scrollIntoView = scrolled;
    await open([trip(10), trip(12)], [404, { error: "no_place" }], [200, NEW]);
    const input = await type("Nowhere");
    fireEvent.submit(input);
    await flush();
    scrolled.mockClear();
    await wait(60000);
    await unlock();
    expect(card(20)).toBeInTheDocument();
    expect(scrolled).not.toHaveBeenCalled();
    delete window.HTMLElement.prototype.scrollIntoView;
  });

  test("a refresh by hand keeps the card open that is in the new answer too", async () => {
    await open([trip(10), trip(12)], [200, answer({ blocks: [block("Now", trip(12), trip(20))] })], [200, NEW]);
    fireEvent.click(card(10));
    fireEvent.click(card(12));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await flush();
    expect(card(12)).toHaveAttribute("aria-expanded", "true");
    expect(card(10)).not.toBeInTheDocument();
    // the card that is gone holds nothing back
    fireEvent.click(card(12));
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(3);
  });

  test("a block that could not be loaded does not replace a good one", async () => {
    await open([trip(10), trip(12)], [200, answer({ blocks: [{ label: "Now", journeys: [], failed: true }] })]);
    await wait(60000);
    await unlock();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(card(10)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load this one")).not.toBeInTheDocument();
  });

  test("a trip from here is not asked again by itself: it would need a new position", async () => {
    const getCurrentPosition = jest.fn((found) => found({ coords: { latitude: 48.2, longitude: 16.37 } }));
    Object.defineProperty(global.navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
    await open([trip(1), trip(10)], [200, answer({ blocks: [block("Now", trip(1), trip(10))] })], [200, NEW]);
    fireEvent.click(screen.getByRole("button", { name: "From here" }));
    await flush();
    const count = asked.mock.calls.length;
    await wait(7 * 60000);
    await unlock();
    expect(card(1)).not.toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(count);
    delete global.navigator.geolocation;
  });
});
