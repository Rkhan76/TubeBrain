// Live progress of one video: overall bar + checklist of 3 steps (transcript, chunking, embedding),
// with counts for each step. Built from the backend status + counts.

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

// Overall bar: grows smoothly with chunks during embedding
function overallPercent(p: Progress): number {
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

function Step({ state, label, detail }: { state: StepState; label: string; detail?: string }) {
  const color =
    state === "done"
      ? "text-slate-700"
      : state === "active"
        ? "font-medium text-indigo-700"
        : state === "failed"
          ? "font-medium text-rose-700"
          : "text-slate-500";
  return (
    <li className={`flex items-center gap-2 text-xs ${color}`}>
      <span className="flex h-4 w-4 items-center justify-center">
        <Icon state={state} />
      </span>
      <span>{label}</span>
      {detail && <span className="text-slate-500">· {detail}</span>}
    </li>
  );
}

export default function PipelineProgress(p: Progress) {
  const failed = p.status === "failed";
  const stage = reachedStage(p);
  const stateOf = (step: number): StepState =>
    p.status === "ready" ? "done" : step < stage ? "done" : step === stage ? (failed ? "failed" : "active") : "pending";

  const percent = overallPercent(p);
  const barColor = failed
    ? "bg-rose-500"
    : p.status === "ready"
      ? "bg-emerald-500"
      : "bg-gradient-to-r from-indigo-500 to-fuchsia-500";

  const chunks = p.chunk_count ?? 0;
  const embedded = p.embedded_count ?? 0;

  const transcriptState = stateOf(1);
  const chunkingState = stateOf(2);
  const embeddingState = stateOf(3);

  return (
    <div className="mt-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
        <div
          className={`h-full rounded-full transition-all duration-500 ${barColor}`}
          style={{ width: `${percent}%` }}
        />
      </div>

      {p.status === "queued" ? (
        <p className="mt-2 text-xs text-slate-500">Waiting in the queue, starting soon…</p>
      ) : (
        <ul className="mt-2 space-y-1">
          <Step
            state={transcriptState}
            label="Transcript"
            detail={
              p.segment_count != null
                ? `${p.segment_count} segments`
                : transcriptState === "active"
                  ? "fetching captions from YouTube…"
                  : undefined
            }
          />
          <Step
            state={chunkingState}
            label="Chunking"
            detail={
              p.chunk_count != null
                ? `${p.chunk_count} chunks`
                : chunkingState === "active"
                  ? "splitting into passages…"
                  : undefined
            }
          />
          <Step
            state={embeddingState}
            label="Embedding"
            detail={
              chunks > 0 && embeddingState !== "pending"
                ? `${p.status === "ready" ? chunks : embedded} / ${chunks} chunks`
                : undefined
            }
          />
        </ul>
      )}

      {p.status === "ready" && (
        <p className="mt-2 text-xs font-medium text-emerald-700">Ready. You can ask questions now.</p>
      )}
      {failed && p.error_message && <p className="mt-2 text-xs text-rose-600">{p.error_message}</p>}
    </div>
  );
}
