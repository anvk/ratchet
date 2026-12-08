/** A value shown as indented JSON, such as a step's or a run's output. */
export function JsonBlock({ value, className = "" }: { value: unknown; className?: string }) {
  return (
    <pre
      className={`overflow-x-auto rounded-md bg-grey-soft p-2.5 font-mono text-xs/normal ${className}`}
    >
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
