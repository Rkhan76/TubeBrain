import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { CloseIcon, ExternalIcon } from "./icons";

export type PlayTarget = {
  youtubeId?: string; // a YouTube video...
  mediaUrl?: string; // ...or a file the user uploaded
  start?: number; // seconds
  title?: string | null;
};

type PlayerApi = {
  play: (t: PlayTarget) => void;
  // onClick for a link: a normal click plays inside the app, ctrl/cmd/middle-click still opens YouTube in a new tab
  playOnClick: (t: PlayTarget) => (e: MouseEvent) => void;
};

const PlayerContext = createContext<PlayerApi | null>(null);

export function usePlayer(): PlayerApi {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error("usePlayer must be used inside <PlayerProvider>");
  return ctx;
}

// Keeps "which video is playing" and shows it in a small floating player that can be dragged around
export function PlayerProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<PlayTarget | null>(null);
  const [nonce, setNonce] = useState(0); // playing the same video again (new second) must reload the iframe

  const play = useCallback((t: PlayTarget) => {
    setTarget(t);
    setNonce((n) => n + 1);
  }, []);
  const playOnClick = useCallback(
    (t: PlayTarget) => (e: MouseEvent) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      play(t);
    },
    [play],
  );

  // Position of the floating player (top-left corner). It starts on the left, over the library.
  const [pos, setPos] = useState({ x: 16, y: 76 });
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);

  function onDragStart(e: PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("a,button")) return; // buttons in the header are not a handle
    drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onDragMove(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    const w = panel.current?.offsetWidth ?? 360;
    const h = panel.current?.offsetHeight ?? 300;
    // keep the whole header inside the window so it can always be grabbed again
    setPos({
      x: Math.min(Math.max(0, e.clientX - drag.current.dx), Math.max(0, window.innerWidth - w)),
      y: Math.min(Math.max(0, e.clientY - drag.current.dy), Math.max(0, window.innerHeight - Math.min(h, 48))),
    });
  }
  function onDragEnd() {
    drag.current = null;
  }

  const start = Math.max(0, Math.floor(target?.start ?? 0));

  return (
    <PlayerContext.Provider value={{ play, playOnClick }}>
      {children}
      {target && (
        <div
          ref={panel}
          style={{ left: pos.x, top: pos.y }}
          className="fixed z-50 w-[360px] max-w-[calc(100vw-1rem)] overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
          role="dialog"
          aria-label={target.title ?? "Video player"}
        >
          <div
            onPointerDown={onDragStart}
            onPointerMove={onDragMove}
            onPointerUp={onDragEnd}
            onPointerCancel={onDragEnd}
            title="Drag to move"
            className="flex cursor-grab touch-none select-none items-center gap-2 border-b border-slate-100 bg-slate-50 px-3 py-2 active:cursor-grabbing"
          >
            <span aria-hidden className="text-slate-400">⠿</span>
            <p className="min-w-0 flex-1 truncate text-xs font-medium text-slate-900">
              {target.title ?? target.youtubeId ?? "Video"}
            </p>
            <a
              href={
                target.mediaUrl
                  ? `${target.mediaUrl}#t=${start}`
                  : `https://www.youtube.com/watch?v=${target.youtubeId}&t=${start}s`
              }
              target="_blank"
              rel="noreferrer"
              title="Open on YouTube"
              className="shrink-0 rounded p-1 text-indigo-600 hover:bg-indigo-50"
            >
              <ExternalIcon />
            </a>
            <button
              onClick={() => setTarget(null)}
              aria-label="Close video"
              className="shrink-0 rounded p-1 text-slate-500 transition hover:bg-slate-200 hover:text-slate-800"
            >
              <CloseIcon />
            </button>
          </div>
          <div className="aspect-video w-full bg-black">
            {target.mediaUrl ? (
              <video
                key={nonce}
                src={`${target.mediaUrl}#t=${start}`}
                controls
                autoPlay
                playsInline
                className="h-full w-full"
              />
            ) : (
              <iframe
                key={nonce}
                src={`https://www.youtube.com/embed/${target.youtubeId}?start=${start}&autoplay=1&rel=0`}
                title={target.title ?? "YouTube video"}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
                className="h-full w-full"
              />
            )}
          </div>
        </div>
      )}
    </PlayerContext.Provider>
  );
}
