/**
 * How long something took, or has taken so far at `now` if it hasn't ended.
 * Takes the time as an input, rather than reading the clock, so it stays pure.
 */
export function formatDuration({
  start,
  end,
  now,
}: {
  start: string | null;
  end: string | null;
  now: number;
}) {
  if (!start) return "–";
  const ms = (end ? new Date(end).getTime() : now) - new Date(start).getTime();
  const seconds = Math.max(ms, 0) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  // Round once, then split, so 119.6s reads "2m 0s" rather than "1m 60s".
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

/** How long before `now` something happened, like "5m ago". */
export function formatAge({ at, now }: { at: string | null; now: number }) {
  if (!at) return "–";
  const seconds = Math.max(Math.round((now - new Date(at).getTime()) / 1000), 0);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/** How long until `now` reaches a time, like "in 5m", or "now" once it has passed. */
export function formatUntil({ at, now }: { at: string | null; now: number }) {
  if (!at) return "–";
  const seconds = Math.round((new Date(at).getTime() - now) / 1000);
  if (seconds <= 0) return "now";
  if (seconds < 60) return `in ${seconds}s`;
  if (seconds < 3600) return `in ${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `in ${Math.floor(seconds / 3600)}h`;
  return `in ${Math.floor(seconds / 86400)}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A moment as a day and a time to the minute, in UTC, like "7 Dec 04:00": how a schedule's ticks are written. */
export function formatUtcMinute(at: string | null) {
  if (!at) return "–";
  const date = new Date(at);
  const time = [date.getUTCHours(), date.getUTCMinutes()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${time}`;
}
