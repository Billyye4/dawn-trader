import { etParts } from "@/lib/worker/schedule";

// The session pill in the header. Until session times come from the broker
// (ARCHITECTURE.md, "Trading hours"), this works from the clock alone: it
// knows regular hours and weekends, not holidays or early closes, and doesn't
// claim an extended session is open.

export interface SessionLabel {
  open: boolean;
  text: string;
}

const OPEN = 9 * 60 + 30;
const CLOSE = 16 * 60;

export function sessionLabel(now: Date): SessionLabel {
  const { weekday, minutes } = etParts(now);
  const weekdayNow = weekday >= 1 && weekday <= 5;
  if (weekdayNow && minutes >= OPEN && minutes < CLOSE) {
    return { open: true, text: "Regular hours · until 4:00 PM ET" };
  }
  if (weekdayNow && minutes < OPEN) {
    return { open: false, text: "Before the open · regular hours at 9:30 AM ET" };
  }
  if (weekday >= 1 && weekday <= 4) {
    return { open: false, text: "After the close · opens tomorrow 9:30 AM ET" };
  }
  return { open: false, text: "Weekend · opens Monday 9:30 AM ET" };
}
