import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  fetchStatuses,
  fetchVideos,
  ingest,
  MAX_UPLOAD_MB,
  uploadVideo,
  type VideoInfo,
  type VideoStatus,
} from "./api";
import AddLink from "./AddLink";
import { useAuth } from "./auth";
import Chat from "./Chat";
import { formatDuration } from "./format";
import { LogoutIcon } from "./icons";
import Library from "./Library";
import Login from "./Login";
import Logo from "./Logo";
import PipelineProgress from "./PipelineProgress";
import { ThemeToggle } from "./theme";
import { PlayerProvider } from "./Player";
import Toast, { type ToastData } from "./Toast";

const isTerminal = (status: string) => status === "ready" || status === "failed";

const STEPS = [
  ["1", "Add a video", "Paste a link or upload a file"],
  ["2", "We index it", "Transcript, chunks, embeddings"],
  ["3", "Ask anything", "Answers with timestamps"],
];

function VideoRow({ video, live }: { video: VideoInfo; live?: VideoStatus }) {
  // Use the new status/counts from polling if available, otherwise the one from /ingest (no counts yet)
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-3">
      <p className="truncate text-sm font-medium text-slate-900">
        {video.title ?? video.youtube_video_id}
      </p>
      <p className="truncate text-xs text-slate-500">
        {video.channel ?? "Unknown channel"} · {formatDuration(video.duration_sec)}
      </p>
      <PipelineProgress
        status={live?.status ?? video.status}
        error_message={live?.error_message ?? null}
        segment_count={live?.segment_count ?? null}
        chunk_count={live?.chunk_count ?? null}
        embedded_count={live?.embedded_count ?? null}
      />
    </li>
  );
}

// Login screen until the user is logged in, then the app
export default function App() {
  const { user } = useAuth();
  return user ? (
    <PlayerProvider>
      <Dashboard />
    </PlayerProvider>
  ) : (
    <Login />
  );
}

function Dashboard() {
  const { user, logout } = useAuth();
  const [url, setUrl] = useState("");
  // Video ids selected in the Library (empty = all videos). Search is scoped by this.
  const [selected, setSelected] = useState<number[]>([]);
  // A conversation is going on: chat gets 3/4 of the width, the library shrinks to a 1/4 sidebar
  const [chatActive, setChatActive] = useState(false);
  const [citedIds, setCitedIds] = useState<number[]>([]);
  const queryClient = useQueryClient();
  // 0..100 while a file is being sent to the server, null otherwise
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const mutation = useMutation({
    // Either a link (string) or a video file the user picked
    mutationFn: (input: string | File) =>
      typeof input === "string"
        ? ingest(input)
        : uploadVideo(input, setUploadPercent).finally(() => setUploadPercent(null)),
    // Refresh the library list when a new video/playlist is added
    onSuccess: () => {
      setUrl("");
      queryClient.invalidateQueries({ queryKey: ["videos"] });
      queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
  });
  const result = mutation.data;

  // Same query as the Library (shared cache). It decides the layout:
  // no videos yet -> welcome screen; has videos -> a work screen that fits the window (no page scrolling)
  const videosQuery = useQuery({ queryKey: ["videos"], queryFn: fetchVideos });
  const hasVideos = (videosQuery.data?.length ?? 0) > 0;
  const showWelcome = videosQuery.isSuccess && !hasVideos;
  const ids = result?.videos.map((v) => v.id) ?? [];

  // Until a video is ready/failed, keep asking for its status every 1.5 seconds
  // (so short stages like chunking are not missed). Polling stops once everything is finished.
  // (TanStack pauses it automatically when the tab is in the background.)
  const statuses = useQuery({
    queryKey: ["video-statuses", ids],
    queryFn: () => fetchStatuses(ids),
    enabled: ids.length > 0,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data && data.length > 0 && data.every((s) => isTerminal(s.status))) return false;
      return 1500;
    },
  });
  const liveById = new Map((statuses.data ?? []).map((s) => [s.id, s]));

  const [toast, setToast] = useState<ToastData | null>(null);
  const closeToast = useCallback(() => setToast(null), []);

  // When every video has finished: success -> hide the progress card and show a toast.
  // If any video failed, the card stays (it shows the error) and the toast is red.
  useEffect(() => {
    const data = statuses.data;
    if (!result || !data || data.length !== ids.length || !data.every((s) => isTerminal(s.status))) {
      return;
    }
    const failed = data.filter((s) => s.status === "failed").length;
    const name = result.videos[0]?.title ?? "Your video";
    if (failed === 0) {
      setToast({
        kind: "success",
        title: data.length === 1 ? "Video is ready" : `${data.length} videos are ready`,
        text: data.length === 1 ? name : `${result.title ?? "Playlist"}. You can ask questions now.`,
      });
      mutation.reset(); // clears `result`, so the "added" card disappears
    } else {
      setToast({
        kind: "error",
        title: failed === 1 ? "A video failed to process" : `${failed} videos failed to process`,
        text: "See the details in the card below.",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statuses.data, result]);

  const doneCount = result
    ? result.videos.filter((v) => isTerminal(liveById.get(v.id)?.status ?? v.status)).length
    : 0;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) return;
    setLocalError(null);
    mutation.mutate(url.trim());
  }

  function handleUpload(file: File) {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      setLocalError(`This file is larger than ${MAX_UPLOAD_MB} MB. Please choose a smaller video.`);
      return;
    }
    setLocalError(null);
    setUploadPercent(0);
    mutation.mutate(file);
  }

  const addError = localError ?? (mutation.isError ? mutation.error.message : null);
  const addLink = (variant: "hero" | "card") => (
    <AddLink
      url={url}
      onChange={setUrl}
      onSubmit={handleSubmit}
      pending={mutation.isPending}
      error={addError}
      variant={variant}
      onUpload={handleUpload}
      uploadPercent={uploadPercent}
    />
  );

  return (
    <div
      className={`page-glow flex min-h-screen flex-col ${hasVideos ? "lg:h-screen lg:overflow-hidden" : ""}`}
    >
      {toast && <Toast toast={toast} onClose={closeToast} />}
      <header className="z-20 shrink-0 border-b border-slate-200/70 bg-white/80 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-[1800px] items-center justify-between px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-2.5">
            <Logo />
            <span className="text-lg font-semibold tracking-tight">TubeBrain</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-2 rounded-full bg-slate-100 py-1 pl-1 pr-3 text-sm text-slate-600">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br from-rose-500 to-indigo-600 text-xs font-semibold uppercase text-white">
                {user?.email.charAt(0)}
              </span>
              <span className="hidden max-w-[16rem] truncate sm:block">{user?.email}</span>
            </span>
            <ThemeToggle />
            <button
              onClick={logout}
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
            >
              <LogoutIcon />
              Log out
            </button>
          </div>
        </div>
      </header>

      <main
        className={`mx-auto flex w-full max-w-[1800px] flex-1 flex-col px-4 sm:px-6 lg:px-8 ${
          hasVideos ? "pb-6 pt-6 lg:min-h-0" : "pb-16"
        }`}
      >
        {/* Welcome: only for a brand-new library. After that the add-link bar is all that is left of it. */}
        {showWelcome && (
          <div className="mx-auto max-w-3xl pt-12 text-center">
            <h1 className="text-4xl font-bold tracking-tight text-slate-900 sm:text-5xl">
              Ask your YouTube videos{" "}
              <span className="bg-gradient-to-r from-rose-500 via-fuchsia-500 to-indigo-600 bg-clip-text text-transparent">
                anything.
              </span>
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-base text-slate-600 sm:text-lg">
              Paste a video or playlist link. TubeBrain reads the transcript and answers your
              questions, with clickable timestamps back to the exact moment.
            </p>
          </div>
        )}

        {showWelcome && (
          <section className="pb-10 pt-8">
            {addLink("hero")}
            <ol className="mx-auto mt-8 grid max-w-2xl grid-cols-1 gap-3 text-left sm:grid-cols-3">
                  {STEPS.map(([n, title, text]) => (
                    <li key={n} className="flex items-start gap-3">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700">
                        {n}
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-slate-800">{title}</p>
                        <p className="text-xs text-slate-600">{text}</p>
                      </div>
                    </li>
                  ))}
                </ol>
          </section>
        )}

        {/* Workspace. Chat starts at 40% and grows to 75% once a conversation begins. */}
        <div
          className={`grid flex-1 gap-6 transition-[grid-template-columns] duration-300 ease-out lg:min-h-0 ${
            chatActive ? "lg:grid-cols-[1fr_3fr]" : "lg:grid-cols-[2fr_3fr]"
          }`}
        >
          <div className={`min-w-0 space-y-6 ${hasVideos ? "lg:min-h-0 lg:overflow-y-auto lg:pr-1" : ""}`}>
            {result && (
              <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <h2 className="text-base font-semibold text-slate-900">
                  {result.kind === "playlist" ? "Playlist" : "Video"} added
                </h2>
                <p className="truncate text-sm text-slate-600">{result.title}</p>
                <p className="mt-0.5 text-xs text-slate-600">
                  {doneCount} of {result.videos.length} video(s) processed
                </p>
                {statuses.isError && (
                  <p className="mt-1 text-xs text-amber-700">
                    Can’t refresh the status right now. Retrying…
                  </p>
                )}
                <ul className="mt-3 space-y-2">
                  {result.videos.map((v) => (
                    <VideoRow key={v.id} video={v} live={liveById.get(v.id)} />
                  ))}
                </ul>
              </section>
            )}
            <Library
              addLink={showWelcome ? null : addLink("card")}
              selected={selected}
              onChange={setSelected}
              chatActive={chatActive}
              citedIds={citedIds}
            />
          </div>

          <div className="min-w-0 lg:min-h-0">
            <Chat videoIds={selected} onActiveChange={setChatActive} onCitedChange={setCitedIds} />
          </div>
        </div>
      </main>
    </div>
  );
}
