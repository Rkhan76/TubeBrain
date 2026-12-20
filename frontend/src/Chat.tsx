import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  deleteConversation,
  fetchConversation,
  fetchActiveQuiz,
  fetchLatestConversation,
  fetchVideos,
  streamChat,
  type Citation,
  type Conversation,
  type Quiz,
} from "./api";
import ChatHistory from "./ChatHistory";
import { ArrowUpIcon, CheckIcon, CopyIcon, PlayIcon, PlusIcon, SparkleIcon, StopIcon } from "./icons";
import Logo from "./Logo";
import Markdown, { normaliseCitations, repairTables } from "./Markdown";
import QuizBar from "./QuizBar";
import { usePlayer } from "./Player";
import TaskCard from "./TaskCard";
import Thumb from "./Thumb";

function formatTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const EXAMPLES = [
  "What are the key takeaways?",
  "Make a flow diagram of this video",
  "Make study notes I can download as a PDF",
];

// Fixed markers the model writes (GENERAL_MARKER / NOT_FOUND_MARKER in Backend/app/agent/prompts.py)
const GENERAL = "[[GENERAL]]";
const NOT_FOUND = "[[NOT_FOUND]]";

// Splits an answer into the part from the videos and the general-knowledge part (after [[GENERAL]]).
// While streaming, a marker can arrive in pieces ("[[GEN"), so a half marker at the end is hidden.
function splitAnswer(answer: string): { video: string; general: string | null } {
  const text = answer.replace(NOT_FOUND, "").replace(/\[\[[A-Z_]*\]?$/, "");
  const at = text.indexOf(GENERAL);
  return at === -1
    ? { video: text, general: null }
    : { video: text.slice(0, at), general: text.slice(at + GENERAL.length) };
}

// Plain text for "Copy answer": markers become words
function plainAnswer(answer: string): string {
  const { video, general } = splitAnswer(answer);
  const text = general === null ? video.trim() : `${video.trim()}\n\nGeneral knowledge (not from your videos):\n${general.trim()}`.trim();
  return normaliseCitations(repairTables(text));
}

const ALLOW_GENERAL_KEY = "tubebrain_allow_general";

const TOOL_TEXT: Record<string, string> = {
  list_videos: "Looking at your library…",
  get_video_summary: "Reading the video summary…",
  list_tasks: "Checking your tasks…",
  get_task_status: "Checking your tasks…",
  cancel_task: "Cancelling the task…",
};

// waiting: sent, first word not here yet | streaming: answer is being written
// done | error | stopped (the user pressed Stop)
type TurnStatus = "waiting" | "streaming" | "done" | "error" | "stopped";

type Turn = {
  id: number;
  question: string;
  answer: string;
  citations: Citation[];
  taskIds: number[]; // background tasks (diagram/notes/summary) this answer started
  status: TurnStatus;
  waitText: string; // progress text before the first word arrives
  error: string | null;
};

// The answer: the part from the videos (with citation chips), then, if the model added any, the general
// knowledge in a separate labelled box so it is never mistaken for what a video said.
function AnswerBody({ answer, citations }: { answer: string; citations: Citation[] }) {
  const { video, general } = splitAnswer(answer);
  return (
    <>
      {video.trim() && <Markdown text={video} citations={citations} />}
      {general !== null && general.trim() && (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
          <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-800">
            {video.trim() ? "General knowledge · not from your videos" : "Not in your videos · general knowledge"}
          </p>
          <div className="text-slate-700">
            <Markdown text={general} citations={[]} />
          </div>
        </div>
      )}
    </>
  );
}

// "Thinking… 7s": the seconds counter shows the system is not stuck
function Waiting({ text }: { text: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="flex items-start gap-3">
      <Logo size={28} />
      <div className="pt-1 text-sm text-slate-500">
        <p className="flex items-center gap-2">
          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-indigo-400 border-t-transparent" />
          {text} <span className="tabular-nums text-slate-500">{seconds}s</span>
        </p>
        {seconds >= 8 && (
          <p className="mt-1 text-xs text-slate-500">
            This is taking a moment. The model is thinking it through, and the system is still working.
          </p>
        )}
      </div>
    </div>
  );
}

// Questions and live answers (a running thread) + sources (clicking one opens YouTube at that moment).
// videoIds: videos selected in the Library. If empty, all ready videos.
// onActiveChange: tells the page when a conversation is going on (the library then marks the videos in use).
// onCitedChange: ids of the videos the latest answer used (the library highlights them).
export default function Chat({
  videoIds,
  onActiveChange,
  onCitedChange,
}: {
  videoIds: number[];
  onActiveChange: (active: boolean) => void;
  onCitedChange: (ids: number[]) => void;
}) {
  const [message, setMessage] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const nextId = useRef(1);
  const queryClient = useQueryClient();
  // Which saved conversation these turns belong to. null = the next question starts a new one.
  // The ref is read inside ask(); the state is only for highlighting the open chat in the list.
  const conversationId = useRef<number | null>(null);
  const [activeConv, setActiveConv] = useState<number | null>(null);
  const [openError, setOpenError] = useState<string | null>(null); // a chat from the list failed to open
  // Off = answers only from the videos. On = the model may add labelled general knowledge.
  const [allowGeneral, setAllowGeneral] = useState(() => localStorage.getItem(ALLOW_GENERAL_KEY) !== "0");
  function toggleGeneral() {
    setAllowGeneral((on) => {
      localStorage.setItem(ALLOW_GENERAL_KEY, on ? "0" : "1");
      return !on;
    });
  }
  function selectConversation(id: number | null) {
    conversationId.current = id;
    setActiveConv(id);
  }
  // The quiz being played in this chat (shown as a bar above the question box)
  const [quiz, setQuiz] = useState<Quiz | null>(null);
  // Opening another chat (or coming back after a refresh) brings back its quiz, if one is still going on.
  // A new chat has none. (Not run on the first answer of a new chat: the quiz event already set it.)
  useEffect(() => {
    if (activeConv === null) {
      setQuiz(null);
      return;
    }
    let cancelled = false;
    fetchActiveQuiz(activeConv)
      .then((q) => {
        if (!cancelled && q) setQuiz(q);
      })
      .catch(() => {
        /* no quiz bar is not an error */
      });
    return () => {
      cancelled = true;
    };
  }, [activeConv]);

  // Saved messages come in pairs: question, then its answer
  function turnsOf(conv: Conversation): Turn[] {
    const result: Turn[] = [];
    for (let i = 0; i + 1 < conv.messages.length; i += 2) {
      const [q, a] = [conv.messages[i], conv.messages[i + 1]];
      result.push({
        id: nextId.current++,
        question: q.content,
        answer: a.content,
        citations: a.citations,
        taskIds: a.task_ids ?? [],
        status: "done",
        waitText: "",
        error: null,
      });
    }
    return result;
  }

  // Bring back the last conversation after a refresh (the server keeps it)
  useEffect(() => {
    let cancelled = false;
    fetchLatestConversation()
      .then((conv) => {
        if (cancelled || !conv) return;
        selectConversation(conv.id);
        // Only fill an empty chat: if the user already asked something, leave it alone
        setTurns((prev) => (prev.length === 0 ? turnsOf(conv) : prev));
      })
      .catch(() => {
        /* no history is not an error: the chat just starts empty */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Same query as the Library, so this shares its cached data (no extra request)
  const videos = useQuery({ queryKey: ["videos"], queryFn: fetchVideos });
  const readyCount = (videos.data ?? []).filter((v) => v.status === "ready").length;
  const canAsk = readyCount > 0;

  const last = turns[turns.length - 1];
  const busy = last?.status === "waiting" || last?.status === "streaming";

  // Typing or an ongoing conversation = "chat is active"
  const active = message.length > 0 || turns.length > 0;
  useEffect(() => onActiveChange(active), [active, onActiveChange]);

  const latestCitations = last?.citations;
  useEffect(
    () => onCitedChange([...new Set((latestCitations ?? []).map((c) => c.video_id))]),
    [latestCitations, onCitedChange],
  );

  // Stop a running stream when the page is closed/changed
  useEffect(() => () => abortRef.current?.abort(), []);

  // Fit the input height to its text (also resets after sending and when the size mode changes)
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [message]);

  // Follow the answer while it is written, but only if the reader is at the bottom.
  // If they scrolled up to re-read something, don't yank them back down.
  const stickToBottom = useRef(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTo({ top: el.scrollHeight });
  }, [turns]);

  // "/" jumps to the question box (like in most search UIs)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  async function ask(question: string) {
    if (!question || busy || !canAsk) return;

    const id = nextId.current++;
    stickToBottom.current = true; // a new question: follow it
    const controller = new AbortController();
    abortRef.current = controller;
    const patch = (p: Partial<Turn>) =>
      setTurns((prev) => prev.map((t) => (t.id === id ? { ...t, ...p } : t)));

    setTurns((prev) => [
      ...prev,
      {
        id,
        question,
        answer: "",
        citations: [],
        taskIds: [],
        status: "waiting",
        waitText: "Sending your question…",
        error: null,
      },
    ]);
    setMessage("");
    if (inputRef.current) inputRef.current.style.height = "auto";

    let finished = false;
    try {
      await streamChat(
        { message: question, videoIds, conversationId: conversationId.current, allowGeneral },
        (event) => {
          if (event.type === "status") {
            patch({
              waitText:
                event.stage === "thinking"
                  ? event.step === 1
                    ? "Thinking…"
                    : "Reading the results…"
                  : event.tool === "search_transcripts"
                    ? `Searching: “${event.query ?? ""}”…`
                    : event.tool === "start_task"
                      ? `Handing the ${event.task_type ?? "task"} to a specialist agent…`
                      : (TOOL_TEXT[event.tool] ?? "Working…"),
            });
          } else if (event.type === "task") {
            // Show the task's card right away; the card then polls for progress by itself
            queryClient.setQueryData(["task", event.task.id], event.task);
            setTurns((prev) =>
              prev.map((t) =>
                t.id === id && !t.taskIds.includes(event.task.id) ? { ...t, taskIds: [...t.taskIds, event.task.id] } : t,
              ),
            );
          } else if (event.type === "quiz") {
            setQuiz(event.quiz);
          } else if (event.type === "delta") {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === id ? { ...t, status: "streaming", answer: t.answer + event.text } : t,
              ),
            );
          } else if (event.type === "done") {
            finished = true;
            selectConversation(event.conversation_id); // the next question continues this chat
            void queryClient.invalidateQueries({ queryKey: ["conversations"] });
            patch({ citations: event.citations, status: "done" });
          } else {
            finished = true;
            patch({ error: event.message, status: "error" });
          }
        },
        controller.signal,
      );
      // Connection closed without a "done" event
      if (!finished) patch({ error: "The answer was cut off. Please try again.", status: "error" });
    } catch (err) {
      if (controller.signal.aborted) {
        patch({ status: "stopped" });
        return;
      }
      patch({ error: err instanceof Error ? err.message : "Something went wrong", status: "error" });
    } finally {
      inputRef.current?.focus(); // ready for the follow-up question
    }
  }

  function newChat() {
    abortRef.current?.abort();
    selectConversation(null); // the old chat stays saved; the next question starts a fresh one
    setTurns([]);
    setMessage("");
  }

  // Open one of the saved chats from the list
  async function openChat(id: number) {
    if (id === conversationId.current) return;
    abortRef.current?.abort();
    try {
      const conv = await fetchConversation(id);
      selectConversation(conv.id);
      setTurns(turnsOf(conv));
      setMessage("");
      setOpenError(null);
      stickToBottom.current = true;
    } catch (err) {
      // e.g. the chat was deleted in another tab: refresh the list so it disappears
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
      setOpenError(err instanceof Error ? err.message : "Could not open this chat");
    }
  }

  async function removeChat(id: number) {
    try {
      await deleteConversation(id);
    } catch {
      /* already gone: the refresh below fixes the list */
    }
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
    if (id === conversationId.current) newChat(); // the chat on screen was deleted
  }

  async function copy(turn: Turn) {
    try {
      await navigator.clipboard.writeText(plainAnswer(turn.answer));
      setCopiedId(turn.id);
      setTimeout(() => setCopiedId((c) => (c === turn.id ? null : c)), 1500);
    } catch {
      /* clipboard blocked: nothing to do */
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    void ask(message.trim());
  }

  const scopeLabel = videoIds.length === 0 ? "All ready videos" : `${videoIds.length} selected video${videoIds.length === 1 ? "" : "s"}`;

  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-slate-200/70 px-3 sm:px-5">
        <span
          title={videoIds.length === 0 ? "Searching all ready videos in your library" : "Searching only the videos selected in the library"}
          className="inline-flex min-w-0 items-center gap-1.5 truncate rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600"
        >
          <SparkleIcon className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span className="truncate">{scopeLabel}</span>
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <ChatHistory activeId={activeConv} onOpen={(id) => void openChat(id)} onDelete={(id) => void removeChat(id)} />
          <button
            onClick={newChat}
            disabled={turns.length === 0 && !message}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40"
          >
            <PlusIcon className="h-3.5 w-3.5" /> New chat
          </button>
        </div>
      </div>
      {openError && (
        <p role="alert" className="border-b border-rose-100 bg-rose-50 px-5 py-2 text-xs text-rose-700">
          {openError}
        </p>
      )}

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto w-full max-w-3xl space-y-9 px-4 py-8 sm:px-6">
          {turns.length === 0 && (
            <div className="flex min-h-[48vh] flex-col items-center justify-center text-center">
              <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-cyan-100 to-indigo-100 text-indigo-600 shadow-sm">
                <SparkleIcon className="h-7 w-7" />
              </span>
              <h2 className="mt-5 text-2xl font-semibold tracking-tight text-slate-900">What would you like to know?</h2>
              <p className="mt-2 max-w-md text-sm text-slate-500">
                {canAsk
                  ? "Answers come from your videos, with timestamps you can click. You can also ask for a diagram, notes or a summary."
                  : "Add a video in the library and wait until it is ready, then ask away."}
              </p>
              {canAsk && (
                <div className="mt-8 grid w-full max-w-xl gap-2.5 sm:grid-cols-3">
                  {EXAMPLES.map((q) => (
                    <button
                      key={q}
                      onClick={() => void ask(q)}
                      className="rounded-2xl border border-slate-200 bg-white px-4 py-3 text-left text-[13px] font-medium leading-snug text-slate-700 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:text-indigo-700 hover:shadow-md"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {turns.map((t) => (
            <div key={t.id} className="fade-in space-y-5">
              <div className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-indigo-600 px-4 py-2.5 text-[15px] leading-6 text-white shadow-sm">
                  {t.question}
                </p>
              </div>

              {t.status === "waiting" && <Waiting text={t.waitText} />}

              {(t.answer || t.taskIds.length > 0 || t.error || t.status === "stopped") && (
                <div className="flex items-start gap-3">
                  <Logo size={28} />
                  <div className="min-w-0 flex-1">
                    {t.answer && (
                      <div className="text-[15px] leading-7 text-slate-700">
                        <AnswerBody answer={t.answer} citations={t.citations} />
                        {t.status === "streaming" && (
                          <span className="inline-block h-4 w-1.5 translate-y-0.5 animate-pulse rounded-sm bg-indigo-400" />
                        )}
                      </div>
                    )}
                    {t.status === "stopped" && <p className="mt-1 text-xs italic text-slate-500">Stopped.</p>}

                    {t.taskIds.length > 0 && (
                      <div className="mt-4 space-y-3">
                        {t.taskIds.map((taskId) => (
                          <TaskCard key={taskId} id={taskId} />
                        ))}
                      </div>
                    )}

                    {t.error && (
                      <div role="alert" className="mt-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
                        {t.error}
                      </div>
                    )}

                    {t.citations.length > 0 && <Sources citations={t.citations} />}

                    {t.answer && (t.status === "done" || t.status === "stopped") && (
                      <div className="mt-3 flex items-center gap-1">
                        <button
                          onClick={() => void copy(t)}
                          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                        >
                          {copiedId === t.id ? (
                            <>
                              <CheckIcon className="h-3.5 w-3.5 text-emerald-600" /> Copied
                            </>
                          ) : (
                            <>
                              <CopyIcon className="h-3.5 w-3.5" /> Copy
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      <form onSubmit={handleSubmit} className="shrink-0 px-4 pb-3 pt-1 sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          {quiz && <QuizBar quiz={quiz} busy={busy} onSend={(text) => void ask(text)} onClose={() => setQuiz(null)} />}
          <div
            className={`rounded-2xl border bg-white shadow-lg shadow-slate-900/5 transition focus-within:border-indigo-500 focus-within:ring-4 focus-within:ring-indigo-500/10 ${
              canAsk ? "border-slate-300" : "border-slate-200 bg-slate-50"
            }`}
          >
            <textarea
              ref={inputRef}
              value={message}
              rows={1}
              disabled={!canAsk}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                // Enter sends, Shift+Enter adds a new line
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void ask(message.trim());
                }
              }}
              placeholder={
                canAsk
                  ? quiz?.status === "active"
                    ? "Type your answer…"
                    : "Ask anything about your videos…"
                  : "Waiting for a ready video…"
              }
              maxLength={1000}
              className="block max-h-40 w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-[15px] outline-none placeholder:text-slate-500 disabled:cursor-not-allowed"
            />
            <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1">
              <button
                type="button"
                role="switch"
                aria-checked={allowGeneral}
                onClick={toggleGeneral}
                title={
                  allowGeneral
                    ? "When your videos don't cover something, the answer may add general knowledge, clearly labelled."
                    : "Answers come only from your videos."
                }
                className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                  allowGeneral
                    ? "border-indigo-200 bg-indigo-50 text-indigo-700"
                    : "border-slate-200 bg-slate-50 text-slate-600 hover:text-slate-900"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${allowGeneral ? "bg-indigo-500" : "bg-slate-400"}`} />
                {allowGeneral ? "Videos + general knowledge" : "Only my videos"}
              </button>
              {busy ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  aria-label="Stop"
                  title="Stop"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-slate-800 text-white transition hover:bg-slate-950"
                >
                  <StopIcon />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!canAsk || !message.trim()}
                  aria-label="Send"
                  title="Send"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-indigo-600 text-white transition hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400"
                >
                  <ArrowUpIcon />
                </button>
              )}
            </div>
          </div>
          <p className="mt-2 text-center text-[11px] text-slate-500">
            Enter to send · Shift+Enter for a new line · <kbd className="rounded border border-slate-300 px-1">/</kbd> to focus
          </p>
        </div>
      </form>
    </section>
  );
}

// The videos an answer used. Collapsed: small chips (number, title, time) you can click to jump to that moment.
// "Details" opens cards that also show the transcript excerpt.
function Sources({ citations }: { citations: Citation[] }) {
  const { playOnClick } = usePlayer();
  const [open, setOpen] = useState(false);
  const severalVideos = new Set(citations.map((c) => c.video_id)).size > 1;
  const play = (c: Citation) =>
    playOnClick({
      youtubeId: c.youtube_video_id ?? undefined,
      mediaUrl: c.source === "upload" ? (c.media_url ?? undefined) : undefined,
      start: c.start_sec,
      title: c.video_title,
    });
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">Sources</span>
        {citations.map((c) => (
          <a
            key={c.n}
            href={c.url}
            target="_blank"
            rel="noreferrer"
            onClick={play(c)}
            title={`${c.video_title ?? "Video"} @ ${formatTime(c.start_sec)}`}
            className="inline-flex max-w-[15rem] items-center gap-1.5 rounded-full border border-slate-200 bg-white py-0.5 pl-0.5 pr-2.5 text-xs text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50"
          >
            <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-indigo-100 px-1 text-[11px] font-semibold text-indigo-700">
              {c.n}
            </span>
            {severalVideos && <span className="truncate">{c.video_title ?? "Video"}</span>}
            <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-indigo-600">
              <PlayIcon className="h-2.5 w-2.5" />
              {formatTime(c.start_sec)}
            </span>
          </a>
        ))}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="rounded-full px-2 py-1 text-xs font-medium text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
        >
          {open ? "Hide details" : "Details"}
        </button>
      </div>
      {open && (
        <ul className="mt-3 grid gap-2">
          {citations.map((c) => (
            <li key={c.n} className="rounded-xl border border-slate-200 bg-white p-3">
              <div className="flex items-start gap-3">
                <Thumb youtubeId={c.youtube_video_id} url={c.thumbnail_url} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <p className="truncate text-sm font-medium text-slate-900">
                      [{c.n}] {c.video_title ?? c.youtube_video_id ?? "Video"}
                    </p>
                    <a
                      href={c.url}
                      target="_blank"
                      rel="noreferrer"
                      onClick={play(c)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
                    >
                      <PlayIcon /> {formatTime(c.start_sec)}
                    </a>
                  </div>
                  <p className="mt-1 line-clamp-3 text-xs leading-5 text-slate-500">{c.snippet}</p>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
