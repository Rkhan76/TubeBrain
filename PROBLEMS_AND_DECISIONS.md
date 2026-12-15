# TubeBrain: Problems Faced and Decisions Made

This file records only real problems hit while building TubeBrain, how each was resolved, and why that
option was chosen over the alternatives. It is a living log: new entries get added as the project grows.

---

## 1. Data and architecture

### 1.1 Two users add the same video
**Problem.** Once accounts existed, two users could add the same YouTube video. Storing and embedding it
twice wastes storage and embedding time, but one shared copy must not leak between libraries.

**Solution.** `videos` is a global table (one row per video). A separate `user_videos` link table says which
user has which video. Search is always filtered through that link table, and the user id is taken from the
JWT, never from the request body.

**Why.** Deduplication saves the expensive work (transcript, chunking, embeddings) while the link table keeps
libraries private. Taking the user id from the token removes a whole class of "pass someone else's id" bugs.

### 1.2 What "delete video" should mean
**Problem.** If a user deletes a shared video, deleting the row would break every other user who has it.

**Solution.** Delete only removes that user's link row. Uploaded videos are the exception: when the last
link disappears, the database rows and the Cloudinary file are purged (`purge_upload_if_orphan`).

**Why.** Shared YouTube data costs nothing to keep and is reusable. A private uploaded file has no other
owner, so keeping it would only cost money and hold personal data longer than needed.

### 1.3 No migration tool
**Problem.** New columns (`source`, `media_url`, `content_hash`, ...) had to reach an existing database.

**Solution.** `main.py` runs idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements at startup.

**Why.** For a single-developer project this is the smallest thing that works and is safe to run repeatedly.
Alembic is the right answer once there are several environments or a team; adopting it now would add
ceremony without benefit. This is a known trade-off, not an oversight.

---

## 2. Retrieval and answers

### 2.1 Choosing how to search
**Decision.** Hybrid search: pgvector (HNSW, cosine) plus Postgres full-text search, merged with Reciprocal
Rank Fusion (RRF).

**Why.** Vector search finds meaning but misses exact terms (names, acronyms, "CDN"). Keyword search is the
opposite. RRF merges by rank, so there is no need to normalise two incompatible score scales. Both live in
Postgres, so there is no second database to run.

### 2.2 Embeddings and LLM
**Decision.** Local `BAAI/bge-m3` embeddings (1024 dimensions), and a hosted Groq model for answers.

**Why.** Embeddings run on every chunk, so running them locally means no per-call cost and no transcript data
leaving the machine for that step. bge-m3 is multilingual, which matters because the user writes in Hinglish
and videos are in several languages. The answer model is called once per question, so a hosted model is
cheap and fast enough.

### 2.3 Citation timestamp opens a few seconds off
**Problem.** Clicking a citation opened the video several seconds away from the topic that was asked about.

**Cause.** A chunk is about 170 words (roughly 50 to 70 seconds). The link uses the chunk's first segment,
but the matching sentence can be in the middle of the chunk.

**Status.** Understood, not fixed yet. Planned fix: point at the best-matching segment inside the chunk,
a couple of seconds earlier. Chunk size is a trade-off: bigger chunks give more context to the model but less
precise links.

### 2.4 Chat history and follow-up questions
**Problem.** Every question was independent, so "give an example of that" had no meaning for the model or for
the search.

**Solution.** Chats are stored in `conversations` and `messages` tables. Each request sends a `conversation_id`;
the server loads the last 10 messages (`CHAT_HISTORY_MESSAGES`) and puts them between the system prompt and the
new question. For retrieval, the search query is the previous user question plus the new one. A turn (question +
answer) is saved only when the answer completes, so a failed or stopped answer leaves no half turn. On page
load the frontend restores the latest conversation.

**Why.** The server owns the history, so it survives a refresh and the client cannot tamper with it. Old answers
have their `[n]` markers stripped, because those numbers pointed at the excerpts of that turn and would clash
with the current ones; a prompt rule says history is not evidence. Joining the previous question is a cheap
stand-in for an LLM "rewrite the question" call (saves free-tier tokens), at the cost of occasionally adding
noise when the topic changes.

**Prepared for later.** `messages` keeps `user_id` so chat can become a retrieval source. That should be a
separate `message_embeddings` table and a separate search, never mixed into `chunks`.

---

## 3. Uploading personal videos

### 3.1 Where to store the files
**Decision.** Cloudinary, not the local disk and not a self-built object store.

**Why.** A user must be able to play their video back in the browser from anywhere. Cloudinary gives hosting,
a CDN, a thumbnail and (important for the next problem) audio extraction through URL parameters, with no
server to run. Local disk would not survive a deploy and would need its own streaming code.

### 3.2 Getting a transcript without installing ffmpeg
**Problem.** Whisper needs audio, and extracting audio normally needs ffmpeg installed on the server.

**Solution.** Cloudinary produces the audio itself: the request URL asks for `format=mp3`, 48 kbps, 16 kHz, and
a `start_offset`/`end_offset` window. The backend only downloads small mp3 pieces.

**Why.** Fewer system dependencies, simpler deployment, and the same code works on any machine.

### 3.3 Whisper's file-size limit
**Problem.** A whole video's audio is too large for one transcription request.

**Solution.** Audio is cut into 10-minute windows (`transcribe_window_sec = 600`). Each window is transcribed
separately and its segment times are shifted by the window start, so timestamps stay correct for the whole
video.

**Why.** Ten minutes at 48 kbps stays well below the request limit, and a failure only costs one window, not
the whole video.

### 3.4 Derived audio is not ready immediately
**Problem.** Right after upload, requesting the audio sometimes returned 404, 423, 502 or 503 because Cloudinary
was still generating it.

**Solution.** Retry those statuses up to 8 times, 4 seconds apart. Whisper 429 (rate limit) honours the
`retry-after` header, capped at 60 seconds. 5xx errors use backoff.

**Why.** These errors are temporary, so waiting works better than failing the user's upload. The caps stop a
broken service from hanging the pipeline forever.

### 3.5 Silence and music produce fake text
**Problem.** Whisper can invent text for silent or music-only parts.

**Solution.** Segments with `no_speech_prob > 0.9` are dropped.

**Why.** Made-up sentences would be indexed and could be cited as if the speaker said them.

### 3.6 The same file uploaded twice
**Solution.** A sha256 hash is computed while the file streams to a temp file. If the hash already exists, the
existing video is reused and the new user is just linked to it.

**Why.** Skips a second upload, a second transcription and a second embedding run. It is how a second upload
of the same test file finished in 0 seconds.

### 3.7 Abuse and bad input
**Solution.** Allowed extensions only, a size limit (100 MB, checked again in the browser before sending),
empty-file rejection, and a clear error if Cloudinary is not configured.

**Why.** Validate cheaply before spending bandwidth, Cloudinary storage and Whisper quota.

### 3.8 Transcription engine choice
**Decision.** Groq `whisper-large-v3-turbo`.

**Why.** The project already uses Groq for the LLM, so there is one provider and one key, and the free tier is
enough for a demo. The endpoint, model and key are configurable, so another provider can replace it without
code changes.

### 3.9 A new `.env` key crashed the backend
**Problem.** `pydantic-settings` rejects `.env` keys that the settings class does not declare.

**Solution.** Add the `CLOUDINARY_*` fields to `config.py` before putting the keys into `.env`.

**Why.** The strict behaviour is useful, because typos in config fail loudly instead of being ignored.

### 3.10 Keeping secrets safe
**Rules followed.** Secrets live only in `Backend/.env`, which is git-ignored. The diff was searched for
secrets before each push. The API secret is never sent to the frontend, and was never pasted into chat.

---

## 4. Playback

### 4.1 Opening videos without leaving the app
**Problem.** Every watch link opened a new tab, which broke the flow of chatting.

**Iterations.** First a modal. A modal blocks the chat, which defeats the purpose. It became a floating,
draggable panel placed on the left over the library, with no backdrop, so chat stays usable.

**Why.** The user wants to read an answer and watch the cited moment at the same time. Ctrl/Cmd/Shift-click
still opens a new tab, so normal browser habits keep working.

### 4.2 YouTube vs uploaded video player
**Decision.** YouTube videos use the official iframe embed. Uploaded videos use a plain HTML5 `<video>` tag
with `#t=seconds`.

**Why.** Downloading and re-hosting YouTube videos is not allowed, and the embed is the supported way. For
uploads, a native `<video>` tag needs no library.

### 4.3 Does the uploaded video stream or download fully?
**Answer.** It is progressive HTTP streaming (Range requests): playback starts after the first bytes and
seeking fetches only the needed part. It is not adaptive HLS.

**Decision.** Keep it as is. HLS with hls.js adds a library and encoding cost, and only pays off for long,
high-resolution videos or slow connections. The upload limit is 100 MB, so progressive playback is enough.

---

## 5. Frontend

### 5.1 Playlists: grouping, custom playlists, removing a video
**Problem.** After selection moved to the whole library, playlist chips were no longer useful, and users could
not make their own groups or take a video out of one.

**Solution.** Videos are grouped by playlist in collapsible cards, with an "Other videos" group. Users can
create a playlist from a selection, rename and delete it, and move videos out. Deleting a playlist never
deletes videos. A playlist left empty is removed.

**Why.** Groups match how people think about a series of videos. Keeping videos safe when a playlist is
deleted avoids data loss from a harmless-looking click. The backend returns `video_ids` per playlist and the
frontend joins them with `/videos`, which keeps the API small.

**Discoverability issue.** The first "remove from playlist" control was small grey text and users did not find
it. It became an outlined button, plus a bulk action in the selection bar.

### 5.2 Dark mode without rewriting every component
**Problem.** Hundreds of existing Tailwind classes assume a light theme.

**Solution.** Tailwind v4 colours are CSS variables, so a `.dark` class on `<html>` remaps the slate palette,
plus a small set of overrides for white surfaces and tinted backgrounds. A tiny inline script in `index.html`
applies the saved theme before the first paint.

**Why.** Remapping variables avoids touching every component and avoids a second set of classes. The inline
script prevents a white flash on load for dark-mode users.

### 5.3 Library too crowded in the chat layout
**Problem.** During a chat the library shrinks to a sidebar and its toolbar buttons did not fit.

**Solution.** Icon-only toolbar buttons in the narrow mode, Collapse all / Expand all, and thumbnails kept at a
smaller size instead of being hidden.

**Why.** Thumbnails help recognise a video faster than a truncated title, so removing them in the sidebar was
the wrong trade.

### 5.4 Logout button
**Change.** Logout moved into a dropdown on the user's email pill, closing on outside click or Escape.

**Why.** It frees header space and is a common pattern users already expect. It also avoids an accidental
one-click logout.

---

## 6. Infrastructure and testing

### 6.1 Running Postgres on Windows
**Decision.** Docker Engine inside WSL2, with a pgvector image (`pgvector/pgvector:pg16`) on port 5440.

**Why.** pgvector is easiest to get through that image, and the same container works anywhere Docker runs.
WSL must stay running for the database to stay up, which is a known limitation of this setup.

### 6.2 Test video that could not be downloaded
**Problem.** `yt-dlp` could not download a sample YouTube video because no JavaScript runtime was installed.

**Solution.** The upload feature was tested end to end with a local video the user explicitly allowed, plus
checks for login required, bad extension, empty file, isolation between two users, dedup, and purge on delete.

**Why.** Uploads do not need YouTube at all, so a local file is a better and legal test input.

### 6.3 Verifying features
**Practice.** Each backend feature was tested with a throwaway script using two test users (19 playlist checks,
and the full upload flow), then the test data was cleaned up. The frontend was checked with `tsc` and a
production build.

**Gap.** There are no automated tests in the repo yet and the UI was not checked in a browser by the
assistant. Adding an evaluation set for retrieval quality is the next planned step.

---

## 7. Still open

- Citation timestamp precision (section 2.3).
- Chat as a retrieval source, a conversation list/sidebar, and summaries for very long chats (section 2.4).
- Retrieval is global top-5, so one video can crowd out others when several are selected.
- Uploaded video URLs are public but unguessable. Signed (authenticated) URLs would be stricter.
- No automated tests or retrieval evaluation yet.
