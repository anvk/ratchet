import type { RunEvent } from "@ratchet/api/types";
import { EventPill } from "./EventPill";
import { Panel } from "./Panel";

/** The signal's name, for an event about a signal: it is about no step. */
function signalName(event: RunEvent) {
  const { detail } = event;
  if (event.type !== "signal_received" || typeof detail !== "object" || detail === null) {
    return null;
  }
  return "signal" in detail && typeof detail.signal === "string" ? detail.signal : null;
}

/** A run's history, oldest first: when each thing happened, and to which step, by which worker. */
export function EventList({ events }: { events: RunEvent[] | undefined }) {
  return (
    <Panel>
      <h2 className="mb-3 font-semibold">Events</h2>
      <ol>
        {events?.map((event) => (
          <li key={event.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-0.75">
            <time className="font-mono text-[13px] text-muted">
              {new Date(event.at).toLocaleTimeString()}
            </time>
            <EventPill type={event.type} />
            <span className="text-muted">
              {[event.step_name ?? signalName(event), event.worker_id].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
