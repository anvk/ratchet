import type { Step } from "@ratchet/api/types";
import { FAILURE_REASON_LABELS } from "../constants/statuses";
import { useSendSignal } from "../hooks/mutations/useSendSignal";
import { stepDisplayStatus, unreachedLabel, type DiagramStep } from "../utils/steps";
import { Button } from "./Button";
import { Elapsed } from "./Elapsed";
import { ErrorMessage } from "./ErrorMessage";
import { JsonBlock } from "./JsonBlock";
import { Panel } from "./Panel";
import { StepStatusBadge } from "./StepStatusBadge";
import { Until } from "./Until";

/**
 * What a run has saved for one step, sleep or wait. A wait that is still
 * waiting has a button that sends its signal.
 */
export function StepDetail({ step, runId }: { step: Step; runId: string }) {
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
      {step.output != null && <JsonBlock className="mt-3" value={step.output} />}
    </Panel>
  );
}

/** The details of a step in the workflow's outline that the run hasn't asked for. */
export function UnreachedStepDetail({
  card,
  runFinished,
}: {
  card: DiagramStep;
  runFinished: boolean;
}) {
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
