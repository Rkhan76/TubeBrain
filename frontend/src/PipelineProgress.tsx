// Live progress of one video: a percentage + bar, and which of the 3 steps (transcript, chunking,
// embedding) it is on. Built from the backend status + counts, but the raw counts are not shown.

export type Progress = {
  status: string; // queued | transcribing | chunking | embedding | ready | failed
  error_message: string | null;
  segment_count: number | null;
  chunk_count: number | null;
  embedded_count: number | null;
};

// Order of statuses. For failed, we work out "how far it got" from the counts.
const ORDER: Record<string, number> = { queued: 0, transcribing: 1, chunking: 2, embedding: 3, ready: 4 };

function reachedStage(p: Progress): number {
  if (p.status !== "failed") return ORDER[p.status] ?? 0;
  if (p.segment_count == null) return 1; // no transcript was found at all
  if (p.chunk_count == null) return 2;
  return 3;
}

// Overall progress, 0-100: grows smoothly with chunks during embedding
export function overallPercent(p: Progress): number {
  switch (p.status) {
    case "queued":
      return 0;
    case "transcribing":
      return 10;
    case "chunking":
      return 35;
    case "embedding": {
      const total = p.chunk_count ?? 0;
      const done = p.embedded_count ?? 0;
      return 40 + (total > 0 ? (done / total) * 58 : 0);
    }
    case "ready":
      return 100;
    default:
      return 100; // failed: bar full, in red
  }
}

type StepState = "done" | "active" | "pending" | "failed";

function Icon({ state }: { state: StepState }) {
  if (state === "done") return <span className="text-emerald-600">✓</span>;
  if (state === "failed") return <span className="text-rose-600">✕</span>;
  if (state === "active")
    return (
      <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
    );
  return <span className="text-slate-300">○</span>;
}

const STEP_LABELS = ["Transcript", "Chunking", "Indexing"];
const CURRENT_LABEL: Record<string, string> = {
  queued: "Waiting in the queue…",
  transcribing: "Fetching the transcript…",
  chunking: "Splitting it into passages…",
  embedding: "Indexing it for search…",
};

function Step({ state, label }: { state: StepState; label: string }) {
  const color =
    state === "done"
      ? "text-slate-700"
      : state === "active"
        ? "font-medium text-indigo-700"
        : state === "failed"
          ? "font-medium text-rose-700"
          : "text-slate-500";
  return (
    <li className={`flex items-center gap-1.5 text-xs ${color}`}>
      <span className="flex h-4 w-4 items-center justify-center">
        <Icon state={state} />
      </span>
      {label}
    </li>
  );
}

export default function PipelineProgress(p: Progress) {
  const failed = p.status === "failed";
  const ready = p.status === "ready";
  const stage = reachedStage(p);
  const stateOf = (step: number): StepState =>
    ready ? "done" : step < stage ? "done" : step === stage ? (failed ? "failed" : "active") : "pending";

  const percent = Math.round(overallPercent(p));
  const barColor = failed
    ? "bg-rose-500"
    : ready
      ? "bg-emerald-500"
      : "bg-gradient-to-r from-indigo-500 to-fuchsia-500";

  return (
    <div className="mt-3">
      <div className="flex items-baseline justify-between gap-3">
        <p
          className={`text-sm font-medium ${failed ? "text-rose-700" : ready ? "text-emerald-700" : "text-slate-700"}`}
        >
          {failed ? "Processing failed" : ready ? "Ready" : CURRENT_LABEL[p.status] ?? "Processing…"}
        </p>
        {!failed && (
          <p
            className={`text-sm font-semibold tabular-nums ${ready ? "text-emerald-700" : "text-indigo-700"}`}
          >
            {percent}%
          </p>
        )}
      </div>

      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-200"
      >
        <div
          className={`h-full rounded-full transition-all duration-500 ${barColor}`}
          style={{ width: `${percent}%` }}
        />
      </div>

      {p.status !== "queued" && (
        <ul className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
          {STEP_LABELS.map((label, i) => (
            <Step key={label} state={stateOf(i + 1)} label={label} />
          ))}
        </ul>
      )}

      {ready && <p className="mt-2 text-xs font-medium text-emerald-700">You can ask questions now.</p>}
      {failed && p.error_message && <p className="mt-2 text-xs text-rose-600">{p.error_message}</p>}
    </div>
  );
}
