import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  deleteVideo,
  fetchPlaylists,
  fetchVideos,
  removeFromPlaylist,
  renamePlaylist,
  type LibraryVideo,
} from "./api";
import { formatDuration } from "./format";
import {
  CheckAllIcon,
  ChevronIcon,
  CloseIcon,
  CollapseAllIcon,
  ExpandAllIcon,
  PlayIcon,
  TrashIcon,
} from "./icons";
import { overallPercent } from "./PipelineProgress";
import Pager from "./Pager";
import { usePlayer } from "./Player";
import Thumb from "./Thumb";

type Group = {
  key: string;
  title: string;
  videos: LibraryVideo[];
  isPlaylist: boolean;
  playlistId?: number;
};

// Videos shown per page inside each group (a playlist, or the plain list)
const PAGE_SIZE = 8;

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
  // Current page of each group, by group key. A group not in here is on page 1.
  const [pages, setPages] = useState<Record<string, number>>({});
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

  // Playlists the user builds by hand
  const refreshPlaylists = () => queryClient.invalidateQueries({ queryKey: ["playlists"] });
  const [naming, setNaming] = useState(false); // the "name your playlist" form is open
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<{ id: number; value: string } | null>(null);
  const [confirmPlaylist, setConfirmPlaylist] = useState<number | null>(null);
  const create = useMutation({
    mutationFn: ({ title, ids }: { title: string; ids: number[] }) => createPlaylist(title, ids),
    onSuccess: () => {
      setNaming(false);
      setNewName("");
      onChange([]);
      refreshPlaylists();
    },
  });
  const addTo = useMutation({
    mutationFn: ({ id, ids }: { id: number; ids: number[] }) => addToPlaylist(id, ids),
    onSuccess: () => {
      onChange([]);
      refreshPlaylists();
    },
  });
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: number; title: string }) => renamePlaylist(id, title),
    onSuccess: () => {
      setRenaming(null);
      refreshPlaylists();
    },
  });
  const removePlaylist = useMutation({
    mutationFn: deletePlaylist,
    onSuccess: () => {
      setConfirmPlaylist(null);
      refreshPlaylists();
    },
  });
  const takeOut = useMutation({
    // Taking out the last video would leave an empty playlist nobody can see: delete it instead
    mutationFn: async ({ id, videoId, last }: { id: number; videoId: number; last: boolean }) =>
      last ? deletePlaylist(id) : removeFromPlaylist(id, videoId),
    onSuccess: refreshPlaylists,
  });
  // Moves the given videos out of every playlist they are in (they then show under "Other videos")
  const takeOutMany = useMutation({
    mutationFn: async (ids: number[]) => {
      const wanted = new Set(ids);
      for (const p of playlists.data ?? []) {
        const hit = p.video_ids.filter((id) => wanted.has(id));
        if (hit.length === 0) continue;
        if (hit.length === p.video_ids.length) await deletePlaylist(p.id); // would be left empty
        else for (const id of hit) await removeFromPlaylist(p.id, id);
      }
    },
    onSuccess: () => {
      onChange([]);
      refreshPlaylists();
    },
  });

  const allVideos = videos.data ?? [];
  const readyIds = new Set(allVideos.filter((v) => v.status === "ready").map((v) => v.id));
  const selectedSet = new Set(selected);
  const citedSet = new Set(citedIds);
  // Which videos the chat is looking at: the selected ones, or every ready video if none is selected
  const inScope = (id: number) => (selected.length === 0 ? readyIds.has(id) : selectedSet.has(id));

  function toggleVideo(id: number) {
    onChange(selectedSet.has(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  }

  // Groups that are folded shut (a playlist key like "p7", or "other")
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  function toggleCollapsed(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  // Group checkbox: select all READY videos of the group, or unselect them if they are all selected
  function toggleGroup(ids: number[]) {
    const allOn = ids.every((id) => selectedSet.has(id));
    onChange(
      allOn
        ? selected.filter((id) => !ids.includes(id))
        : [...selected, ...ids.filter((id) => !selectedSet.has(id))],
    );
  }

  // The videos of one group that belong on its current page. The page is clamped, so removing videos
  // (or filtering) can never leave a group stuck on a page that no longer exists.
  const lastPage = (n: number) => Math.max(1, Math.ceil(n / PAGE_SIZE));
  const pageOf = (key: string, n: number) => Math.min(pages[key] ?? 1, lastPage(n));
  const pageSlice = (key: string, vids: LibraryVideo[]) => {
    const p = pageOf(key, vids.length);
    return vids.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE);
  };
  const pager = (key: string, n: number) => (
    <div className="mt-2 empty:hidden">
      <Pager
        page={pageOf(key, n)}
        pageSize={PAGE_SIZE}
        total={n}
        onPage={(p) => setPages((prev) => ({ ...prev, [key]: p }))}
        compact={chatActive}
      />
    </div>
  );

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

  const removeError = [remove, create, addTo, rename, removePlaylist, takeOut, takeOutMany].find((m) => m.isError)
    ?.error?.message;
  const q = filter.trim().toLowerCase();
  const matches = (v: LibraryVideo) =>
    !q || `${v.title ?? ""} ${v.channel ?? ""}`.toLowerCase().includes(q);

  // Group the videos by playlist. A video can be in two playlists, so it may show up twice.
  // Videos that are in no playlist go to the last group.
  const videoById = new Map(allVideos.map((v) => [v.id, v]));
  const inPlaylist = new Set<number>();
  const groups: Group[] = [];
  for (const p of playlists.data ?? []) {
    const vids = p.video_ids.map((id) => videoById.get(id)).filter((v): v is LibraryVideo => !!v);
    if (vids.length === 0) continue;
    vids.forEach((v) => inPlaylist.add(v.id));
    groups.push({
      key: `p${p.id}`,
      title: p.title ?? `Playlist ${p.id}`,
      videos: vids,
      isPlaylist: true,
      playlistId: p.id,
    });
  }
  const others = allVideos.filter((v) => !inPlaylist.has(v.id));
  if (others.length > 0)
    groups.push({
      key: "other",
      title: groups.length > 0 ? "Other videos" : "Videos",
      videos: others,
      isPlaylist: false,
    });
  const plainList = groups.length === 1 && !groups[0].isPlaylist; // no playlists at all: no headers
  const allCollapsed = groups.length > 0 && groups.every((g) => collapsed.has(g.key));
  const visibleGroups = groups
    .map((g) => ({ ...g, videos: g.videos.filter(matches) }))
    .filter((g) => g.videos.length > 0);

  const renderItem = (v: LibraryVideo, groupKey: string, playlistId?: number, playlistSize = 0) => (
    <VideoItem
      key={`${groupKey}-${v.id}`}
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
      onTakeOut={
        playlistId === undefined
          ? undefined
          : () => takeOut.mutate({ id: playlistId, videoId: v.id, last: playlistSize <= 1 })
      }
    />
  );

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
        {/* Small toolbar: icon + label (icon only in the narrow sidebar) */}
        <div className="flex shrink-0 items-center gap-0.5 rounded-xl border border-slate-200 bg-slate-50 p-0.5">
          {!plainList && (
            <ToolButton
              label={allCollapsed ? "Expand all" : "Collapse all"}
              icon={allCollapsed ? <ExpandAllIcon /> : <CollapseAllIcon />}
              iconOnly={chatActive}
              onClick={() =>
                setCollapsed(allCollapsed ? new Set() : new Set(groups.map((g) => g.key)))
              }
            />
          )}
          <ToolButton
            label="Select all"
            icon={<CheckAllIcon />}
            iconOnly={chatActive}
            accent
            onClick={() => onChange([...readyIds])}
          />
          <ToolButton
            label="Clear"
            icon={<CloseIcon className="h-3.5 w-3.5" />}
            iconOnly={chatActive}
            disabled={selected.length === 0}
            onClick={() => onChange([])}
          />
        </div>
      </div>

      {selected.length > 0 && (
        <div className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
          {naming ? (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (newName.trim()) create.mutate({ title: newName.trim(), ids: selected });
              }}
            >
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                maxLength={100}
                placeholder="Playlist name"
                aria-label="Playlist name"
                className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10"
              />
              <button
                type="submit"
                disabled={!newName.trim() || create.isPending}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {create.isPending ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setNaming(false)}
                className="rounded-lg px-2 py-1.5 text-sm text-slate-600 hover:underline"
              >
                Cancel
              </button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <span className="font-medium text-slate-800">{selected.length} selected</span>
              <button
                onClick={() => setNaming(true)}
                className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700"
              >
                Save as playlist
              </button>
              {selected.some((id) => inPlaylist.has(id)) && (
                <button
                  onClick={() => takeOutMany.mutate(selected)}
                  disabled={takeOutMany.isPending}
                  title="Take the selected videos out of their playlists. They stay in your library under “Other videos”."
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700 hover:border-indigo-400 disabled:opacity-50"
                >
                  {takeOutMany.isPending ? "Moving…" : "Move out of playlist"}
                </button>
              )}
              {(playlists.data?.length ?? 0) > 0 && (
                <select
                  aria-label="Add selected videos to a playlist"
                  value=""
                  disabled={addTo.isPending}
                  onChange={(e) => {
                    if (e.target.value) addTo.mutate({ id: Number(e.target.value), ids: selected });
                  }}
                  className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700"
                >
                  <option value="">Add to playlist…</option>
                  {playlists.data!.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title ?? `Playlist ${p.id}`}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </div>
      )}
      {allVideos.length > 4 && (
        <input
          type="search"
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setPages({}); // results change: start every group from its first page
          }}
          placeholder="Filter by title or channel…"
          className="mb-3 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none transition placeholder:text-slate-500 focus:border-indigo-400 focus:bg-white focus:ring-4 focus:ring-indigo-500/10"
        />
      )}
      {removeError && (
        <p className="mb-2 rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs text-rose-700">
          {removeError}
        </p>
      )}
      {visibleGroups.length === 0 && (
        <p className="py-4 text-center text-sm text-slate-500">No videos match “{filter}”.</p>
      )}
      {plainList ? (
        <div className="mt-4">
          <ul className="space-y-2">
            {pageSlice("all", visibleGroups[0]?.videos ?? []).map((v) => renderItem(v, "all"))}
          </ul>
          {pager("all", visibleGroups[0]?.videos.length ?? 0)}
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {visibleGroups.map((g) => {
            const readyInGroup = g.videos.filter((v) => v.status === "ready").map((v) => v.id);
            const nSelected = readyInGroup.filter((id) => selectedSet.has(id)).length;
            const open = q !== "" || !collapsed.has(g.key); // while filtering, keep groups open
            return (
              <section key={g.key} className="rounded-xl border border-slate-200 bg-slate-50/60">
                <div className="flex items-center gap-2 px-3 py-2">
                  <input
                    type="checkbox"
                    aria-label={`Select all ready videos in ${g.title}`}
                    checked={readyInGroup.length > 0 && nSelected === readyInGroup.length}
                    ref={(el) => {
                      if (el) el.indeterminate = nSelected > 0 && nSelected < readyInGroup.length;
                    }}
                    onChange={() => toggleGroup(readyInGroup)}
                    disabled={readyInGroup.length === 0}
                    className="h-4 w-4 shrink-0 accent-indigo-600"
                  />
                  <button
                    type="button"
                    onClick={() => toggleCollapsed(g.key)}
                    aria-expanded={open}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <ChevronIcon className={`h-4 w-4 shrink-0 text-slate-500 transition ${open ? "rotate-90" : ""}`} />
                    <span className="truncate text-sm font-semibold text-slate-900">{g.title}</span>
                    <span className="shrink-0 rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-slate-500 ring-1 ring-slate-200">
                      {g.isPlaylist ? "Playlist · " : ""}
                      {readyInGroup.length}/{g.videos.length} ready
                    </span>
                  </button>
                </div>
                {open && (
                  <div className="border-t border-slate-200 p-2">
                    {g.playlistId !== undefined && (
                      <PlaylistTools
                        id={g.playlistId}
                        title={g.title}
                        renaming={renaming?.id === g.playlistId ? renaming.value : null}
                        onStartRename={() => setRenaming({ id: g.playlistId!, value: g.title })}
                        onRenameChange={(value) => setRenaming({ id: g.playlistId!, value })}
                        onRenameSave={() =>
                          renaming?.value.trim() &&
                          rename.mutate({ id: g.playlistId!, title: renaming.value.trim() })
                        }
                        onRenameCancel={() => setRenaming(null)}
                        confirming={confirmPlaylist === g.playlistId}
                        onAskDelete={() => setConfirmPlaylist(g.playlistId!)}
                        onCancelDelete={() => setConfirmPlaylist(null)}
                        onDelete={() => removePlaylist.mutate(g.playlistId!)}
                      />
                    )}
                    <ul className="space-y-2">
                      {pageSlice(g.key, g.videos).map((v) =>
                        renderItem(v, g.key, g.playlistId, g.videos.length),
                      )}
                    </ul>
                    {pager(g.key, g.videos.length)}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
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
  onTakeOut,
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
  onTakeOut?: () => void; // only inside a playlist: take it out of the playlist, keep it in the library
}) {
  const ready = video.status === "ready";
  const { playOnClick } = usePlayer();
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
        <Thumb
          youtubeId={video.youtube_video_id}
          url={video.thumbnail_url}
          className={compact ? "h-10 w-[4.5rem]" : "h-12 w-20"}
        />
        <div className="min-w-0 flex-1">
          <p className={`text-sm font-medium text-slate-900 ${compact ? "line-clamp-2" : "truncate"}`}>
            {video.title ?? video.youtube_video_id ?? "Untitled video"}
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
              href={video.source === "upload" ? (video.media_url ?? "#") : `https://youtu.be/${video.youtube_video_id}`}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                e.preventDefault(); // inside the <label>: don't toggle the checkbox
                playOnClick({
                  youtubeId: video.youtube_video_id ?? undefined,
                  mediaUrl: video.source === "upload" ? (video.media_url ?? undefined) : undefined,
                  title: video.title,
                })(e);
              }}
              className="inline-flex items-center gap-1 text-indigo-600 hover:underline"
            >
              <PlayIcon /> Watch
            </a>
            {onTakeOut && (
              <button
                type="button"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onTakeOut();
                }}
                title="Take this video out of the playlist. It stays in your library under “Other videos”."
                className="rounded-md border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-700 hover:border-indigo-400 hover:text-indigo-600"
              >
                Move out of playlist
              </button>
            )}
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
                title="Remove from my library (also from all playlists)"
                className="inline-flex items-center gap-1 text-slate-600 hover:text-rose-600 disabled:opacity-50"
              >
                <TrashIcon className="h-3.5 w-3.5" />
                {deleting ? "Removing…" : onTakeOut ? "Delete" : "Remove"}
              </button>
            )}
          </div>
        </div>
      </label>
    </li>
  );
}

// Rename / delete controls shown at the top of a playlist group
function PlaylistTools({
  title,
  renaming,
  onStartRename,
  onRenameChange,
  onRenameSave,
  onRenameCancel,
  confirming,
  onAskDelete,
  onCancelDelete,
  onDelete,
}: {
  id: number;
  title: string;
  renaming: string | null; // the text being typed, or null when not renaming
  onStartRename: () => void;
  onRenameChange: (v: string) => void;
  onRenameSave: () => void;
  onRenameCancel: () => void;
  confirming: boolean;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onDelete: () => void;
}) {
  if (renaming !== null)
    return (
      <form
        className="mb-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          onRenameSave();
        }}
      >
        <input
          autoFocus
          value={renaming}
          onChange={(e) => onRenameChange(e.target.value)}
          maxLength={100}
          aria-label={`New name for ${title}`}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1 text-sm outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10"
        />
        <button
          type="submit"
          disabled={!renaming.trim()}
          className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          Save
        </button>
        <button type="button" onClick={onRenameCancel} className="text-xs text-slate-600 hover:underline">
          Cancel
        </button>
      </form>
    );
  return (
    <div className="mb-2 flex items-center gap-3 px-1 text-xs">
      <button onClick={onStartRename} className="text-slate-600 hover:text-indigo-600 hover:underline">
        Rename
      </button>
      {confirming ? (
        <span className="inline-flex items-center gap-2">
          <span className="text-slate-600">Delete playlist? Videos stay in your library.</span>
          <button onClick={onDelete} className="font-semibold text-rose-600 hover:underline">
            Yes
          </button>
          <button onClick={onCancelDelete} className="text-slate-600 hover:underline">
            Cancel
          </button>
        </span>
      ) : (
        <button onClick={onAskDelete} className="text-slate-600 hover:text-rose-600 hover:underline">
          Delete playlist
        </button>
      )}
    </div>
  );
}

function ToolButton({
  label,
  icon,
  onClick,
  iconOnly = false,
  accent = false,
  disabled = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  iconOnly?: boolean;
  accent?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition hover:bg-white hover:shadow-sm disabled:pointer-events-none disabled:opacity-40 ${
        accent ? "text-indigo-600" : "text-slate-600 hover:text-indigo-600"
      }`}
    >
      {icon}
      {!iconOnly && label}
    </button>
  );
}
