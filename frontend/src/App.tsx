import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchStatuses, ingest, type VideoInfo, type VideoStatus } from "./api";
import { formatDuration } from "./format";
import Library from "./Library";
import Chat from "./Chat";
import PipelineProgress from "./PipelineProgress";

const isTerminal = (status: string) => status === "ready" || status === "failed";

function VideoRow({ video, live }: { video: VideoInfo; live?: VideoStatus }) {
  // Use the new status/counts from polling if available, otherwise the one from /ingest (no counts yet)
  return (
    <li className="rounded-lg border border-gray-200 bg-white p-3">
      <p className="truncate font-medium text-gray-900">{video.title ?? video.youtube_video_id}</p>
      <p className="truncate text-sm text-gray-500">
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

export default function App() {
  const [url, setUrl] = useState("");
  // Video ids selected in the Library (empty = all videos). Search is scoped by this.
  const [selected, setSelected] = useState<number[]>([]);
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: ingest,
    // Refresh the library list when a new video/playlist is added
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["videos"] });
      queryClient.invalidateQueries({ queryKey: ["playlists"] });
    },
  });
  const result = mutation.data;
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

  const doneCount = result
    ? result.videos.filter((v) => isTerminal(liveById.get(v.id)?.status ?? v.status)).length
    : 0;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) return;
    mutation.mutate(url.trim());
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="mx-auto max-w-2xl px-4 py-12">
        <h1 className="text-3xl font-bold text-gray-900">TubeBrain</h1>
        <p className="mt-1 text-gray-600">
          YouTube video ya playlist ka link daalo, phir uske videos se sawaal poochna.
        </p>

        <form onSubmit={handleSubmit} className="mt-8 flex gap-2">
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.youtube.com/watch?v=..."
            className="flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 outline-none focus:border-blue-500"
            required
          />
          <button
            type="submit"
            disabled={mutation.isPending}
            className="rounded-lg bg-blue-600 px-4 py-2 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {mutation.isPending ? "Fetching..." : "Add"}
          </button>
        </form>

        {mutation.isError && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {mutation.error.message}
          </div>
        )}

        {result && (
          <section className="mt-8">
            <h2 className="text-lg font-semibold text-gray-900">
              {result.kind === "playlist" ? "Playlist" : "Video"}: {result.title}
            </h2>
            <p className="text-sm text-gray-500">
              {doneCount} / {result.videos.length} video(s) complete
            </p>
            {statuses.isError && (
              <p className="mt-1 text-sm text-amber-600">
                Status update nahi aa pa raha, dobara try kar rahe hain...
              </p>
            )}
            <ul className="mt-3 space-y-2">
              {result.videos.map((v) => (
                <VideoRow key={v.id} video={v} live={liveById.get(v.id)} />
              ))}
            </ul>
          </section>
        )}

        <Library selected={selected} onChange={setSelected} />
        <Chat videoIds={selected} />
      </main>
    </div>
  );
}
