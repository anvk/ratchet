import { Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import type { Step } from "@ratchet/api/types";
import { STEP_STATUS_LABELS, type StepDisplayStatus } from "../constants/statuses";
import { stepDisplayStatus } from "../utils/steps";

const ICONS: Record<StepDisplayStatus, string> = {
  ready: "○",
  retrying: "↻",
  running: "◌",
  succeeded: "✓",
  failed: "✕",
  skipped: "–",
};

const COLORS: Record<StepDisplayStatus, string> = {
  ready: "border-grey bg-grey-soft text-grey",
  retrying: "border-amber bg-amber-soft text-amber",
  running: "border-blue bg-blue-soft text-blue animate-pulse-soft motion-reduce:animate-none",
  succeeded: "border-green bg-green-soft text-green",
  failed: "border-red bg-red-soft text-red",
  skipped: "border-grey border-dashed bg-grey-soft text-grey",
};

/** Space between one step's card and the next, in pixels. */
const COLUMN_WIDTH = 260;

type StepNode = Node<{ step: Step; selected: boolean }, "step">;

function StepCard({ data: { step, selected } }: NodeProps<StepNode>) {
  const status = stepDisplayStatus(step);
  return (
    <div
      className={`w-52.5 cursor-pointer rounded-lg border-[1.5px] px-3 py-2.5 transition-colors duration-250 ${COLORS[status]} ${selected ? "outline-2 outline-offset-2 outline-accent" : ""}`}
      title={step.description ?? undefined}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="flex items-center gap-1.75 font-semibold">
        <span className="w-3.5 text-center" aria-hidden>
          {ICONS[status]}
        </span>
        <span className={step.status === "skipped" ? "line-through" : ""}>{step.title}</span>
      </div>
      <div className="mt-0.5 text-xs/normal">
        {STEP_STATUS_LABELS[status]}
        {step.worker_id ? ` · ${step.worker_id}` : ""}
        {/* A step runs again after a retryable error or a lost lease. */}
        {step.attempt > 1 ? ` · attempt ${step.attempt}` : ""}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { step: StepCard };

export function FlowDiagram({
  steps,
  selectedStepName,
  onSelect,
}: {
  steps: Step[];
  selectedStepName: string | null;
  onSelect: (name: string) => void;
}) {
  // The diagram shows the steps a run has asked for so far, in the order it
  // asked, and grows as the run goes: a workflow is code, so its later steps
  // aren't known until it asks for them.
  const nodes: StepNode[] = steps.map((step, i) => ({
    id: step.name,
    type: "step",
    position: { x: i * COLUMN_WIDTH, y: 0 },
    data: { step, selected: step.name === selectedStepName },
  }));

  const edges: Edge[] = steps.slice(1).map((step, i) => ({
    id: `${steps[i].name}-${step.name}`,
    source: steps[i].name,
    target: step.name,
    animated: step.status === "running",
  }));

  return (
    <div className="h-60 rounded-lg border border-line bg-surface">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.08 }}
        minZoom={0.25}
        nodesDraggable={false}
        nodesConnectable={false}
        panOnScroll={false}
        zoomOnScroll={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, node) => onSelect(node.id)}
      />
    </div>
  );
}
