import { useEffect, useRef, useState } from "react";

import { streamChat, type Citation } from "./api";

function formatTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

// idle: nothing | waiting: sent, first word not here yet (model is thinking)
// streaming: answer arrives as it is being written | done: complete | error: failure
type Phase = "idle" | "waiting" | "streaming" | "done" | "error";

// Question -> live LLM answer (in chunks) + sources (clicking a source opens YouTube at that point).
// videoIds: videos selected in the Library. If empty, all ready videos.
export default function Chat({ videoIds }: { videoIds: number[] }) {
  const [message, setMessage] = useState("");
  const [answer, setAnswer] = useState("");
  const [citations, setCitations] = useState<Citation[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  // Progress before the first word arrives: from the backend "status" events
  const [waitText, setWaitText] = useState("Sawaal bhej rahe hain...");
  const [elapsed, setElapsed] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  // Stop a running stream when the page is closed/changed
  useEffect(() => () => abortRef.current?.abort(), []);

  // Timer that runs until the first word arrives, so the user can see the system is not stuck
  useEffect(() => {
    if (phase !== "waiting") return;
    setElapsed(0);
    const timer = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  const busy = phase === "waiting" || phase === "streaming";

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const question = message.trim();
    if (!question || busy) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setAnswer("");
    setCitations([]);
    setError(null);
    setWaitText("Sawaal bhej rahe hain...");
    setPhase("waiting");

    let finished = false;
    try {
      await streamChat(
        { message: question, videoIds },
        (event) => {
          if (event.type === "status") {
            setWaitText(
              event.stage === "searching"
                ? "Videos me dhoondh raha hai..."
                : `${event.chunks ?? ""} relevant hisse mile. Ab jawab soch raha hai...`,
            );
          } else if (event.type === "delta") {
            setPhase("streaming");
            setAnswer((prev) => prev + event.text);
          } else if (event.type === "done") {
            finished = true;
            setCitations(event.citations);
            setPhase("done");
          } else {
            finished = true;
            setError(event.message);
            setPhase("error");
          }
        },
        controller.signal,
      );
      // Connection closed without a "done" event
      if (!finished) {
        setError("Jawab beech me ruk gaya");
        setPhase("error");
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Kuch galat ho gaya");
      setPhase("error");
    }
  }

  return (
    <section className="mt-12 border-t border-gray-200 pt-8">
      <h2 className="text-lg font-semibold text-gray-900">Sawaal poochho</h2>
      <p className="text-sm text-gray-500">
        {videoIds.length === 0
          ? "Sab taiyaar (ready) videos me dhoondhega."
          : `Sirf chune hue ${videoIds.length} video(s) me dhoondhega.`}
      </p>

      <form onSubmit={handleSubmit} className="mt-3 flex gap-2">
        <input
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Apna sawaal likho..."
          maxLength={1000}
          className="flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 outline-none focus:border-blue-500"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded-lg bg-gray-800 px-4 py-2 font-medium text-white hover:bg-gray-900 disabled:opacity-50"
        >
          {phase === "waiting" ? "Soch raha hai..." : phase === "streaming" ? "Likh raha hai..." : "Poochho"}
        </button>
      </form>

      {phase === "waiting" && (
        <div className="mt-4 text-sm text-gray-500">
          <p className="flex items-center gap-2">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-gray-400 border-t-transparent" />
            {waitText} <span className="tabular-nums text-gray-400">{elapsed}s</span>
          </p>
          {elapsed >= 8 && (
            <p className="mt-1 text-xs text-gray-400">
              Thoda time lag raha hai, model gehrai se soch raha hai. System chal raha hai.
            </p>
          )}
        </div>
      )}

      {(answer || phase === "streaming") && (
        <div className="mt-4 rounded-lg border border-gray-200 bg-white p-4">
          <p className="whitespace-pre-wrap text-gray-900">
            {answer}
            {phase === "streaming" && <span className="ml-0.5 animate-pulse">▍</span>}
          </p>
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {citations.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">Sources</p>
          <ul className="space-y-2">
            {citations.map((c) => (
              <li key={c.n} className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="truncate text-sm font-medium text-gray-900">
                    [{c.n}] {c.video_title ?? c.youtube_video_id}
                  </p>
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 rounded bg-blue-50 px-2 py-0.5 text-sm font-medium text-blue-700 hover:bg-blue-100"
                  >
                    ▶ {formatTime(c.start_sec)}
                  </a>
                </div>
                <p className="mt-1 line-clamp-3 text-xs text-gray-600">{c.snippet}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
