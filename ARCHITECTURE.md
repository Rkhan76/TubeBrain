# TubeBrain: Architecture (components and their flows)

TubeBrain = **App** made of 9 components. Pehle bada picture, phir har component ka apna flow.

| # | Component | Kaam (ek line me) | Main files |
|---|---|---|---|
| 1 | Auth | Register, login, har request me user pehchanna | `api/auth.py`, `api/deps.py`, `core/security.py` |
| 2 | Add YouTube video | Link se video/playlist library me daalna | `api/ingest.py`, `ingestion/youtube.py` |
| 3 | Upload own video | Apni video file daalna | `api/upload.py`, `ingestion/media.py` |
| 4 | Processing pipeline | Video ko searchable banana (background) | `ingestion/pipeline.py` |
| 5 | Retrieval | Sawal ke liye sahi chunks dhoondna | `retrieval/*` |
| 6 | Chat (RAG answer) | Chunks + history se answer aur citations | `api/chat.py`, `agent/answer.py` |
| 7 | Conversation memory | Chat ko DB me save karna, history dena | `db/conversations.py` |
| 8 | Library | Videos, playlists, delete, status | `api/videos.py`, `api/playlists.py` |
| 9 | Frontend | UI, polling, streaming | `frontend/src/*` |

Neeche **Providers** (swappable LLM/embedding), **Data model** aur **Future** bhi hai.

---

## 0. Bada picture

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

**Do alag raste hain:**
- **Likhne ka raasta (write path):** video aaya → 4 (pipeline) → chunks + vectors DB me.
- **Padhne ka raasta (read path):** sawal aaya → 5 (retrieval) → 6 (LLM) → answer.

---

## 1. Auth

**Kaam:** user ko pehchanna. User id **hamesha token se** aati hai, request body se kabhi nahi.

```mermaid
flowchart TD
    A["Register / Login form"] --> B{"Kaunsa?"}
    B -->|Register| C["Email lowercase + validate<br/>password 8 se 128 chars"]
    C --> D["argon2 se password hash"]
    D --> E{"Email pehle se hai?"}
    E -->|"Haan, unique index"| F["409 account already exists"]
    E -->|Nahi| G["User row save"]
    B -->|Login| H["Email se user dhoondo"]
    H --> I{"User mila aur password sahi?"}
    I -->|Nahi| J["401 same message dono case me<br/>taaki email guess na ho"]
    I -->|Haan| G
    G --> K["JWT token banao, 7 din valid"]
    K --> L["Frontend localStorage me token rakhta hai"]

    M["Koi bhi protected request"] --> N["Authorization: Bearer token"]
    N --> O["get_current_user: token decode, user DB se"]
    O -->|"Galat ya expire"| P["401, frontend login screen pe wapas"]
    O -->|Sahi| Q["Endpoint chalta hai, user.id token se"]
```

---

## 2. Add YouTube video

**Kaam:** link se video ya playlist library me jodna. Kaam turant return hota hai, processing background me hoti hai.

```mermaid
flowchart TD
    A["User link paste karta hai"] --> B["POST /ingest"]
    B --> C["yt-dlp se sirf metadata<br/>title, channel, duration, playlist ke videos"]
    C --> D{"Result"}
    D -->|"Galat link"| E["400 error"]
    D -->|"YouTube fetch fail"| F["502 error"]
    D -->|OK| G["save_ingest<br/>DB me tabhi likhte hain jab data aa gaya"]
    G --> H["videos table: naya ya pehle se maujood"]
    G --> I["user_videos: is user ko video link karo"]
    G --> J["Playlist ho to playlists + playlist_videos"]
    H --> K{"Video ka status?"}
    K -->|"queued ya failed"| L["Background me process_video"]
    K -->|"ready, kisi aur ne pehle process kiya"| M["Dobara process nahi, sirf link hua"]
    L --> N["Response: videos ki list, status ke saath"]
    M --> N
```

**Zaroori idea (shared videos):** video aur uske chunks **sabke liye ek hi baar** bante hain. Har user ka `user_videos` row decide karta hai ki wo kya dekh/search kar sakta hai.

---

## 3. Upload own video

**Kaam:** user ki apni video file. Cloudinary me store hoti hai, YouTube ke captions nahi hote to Whisper se transcript banta hai.

```mermaid
flowchart TD
    A["User file chunta hai"] --> B["Frontend: size 100 MB se zyada? rok do"]
    B --> C["POST /videos/upload"]
    C --> D{"Cloudinary set up hai?"}
    D -->|Nahi| E["503"]
    D -->|Haan| F{"Extension sahi?<br/>mp4 mov webm mkv avi m4v"}
    F -->|Nahi| G["400"]
    F -->|Haan| H["Temp file me 1 MB ke tukdon me likho<br/>saath me sha256 hash"]
    H --> I{"Size limit ya empty?"}
    I -->|"Bahut bada"| J["413"]
    I -->|"Empty"| K["400"]
    I -->|OK| L{"Isi hash ki video pehle se hai?"}
    L -->|"Haan"| M["Dobara upload nahi, wahi video reuse"]
    L -->|Nahi| N["Cloudinary par upload"]
    N --> O["Video row: source = upload<br/>status = queued"]
    M --> P["user_videos me link"]
    O --> P
    P --> Q["Background me process_video"]
    H --> R["Temp file hamesha delete"]
```

---

## 4. Processing pipeline (background)

**Kaam:** ek video ko searchable banana. Har step par `status` aur progress counts DB me update hote hain, frontend wahi dikhata hai.

```mermaid
flowchart TD
    A["process_video(video_id)"] --> B{"claim_video:<br/>status queued ya failed?<br/>ek SQL UPDATE me"}
    B -->|"Nahi, koi aur kar raha hai"| Z["Chup chap return"]
    B -->|Haan| C["status = transcribing"]
    C --> D{"Transcript DB me pehle se saved?"}
    D -->|Haan| G
    D -->|Nahi| E{"Video ka source?"}
    E -->|youtube| F1["YouTube captions<br/>manual pehle, warna auto, en ya hi"]
    E -->|upload| F2["Audio ko kuch minute ke windows me kaato<br/>Whisper se text, time shift karo"]
    F1 --> F3["Noise tags hatao<br/>[Music] jaise"]
    F2 --> F3
    F3 --> F4["Transcript DB me save<br/>agla step fail ho to dobara fetch nahi"]
    F4 --> G["segment_count save"]
    G --> H["status = chunking<br/>~170 words ke chunks, 25 words overlap"]
    H --> I["status = embedding<br/>8 chunks ke batch me vector banao<br/>har batch ke baad progress"]
    I --> J["Chunks + vectors DB me store"]
    J --> K["status = ready"]

    C -.->|"Koi bhi step fail"| X["status = failed + error_message"]
    H -.-> X
    I -.-> X
```

**Status ki line:** `queued → transcribing → chunking → embedding → ready` (kahin bhi fail → `failed`).

**Server restart par:** startup par jo videos beech ke status me atke hain unhe `queued` kar ke dobara chalate hain (alag thread me).

---

## 5. Retrieval (hybrid search)

**Kaam:** sawal ke liye sabse relevant chunks. Meaning wali search + words wali search, dono ko mila kar.

```mermaid
flowchart TD
    Q["Search query"] --> E["Embedding model:<br/>query ka vector"]
    Q --> K["Keyword search<br/>Postgres full text, simple config Hindi ke liye"]
    E --> V["Vector search<br/>pgvector cosine, HNSW index"]
    SCOPE["Sirf is user ke videos<br/>user_videos se, aur selected video_ids"] --> V
    SCOPE --> K
    V -->|"top 30 ids"| R["RRF fusion<br/>sirf rank dekhta hai, score nahi"]
    K -->|"top 30 ids"| R
    R -->|"top 5"| S["Chunk + Video rows laao"]
    S --> T["SearchHit banao<br/>text, start_sec, url with timestamp"]
```

**Security:** user ka filter `vector_search` / `keyword_search` ke **andar** hai, isliye koi caller bhool nahi sakta.

---

## 6. Chat (RAG answer)

**Kaam:** sawal + history + chunks se answer, citations code se banti hain (LLM timestamps nahi likhta).

```mermaid
flowchart TD
    A["User sawal bhejta hai"] --> B["POST /chat/stream<br/>message, video_ids, conversation_id"]
    B --> C["Conversation load: last 10 messages<br/>7. Conversation memory"]
    C --> D["Search query = pichhla sawal + naya sawal"]
    D --> E["5. Retrieval: top 5 chunks"]
    E --> F{"Chunks mile?"}
    F -->|Nahi| G["Fixed jawab: kuch nahi mila<br/>LLM call nahi, tokens bachte hain"]
    F -->|Haan| H["Prompt banao"]
    H --> H1["system prompt: rules"]
    H --> H2["purani history, [n] hata ke"]
    H --> H3["context: numbered chunks"]
    H --> H4["sawal + answer language"]
    H1 --> I["LLM stream"]
    H2 --> I
    H3 --> I
    H4 --> I
    I --> J["delta events: answer tukdon me"]
    J --> K["Answer me se [n] nikalo"]
    K --> L["n ko chunks se map karke citations<br/>video, timestamp, YouTube link"]
    L --> M["Turn DB me save<br/>question + answer + citations"]
    G --> M
    M --> N["done event: citations + conversation_id"]
```

**Stream ke events:** `status(searching)` → `status(generating)` → `delta...` → `done` (ya `error`).

---

## 7. Conversation memory

**Kaam:** chat ko server par yaad rakhna. Abhi short-term (last N messages). Long-term retrieval baad me.

```mermaid
flowchart TD
    A["Naya sawal"] --> B{"conversation_id hai?"}
    B -->|Nahi| C["Nayi conversation, history khali"]
    B -->|Haan| D{"Ye conversation is user ki hai?"}
    D -->|Nahi| E["404 Conversation not found"]
    D -->|Haan| F["Last 10 messages, purane se naye"]
    C --> G["Prompt me history"]
    F --> G
    G --> H["Answer complete hone par:<br/>user message + assistant message ek saath save"]
    H --> I["Fail ya Stop par kuch save nahi, adhi entry nahi"]

    R["Page refresh"] --> S["GET /conversations/latest"]
    S --> T["Aakhri chat ke messages wapas UI me"]
    U["New chat button"] --> V["conversation_id null, purani DB me safe"]
    W["Chats dropdown"] --> X["GET /conversations: sab chats, naye pehle"]
    X --> Y["Click: GET /conversations/id, us chat ke messages UI me"]
    X --> Z["Trash: DELETE /conversations/id, messages cascade se delete"]
    X --> P1["Pagination: ?page= aur ?page_size=, response me items + total, 8 chats per page"]
    X --> S1["Search box: ?q= title aur message text dono me, 250ms ruk ke"]
    X --> R1["Pencil: PATCH /conversations/id, naya title"]
```

### Future: chat ko retrieval source banana

```mermaid
flowchart TD
    Q["Naya sawal"] --> S["Short-term: last 10 messages<br/>seedha prompt me (abhi bana hai)"]
    Q --> L{"Purani chats se<br/>kuch chahiye?"}
    L -->|Haan| V[("message_embeddings<br/>alag table, chunks se alag")]
    V --> R["Relevant purane messages"]
    L -->|Nahi| P
    S --> P["Prompt"]
    R --> P
    P --> LLM["LLM"]
```

`messages` me `user_id` isi liye rakha hai. Video index (`chunks`) aur chat index alag rahenge.

---

## 8. Library

**Kaam:** user ke videos aur playlists dikhana/manage karna, aur processing status dena.

```mermaid
flowchart TD
    A["Library load"] --> B["GET /videos<br/>sirf is user ke user_videos, poori list (sirf metadata)"]
    B --> B1["Screen par pagination: har group (playlist) me 8 videos per page<br/>grouping, select all aur filter poori list par chalte hain"]
    A --> C["GET /playlists"]
    D["Processing ho rahi video"] --> E["GET /videos/status<br/>har 1.5 sec polling<br/>jab tak ready ya failed"]

    F["Video delete"] --> G["DELETE /videos/id"]
    G --> H["user_videos row hatao<br/>aur is user ki playlists se bhi"]
    H --> I{"Source upload hai<br/>aur kisi ke paas nahi bacha?"}
    I -->|Haan| J["Cloudinary file, transcript, chunks sab delete"]
    I -->|"Nahi, YouTube ya koi aur rakhta hai"| K["Video shared rehta hai, sirf link hata"]

    L["Playlist banao / rename / delete"] --> M["/playlists endpoints"]
    N["Video add ya remove playlist se"] --> M
    O["Transcript dekho"] --> P["GET /videos/id/transcript"]
```

---

## 9. Frontend

**Kaam:** UI. Login ke baad ek screen: left me Library, right me Chat.

```mermaid
flowchart TD
    A["App"] --> B{"Logged in?"}
    B -->|Nahi| C["Login screen"]
    B -->|Haan| D["Dashboard"]
    D --> E{"Library me videos hain?"}
    E -->|Nahi| F["Welcome screen + Add link box"]
    E -->|Haan| G["Work screen"]
    G --> H["Left: Library<br/>videos, playlists, selection"]
    G --> I["Right: Chat"]
    H -->|"selected video ids"| I
    I -->|"chat shuru hui"| J["Layout badlo:<br/>chat 3/4, library 1/4"]
    I -->|"citations ke video ids"| H
    K["Add link ya upload"] --> L["Status polling 1.5s"]
    L --> M["Sab ready: toast dikhao"]
    N["Citation click"] --> O["Player: YouTube ya uploaded file, us second se"]
    P["Page load"] --> Q["Latest conversation restore"]
```

**Server state:** TanStack Query (`videos`, `playlists`, statuses). **Streaming:** `fetch` + `ReadableStream` (EventSource sirf GET karta hai, humein POST chahiye).

---

## Providers (swappable)

LLM aur embedding `.env` se badalte hain, code nahi.

```mermaid
flowchart LR
    CODE["App code<br/>get_llm, get_embedder"] --> L["LLM provider<br/>openai_compatible"]
    CODE --> E["Embedding provider"]
    L --> L1["Groq gpt-oss-120b (abhi)"]
    L --> L2["OpenAI, Ollama, OpenRouter..."]
    E --> E1["local bge-m3, 1024 dim (abhi)"]
    E --> E2["Remote OpenAI-style API"]
```

Embedding model badla to vector size badlegi, `chunks` dobara embed karne padenge (purane aur naye vectors mix nahi ho sakte).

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

- **Shared:** `videos`, `video_transcripts`, `chunks` (ek baar process, sab use karte hain).
- **Private per user:** `user_videos`, `playlists`, `conversations`, `messages`.

---

## Abhi nahi bana (future)

- Chat ko retrieval source banana (section 7 ka future diagram).
- Lambi chats ke liye summary.
- Reranker (fusion ke baad), aur agent loop (ek LLM call ki jagah).
- Redis worker (abhi background tasks FastAPI ke andar chalte hain).
- Alembic migrations (abhi `create_all` aur `ALTER ... IF NOT EXISTS`).
