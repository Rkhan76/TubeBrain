import { useState } from "react";

import type { Quiz, QuizQuestion } from "./api";

const VERDICT: Record<string, { label: string; dot: string; chip: string }> = {
  correct: { label: "Correct", dot: "bg-emerald-500 text-white", chip: "bg-emerald-100 text-emerald-700" },
  partial: { label: "Partly right", dot: "bg-amber-400 text-white", chip: "bg-amber-100 text-amber-800" },
  wrong: { label: "Wrong", dot: "bg-rose-500 text-white", chip: "bg-rose-100 text-rose-700" },
  skipped: { label: "Skipped", dot: "bg-slate-300 text-slate-700", chip: "bg-slate-100 text-slate-600" },
};
const MARK: Record<string, string> = { correct: "✓", partial: "½", wrong: "✕", skipped: "–" };

function Dot({ q, n }: { q: QuizQuestion; n: number }) {
  if (q.state === "done" && q.verdict) {
    return (
      <span
        title={`Question ${n}: ${VERDICT[q.verdict].label}`}
        className={`flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-bold ${VERDICT[q.verdict].dot}`}
      >
        {MARK[q.verdict]}
      </span>
    );
  }
  return (
    <span
      title={q.state === "current" ? `Question ${n}: your turn` : `Question ${n}`}
      className={`flex h-6 w-6 items-center justify-center rounded-full border-2 text-[11px] font-semibold ${
        q.state === "current" ? "border-indigo-500 bg-white text-indigo-600" : "border-slate-200 text-slate-400"
      }`}
    >
      {n}
    </span>
  );
}

// Progress and score of the quiz being played in this chat. The questions and answers are written in the
// chat itself; this bar only shows where you are, and lets you skip or stop with one click.
export default function QuizBar({
  quiz,
  busy,
  onSend,
  onClose,
}: {
  quiz: Quiz;
  busy: boolean;
  onSend: (text: string) => void;
  onClose: () => void;
}) {
  const [review, setReview] = useState(false);
  const active = quiz.status === "active";
  const percent = quiz.total ? Math.round((100 * quiz.points) / quiz.total) : 0;
  const answered = quiz.questions.filter((q) => q.state === "done");

  return (
    <section aria-label="Quiz" className="mb-2 rounded-2xl border border-indigo-200 bg-indigo-50/60 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-slate-900" title={quiz.title}>
            {quiz.title}
          </p>
          <p className="text-xs text-slate-600">
            {active
              ? `Question ${Math.min(quiz.answered + 1, quiz.total)} of ${quiz.total} · type your answer below`
              : quiz.status === "finished"
                ? `Finished · ${quiz.points} of ${quiz.total} (${percent}%)`
                : `Stopped · ${quiz.points} of ${quiz.answered} answered`}
          </p>
        </div>
        <div className="flex items-center gap-1" aria-label="Progress">
          {quiz.questions.map((q, i) => (
            <Dot key={i} q={q} n={i + 1} />
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          {active ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSend("Skip this question")}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:text-indigo-700 disabled:opacity-50"
              >
                Skip
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onSend("Stop the quiz")}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-rose-300 hover:text-rose-600 disabled:opacity-50"
              >
                Stop
              </button>
            </>
          ) : (
            <>
              {answered.length > 0 && (
                <button
                  type="button"
                  onClick={() => setReview((r) => !r)}
                  aria-expanded={review}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:text-indigo-700"
                >
                  {review ? "Hide results" : "Review answers"}
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close the quiz bar"
                title="Close"
                className="rounded-lg px-2 py-1 text-sm text-slate-500 transition hover:bg-white hover:text-slate-800"
              >
                ✕
              </button>
            </>
          )}
        </div>
      </div>

      {!active && review && (
        <ol className="mt-3 max-h-64 space-y-2.5 overflow-y-auto border-t border-indigo-200/70 pt-3">
          {quiz.questions.map((q, i) =>
            q.state === "done" && q.verdict ? (
              <li key={i} className="rounded-xl bg-white p-3 text-sm shadow-sm">
                <div className="flex items-start gap-2">
                  <span className={`mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${VERDICT[q.verdict].chip}`}>
                    {VERDICT[q.verdict].label}
                  </span>
                  <p className="font-medium text-slate-900">{q.q}</p>
                </div>
                {q.answer && (
                  <p className="mt-1.5 text-slate-600">
                    <span className="font-medium text-slate-700">You: </span>
                    {q.answer}
                  </p>
                )}
                {q.feedback && q.verdict !== "skipped" && <p className="mt-1 text-slate-600">{q.feedback}</p>}
                {q.better && (
                  <p className="mt-1 text-slate-600">
                    <span className="font-medium text-slate-700">Better answer: </span>
                    {q.better}
                  </p>
                )}
              </li>
            ) : null,
          )}
        </ol>
      )}
    </section>
  );
}
