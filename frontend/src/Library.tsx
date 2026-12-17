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
  CheckIcon,
  ChevronIcon,
  CloseIcon,
  CollapseAllIcon,
  ExpandAllIcon,
  FolderIcon,
  PencilIcon,
  PlayIcon,
  SearchIcon,
  TrashIcon,
} from "./icons";
import Menu from "./Menu";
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
  selected: number[]; // selected video ids
  onChange: (ids: number[]) => void;
  chatActive: boolean; // a conversation is going on: show which videos it is about
  citedIds: number[]; // videos the latest answer used
};

// The videos and playlists the user has added. They pick here which videos to ask questions about.
// If nothing is selected, search runs over ALL of their ready videos.
export default function Library({ selected, onChange, chatActive, citedIds }: Props) {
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

  const pad = "px-4";

  if (videos.isLoading)
    return (
      <div className={`${pad} py-3`} aria-busy="true">
        <div className="h-4 w-24 animate-pulse rounded bg-slate-200" />
        <div className="mt-4 space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex gap-3">
              <div className="h-11 w-[4.75rem] animate-pulse rounded-lg bg-slate-200" />
              <div className="flex-1 space-y-2 py-1">
                <div className="h-3 w-3/4 animate-pulse rounded bg-slate-200" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-slate-100" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  if (videos.isError)
    return (
      <p className={`${pad} py-3 text-sm text-rose-600`}>Couldn’t load your library: {videos.error.message}</p>
    );
  if (allVideos.length === 0)
    return (
      <div className={`${pad} py-10 text-center`}>
        <h2 className="text-sm font-semibold text-slate-900">Your library is empty</h2>
        <p className="mt-1 text-xs text-slate-500">Add a YouTube video or playlist above to get started.</p>
      </div>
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
      inChat={chatActive && selected.length > 0 && inScope(v.id)}
      cited={chatActive && citedSet.has(v.id)}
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

  const scopeText = selected.length === 0 ? "Questions search all ready videos" : `Questions search ${selected.length} selected`;

  return (
    <div className="pb-4">
      {/* Header stays visible while the list scrolls */}
      <div className={`sticky top-0 z-10 border-y border-slate-200/70 bg-slate-50/95 py-2.5 backdrop-blur ${pad}`}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            Library
            <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-[11px] font-medium text-slate-600">
              {allVideos.length}
            </span>
          </h2>
          <div className="flex items-center">
            {!plainList && (
              <ToolButton
                label={allCollapsed ? "Expand all" : "Collapse all"}
                icon={allCollapsed ? <ExpandAllIcon /> : <CollapseAllIcon />}
                onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(groups.map((g) => g.key)))}
              />
            )}
            <ToolButton label="Select all videos" icon={<CheckAllIcon />} onClick={() => onChange([...readyIds])} />
            <ToolButton
              label="Clear selection"
              icon={<CloseIcon className="h-3.5 w-3.5" />}
              disabled={selected.length === 0}
              onClick={() => onChange([])}
            />
          </div>
        </div>
        <p className="mt-0.5 text-[11px] text-slate-500">{scopeText}</p>
        {allVideos.length > 4 && (
          <div className="relative mt-2">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPages({}); // results change: start every group from its first page
              }}
              placeholder="Filter videos…"
              aria-label="Filter videos"
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-sm outline-none transition placeholder:text-slate-500 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10"
            />
          </div>
        )}
      </div>

      {removeError && (
        <p className="mx-4 mt-3 rounded-lg border border-rose-200 bg-rose-50 p-2 text-xs text-rose-700">{removeError}</p>
      )}
      {visibleGroups.length === 0 && (
        <p className="py-6 text-center text-sm text-slate-500">No videos match “{filter}”.</p>
      )}

      {plainList ? (
        <div className="mt-2 px-2">
          <ul className="space-y-0.5">
            {pageSlice("all", visibleGroups[0]?.videos ?? []).map((v) => renderItem(v, "all"))}
          </ul>
          {pager("all", visibleGroups[0]?.videos.length ?? 0)}
        </div>
      ) : (
        <div className="mt-1">
          {visibleGroups.map((g) => {
            const readyInGroup = g.videos.filter((v) => v.status === "ready").map((v) => v.id);
            const nSelected = readyInGroup.filter((id) => selectedSet.has(id)).length;
            const open = q !== "" || !collapsed.has(g.key); // while filtering, keep groups open
            const isRenaming = g.playlistId !== undefined && renaming?.id === g.playlistId;
            return (
              <section key={g.key} className="mt-2">
                <div className="flex items-center gap-1.5 px-4 py-1.5">
                  <input
                    type="checkbox"
                    aria-label={`Select all ready videos in ${g.title}`}
                    checked={readyInGroup.length > 0 && nSelected === readyInGroup.length}
                    ref={(el) => {
                      if (el) el.indeterminate = nSelected > 0 && nSelected < readyInGroup.length;
                    }}
                    onChange={() => toggleGroup(readyInGroup)}
                    disabled={readyInGroup.length === 0}
                    className="h-3.5 w-3.5 shrink-0 accent-indigo-600"
                  />
                  {isRenaming ? (
                    <form
                      className="flex min-w-0 flex-1 gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (renaming!.value.trim())
                          rename.mutate({ id: g.playlistId!, title: renaming!.value.trim() });
                      }}
                    >
                      <input
                        autoFocus
                        value={renaming!.value}
                        onChange={(e) => setRenaming({ id: g.playlistId!, value: e.target.value })}
                        onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                        maxLength={100}
                        aria-label={`New name for ${g.title}`}
                        className="min-w-0 flex-1 rounded-md border border-indigo-400 bg-white px-2 py-0.5 text-sm outline-none ring-4 ring-indigo-500/10"
                      />
                      <button type="submit" className="text-xs font-semibold text-indigo-600 hover:underline">Save</button>
                      <button type="button" onClick={() => setRenaming(null)} className="text-xs text-slate-500 hover:underline">Cancel</button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => toggleCollapsed(g.key)}
                      aria-expanded={open}
                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left"
                    >
                      <ChevronIcon className={`h-3.5 w-3.5 shrink-0 text-slate-500 transition ${open ? "rotate-90" : ""}`} />
                      {g.isPlaylist && <FolderIcon className="h-3.5 w-3.5 shrink-0 text-slate-400" />}
                      <span className="truncate text-[13px] font-semibold text-slate-800">{g.title}</span>
                      <span className="shrink-0 text-[11px] font-medium text-slate-500">
                        {readyInGroup.length === g.videos.length ? g.videos.length : `${readyInGroup.length}/${g.videos.length}`}
                      </span>
                    </button>
                  )}
                  {g.playlistId !== undefined && !isRenaming && (
                    <Menu
                      label="Playlist actions"
                      items={[
                        {
                          label: "Rename playlist",
                          icon: <PencilIcon className="h-3.5 w-3.5" />,
                          onClick: () => setRenaming({ id: g.playlistId!, value: g.title }),
                        },
                        {
                          label: "Delete playlist",
                          icon: <TrashIcon className="h-3.5 w-3.5" />,
                          danger: true,
                          onClick: () => setConfirmPlaylist(g.playlistId!),
                        },
                      ]}
                    />
                  )}
                </div>
                {confirmPlaylist === g.playlistId && g.playlistId !== undefined && (
                  <div className="mx-4 mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    <span>Delete this playlist? The videos stay in your library.</span>
                    <button onClick={() => removePlaylist.mutate(g.playlistId!)} className="font-semibold hover:underline">Delete</button>
                    <button onClick={() => setConfirmPlaylist(null)} className="text-slate-600 hover:underline">Cancel</button>
                  </div>
                )}
                {open && (
                  <div className="px-2">
                    <ul className="space-y-0.5">
                      {pageSlice(g.key, g.videos).map((v) => renderItem(v, g.key, g.playlistId, g.videos.length))}
                    </ul>
                    {pager(g.key, g.videos.length)}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Actions for the videos ticked above: floats at the bottom of the sidebar while something is selected */}
      {selected.length > 0 && (
        <div className="sticky bottom-3 z-10 mx-3 mt-4 rounded-2xl border border-indigo-200 bg-white p-3 shadow-xl shadow-indigo-900/10">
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
              <button type="button" onClick={() => setNaming(false)} className="px-1 text-sm text-slate-600 hover:underline">
                Cancel
              </button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-sm">
              <span className="font-semibold text-slate-900">{selected.length} selected</span>
              <button
                onClick={() => setNaming(true)}
                className="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700"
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
    </div>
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
  const watch = (e: React.MouseEvent) => {
    e.preventDefault(); // inside the <label>: don't toggle the checkbox
    e.stopPropagation();
    playOnClick({
      youtubeId: video.youtube_video_id ?? undefined,
      mediaUrl: video.source === "upload" ? (video.media_url ?? undefined) : undefined,
      title: video.title,
    })(e as React.MouseEvent<HTMLAnchorElement>);
  };
  const href = video.source === "upload" ? (video.media_url ?? "#") : `https://youtu.be/${video.youtube_video_id}`;

  return (
    <li>
      <label
        className={`group flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition ${
          ready ? "cursor-pointer" : "opacity-80"
        } ${checked ? "bg-indigo-50 ring-1 ring-indigo-300" : "hover:bg-slate-100/80"}`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          disabled={!ready}
          aria-label={`Select ${video.title ?? "video"}`}
          className="h-3.5 w-3.5 shrink-0 accent-indigo-600"
        />
        <div className="relative shrink-0">
          <Thumb youtubeId={video.youtube_video_id} url={video.thumbnail_url} className="h-11 w-[4.75rem]" />
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={watch}
            aria-label={`Watch ${video.title ?? "video"}`}
            title="Watch"
            className="absolute inset-0 flex items-center justify-center rounded-lg bg-slate-900/45 text-white opacity-0 transition group-hover:opacity-100 focus-visible:opacity-100"
          >
            <PlayIcon className="h-4 w-4" />
          </a>
          {video.duration_sec ? (
            <span className="pointer-events-none absolute bottom-0.5 right-0.5 rounded bg-slate-900/75 px-1 text-[10px] font-medium leading-4 text-white group-hover:opacity-0">
              {formatDuration(video.duration_sec)}
            </span>
          ) : null}
        </div>
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-[13px] font-medium leading-snug text-slate-900">
            {video.title ?? video.youtube_video_id ?? "Untitled video"}
          </p>
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-slate-500">
            <span className="truncate">{video.channel ?? "Unknown channel"}</span>
            {inChat && (
              <span className="inline-flex shrink-0 items-center gap-1 font-medium text-indigo-600" title="The chat is searching this video">
                <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" /> In chat
              </span>
            )}
            {cited && (
              <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-emerald-600" title="The latest answer used this video">
                <CheckIcon className="h-3 w-3" /> Used
              </span>
            )}
          </p>
          {!ready && (
            <span
              className={`mt-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-medium ${
                video.status === "failed" ? "bg-rose-100 text-rose-700" : "bg-amber-100 text-amber-700"
              }`}
            >
              {statusLabel(video)}
            </span>
          )}
          {confirming && (
            <span className="mt-1 flex items-center gap-2 text-xs">
              <span className="text-slate-600">Remove from library?</span>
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
          )}
        </div>
        <Menu
          label="Video actions"
          className="shrink-0 opacity-0 transition focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100"
          items={[
            { label: "Watch", icon: <PlayIcon className="h-3.5 w-3.5" />, onClick: () => window.open(href, "_blank") },
            {
              label: "Move out of playlist",
              icon: <FolderIcon className="h-3.5 w-3.5" />,
              hidden: !onTakeOut,
              onClick: () => onTakeOut?.(),
            },
            {
              label: deleting ? "Removing…" : onTakeOut ? "Delete from library" : "Remove from library",
              icon: <TrashIcon className="h-3.5 w-3.5" />,
              danger: true,
              onClick: onAskDelete,
            },
          ]}
        />
      </label>
    </li>
  );
}

function ToolButton({
  label,
  icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-35"
    >
      {icon}
    </button>
  );
}
