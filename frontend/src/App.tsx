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
import Admin from "./Admin";
import { useAuth } from "./auth";
import Chat from "./Chat";
import { formatDuration } from "./format";
import { ChevronsLeftIcon, ChevronsRightIcon, SidebarIcon } from "./icons";
import Library from "./Library";
import Login from "./Login";
import Logo from "./Logo";
import PipelineProgress from "./PipelineProgress";
import { ThemeToggle } from "./theme";
import { PlayerProvider } from "./Player";
import Toast, { type ToastData } from "./Toast";
import UserMenu from "./UserMenu";

const isTerminal = (status: string) => status === "ready" || status === "failed";

const STEPS = [
  ["1", "Add a video", "Paste a link or upload a file"],
  ["2", "We index it", "Transcript, chunks, embeddings"],
  ["3", "Ask anything", "Answers with timestamps"],
];

const SIDEBAR_KEY = "tubebrain_sidebar";
const SIDEBAR_WIDTH_KEY = "tubebrain_sidebar_width";
const SIDEBAR_DEFAULT = 352;
const SIDEBAR_WIDE = 560;
const clampWidth = (w: number) => (w > SIDEBAR_DEFAULT ? SIDEBAR_WIDE : SIDEBAR_DEFAULT);
const isDesktop = () => window.matchMedia("(min-width: 1024px)").matches;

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
  // The admin panel lives at #/admin (there is no router in this app). The link is only shown to admins,
  // and the server refuses every /admin request from anyone else, so this check is just for the screen.
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  if (!user) return <Login />;
  if (hash === "#/admin" && user.is_admin) return <Admin />;
  return (
    <PlayerProvider>
      <Dashboard />
    </PlayerProvider>
  );
}

function Dashboard() {
  const { user, logout } = useAuth();
  const [url, setUrl] = useState("");
  // Video ids selected in the Library (empty = all videos). Search is scoped by this.
  const [selected, setSelected] = useState<number[]>([]);
  // A conversation is going on: the library marks which videos the chat is using
  const [chatActive, setChatActive] = useState(false);
  // The library sidebar. On a wide screen it is remembered; on a phone it is a drawer that starts closed.
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    const saved = localStorage.getItem(SIDEBAR_KEY);
    return isDesktop() ? saved !== "0" : false;
  });
  function toggleSidebar() {
    setSidebarOpen((open) => {
      if (isDesktop()) localStorage.setItem(SIDEBAR_KEY, open ? "0" : "1");
      return !open;
    });
  }
  // Width of the sidebar on a wide screen: drag its right edge to change it (remembered)
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    clampWidth(Number(localStorage.getItem(SIDEBAR_WIDTH_KEY)) || SIDEBAR_DEFAULT),
  );
  function changeWidth(w: number, save = true) {
    const next = clampWidth(w);
    setSidebarWidth(next);
    if (save) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
  }
  const sidebarWide = sidebarWidth > SIDEBAR_DEFAULT;
  const toggleWide = () => changeWidth(sidebarWide ? SIDEBAR_DEFAULT : SIDEBAR_WIDE);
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
  // no videos yet -> welcome screen; has videos -> the workspace (library sidebar + chat)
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
    <div className={`flex h-screen flex-col ${showWelcome ? "page-glow" : ""}`}>
      {toast && <Toast toast={toast} onClose={closeToast} />}
      <header className="z-30 flex h-14 shrink-0 items-center gap-2 border-b border-slate-200/80 bg-white/80 px-3 backdrop-blur sm:px-4">
        {!showWelcome && (
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={sidebarOpen ? "Hide library" : "Show library"}
            title={sidebarOpen ? "Hide library" : "Show library"}
            aria-pressed={sidebarOpen}
            className={`flex h-9 w-9 items-center justify-center rounded-lg transition hover:bg-slate-100 ${
              sidebarOpen ? "text-indigo-600" : "text-slate-600"
            }`}
          >
            <SidebarIcon />
          </button>
        )}
        <div className="flex items-center gap-2.5">
          <Logo size={30} />
          <span className="text-[17px] font-semibold tracking-tight">TubeBrain</span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <ThemeToggle />
          <UserMenu email={user?.email ?? ""} isAdmin={user?.is_admin} onLogout={logout} />
        </div>
      </header>

      {showWelcome ? (
        <main className="flex-1 overflow-y-auto px-4 pb-16 sm:px-6">
          <div className="mx-auto max-w-3xl pt-16 text-center sm:pt-24">
            <h1 className="text-4xl font-bold tracking-tight text-slate-900 sm:text-5xl">
              Ask your YouTube videos{" "}
              <span className="bg-gradient-to-r from-cyan-500 to-indigo-600 bg-clip-text text-transparent">
                anything.
              </span>
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-base text-slate-600 sm:text-lg">
              Paste a video or playlist link. TubeBrain reads the transcript and answers your
              questions, with clickable timestamps back to the exact moment.
            </p>
          </div>
          <section className="pb-10 pt-8">
            {addLink("hero")}
            <ol className="mx-auto mt-10 grid max-w-2xl grid-cols-1 gap-4 text-left sm:grid-cols-3">
              {STEPS.map(([n, title, text]) => (
                <li key={n} className="flex items-start gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700">
                    {n}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-slate-800">{title}</p>
                    <p className="mt-0.5 text-xs text-slate-600">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </main>
      ) : (
        <div className="relative flex min-h-0 flex-1">
          {/* Phone: the sidebar is a drawer, this dims the chat behind it */}
          {sidebarOpen && (
            <div
              className="absolute inset-0 z-20 bg-slate-900/40 backdrop-blur-[1px] lg:hidden"
              onClick={() => setSidebarOpen(false)}
              aria-hidden
            />
          )}
          <aside
            aria-label="Your library"
            style={{ "--sw": `${sidebarWidth}px` } as React.CSSProperties}
            className={`${sidebarOpen ? "flex" : "hidden"} absolute inset-y-0 left-0 z-30 w-[22rem] max-w-[90vw] flex-col border-r border-slate-200 bg-white shadow-2xl lg:relative lg:z-auto lg:w-[var(--sw)] lg:max-w-none lg:shrink-0 lg:bg-slate-50/60 lg:shadow-none`}
          >
            {/* Wider / narrower button on the right edge (wide screens only) */}
            <button
              type="button"
              onClick={toggleWide}
              aria-label={sidebarWide ? "Make the library narrower" : "Make the library wider"}
              title={sidebarWide ? "Make narrower" : "Make wider"}
              className="absolute -right-3 top-5 z-40 hidden h-6 w-6 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 shadow-sm transition hover:border-indigo-300 hover:text-indigo-600 focus-visible:outline-2 focus-visible:outline-indigo-500 lg:flex"
            >
              {sidebarWide ? <ChevronsLeftIcon /> : <ChevronsRightIcon />}
            </button>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="space-y-3 p-4 pb-3">
                {addLink("card")}
                {result && (
                  <section className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
                    <h2 className="text-sm font-semibold text-slate-900">
                      {result.kind === "playlist" ? "Playlist" : "Video"} added
                    </h2>
                    <p className="truncate text-xs text-slate-600">{result.title}</p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {doneCount} of {result.videos.length} processed
                    </p>
                    {statuses.isError && (
                      <p className="mt-1 text-xs text-amber-700">Can’t refresh the status right now. Retrying…</p>
                    )}
                    <ul className="mt-2 space-y-2">
                      {result.videos.map((v) => (
                        <VideoRow key={v.id} video={v} live={liveById.get(v.id)} />
                      ))}
                    </ul>
                  </section>
                )}
              </div>
              <Library
                selected={selected}
                onChange={setSelected}
                chatActive={chatActive}
                citedIds={citedIds}
              />
            </div>
          </aside>

          <main className="min-w-0 flex-1">
            <Chat videoIds={selected} onActiveChange={setChatActive} onCitedChange={setCitedIds} />
          </main>
        </div>
      )}
    </div>
  );
}
