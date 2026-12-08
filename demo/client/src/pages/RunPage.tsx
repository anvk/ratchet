import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { canCancel, canRedrive } from "@ratchet/engine/utils";
import { useCancelRun } from "../hooks/mutations/useCancelRun";
import { useRedriveRun } from "../hooks/mutations/useRedriveRun";
import { useRun } from "../hooks/queries/useRun";
import { useRunEvents } from "../hooks/queries/useRunEvents";
import { isRunFinished } from "../utils/runs";
import { FAILURE_REASON_LABELS } from "../constants/statuses";
import { diagramSteps } from "../utils/steps";
import { EventList } from "../components/EventList";
import { FlowDiagram } from "../components/FlowDiagram";
import { JsonBlock } from "../components/JsonBlock";
import { StepDetail, UnreachedStepDetail } from "../components/StepDetail";
import { Button } from "../components/Button";
import { Elapsed } from "../components/Elapsed";
import { StatusBadge } from "../components/StatusBadge";
import { ErrorMessage } from "../components/ErrorMessage";
import { Panel } from "../components/Panel";
import { URLS } from "../urls";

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
  const runningStep = steps.find((step) => step.status === "running");
  const failedStep = steps.find((step) => step.status === "failed");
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
          <JsonBlock value={run.output} />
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
        <EventList events={events} />
      </div>
    </>
  );
}
