// Shape of the backend response (matches the Pydantic models in backend/app/api/ingest.py)
export type VideoInfo = {
  id: number;
  youtube_video_id: string | null; // empty for videos the user uploaded
  source: "youtube" | "upload";
  media_url: string | null; // the uploaded file (to play it)
  thumbnail_url: string | null;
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

// ---------- Auth ----------
// The login token lives in localStorage so a page refresh keeps you logged in.
const TOKEN_KEY = "tubebrain_token";
const USER_KEY = "tubebrain_user";

// is_admin only decides whether the "Admin panel" link is shown; the server checks the role on every /admin request
export type AuthUser = { id: number; email: string; role?: string; is_admin?: boolean };

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getStoredUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY);
  return raw && getToken() ? (JSON.parse(raw) as AuthUser) : null;
}

function saveSession(token: string, user: AuthUser) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

// Called when the server says 401 (token expired/invalid) so the app can go back to the login screen
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

// fetch + "Authorization: Bearer <token>" header on every request
function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return fetch(input, { ...init, headers }).then((res) => {
    if (res.status === 401 && token) onUnauthorized();
    return res;
  });
}

// Extracts the message from an error body. For 400/401/502 detail is a string, for 422 it is a list.
async function errorMessage(res: Response): Promise<string> {
  const body = await res.json().catch(() => null);
  if (typeof body?.detail === "string") return body.detail;
  if (Array.isArray(body?.detail) && body.detail[0]?.msg) {
    return String(body.detail[0].msg).replace(/^Value error, /, "");
  }
  return `Request failed (${res.status})`;
}

async function authenticate(path: "login" | "register", email: string, password: string) {
  const res = await fetch(`/api/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  const data: { access_token: string; user: AuthUser } = await res.json();
  saveSession(data.access_token, data.user);
  return data.user;
}

// The role can change after login (an admin promotes or demotes someone), so it is re-read from the server
// when the app opens. This also fills it in for sessions saved before roles existed.
export async function refreshUser(): Promise<AuthUser | null> {
  const res = await authFetch("/api/auth/me");
  if (!res.ok) return null;
  const user: AuthUser = await res.json();
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  return user;
}

export const login = (email: string, password: string) => authenticate("login", email, password);
export const register = (email: string, password: string) =>
  authenticate("register", email, password);

// "/api" reaches the backend through the Vite proxy (see vite.config.ts)
export async function ingest(url: string): Promise<IngestResponse> {
  const res = await authFetch("/api/ingest", {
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
  youtube_video_id: string | null;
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
  const res = await authFetch(`/api/search?${params}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches VideoListItem in backend/app/api/videos.py
export type LibraryVideo = {
  id: number;
  youtube_video_id: string | null;
  source: "youtube" | "upload";
  media_url: string | null;
  thumbnail_url: string | null;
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
  const res = await authFetch("/api/videos");
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function fetchPlaylists(): Promise<Playlist[]> {
  const res = await authFetch("/api/playlists");
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches CitationOut / ChatResponse in backend/app/api/chat.py
export type Citation = {
  n: number; // appears in the answer as [n]
  video_id: number;
  youtube_video_id: string | null;
  source: "youtube" | "upload";
  media_url: string | null;
  thumbnail_url: string | null;
  video_title: string | null;
  start_sec: number;
  end_sec: number;
  url: string; // link that starts at that exact second
  snippet: string;
};

export type ChatResponse = {
  answer: string;
  citations: Citation[];
  task_ids: number[];
  conversation_id: number;
};

// Matches ConversationOut in backend/app/api/chat.py
export type ConversationMessage = {
  role: "user" | "assistant";
  content: string;
  citations: Citation[];
  task_ids: number[]; // background tasks this answer started
};
export type Conversation = { id: number; messages: ConversationMessage[] };

// The chat the user was last in (so a refresh brings it back). null = no chat yet.
export async function fetchLatestConversation(): Promise<Conversation | null> {
  const res = await authFetch("/api/conversations/latest");
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Matches ConversationSummary in backend/app/api/chat.py
export type ConversationSummary = { id: number; title: string | null; updated_at: string };

// Matches ConversationPage in backend/app/api/chat.py. total = all matching chats, not just this page.
export type ConversationPage = { items: ConversationSummary[]; total: number };

// q: search in titles and message text (empty = all chats). page starts at 1.
export async function fetchConversations(q: string, page: number, pageSize: number): Promise<ConversationPage> {
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (q) params.set("q", q);
  const res = await authFetch(`/api/conversations?${params}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function renameConversation(id: number, title: string): Promise<ConversationSummary> {
  const res = await authFetch(`/api/conversations/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function fetchConversation(id: number): Promise<Conversation> {
  const res = await authFetch(`/api/conversations/${id}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function deleteConversation(id: number): Promise<void> {
  const res = await authFetch(`/api/conversations/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await errorMessage(res));
}

// If videoIds is empty, use all ready videos; otherwise only the selected videos.
// conversationId: null = start a new conversation.
export async function chat(args: {
  message: string;
  videoIds: number[];
  conversationId: number | null;
}): Promise<ChatResponse> {
  const res = await authFetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: args.message,
      video_ids: args.videoIds.length > 0 ? args.videoIds : null,
      conversation_id: args.conversationId,
    }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// ---------- Background tasks (matches TaskOut in Backend/app/api/tasks.py) ----------
export type TaskType = "diagram" | "notes" | "summary";
export type TaskStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type Task = {
  id: number;
  type: TaskType;
  title: string;
  status: TaskStatus;
  progress: string | null; // what the worker agent is doing right now
  error: string | null;
  // diagram: mermaid (+ caption); notes/summary: markdown + citations
  result: { mermaid?: string; caption?: string; markdown?: string; citations?: Citation[] } | null;
  created_at: string | null;
  finished_at: string | null;
};

export async function fetchTask(id: number): Promise<Task> {
  const res = await authFetch(`/api/tasks/${id}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function cancelTask(id: number): Promise<Task> {
  return (await sendJson(`/api/tasks/${id}/cancel`, "POST")).json();
}

export async function retryTask(id: number): Promise<Task> {
  return (await sendJson(`/api/tasks/${id}/retry`, "POST")).json();
}

// A quiz played in the chat (matches quiz_out in Backend/app/agent/quiz.py). The answer to a question is only
// included once that question is finished.
export type QuizQuestion = {
  state: "done" | "current" | "pending";
  q?: string; // not sent for questions that have not come up yet
  verdict?: "correct" | "partial" | "wrong" | "skipped";
  score?: number;
  answer?: string;
  feedback?: string;
  missing?: string[];
  better?: string;
};
export type Quiz = {
  id: number;
  title: string;
  status: "active" | "finished" | "stopped";
  total: number;
  answered: number;
  points: number;
  questions: QuizQuestion[];
};

// The quiz being played in a chat, or null
export async function fetchActiveQuiz(conversationId: number): Promise<Quiz | null> {
  const res = await authFetch(`/api/conversations/${conversationId}/quiz`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// Events coming from /chat/stream (run_agent in Backend/app/agent/loop.py)
export type ChatEvent =
  | { type: "status"; stage: "thinking"; step: number } // the agent is deciding what to do
  | { type: "status"; stage: "tool"; tool: string; query?: string; task_type?: string } // a tool is running
  | { type: "task"; task: Task } // a background task was started (show its card now)
  | { type: "quiz"; quiz: Quiz } // a quiz started, or moved on after an answer (update the quiz bar)
  | { type: "delta"; text: string } // next chunk of the answer
  | { type: "done"; citations: Citation[]; task_ids: number[]; quiz_ids?: number[]; conversation_id: number } // answer complete
  | { type: "error"; message: string };

// Reads the answer in chunks. Calls onEvent for every event.
// (EventSource only does GET but we need POST, hence fetch + ReadableStream.)
// allowGeneral: the model may add labelled general knowledge when the videos don't cover something.
export async function streamChat(
  args: { message: string; videoIds: number[]; conversationId: number | null; allowGeneral: boolean },
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await authFetch("/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: args.message,
      video_ids: args.videoIds.length > 0 ? args.videoIds : null,
      conversation_id: args.conversationId,
      allow_general: args.allowGeneral,
    }),
    signal,
  });
  // An error before the stream starts (e.g. 422 validation) is a normal HTTP error
  if (!res.ok) throw new Error(await errorMessage(res));
  if (!res.body) throw new Error("Your browser does not support streaming responses");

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
  const res = await authFetch(`/api/videos/status?${query}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

// "Delete" a video from MY library. It only disappears for me; other users keep it.
export async function deleteVideo(id: number): Promise<void> {
  const res = await authFetch(`/api/videos/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await errorMessage(res));
}

// ---- Playlists the user builds by hand ----
async function sendJson(path: string, method: string, body?: unknown): Promise<Response> {
  const res = await authFetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  return res;
}

export async function createPlaylist(title: string, videoIds: number[]): Promise<Playlist> {
  return (await sendJson("/api/playlists", "POST", { title, video_ids: videoIds })).json();
}

export async function renamePlaylist(id: number, title: string): Promise<Playlist> {
  return (await sendJson(`/api/playlists/${id}`, "PATCH", { title })).json();
}

export async function deletePlaylist(id: number): Promise<void> {
  await sendJson(`/api/playlists/${id}`, "DELETE");
}

export async function addToPlaylist(id: number, videoIds: number[]): Promise<Playlist> {
  return (await sendJson(`/api/playlists/${id}/videos`, "POST", { video_ids: videoIds })).json();
}

export async function removeFromPlaylist(id: number, videoId: number): Promise<void> {
  await sendJson(`/api/playlists/${id}/videos/${videoId}`, "DELETE");
}

// Largest file the backend accepts (MAX_UPLOAD_MB in the backend settings). Checked here too, so the
// user hears about it before a long upload.
export const MAX_UPLOAD_MB = 100;

// Uploads one of the user's own video files. XMLHttpRequest (not fetch) because fetch can't report
// upload progress. onProgress gets 0..100 for the part "browser -> server".
export function uploadVideo(file: File, onProgress: (percent: number) => void): Promise<IngestResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/videos/upload");
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onerror = () => reject(new Error("The upload failed. Check your connection and try again."));
    xhr.onload = () => {
      let body: { detail?: unknown } | null = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body as unknown as IngestResponse);
      if (xhr.status === 401 && token) onUnauthorized();
      const detail = body?.detail;
      reject(new Error(typeof detail === "string" ? detail : `Upload failed (${xhr.status})`));
    };
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}

// ---------- Admin panel ----------
// Every /api/admin route needs the admin role; the server answers 403 to anyone else.
export type UsageNumbers = {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  audio_sec: number;
  cost: number;
};
export type DayUsage = UsageNumbers & { day: string; failed_calls: number };
export type AdminOverview = {
  users: { total: number; new: number; admins: number };
  videos: Record<string, number>;
  tasks: Record<string, number>;
  usage: { today: UsageNumbers; period: UsageNumbers; rate_limited: number; errors: number };
  errors_24h: { events: number; server_errors: number };
  series: DayUsage[];
  config: Record<string, string | number | boolean>;
};
export type UsageGroup = UsageNumbers & { key: string };
export type AdminUsage = {
  days: number;
  series: DayUsage[];
  by_kind: UsageGroup[];
  by_model: UsageGroup[];
  by_status: UsageGroup[];
  top_users: (UsageNumbers & { user_id: number | null; email: string })[];
};
export type Page<T> = { total: number; items: T[] };
export type RequestLog = {
  id: number; created_at: string; method: string; path: string; status: number;
  duration_ms: number; user_id: number | null; email: string | null;
};
export type EventLog = {
  id: number; created_at: string; level: string; source: string; message: string;
  detail: string | null; user_id: number | null;
};
export type RunCall = {
  id: number; created_at: string; model: string; status: string; prompt_tokens: number;
  completion_tokens: number; latency_ms: number; error: string | null;
};
export type AgentRunRow = {
  id: number; created_at: string; user_id: number | null; email: string | null;
  conversation_id: number | null; question: string | null; question_chars: number;
  tools: { name: string; ms: number; args?: string }[]; steps: number; outcome: string;
  error: string | null; duration_ms: number | null; llm_calls: number; total_tokens: number;
  calls?: RunCall[];
};
export type AdminUser = {
  id: number; email: string; role: string; created_at: string; videos: number; chats: number;
  tasks: number; tokens_30d: number; last_active: string | null;
};
export type AdminTask = {
  id: number; user_id: number; email: string; type: string; title: string; status: string;
  progress: string | null; error: string | null; created_at: string; finished_at: string | null;
  seconds: number | null;
};
export type AdminVideo = {
  id: number; title: string | null; source: string; youtube_video_id: string | null; status: string;
  error_message: string | null; duration_sec: number | null; chunks: number | null; owners: number;
  created_at: string;
};

export async function adminGet<T>(path: string, params: Record<string, string | number | undefined | null> = {}): Promise<T> {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") query.set(k, String(v));
  const qs = query.toString();
  const res = await authFetch(`/api/admin${path}${qs ? `?${qs}` : ""}`);
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function adminSend(method: "POST" | "PATCH", path: string, body?: unknown): Promise<void> {
  const res = await authFetch(`/api/admin${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(await errorMessage(res));
}
