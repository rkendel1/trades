/**
 * Trading sessions without locale data (an AppBoundry artifact has no Intl). New York time is computed from the US
 * daylight-saving rule: from the second Sunday of March 02:00 to the first Sunday of November 02:00 local.
 *
 * Known limitation: exchange holidays and early closes are not in this calendar. The venue's reported status (an
 * instrument's `status`, from the gateway) is authoritative and is checked first; the calendar is the fallback.
 */
import type { Instrument, SessionCalendar } from "./types.js";

function nthSundayUtc(year: number, month: number, n: number): number {
  const first = new Date(Date.UTC(year, month, 1));
  const offset = (7 - first.getUTCDay()) % 7;
  return Date.UTC(year, month, 1 + offset + 7 * (n - 1));
}

/** Offset of New York from UTC in hours at a UTC instant (-4 in daylight time, -5 otherwise). */
export function newYorkOffsetHours(t: number): number {
  const year = new Date(t).getUTCFullYear();
  const dstStart = nthSundayUtc(year, 2, 2) + 7 * 3_600_000; // 02:00 EST = 07:00 UTC
  const dstEnd = nthSundayUtc(year, 10, 1) + 6 * 3_600_000; // 02:00 EDT = 06:00 UTC
  return t >= dstStart && t < dstEnd ? -4 : -5;
}

/** New York wall-clock parts for a UTC instant. */
export function newYork(t: number): { weekday: number; minutes: number } {
  const local = new Date(t + newYorkOffsetHours(t) * 3_600_000);
  return { weekday: local.getUTCDay(), minutes: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

export interface SessionState {
  open: boolean;
  reason: string;
}

export function calendarOpen(calendar: SessionCalendar, t: number): SessionState {
  switch (calendar) {
    case "24x7":
      return { open: true, reason: "trades around the clock" };
    case "us_equities": {
      const { weekday, minutes } = newYork(t);
      if (weekday === 0 || weekday === 6) return { open: false, reason: "US equities are closed at the weekend" };
      if (minutes < 9 * 60 + 30 || minutes >= 16 * 60) return { open: false, reason: "outside US regular hours (09:30–16:00 New York)" };
      return { open: true, reason: "US regular hours" };
    }
    case "fx_24x5": {
      const { weekday, minutes } = newYork(t);
      const closed = weekday === 6 || (weekday === 5 && minutes >= 17 * 60) || (weekday === 0 && minutes < 17 * 60);
      return closed ? { open: false, reason: "FX is closed from Friday 17:00 to Sunday 17:00 New York" } : { open: true, reason: "FX week" };
    }
    case "venue":
      return { open: true, reason: "decided by the venue's status" };
  }
}

/** The venue's reported status wins; the calendar decides only when the venue is online or silent. */
export function sessionState(instrument: Pick<Instrument, "session" | "status">, t: number): SessionState {
  if (instrument.status === "halted") return { open: false, reason: "the venue reports trading halted" };
  if (instrument.status === "closed") return { open: false, reason: "the venue reports the market closed" };
  return calendarOpen(instrument.session, t);
}
