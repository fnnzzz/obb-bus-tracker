import { useEffect, useRef } from "react";

const BEAT_MS = 15000;
// timers stand still while the phone is locked: a gap this long means that it was
const AWAY_MS = 40000;
// one unlock is reported by several events
const ONCE_MS = 5000;

const visible = () => document.visibilityState === "visible";

// Calls back when the page is looked at again after the phone was locked or another app was in front.
// A home-screen app on an iPhone does not always get `visibilitychange`, so the clock is watched as well.
export function useResume(onResume) {
  const latest = useRef(onResume);
  useEffect(() => {
    latest.current = onResume;
  });

  useEffect(() => {
    let beat = Date.now();
    let last = -Infinity;
    let hidden = false;
    const wasAway = () => hidden || Date.now() - beat > AWAY_MS;
    const resume = () => {
      const now = Date.now();
      beat = now;
      hidden = false;
      if (now - last < ONCE_MS) return;
      last = now;
      latest.current();
    };
    const onVisibility = () => {
      if (!visible()) hidden = true;
      else if (wasAway()) resume();
    };
    const onFocus = () => {
      if (visible() && wasAway()) resume();
    };
    const onPageShow = (event) => {
      if (event.persisted) resume();
    };
    const timer = setInterval(() => {
      // a browser slows the timers of a hidden tab down, that is no lock
      if (visible() && wasAway()) resume();
      else beat = Date.now();
    }, BEAT_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);
}
