// How long there is to change from one ride to the next.
const MINUTE = 60000;
const RISKY_CHANGE_MIN = 1; // the family's own limit: up to this it may not work out

export const isRiskyChange = (minutes) => minutes <= RISKY_CHANGE_MIN;

// Every ride after the first gets `changeMin`, without the walks listed in between, and `risky`.
export function markChanges(legs) {
  let arrivedAt = NaN;
  let walked = 0;
  return legs.map((leg) => {
    if (leg.kind === 'walk') {
      walked += leg.minutes;
      return leg;
    }
    const minutes = Math.floor((Date.parse(leg.departAt) - arrivedAt) / MINUTE) - walked;
    arrivedAt = Date.parse(leg.arriveAt);
    walked = 0;
    if (Number.isNaN(minutes)) return leg;
    const changeMin = Math.max(0, minutes);
    return { ...leg, changeMin, risky: isRiskyChange(changeMin) };
  });
}

export const isRisky = (journey) => journey.legs.some((leg) => leg.risky);
