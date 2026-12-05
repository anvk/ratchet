import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { canCancel, canRedrive } from "@ratchet/engine/utils";
import { useCancelRun } from "../hooks/mutations/useCancelRun";
import { useRedriveRun } from "../hooks/mutations/useRedriveRun";
import { useSendSignal } from "../hooks/mutations/useSendSignal";
import { useRun } from "../hooks/queries/useRun";
import { useRunEvents } from "../hooks/queries/useRunEvents";
import { isRunFinished } from "../utils/runs";
import type { RunEvent, Step } from "@ratchet/api/types";
import { FAILURE_REASON_LABELS } from "../constants/statuses";
import { diagramSteps, stepDisplayStatus, unreachedLabel, type DiagramStep } from "../utils/steps";
import { FlowDiagram } from "../components/FlowDiagram";
import { Button } from "../components/Button";
import { Elapsed } from "../components/Elapsed";
import { EventPill } from "../components/EventPill";
import { StatusBadge } from "../components/StatusBadge";
import { StepStatusBadge } from "../components/StepStatusBadge";
import { ErrorMessage } from "../components/ErrorMessage";
import { Panel } from "../components/Panel";
import { Until } from "../components/Until";
import { URLS } from "../urls";

/** The signal's name, for an event about a signal: it is about no step. */
function signalName(event: RunEvent) {
  const { detail } = event;
  if (event.type !== "signal_received" || typeof detail !== "object" || detail === null) {
    return null;
  }
  return "signal" in detail && typeof detail.signal === "string" ? detail.signal : null;
}

function StepDetail({ step, runId }: { step: Step; runId: string }) {
  const sendSignal = useSendSignal({ id: runId });
  return (
    <Panel>
      <h2 className="mb-3 font-semibold">{step.title}</h2>
      {step.description && <p className="-mt-1.5 mb-3 text-muted">{step.description}</p>}
      <dl className="grid grid-cols-[80px_minmax(0,1fr)] gap-x-3 gap-y-1.5 [&_dt]:text-muted">
        <dt>Status</dt>
        <dd>
          <StepStatusBadge status={stepDisplayStatus(step)} />
        </dd>
        {step.failure_reason && (
          <>
            <dt>Reason</dt>
            <dd>{FAILURE_REASON_LABELS[step.failure_reason]}</dd>
          </>
        )}
        {/* Nobody runs a sleep or a wait, so it has no attempts, worker or running time. */}
        {step.kind === "step" && (
          <>
            <dt>Attempt</dt>
            <dd>{step.attempt || "–"}</dd>
            <dt>Worker</dt>
            <dd className="font-mono text-[13px]">{step.worker_id ?? "–"}</dd>
            <dt>Duration</dt>
            <dd className="font-mono text-[13px]">
              <Elapsed start={step.started_at} end={step.finished_at} />
            </dd>
          </>
        )}
        {step.status === "sleeping" && (
          <>
            <dt>Over</dt>
            <dd>
              <Until at={step.ready_at} />
            </dd>
          </>
        )}
        {step.status === "waiting" && (
          <>
            <dt>Signal</dt>
            <dd className="font-mono text-[13px]">{step.name}</dd>
            <dt>Gives up</dt>
            <dd>
              <Until at={step.ready_at} />
            </dd>
          </>
        )}
        {step.error && (
          <>
            {/* While retrying, the error is the last attempt's, not the step's result. */}
            <dt>{step.status === "failed" ? "Error" : "Last error"}</dt>
            <dd className="text-red">{step.error}</dd>
          </>
        )}
      </dl>
      {step.status === "waiting" && (
        <Button
          variant="primary"
          className="mt-3"
          disabled={sendSignal.isPending}
          onClick={() => sendSignal.mutate({ name: step.name, payload: { from: "dashboard" } })}
          title="Sends the signal this wait is for. The run carries on with its payload."
        >
          Send signal
        </Button>
      )}
      {sendSignal.error && (
        <ErrorMessage>Could not send the signal: {sendSignal.error.message}</ErrorMessage>
      )}
      {step.output != null && (
        <pre className="mt-3 overflow-x-auto rounded-md bg-grey-soft p-2.5 font-mono text-xs/normal">
          {JSON.stringify(step.output, null, 2)}
        </pre>
      )}
    </Panel>
  );
}

/** The details of a step in the workflow's outline that the run hasn't asked for. */
function UnreachedStepDetail({ card, runFinished }: { card: DiagramStep; runFinished: boolean }) {
  return (
    <Panel>
      <h2 className="mb-3 font-semibold">{card.title}</h2>
      {card.description && <p className="-mt-1.5 mb-3 text-muted">{card.description}</p>}
      <p className="text-muted">
        {unreachedLabel(runFinished)}: the workflow {runFinished ? "didn't ask" : "hasn't asked"}{" "}
        for this step.
      </p>
    </Panel>
  );
}

export function RunPage() {
  const { id = "" } = useParams();
  const [pickedStepName, setPickedStepName] = useState<string | null>(null);

  const { data, error } = useRun({ id });
  const finished = data ? isRunFinished(data.run.status) : false;
  const { data: events } = useRunEvents({ id, finished, enabled: !!data });
  const redrive = useRedriveRun({ id });
  const cancel = useCancelRun({ id });

  if (error) {
    return (
      <>
        <Link to={URLS.runs.list()}>← Runs</Link>
        <ErrorMessage>Could not load this run: {error.message}</ErrorMessage>
      </>
    );
  }
  if (!data) return <p className="p-8 text-center text-muted">Loading…</p>;

  const { run, steps, outline } = data;
  const cards = diagramSteps({ outline, steps });
  const runningStep = steps.find((s) => s.status === "running");
  const failedStep = steps.find((s) => s.status === "failed");
  // The card that was clicked, else the step where the run is. Undefined when
  // nothing was clicked and the workflow hasn't asked for its first step.
  const selected =
    cards.find((card) => card.name === pickedStepName) ??
    cards.find((card) => card.name === (runningStep ?? failedStep ?? steps.at(-1))?.name);

  return (
    <>
      <Link to={URLS.runs.list()} className="mb-2.5 inline-block">
        ← Runs
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[22px] font-semibold">
          {run.workflow_title}{" "}
          <span className="font-mono text-[13px] text-muted">{run.id.slice(0, 8)}</span>
        </h1>
        <div className="flex items-center gap-2.5">
          <StatusBadge status={run.status} />
          {run.failure_reason && (
            <span className="text-[13px] text-muted">
              {FAILURE_REASON_LABELS[run.failure_reason]}
            </span>
          )}
          <span className="font-mono text-[13px]">
            <Elapsed start={run.started_at} end={run.finished_at} />
          </span>
          {canRedrive(run.status, run.failure_reason) && (
            <Button
              variant="primary"
              disabled={redrive.isPending}
              onClick={() => redrive.mutate()}
              title="Runs the workflow again from where it stopped. Steps that succeeded keep their results; the rest run again."
            >
              Resume run
            </Button>
          )}
          {canCancel(run.status) && (
            <Button
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
              title="Stops the run now. A step that is running is cut off and its result is thrown away."
            >
              Cancel run
            </Button>
          )}
        </div>
      </div>
      {redrive.error && (
        <ErrorMessage>Could not resume this run: {redrive.error.message}</ErrorMessage>
      )}
      {cancel.error && (
        <ErrorMessage>Could not cancel this run: {cancel.error.message}</ErrorMessage>
      )}
      {run.workflow_description && (
        <p className="mt-0.5 mb-4 text-muted">{run.workflow_description}</p>
      )}
      {run.scheduled_for && (
        <p className="mb-4 text-[13px] text-muted">
          Started by {run.schedule ? `schedule ${run.schedule}` : "a schedule"}, for{" "}
          {new Date(run.scheduled_for).toLocaleString()}
        </p>
      )}
      {run.error && <ErrorMessage>{run.error}</ErrorMessage>}

      <FlowDiagram
        cards={cards}
        selectedStepName={selected?.name ?? null}
        runFinished={finished}
        onSelect={setPickedStepName}
      />

      {run.status === "succeeded" && (
        <Panel className="mt-4">
          <h2 className="mb-3 font-semibold">Output</h2>
          <pre className="overflow-x-auto rounded-md bg-grey-soft p-2.5 font-mono text-xs/normal">
            {JSON.stringify(run.output, null, 2)}
          </pre>
        </Panel>
      )}

      <div className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-4 max-[720px]:grid-cols-1">
        {selected?.step ? (
          <StepDetail key={selected.name} step={selected.step} runId={run.id} />
        ) : selected ? (
          <UnreachedStepDetail card={selected} runFinished={finished} />
        ) : (
          <Panel>
            <p className="text-muted">No steps yet: the workflow hasn't asked for one.</p>
          </Panel>
        )}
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
                  {[event.step_name ?? signalName(event), event.worker_id]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </li>
            ))}
          </ol>
        </Panel>
      </div>
    </>
  );
}
