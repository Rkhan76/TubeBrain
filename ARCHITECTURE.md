# TubeBrain: Architecture (components and their flows)

TubeBrain = an **App** made of 9 components. First the big picture, then the flow of each component.

| # | Component | Job (in one line) | Main files |
|---|---|---|---|
| 1 | Auth | Register, login, identify the user on every request | `api/auth.py`, `api/deps.py`, `core/security.py` |
| 2 | Add YouTube video | Add a video/playlist to the library from a link | `api/ingest.py`, `ingestion/youtube.py` |
| 3 | Upload own video | Upload your own video file | `api/upload.py`, `ingestion/media.py` |
| 4 | Processing pipeline | Make a video searchable (background) | `ingestion/pipeline.py` |
| 5 | Retrieval | Find the right chunks for a question | `retrieval/*` |
| 6 | Chat (RAG answer) | Answer and citations from chunks + history | `api/chat.py`, `agent/answer.py` |
| 7 | Conversation memory | Save chats in the DB, provide history | `db/conversations.py` |
| 8 | Library | Videos, playlists, delete, status | `api/videos.py`, `api/playlists.py` |
| 9 | Frontend | UI, polling, streaming | `frontend/src/*` |

Below there are also **Providers** (swappable LLM/embedding), the **Data model** and **Future**.

---

## 0. Big picture

```mermaid
flowchart LR
    U([User]) --> FE["9. Frontend<br/>React + Vite"]
    FE -->|"JWT token"| API["FastAPI Backend"]

    API --> AUTH["1. Auth"]
    API --> ING["2. Add YouTube video"]
    API --> UP["3. Upload own video"]
    API --> LIB["8. Library"]
    API --> CHAT["6. Chat RAG"]

    ING --> PIPE["4. Processing pipeline<br/>background"]
    UP --> PIPE
    PIPE --> DB[("PostgreSQL<br/>+ pgvector")]

    CHAT --> RET["5. Retrieval"]
    CHAT <--> MEM["7. Conversation memory"]
    RET --> DB
    MEM --> DB
    LIB --> DB
    AUTH --> DB

    PIPE -.-> YT["YouTube<br/>yt-dlp"]
    PIPE -.-> CLD["Cloudinary<br/>files"]
    PIPE -.-> WH["Whisper<br/>speech to text"]
    PIPE -.-> EMB["Embedding model<br/>bge-m3"]
    RET -.-> EMB
    CHAT -.-> LLM["LLM<br/>gpt-oss-120b on Groq"]
```

**Two separate paths:**
- **Write path:** a video comes in → 4 (pipeline) → chunks + vectors in the DB.
- **Read path:** a question comes in → 5 (retrieval) → 6 (LLM) → answer.

---

## 1. Auth

**Job:** identify the user. The user id **always comes from the token**, never from the request body.

```mermaid
flowchart TD
    A["Register / Login form"] --> B{"Which one?"}
    B -->|Register| C["Lowercase + validate email<br/>password 8 to 128 chars"]
    C --> D["Hash password with argon2"]
    D --> E{"Email already exists?"}
    E -->|"Yes, unique index"| F["409 account already exists"]
    E -->|No| G["Save user row"]
    B -->|Login| H["Look up user by email"]
    H --> I{"User found and password correct?"}
    I -->|No| J["401 same message in both cases<br/>so emails cannot be guessed"]
    I -->|Yes| G
    G --> K["Create JWT token, valid for 7 days"]
    K --> L["Frontend keeps the token in localStorage"]

    M["Any protected request"] --> N["Authorization: Bearer token"]
    N --> O["get_current_user: decode token, load user from DB"]
    O -->|"Invalid or expired"| P["401, frontend goes back to the login screen"]
    O -->|Valid| Q["Endpoint runs, user.id from the token"]
```

---

## 2. Add YouTube video

**Job:** add a video or playlist to the library from a link. The call returns immediately; processing happens in the background.

```mermaid
flowchart TD
    A["User pastes a link"] --> B["POST /ingest"]
    B --> C["Metadata only via yt-dlp<br/>title, channel, duration, videos in the playlist"]
    C --> D{"Result"}
    D -->|"Invalid link"| E["400 error"]
    D -->|"YouTube fetch failed"| F["502 error"]
    D -->|OK| G["save_ingest<br/>write to the DB only once the data has arrived"]
    G --> H["videos table: new or already existing"]
    G --> I["user_videos: link this video to the user"]
    G --> J["If it is a playlist: playlists + playlist_videos"]
    H --> K{"Video status?"}
    K -->|"queued or failed"| L["process_video in the background"]
    K -->|"ready, already processed by someone else"| M["Not processed again, only linked"]
    L --> N["Response: list of videos, with status"]
    M --> N
```

**Key idea (shared videos):** a video and its chunks are created **only once for everyone**. Each user's `user_videos` row decides what that user can see/search.

---

## 3. Upload own video

**Job:** the user's own video file. It is stored in Cloudinary, and if there are no YouTube captions, the transcript is created with Whisper.

```mermaid
flowchart TD
    A["User picks a file"] --> B["Frontend: size over 100 MB? block it"]
    B --> C["POST /videos/upload"]
    C --> D{"Is Cloudinary set up?"}
    D -->|No| E["503"]
    D -->|Yes| F{"Valid extension?<br/>mp4 mov webm mkv avi m4v"}
    F -->|No| G["400"]
    F -->|Yes| H["Write to a temp file in 1 MB pieces<br/>computing a sha256 hash at the same time"]
    H --> I{"Over the size limit or empty?"}
    I -->|"Too large"| J["413"]
    I -->|"Empty"| K["400"]
    I -->|OK| L{"Does a video with this hash already exist?"}
    L -->|"Yes"| M["No second upload, reuse that video"]
    L -->|No| N["Upload to Cloudinary"]
    N --> O["Video row: source = upload<br/>status = queued"]
    M --> P["Link in user_videos"]
    O --> P
    P --> Q["process_video in the background"]
    H --> R["Temp file always deleted"]
```

---

## 4. Processing pipeline (background)

**Job:** make a video searchable. At each step `status` and progress counts are updated in the DB, and the frontend shows exactly those.

```mermaid
flowchart TD
    A["process_video(video_id)"] --> B{"claim_video:<br/>status queued or failed?<br/>in a single SQL UPDATE"}
    B -->|"No, someone else is working on it"| Z["Return silently"]
    B -->|Yes| C["status = transcribing"]
    C --> D{"Transcript already saved in the DB?"}
    D -->|Yes| G
    D -->|No| E{"Video source?"}
    E -->|youtube| F1["YouTube captions<br/>manual first, otherwise auto, en or hi"]
    E -->|upload| F2["Cut the audio into windows of a few minutes<br/>text via Whisper, shift the timestamps"]
    F1 --> F3["Remove noise tags<br/>like [Music]"]
    F2 --> F3
    F3 --> F4["Save transcript in the DB<br/>so it is not fetched again if the next step fails"]
    F4 --> G["Save segment_count"]
    G --> H["status = chunking<br/>chunks of ~170 words, 25 words overlap"]
    H --> I["status = embedding<br/>create vectors in batches of 8 chunks<br/>progress after every batch"]
    I --> J["Store chunks + vectors in the DB"]
    J --> K["status = ready"]

    C -.->|"Any step fails"| X["status = failed + error_message"]
    H -.-> X
    I -.-> X
```

**Status line:** `queued → transcribing → chunking → embedding → ready` (failure anywhere → `failed`).

**On server restart:** at startup, videos stuck in an in-between status are set back to `queued` and run again (in a separate thread).

---

## 5. Retrieval (hybrid search)

**Job:** the most relevant chunks for a question. Meaning-based search + word-based search, combined.

```mermaid
flowchart TD
    Q["Search query"] --> E["Embedding model:<br/>vector of the query"]
    Q --> K["Keyword search<br/>Postgres full text, simple config for Hindi"]
    E --> V["Vector search<br/>pgvector cosine, HNSW index"]
    SCOPE["Only this user's videos<br/>from user_videos, and the selected video_ids"] --> V
    SCOPE --> K
    V -->|"top 30 ids"| R["RRF fusion<br/>looks only at rank, not score"]
    K -->|"top 30 ids"| R
    R -->|"top 5"| S["Fetch Chunk + Video rows"]
    S --> T["Build SearchHit<br/>text, start_sec, url with timestamp"]
```

**Security:** the user filter lives **inside** `vector_search` / `keyword_search`, so no caller can forget it.

---

## 6. Chat (RAG answer)

**Job:** an answer from the question + history + chunks; citations are built by code (the LLM does not write timestamps).

```mermaid
flowchart TD
    A["User sends a question"] --> B["POST /chat/stream<br/>message, video_ids, conversation_id"]
    B --> C["Load conversation: last 10 messages<br/>7. Conversation memory"]
    C --> D["Search query = previous question + new question"]
    D --> E["5. Retrieval: top 5 chunks"]
    E --> F{"Chunks found?"}
    F -->|No| G["Fixed reply: nothing found<br/>no LLM call, saves tokens"]
    F -->|Yes| H["Build the prompt"]
    H --> H1["system prompt: rules"]
    H --> H2["old history, with [n] removed"]
    H --> H3["context: numbered chunks"]
    H --> H4["question + answer language"]
    H1 --> I["LLM stream"]
    H2 --> I
    H3 --> I
    H4 --> I
    I --> J["delta events: answer in pieces"]
    J --> K["Extract [n] from the answer"]
    K --> L["Map n to chunks to make citations<br/>video, timestamp, YouTube link"]
    L --> M["Save the turn in the DB<br/>question + answer + citations"]
    G --> M
    M --> N["done event: citations + conversation_id"]
```

**Stream events:** `status(searching)` → `status(generating)` → `delta...` → `done` (or `error`).

---

## 7. Conversation memory

**Job:** remember the chat on the server. Currently short-term (last N messages). Long-term retrieval comes later.

```mermaid
flowchart TD
    A["New question"] --> B{"Is there a conversation_id?"}
    B -->|No| C["New conversation, empty history"]
    B -->|Yes| D{"Does this conversation belong to this user?"}
    D -->|No| E["404 Conversation not found"]
    D -->|Yes| F["Last 10 messages, oldest to newest"]
    C --> G["History goes into the prompt"]
    F --> G
    G --> H["When the answer is complete:<br/>save user message + assistant message together"]
    H --> I["On failure or Stop nothing is saved, no half entries"]

    R["Page refresh"] --> S["GET /conversations/latest"]
    S --> T["Messages of the last chat come back into the UI"]
    U["New chat button"] --> V["conversation_id null, old one stays safe in the DB"]
    W["Chats dropdown"] --> X["GET /conversations: all chats, newest first"]
    X --> Y["Click: GET /conversations/id, that chat's messages into the UI"]
    X --> Z["Trash: DELETE /conversations/id, messages deleted by cascade"]
    X --> P1["Pagination: ?page= and ?page_size=, response has items + total, 8 chats per page"]
    X --> S1["Search box: ?q= in both title and message text, after a 250ms pause"]
    X --> R1["Pencil: PATCH /conversations/id, new title"]
```

### Future: make chat a retrieval source

```mermaid
flowchart TD
    Q["New question"] --> S["Short-term: last 10 messages<br/>straight into the prompt (built now)"]
    Q --> L{"Need anything<br/>from old chats?"}
    L -->|Yes| V[("message_embeddings<br/>separate table, separate from chunks")]
    V --> R["Relevant old messages"]
    L -->|No| P
    S --> P["Prompt"]
    R --> P
    P --> LLM["LLM"]
```

`user_id` is kept in `messages` for this reason. The video index (`chunks`) and the chat index will stay separate.

---

## 8. Library

**Job:** show/manage the user's videos and playlists, and provide the processing status.

```mermaid
flowchart TD
    A["Library load"] --> B["GET /videos<br/>only this user's user_videos, the full list (metadata only)"]
    B --> B1["Pagination on screen: 8 videos per page in each group (playlist)<br/>grouping, select all and filter work on the full list"]
    A --> C["GET /playlists"]
    D["Video being processed"] --> E["GET /videos/status<br/>polling every 1.5 sec<br/>until ready or failed"]

    F["Delete video"] --> G["DELETE /videos/id"]
    G --> H["Remove the user_videos row<br/>and also from this user's playlists"]
    H --> I{"Source is upload<br/>and nobody else has it left?"}
    I -->|Yes| J["Delete Cloudinary file, transcript, chunks, everything"]
    I -->|"No, YouTube or someone else has it"| K["Video stays shared, only the link is removed"]

    L["Create / rename / delete playlist"] --> M["/playlists endpoints"]
    N["Add or remove video from playlist"] --> M
    O["View transcript"] --> P["GET /videos/id/transcript"]
```

---

## 9. Frontend

**Job:** the UI. After login, a single screen: Library on the left, Chat on the right.

```mermaid
flowchart TD
    A["App"] --> B{"Logged in?"}
    B -->|No| C["Login screen"]
    B -->|Yes| D["Dashboard"]
    D --> E{"Are there videos in the Library?"}
    E -->|No| F["Welcome screen + Add link box"]
    E -->|Yes| G["Work screen"]
    G --> H["Left: Library<br/>videos, playlists, selection"]
    G --> I["Right: Chat"]
    H -->|"selected video ids"| I
    I -->|"chat started"| J["Change layout:<br/>chat 3/4, library 1/4"]
    I -->|"video ids of citations"| H
    K["Add link or upload"] --> L["Status polling 1.5s"]
    L --> M["All ready: show toast"]
    N["Citation click"] --> O["Player: YouTube or uploaded file, from that second"]
    P["Page load"] --> Q["Restore latest conversation"]
```

**Server state:** TanStack Query (`videos`, `playlists`, statuses). **Streaming:** `fetch` + `ReadableStream` (EventSource only does GET, and we need POST).

---

## Providers (swappable)

The LLM and embedding are changed through `.env`, not code.

```mermaid
flowchart LR
    CODE["App code<br/>get_llm, get_embedder"] --> L["LLM provider<br/>openai_compatible"]
    CODE --> E["Embedding provider"]
    L --> L1["Groq gpt-oss-120b (current)"]
    L --> L2["OpenAI, Ollama, OpenRouter..."]
    E --> E1["local bge-m3, 1024 dim (current)"]
    E --> E2["Remote OpenAI-style API"]
```

If the embedding model is changed, the vector size will change and `chunks` must be re-embedded (old and new vectors cannot be mixed).

---

## Data model

```mermaid
erDiagram
    USERS ||--o{ USER_VIDEOS : "has"
    VIDEOS ||--o{ USER_VIDEOS : "shared by"
    USERS ||--o{ PLAYLISTS : "owns"
    PLAYLISTS ||--o{ PLAYLIST_VIDEOS : "contains"
    VIDEOS ||--o{ PLAYLIST_VIDEOS : "in"
    VIDEOS ||--|| VIDEO_TRANSCRIPTS : "has"
    VIDEOS ||--o{ CHUNKS : "split into"
    USERS ||--o{ CONVERSATIONS : "owns"
    CONVERSATIONS ||--o{ MESSAGES : "contains"
    USERS ||--o{ MESSAGES : "wrote"

    USERS { int id PK
            string email
            string password_hash }
    VIDEOS { int id PK
             string youtube_video_id
             string source
             string status }
    CHUNKS { int id PK
             text text
             float start_sec
             vector embedding
             tsvector tsv }
    MESSAGES { int id PK
               string role
               text content
               jsonb citations }
```

- **Shared:** `videos`, `video_transcripts`, `chunks` (processed once, used by everyone).
- **Private per user:** `user_videos`, `playlists`, `conversations`, `messages`.

---

## Not built yet (future)

- Make chat a retrieval source (the future diagram in section 7).
- Summaries for long chats.
- Reranker (after fusion), and an agent loop (instead of a single LLM call).
- Redis worker (currently background tasks run inside FastAPI).
- Alembic migrations (currently `create_all` and `ALTER ... IF NOT EXISTS`).
