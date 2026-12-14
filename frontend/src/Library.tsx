import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { deleteVideo, fetchPlaylists, fetchVideos, type LibraryVideo, type Playlist } from "./api";
import { formatDuration } from "./format";
import { ExternalIcon, TrashIcon } from "./icons";
import { overallPercent } from "./PipelineProgress";

const isTerminal = (status: string) => status === "ready" || status === "failed";

type Props = {
  addLink: ReactNode; // the "paste a link" box, shown at the top of the card (null on the welcome screen)
  selected: number[]; // selected video ids
  onChange: (ids: number[]) => void;
  chatActive: boolean; // a conversation is going on: show which videos it is about
  citedIds: number[]; // videos the latest answer used
};

// The videos and playlists the user has added. They pick here which videos to ask questions about.
// If nothing is selected, search runs over ALL of their ready videos.
export default function Library({ addLink, selected, onChange, chatActive, citedIds }: Props) {
  const videos = useQuery({
    queryKey: ["videos"],
    queryFn: fetchVideos,
    // While any video is processing, keep refreshing the list (so the status change shows)
    refetchInterval: (query) =>
      query.state.data?.some((v) => !isTerminal(v.status)) ? 1500 : false,
  });
  const playlists = useQuery({ queryKey: ["playlists"], queryFn: fetchPlaylists });

  const [filter, setFilter] = useState("");
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: deleteVideo,
    onSuccess: (_data, id) => {
      onChange(selected.filter((x) => x !== id)); // it can't stay selected once it's gone
      queryClient.invalidateQueries({ queryKey: ["videos"] });
      queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
  });

  // Which video is showing "Remove? Yes / Cancel" (an inline confirm, instead of a browser popup)
  const [confirmId, setConfirmId] = useState<number | null>(null);

  const allVideos = videos.data ?? [];
  const readyIds = new Set(allVideos.filter((v) => v.status === "ready").map((v) => v.id));
  const selectedSet = new Set(selected);
  const citedSet = new Set(citedIds);
  // Which videos the chat is looking at: the selected ones, or every ready video if none is selected
  const inScope = (id: number) => (selected.length === 0 ? readyIds.has(id) : selectedSet.has(id));

  function toggleVideo(id: number) {
    onChange(selectedSet.has(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  }

  // Selecting a playlist selects all its READY videos (the previous selection is cleared)
  function selectPlaylist(p: Playlist) {
    onChange(p.video_ids.filter((id) => readyIds.has(id)));
  }

  function isPlaylistActive(p: Playlist) {
    const ids = p.video_ids.filter((id) => readyIds.has(id));
    return ids.length > 0 && ids.length === selected.length && ids.every((id) => selectedSet.has(id));
  }

  const card = "rounded-2xl border border-slate-200 bg-white p-5 shadow-sm";

  if (videos.isLoading)
    return (
      <section className={card} aria-busy="true">
        {addLink && <div className="mb-4">{addLink}</div>}
        <div className="h-4 w-28 animate-pulse rounded bg-slate-200" />
        <div className="mt-4 space-y-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex gap-3 rounded-xl border border-slate-100 p-2">
              <div className="h-12 w-20 animate-pulse rounded-lg bg-slate-200" />
              <div className="flex-1 space-y-2 py-1">
                <div className="h-3 w-3/4 animate-pulse rounded bg-slate-200" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-100" />
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  if (videos.isError)
    return (
      <section className={card}>
        {addLink && <div className="mb-4">{addLink}</div>}
        <p className="text-sm text-rose-600">Couldn’t load your library: {videos.error.message}</p>
      </section>
    );
  if (allVideos.length === 0)
    return (
      <section className={`${card} text-center`}>
        {addLink && <div className="mb-4 text-left">{addLink}</div>}
        <h2 className="text-base font-semibold text-slate-900">Your library is empty</h2>
        <p className="mt-1 text-sm text-slate-500">
          Add a YouTube video or playlist above to get started.
        </p>
      </section>
    );

  const removeError = remove.isError ? remove.error.message : null;
  const q = filter.trim().toLowerCase();
  const shown = q
    ? allVideos.filter((v) => `${v.title ?? ""} ${v.channel ?? ""}`.toLowerCase().includes(q))
    : allVideos;

  return (
    <section className={card}>
      {addLink && <div className="mb-5 border-b border-slate-100 pb-5">{addLink}</div>}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Your library{" "}
            <span className="ml-1 rounded-full bg-slate-100 px-2 py-0.5 align-middle text-xs font-medium text-slate-500">
              {allVideos.length}
            </span>
          </h2>
          <p className="text-xs text-slate-500">
            {chatActive
              ? selected.length === 0
                ? "Chatting with all ready videos"
                : `Chatting with ${selected.length} selected video(s)`
              : selected.length === 0
                ? "Nothing selected: questions search all ready videos"
                : `${selected.length} selected: questions search only these`}
          </p>
        </div>
        <div className="flex shrink-0 gap-3 text-xs font-medium">
          <button onClick={() => onChange([...readyIds])} className="text-indigo-600 hover:underline">
            Select all
          </button>
          <button
            onClick={() => onChange([])}
            disabled={selected.length === 0}
            className="text-slate-500 hover:underline disabled:opacity-40"
          >
            Clear
          </button>
        </div>
      </div>

      {playlists.data && playlists.data.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Playlists
          </p>
          <div className="flex flex-wrap gap-2">
            {playlists.data.map((p) => {
              const ready = p.video_ids.filter((id) => readyIds.has(id)).length;
              const active = isPlaylistActive(p);
              return (
                <button
                  key={p.id}
                  onClick={() => selectPlaylist(p)}
                  disabled={ready === 0}
                  title={ready < p.video_ids.length ? "Only ready videos are selected" : undefined}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition disabled:opacity-40 ${
                    active
                      ? "border-indigo-600 bg-indigo-600 text-white"
                      : "border-slate-300 bg-white text-slate-700 hover:border-indigo-400"
                  }`}
                >
                  {p.title ?? `Playlist ${p.id}`} ({ready}/{p.video_ids.length})
                </button>
              );
            })}
          </div>
        </div>
      )}

      <p className="mb-2 mt-5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
        Videos
      </p>
      {allVideos.length > 4 && (
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by title or channel…"
          className="mb-3 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none transition placeholder:text-slate-500 focus:border-indigo-400 focus:bg-white focus:ring-4 focus:ring-indigo-500/10"
        />
      )}
      {removeError && (
        <p className="mb-2 rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs text-rose-700">
          {removeError}
        </p>
      )}
      <ul className="space-y-2">
        {shown.length === 0 && (
          <li className="py-4 text-center text-sm text-slate-500">No videos match “{filter}”.</li>
        )}
        {shown.map((v) => (
          <VideoItem
            key={v.id}
            video={v}
            checked={selectedSet.has(v.id)}
            inChat={chatActive && inScope(v.id)}
            cited={chatActive && citedSet.has(v.id)}
            compact={chatActive}
            onToggle={() => toggleVideo(v.id)}
            confirming={confirmId === v.id}
            onAskDelete={() => setConfirmId(v.id)}
            onCancelDelete={() => setConfirmId(null)}
            onDelete={() => {
              setConfirmId(null);
              remove.mutate(v.id);
            }}
            deleting={remove.isPending && remove.variables === v.id}
          />
        ))}
      </ul>
    </section>
  );
}

function statusLabel(v: LibraryVideo): string {
  if (v.status === "failed") return "Failed";
  if (v.status === "queued") return "Queued";
  return `Processing ${Math.round(overallPercent({ ...v, error_message: null }))}%`;
}

function VideoItem({
  video,
  checked,
  inChat,
  cited,
  compact,
  onToggle,
  confirming,
  onAskDelete,
  onCancelDelete,
  onDelete,
  deleting,
}: {
  video: LibraryVideo;
  checked: boolean;
  inChat: boolean; // the chat is searching this video
  cited: boolean; // the latest answer used this video
  compact: boolean; // narrow sidebar mode
  onToggle: () => void;
  confirming: boolean;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
  deleting: boolean;
}) {
  const ready = video.status === "ready";
  return (
    <li>
      <label
        className={`flex gap-3 rounded-xl border p-2 transition ${compact ? "items-start" : "items-center"} ${
          ready ? "cursor-pointer hover:border-indigo-300" : "opacity-80"
        } ${inChat ? "bg-indigo-50/60" : ready ? "bg-white" : "bg-slate-50"} ${
          checked ? "border-indigo-500 ring-1 ring-indigo-500" : inChat ? "border-indigo-200" : "border-slate-200"
        }`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          disabled={!ready}
          className={`h-4 w-4 shrink-0 accent-indigo-600 ${compact ? "mt-1" : ""}`}
        />
        {!compact && (
          <img
            src={`https://i.ytimg.com/vi/${video.youtube_video_id}/mqdefault.jpg`}
            alt=""
            loading="lazy"
            className="h-12 w-20 shrink-0 rounded-lg object-cover"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className={`text-sm font-medium text-slate-900 ${compact ? "line-clamp-2" : "truncate"}`}>
            {video.title ?? video.youtube_video_id}
          </p>
          <p className="truncate text-xs text-slate-500">
            {video.channel ?? "Unknown channel"} · {formatDuration(video.duration_sec)}
          </p>
          {(inChat || cited) && (
            <div className="mt-1 flex flex-wrap gap-1.5">
              {inChat && (
                <span className="inline-flex items-center gap-1 rounded-full bg-indigo-600 px-2 py-0.5 text-[11px] font-semibold text-white">
                  <span className="h-1.5 w-1.5 rounded-full bg-white/80" /> In this chat
                </span>
              )}
              {cited && (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                  Used in answer
                </span>
              )}
            </div>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            {!ready && (
              <span
                className={`rounded-full px-2 py-0.5 font-medium ${
                  video.status === "failed"
                    ? "bg-rose-100 text-rose-700"
                    : "bg-amber-100 text-amber-700"
                }`}
              >
                {statusLabel(video)}
              </span>
            )}
            <a
              href={`https://youtu.be/${video.youtube_video_id}`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
            >
              Watch <ExternalIcon />
            </a>
            {confirming ? (
              <span className="inline-flex items-center gap-2">
                <span className="text-slate-600">Remove?</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onDelete();
                  }}
                  className="font-semibold text-rose-600 hover:underline"
                >
                  Yes
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onCancelDelete();
                  }}
                  className="text-slate-600 hover:underline"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={(e) => {
                  // The button sits inside the <label>: don't let the click toggle the checkbox
                  e.preventDefault();
                  e.stopPropagation();
                  onAskDelete();
                }}
                disabled={deleting}
                title="Remove from my library"
                className="inline-flex items-center gap-1 text-slate-600 hover:text-rose-600 disabled:opacity-50"
              >
                <TrashIcon className="h-3.5 w-3.5" />
                {deleting ? "Removing…" : "Remove"}
              </button>
            )}
          </div>
        </div>
      </label>
    </li>
  );
}
