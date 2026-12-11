import { useQuery } from "@tanstack/react-query";

import { fetchPlaylists, fetchVideos, type LibraryVideo, type Playlist } from "./api";
import { formatDuration } from "./format";

const isTerminal = (status: string) => status === "ready" || status === "failed";

type Props = {
  selected: number[];                   // selected video ids
  onChange: (ids: number[]) => void;
};

// All videos and playlists in the DB. The user picks here which videos to ask questions about.
// If nothing is selected, search runs over ALL videos.
export default function Library({ selected, onChange }: Props) {
  const videos = useQuery({
    queryKey: ["videos"],
    queryFn: fetchVideos,
    // While any video is processing, keep refreshing the list (so the status change shows)
    refetchInterval: (query) =>
      query.state.data?.some((v) => !isTerminal(v.status)) ? 1500 : false,
  });
  const playlists = useQuery({ queryKey: ["playlists"], queryFn: fetchPlaylists });

  const allVideos = videos.data ?? [];
  const readyIds = new Set(allVideos.filter((v) => v.status === "ready").map((v) => v.id));
  const selectedSet = new Set(selected);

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

  if (videos.isLoading) return <p className="mt-10 text-sm text-gray-500">Library load ho rahi hai...</p>;
  if (videos.isError)
    return <p className="mt-10 text-sm text-red-600">Library nahi mili: {videos.error.message}</p>;
  if (allVideos.length === 0) return null;

  return (
    <section className="mt-12 border-t border-gray-200 pt-8">
      <div className="flex items-end justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Meri library</h2>
          <p className="text-sm text-gray-500">
            {selected.length === 0
              ? "Kuch chuna nahi: sawaal sab videos me jayega"
              : `${selected.length} video chune hain: sawaal sirf inme jayega`}
          </p>
        </div>
        <div className="flex gap-3 text-sm">
          <button
            onClick={() => onChange([...readyIds])}
            className="text-blue-600 hover:underline"
          >
            Sab ready chuno
          </button>
          <button
            onClick={() => onChange([])}
            disabled={selected.length === 0}
            className="text-gray-500 hover:underline disabled:opacity-40"
          >
            Clear
          </button>
        </div>
      </div>

      {playlists.data && playlists.data.length > 0 && (
        <div className="mt-4">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">Playlists</p>
          <div className="flex flex-wrap gap-2">
            {playlists.data.map((p) => {
              const ready = p.video_ids.filter((id) => readyIds.has(id)).length;
              const active = isPlaylistActive(p);
              return (
                <button
                  key={p.id}
                  onClick={() => selectPlaylist(p)}
                  disabled={ready === 0}
                  title={ready < p.video_ids.length ? "Sirf ready videos chune jayenge" : undefined}
                  className={`rounded-full border px-3 py-1 text-sm disabled:opacity-40 ${
                    active
                      ? "border-blue-600 bg-blue-600 text-white"
                      : "border-gray-300 bg-white text-gray-700 hover:border-blue-400"
                  }`}
                >
                  {p.title ?? `Playlist ${p.id}`} ({ready}/{p.video_ids.length})
                </button>
              );
            })}
          </div>
        </div>
      )}

      <p className="mb-2 mt-5 text-xs font-medium uppercase tracking-wide text-gray-500">Videos</p>
      <ul className="space-y-2">
        {allVideos.map((v) => (
          <VideoItem
            key={v.id}
            video={v}
            checked={selectedSet.has(v.id)}
            onToggle={() => toggleVideo(v.id)}
          />
        ))}
      </ul>
    </section>
  );
}

function VideoItem({
  video,
  checked,
  onToggle,
}: {
  video: LibraryVideo;
  checked: boolean;
  onToggle: () => void;
}) {
  const ready = video.status === "ready";
  return (
    <li>
      <label
        className={`flex items-center gap-3 rounded-lg border p-2 ${
          ready ? "cursor-pointer bg-white hover:border-blue-300" : "bg-gray-50 opacity-70"
        } ${checked ? "border-blue-500 ring-1 ring-blue-500" : "border-gray-200"}`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          disabled={!ready}
          className="h-4 w-4 shrink-0"
        />
        <img
          src={`https://i.ytimg.com/vi/${video.youtube_video_id}/mqdefault.jpg`}
          alt=""
          loading="lazy"
          className="h-12 w-20 shrink-0 rounded object-cover"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-gray-900">
            {video.title ?? video.youtube_video_id}
          </p>
          <p className="truncate text-xs text-gray-500">
            {video.channel ?? "Unknown channel"} · {formatDuration(video.duration_sec)}
          </p>
        </div>
        {!ready && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
              video.status === "failed" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-700"
            }`}
          >
            {video.status === "failed"
              ? "fail"
              : video.status === "embedding" && video.chunk_count
                ? `embedding ${video.embedded_count ?? 0}/${video.chunk_count}`
                : video.status}
          </span>
        )}
        <a
          href={`https://youtu.be/${video.youtube_video_id}`}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="shrink-0 text-xs text-blue-600 hover:underline"
        >
          Dekho ↗
        </a>
      </label>
    </li>
  );
}
