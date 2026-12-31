import { act, render } from "@testing-library/react";
import { useResume } from "./useResume";

let resumed;
const Page = () => {
  useResume(resumed);
  return null;
};
const visibility = (value) => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};
const fire = (event) =>
  act(() => {
    window.dispatchEvent(event);
  });

beforeEach(() => {
  jest.useFakeTimers();
  resumed = jest.fn();
  render(<Page />);
});
afterEach(() => {
  delete document.visibilityState;
  jest.useRealTimers();
});

test("coming back after being hidden counts, once per burst", () => {
  visibility("hidden");
  expect(resumed).not.toHaveBeenCalled();
  visibility("visible");
  fire(new Event("focus"));
  expect(resumed).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(6000);
  visibility("hidden");
  visibility("visible");
  expect(resumed).toHaveBeenCalledTimes(2);
});

test("a page that never went away does not come back", () => {
  fire(new Event("focus"));
  fire(new Event("pageshow"));
  visibility("visible");
  act(() => {
    jest.advanceTimersByTime(5 * 60000);
  });
  expect(resumed).not.toHaveBeenCalled();
});

test("a page brought back from the browser's memory counts", () => {
  fire(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(resumed).toHaveBeenCalledTimes(1);
});

test("timers that stood still give the lock away, even without any event", () => {
  jest.setSystemTime(Date.now() + 10 * 60000);
  act(() => {
    jest.advanceTimersByTime(15000);
  });
  expect(resumed).toHaveBeenCalledTimes(1);
});

test("slow timers of a hidden page do not", () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  jest.setSystemTime(Date.now() + 10 * 60000);
  act(() => {
    jest.advanceTimersByTime(15000);
  });
  expect(resumed).not.toHaveBeenCalled();
});
