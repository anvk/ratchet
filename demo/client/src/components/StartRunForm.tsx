import { useState } from "react";
import { useStartRuns } from "../hooks/mutations/useStartRuns";
import { useWorkflows } from "../hooks/queries/useWorkflows";
import { Button } from "./Button";
import { ErrorMessage } from "./ErrorMessage";
import { Select } from "./Select";

/** How many runs the Start button can start at once. */
const RUN_COUNTS = [1, 5, 10, 25, 50];

/**
 * Picks a workflow, one of its preset inputs and how many runs, and starts
 * them. `onStarted` is called with the runs once they are all started.
 */
export function StartRunForm({ onStarted }: { onStarted: (runs: { id: string }[]) => void }) {
  const [workflowName, setWorkflowName] = useState<string | null>(null);
  const [presetIndex, setPresetIndex] = useState(0);
  const [runCount, setRunCount] = useState(1);
  const { data: workflows } = useWorkflows();
  // The first workflow, until one is picked.
  const workflow = workflows?.find((option) => option.name === workflowName) ?? workflows?.[0];
  const start = useStartRuns();

  function startRuns() {
    if (!workflow) return;
    const input = workflow.presets[presetIndex]?.input ?? {};
    start.mutate({ workflow: workflow.name, input, count: runCount }, { onSuccess: onStarted });
  }

  return (
    <>
      <form
        className="flex flex-wrap items-center gap-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          startRuns();
        }}
      >
        <label className="sr-only" htmlFor="workflow">
          Workflow
        </label>
        <Select
          id="workflow"
          value={workflow?.name ?? ""}
          onChange={(event) => {
            setWorkflowName(event.target.value);
            setPresetIndex(0);
          }}
        >
          {workflows?.map((option) => (
            <option key={option.name} value={option.name}>
              {option.title}
            </option>
          ))}
        </Select>
        {workflow && workflow.presets.length > 0 && (
          <>
            <label className="sr-only" htmlFor="preset">
              Input
            </label>
            <Select
              id="preset"
              value={presetIndex}
              onChange={(event) => setPresetIndex(Number(event.target.value))}
            >
              {workflow.presets.map((preset, index) => (
                <option key={preset.label} value={index}>
                  {preset.label}
                </option>
              ))}
            </Select>
          </>
        )}
        <label className="sr-only" htmlFor="run-count">
          How many runs
        </label>
        <Select
          id="run-count"
          value={runCount}
          onChange={(event) => setRunCount(Number(event.target.value))}
        >
          {RUN_COUNTS.map((count) => (
            <option key={count} value={count}>
              × {count}
            </option>
          ))}
        </Select>
        <Button variant="primary" type="submit" disabled={!workflow || start.isPending}>
          {start.isPending ? "Starting…" : runCount === 1 ? "Start run" : `Start ${runCount} runs`}
        </Button>
      </form>
      {start.error && (
        <ErrorMessage className="basis-full">
          Could not start {runCount === 1 ? "the run" : "every run"}: {start.error.message}
        </ErrorMessage>
      )}
    </>
  );
}
