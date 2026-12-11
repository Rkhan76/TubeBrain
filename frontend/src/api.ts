// Shape of the backend response (matches the Pydantic models in backend/app/api/ingest.py)
export type VideoInfo = {
  id: number;
  youtube_video_id: string;
  title: string | null;
  duration_sec: number | null;
  channel: string | null;
  status: string; // queued -> transcribing -> chunking -> embedding -> ready / failed
};

export type IngestResponse = {
  kind: "video" | "playlist";
  title: string | null;
  playlist_id: number | null;
  videos: VideoInfo[];
};

// Matches VideoStatus in backend/app/api/videos.py
export type VideoStatus = {
  id: number;
  status: string;
  error_message: string | null;
  segment_count: number | null; // transcript segments
  chunk_count: number | null; // total chunks after chunking
  embedded_count: number | null; // how many chunks have been embedded so far
};

// Extracts the message from an error body. For 400/502 detail is a string, for 422 it is a list.
async function errorMessage(res: Response): Promise<string> {
  const body = await res.json().catch(() => null);
  return typeof body?.detail === "string" ? body.detail : `Request failed (${res.status})`;
}

// "/api" reaches the backend through the Vite proxy (see vite.config.ts)
export async function ingest(url: string): Promise<IngestResponse> {
  const res = await fetch("/api/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches HitOut in backend/app/api/search.py
export type SearchHit = {
  chunk_id: number;
  video_id: number;
  youtube_video_id: string;
  video_title: string | null;
  text: string;
  start_sec: number;
  end_sec: number;
  url: string; // YouTube link that starts at that exact second
};

// If videoIds is empty, search all videos; otherwise only the selected videos
export async function search(args: { q: string; videoIds: number[] }): Promise<SearchHit[]> {
  const params = new URLSearchParams({ q: args.q });
  args.videoIds.forEach((id) => params.append("video_ids", String(id)));
  const res = await fetch(`/api/search?${params}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches VideoListItem in backend/app/api/videos.py
export type LibraryVideo = {
  id: number;
  youtube_video_id: string;
  title: string | null;
  channel: string | null;
  duration_sec: number | null;
  status: string;
  segment_count: number | null;
  chunk_count: number | null;
  embedded_count: number | null;
};

// Matches PlaylistOut in backend/app/api/playlists.py
export type Playlist = {
  id: number;
  title: string | null;
  video_ids: number[]; // in playlist order
};

export async function fetchVideos(): Promise<LibraryVideo[]> {
  const res = await fetch("/api/videos");
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function fetchPlaylists(): Promise<Playlist[]> {
  const res = await fetch("/api/playlists");
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches CitationOut / ChatResponse in backend/app/api/chat.py
export type Citation = {
  n: number; // appears in the answer as [n]
  video_id: number;
  youtube_video_id: string;
  video_title: string | null;
  start_sec: number;
  end_sec: number;
  url: string; // YouTube link that starts at that exact second
  snippet: string;
};

export type ChatResponse = {
  answer: string;
  citations: Citation[];
};

// If videoIds is empty, use all ready videos; otherwise only the selected videos
export async function chat(args: { message: string; videoIds: number[] }): Promise<ChatResponse> {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: args.message,
      video_ids: args.videoIds.length > 0 ? args.videoIds : null,
    }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Events coming from /chat/stream (stream_answer in backend/app/agent/answer.py)
export type ChatEvent =
  | { type: "status"; stage: "searching" | "generating"; chunks?: number } // intermediate progress
  | { type: "delta"; text: string } // next chunk of the answer
  | { type: "done"; citations: Citation[] } // answer complete, now the sources
  | { type: "error"; message: string };

// Reads the answer in chunks. Calls onEvent for every event.
// (EventSource only does GET but we need POST, hence fetch + ReadableStream.)
export async function streamChat(
  args: { message: string; videoIds: number[] },
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: args.message,
      video_ids: args.videoIds.length > 0 ? args.videoIds : null,
    }),
    signal,
  });
  // An error before the stream starts (e.g. 422 validation) is a normal HTTP error
  if (!res.ok) throw new Error(await errorMessage(res));
  if (!res.body) throw new Error("Browser streaming support nahi karta");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // Each event ends with "\n\n". An incomplete event stays in the buffer until the next chunk.
    let end: number;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) onEvent(JSON.parse(data) as ChatEvent);
    }
  }
}

// Latest status of several videos in a single request
export async function fetchStatuses(ids: number[]): Promise<VideoStatus[]> {
  const query = ids.map((id) => `ids=${id}`).join("&");
  const res = await fetch(`/api/videos/status?${query}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}
