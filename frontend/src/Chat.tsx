import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  deleteConversation,
  fetchConversation,
  fetchLatestConversation,
  fetchVideos,
  streamChat,
  type Citation,
  type Conversation,
} from "./api";
import ChatHistory from "./ChatHistory";
import { PlayIcon, SendIcon, SparkleIcon } from "./icons";
import Logo from "./Logo";
import Markdown from "./Markdown";
import { usePlayer } from "./Player";
import Thumb from "./Thumb";

function formatTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const EXAMPLES = [
  "Summarize the main points",
  "What are the key takeaways?",
  "What examples does the speaker give?",
];

// waiting: sent, first word not here yet | streaming: answer is being written
// done | error | stopped (the user pressed Stop)
type TurnStatus = "waiting" | "streaming" | "done" | "error" | "stopped";

type Turn = {
  id: number;
  question: string;
  answer: string;
  citations: Citation[];
  status: TurnStatus;
  waitText: string; // progress text before the first word arrives
  error: string | null;
};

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
// onActiveChange: tells the page when a conversation is going on (the page then gives chat more room).
// onCitedChange: ids of the videos the latest answer used (the library highlights them).
export default function Chat({
  videoIds,
  onActiveChange,
  wide,
  onToggleWide,
  onCitedChange,
}: {
  videoIds: number[];
  onActiveChange: (active: boolean) => void;
  wide: boolean; // chat panel is in its big layout
  onToggleWide: () => void;
  onCitedChange: (ids: number[]) => void;
}) {
  const { playOnClick } = usePlayer();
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
  function selectConversation(id: number | null) {
    conversationId.current = id;
    setActiveConv(id);
  }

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
      { id, question, answer: "", citations: [], status: "waiting", waitText: "Sending your question…", error: null },
    ]);
    setMessage("");
    if (inputRef.current) inputRef.current.style.height = "auto";

    let finished = false;
    try {
      await streamChat(
        { message: question, videoIds, conversationId: conversationId.current },
        (event) => {
          if (event.type === "status") {
            patch({
              waitText:
                event.stage === "searching"
                  ? "Searching your videos…"
                  : `Found ${event.chunks ?? ""} relevant passages. Writing the answer…`,
            });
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
      await navigator.clipboard.writeText(turn.answer);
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

  return (
    <section className="flex h-full min-h-[32rem] flex-col rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-3 border-b border-slate-100 px-5 py-4">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
          <SparkleIcon className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-slate-900">Ask your videos</h2>
          <p className="truncate text-xs text-slate-500">
            {videoIds.length === 0
              ? "Searching all ready videos in your library."
              : `Searching only the ${videoIds.length} selected video(s).`}
          </p>
        </div>
        <button
          type="button"
          onClick={onToggleWide}
          title={wide ? "Make the chat panel smaller" : "Make the chat panel bigger"}
          aria-label={wide ? "Make the chat panel smaller" : "Make the chat panel bigger"}
          className="hidden shrink-0 rounded-lg border border-slate-200 p-1.5 text-slate-500 transition hover:bg-slate-50 hover:text-slate-900 lg:block"
        >
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
            {wide ? <path d="M12 4l-6 6 6 6" /> : <path d="M8 4l6 6-6 6" />}
          </svg>
        </button>
        <ChatHistory activeId={activeConv} onOpen={(id) => void openChat(id)} onDelete={(id) => void removeChat(id)} />
        {turns.length > 0 && (
          <button
            onClick={newChat}
            className="shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
          >
            New chat
          </button>
        )}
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
        className="flex-1 space-y-6 overflow-y-auto px-5 py-5"
      >
        {turns.length === 0 && (
          <div className="py-8 text-center">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-rose-50 to-indigo-50 text-indigo-600">
              <SparkleIcon className="h-6 w-6" />
            </span>
            <p className="mt-3 text-sm font-semibold text-slate-800">What would you like to know?</p>
            <p className="mt-1 text-xs text-slate-500">
              {canAsk
                ? "Answers come only from your videos, with timestamps you can click."
                : "Add a video above and wait until it is ready, then ask away."}
            </p>
            {canAsk && (
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {EXAMPLES.map((q) => (
                  <button
                    key={q}
                    onClick={() => void ask(q)}
                    className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {turns.map((t) => (
          <div key={t.id} className="fade-in space-y-4">
            <div className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-indigo-600 px-4 py-2.5 text-sm text-white">
                {t.question}
              </p>
            </div>

            {t.status === "waiting" && <Waiting text={t.waitText} />}

            {t.answer && (
              <div className="flex items-start gap-3">
                <Logo size={28} />
                <div className="min-w-0 flex-1 text-[15px] leading-7 text-slate-700">
                  <Markdown text={t.answer} citations={t.citations} />
                  {t.status === "streaming" && (
                    <span className="inline-block h-4 w-1.5 translate-y-0.5 animate-pulse rounded-sm bg-indigo-400" />
                  )}
                  {t.status === "stopped" && (
                    <p className="mt-1 text-xs italic text-slate-500">Stopped.</p>
                  )}
                  {(t.status === "done" || t.status === "stopped") && (
                    <button
                      onClick={() => void copy(t)}
                      className="mt-2 text-xs font-medium text-slate-500 transition hover:text-indigo-600"
                    >
                      {copiedId === t.id ? "Copied ✓" : "Copy answer"}
                    </button>
                  )}
                </div>
              </div>
            )}

            {t.status === "stopped" && !t.answer && (
              <p className="pl-10 text-xs italic text-slate-500">Stopped.</p>
            )}

            {t.error && (
              <div
                role="alert"
                className="ml-10 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
              >
                {t.error}
              </div>
            )}

            {t.citations.length > 0 && (
              <div className="pl-10">
                <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  Sources
                </p>
                <ul className="grid gap-2 xl:grid-cols-2">
                  {t.citations.map((c) => (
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
                              onClick={playOnClick({
                                youtubeId: c.youtube_video_id ?? undefined,
                                mediaUrl: c.source === "upload" ? (c.media_url ?? undefined) : undefined,
                                start: c.start_sec,
                                title: c.video_title,
                              })}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
                            >
                              <PlayIcon /> {formatTime(c.start_sec)}
                            </a>
                          </div>
                          <p className="mt-1 line-clamp-2 text-xs text-slate-500">{c.snippet}</p>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ))}
      </div>

      <form onSubmit={handleSubmit} className="border-t border-slate-100 p-3">
        <div
          className={`flex items-end gap-2 rounded-xl border bg-white p-1.5 focus-within:border-indigo-500 focus-within:ring-4 focus-within:ring-indigo-500/10 ${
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
            placeholder={canAsk ? "Ask anything about your videos…" : "Waiting for a ready video…"}
            maxLength={1000}
            className="max-h-40 min-w-0 flex-1 resize-none bg-transparent px-2.5 py-2 text-sm outline-none placeholder:text-slate-500 disabled:cursor-not-allowed"
          />
          {busy ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#334155] px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#1e293b]"
            >
              <span className="h-2.5 w-2.5 rounded-sm bg-white" /> Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!canAsk || !message.trim()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-700 disabled:opacity-50"
            >
              Ask <SendIcon />
            </button>
          )}
        </div>
        <p className="mt-1.5 px-1 text-[11px] text-slate-500">
          Enter to send · Shift+Enter for a new line · / to focus
        </p>
      </form>
    </section>
  );
}
