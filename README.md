# TubeBrain

Ask questions about your videos and get answers with clickable timestamps.

Add YouTube links or upload your own videos. TubeBrain transcribes them, indexes the transcripts, and lets you chat with your library. Every answer is built only from your videos and cites the exact moment it came from.

## Features

- **YouTube and uploads:** add a YouTube video or playlist by link, or upload your own video file.
- **Transcription:** captions are used when available, otherwise Whisper speech-to-text.
- **Hybrid search:** vector search (pgvector) and keyword search (Postgres full-text) combined with Reciprocal Rank Fusion.
- **Cited answers:** every answer links to the source video and timestamp, and plays it in an in-app player.
- **Saved chats:** conversations are stored, with the last 10 messages used as context for follow-up questions. You can open, rename, search and delete old chats.
- **Library:** playlists, custom playlists, filtering, per-group pagination and a dark mode.
- **Accounts:** email and password sign-up with JWT authentication. Every user only sees their own data.

## Architecture

TubeBrain has two separate paths:

- **Write path:** a video comes in, the background pipeline processes it, and chunks plus vectors are stored in the database.
- **Read path:** a question comes in, retrieval finds the best chunks, the LLM writes an answer from them, and citations are attached.

```mermaid
flowchart LR
    U([User]) --> FE["Frontend<br/>React + Vite"]
    FE -->|"JWT token"| API["FastAPI Backend"]

    API --> AUTH["Auth"]
    API --> ING["Add YouTube video"]
    API --> UP["Upload own video"]
    API --> LIB["Library"]
    API --> CHAT["Chat RAG"]

    ING --> PIPE["Processing pipeline<br/>background"]
    UP --> PIPE
    PIPE --> DB[("PostgreSQL<br/>+ pgvector")]

    CHAT --> RET["Retrieval"]
    CHAT <--> MEM["Conversation memory"]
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

| Component | Responsibility |
| --- | --- |
| Auth | Register and log in; the user id always comes from the token |
| Add YouTube video | Validate the link, store metadata, queue processing |
| Upload own video | Accept a file, store it, queue processing |
| Processing pipeline | Transcribe, chunk, embed and index in the background |
| Retrieval | Hybrid search (vector + keyword) fused with RRF |
| Chat RAG | Build the prompt, stream the answer, attach citations |
| Conversation memory | Persist chats and supply recent history |
| Library | List, group, filter and remove videos |
| Frontend | React single-page app |

See [ARCHITECTURE.md](ARCHITECTURE.md) for a flow diagram of each component, [DESIGN.md](DESIGN.md) for the design, and [PROBLEMS_AND_DECISIONS.md](PROBLEMS_AND_DECISIONS.md) for the problems met and the decisions taken.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React, Vite, TypeScript, Tailwind CSS, TanStack Query |
| Backend | FastAPI, SQLAlchemy |
| Database | PostgreSQL with pgvector |
| Embeddings | `BAAI/bge-m3` (local, 1024 dimensions) |
| LLM | `openai/gpt-oss-120b` on Groq (OpenAI-compatible API) |
| Speech to text | Whisper (`whisper-large-v3-turbo`) |
| Media | yt-dlp, Cloudinary |
| Auth | JWT, argon2 |

## Getting started

### Prerequisites

- Python 3.11+
- Node.js 18+
- PostgreSQL with the `pgvector` extension

### Backend

```bash
cd Backend
python -m venv .venv
.venv/Scripts/activate        # Windows; use `source .venv/bin/activate` on macOS/Linux
pip install -r requirements.txt
```

Create `Backend/.env` with your settings (database URL, Groq API key, Cloudinary credentials, JWT secret). The available options and their defaults are in `Backend/app/core/config.py`.

```bash
uvicorn app.main:app --reload
```

Tables are created automatically on startup.

### Frontend

```bash
cd frontend
npm install
npm run dev
```

### Admin panel

Users have a `role` (`user` or `admin`). Admins get an **Admin panel** item in the user menu (`#/admin`) with
token usage and estimated cost, API request logs and errors, a trace of every chat question (tools used, steps,
tokens), all background tasks and videos (cancel / retry / reprocess), and a users list where an admin can make
others admin or remove it.

To create the first admin, put their email in `Backend/.env` and register or restart:

```
ADMIN_EMAILS=you@example.com
```

That list only creates the first admin (while no admin exists yet); after that, roles are managed in the panel.
Questions typed by users are not shown to admins unless `ADMIN_SHOW_QUESTIONS=true`. Set `LLM_PRICE_IN_PER_M` /
`LLM_PRICE_OUT_PER_M` to get a cost estimate. Logs older than `LOG_RETENTION_DAYS` (30) are deleted automatically.

## Project structure

```
Backend/
  app/
    api/          HTTP endpoints (auth, videos, upload, chat)
    agent/        Prompt building, answer streaming, citations
    retrieval/    Hybrid search
    db/           Models and queries
    providers/    LLM, embedding and transcription providers
    core/         Settings
  evals/          Retrieval and answer evaluations
  tests/
frontend/
  src/            React app (Chat, Library, ChatHistory, Player, ...)
```

## Roadmap

- Use past chats as a retrieval source (a separate `message_embeddings` table).
- Summaries for very long conversations.
- Server-side pagination for very large libraries.
