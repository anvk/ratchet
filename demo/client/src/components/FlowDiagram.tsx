import { Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import { STEP_STATUS_LABELS, type StepDisplayStatus } from "../constants/statuses";
import { stepDepths, stepDisplayStatus, unreachedLabel, type DiagramStep } from "../utils/steps";
import { Until } from "./Until";

const ICONS: Record<StepDisplayStatus, string> = {
  ready: "○",
  retrying: "↻",
  running: "◌",
  succeeded: "✓",
  failed: "✕",
  skipped: "–",
  sleeping: "◷",
  waiting: "◷",
  timed_out: "⧖",
};

const COLORS: Record<StepDisplayStatus, string> = {
  ready: "border-grey bg-grey-soft text-grey",
  retrying: "border-amber bg-amber-soft text-amber",
  running: "border-blue bg-blue-soft text-blue animate-pulse-soft motion-reduce:animate-none",
  succeeded: "border-green bg-green-soft text-green",
  failed: "border-red bg-red-soft text-red",
  skipped: "border-grey border-dashed bg-grey-soft text-grey",
  sleeping: "border-blue bg-blue-soft text-blue",
  waiting: "border-blue bg-blue-soft text-blue",
  timed_out: "border-amber bg-amber-soft text-amber",
};

/** A step in the workflow's outline that the run hasn't asked for. */
const UNREACHED_COLORS = "border-line border-dashed bg-surface text-muted";

/** Space between columns and between cards stacked in one column, in pixels. */
const COLUMN_WIDTH = 260;
const ROW_HEIGHT = 90;

type StepNode = Node<{ card: DiagramStep; selected: boolean; runFinished: boolean }, "step">;

function StepCard({ data: { card, selected, runFinished } }: NodeProps<StepNode>) {
  const { step } = card;
  // A step the run hasn't asked for has no status of its own.
  const status = step ? stepDisplayStatus(step) : null;
  return (
    <div
      className={`w-52.5 cursor-pointer rounded-lg border-[1.5px] px-3 py-2.5 transition-colors duration-250 ${status ? COLORS[status] : UNREACHED_COLORS} ${selected ? "outline-2 outline-offset-2 outline-accent" : ""}`}
      title={card.description ?? undefined}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="flex items-center gap-1.75 font-semibold">
        <span className="w-3.5 text-center" aria-hidden>
          {status ? ICONS[status] : "·"}
        </span>
        <span className={step?.status === "skipped" ? "line-through" : ""}>{card.title}</span>
      </div>
      <div className="mt-0.5 text-xs/normal">
        {status ? STEP_STATUS_LABELS[status] : unreachedLabel(runFinished)}
        {step?.worker_id ? ` · ${step.worker_id}` : ""}
        {/* A step runs again after a retryable error or a lost lease. */}
        {step && step.attempt > 1 ? ` · attempt ${step.attempt}` : ""}
        {step?.status === "sleeping" && (
          <>
            {" · over "}
            <Until at={step.ready_at} />
          </>
        )}
        {step?.status === "waiting" && (
          <>
            {" · gives up "}
            <Until at={step.ready_at} />
          </>
        )}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { step: StepCard };

export function FlowDiagram({
  cards,
  selectedStepName,
  runFinished,
  onSelect,
}: {
  cards: DiagramStep[];
  selectedStepName: string | null;
  /** Whether the run is over, so a step it never reached won't be reached. */
  runFinished: boolean;
  onSelect: (name: string) => void;
}) {
  // One column per depth, so steps drawn side by side are stacked, centred on
  // the same line as the steps before and after them.
  const depths = stepDepths(cards);
  const columns = new Map<number, DiagramStep[]>();
  for (const card of cards) {
    const depth = depths.get(card.name) ?? 0;
    columns.set(depth, [...(columns.get(depth) ?? []), card]);
  }
  const nodes: StepNode[] = [...columns].flatMap(([depth, column]) =>
    column.map((card, row) => ({
      id: card.name,
      type: "step",
      position: { x: depth * COLUMN_WIDTH, y: (row - (column.length - 1) / 2) * ROW_HEIGHT },
      data: { card, selected: card.name === selectedStepName, runFinished },
    })),
  );

  // An arrow runs to a step from each step it follows.
  const edges: Edge[] = cards.flatMap((card) =>
    card.after.map((earlier) => ({
      id: `${earlier}-${card.name}`,
      source: earlier,
      target: card.name,
      animated: card.step?.status === "running",
    })),
  );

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
