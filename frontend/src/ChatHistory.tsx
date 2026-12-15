import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { fetchConversations, renameConversation, type ConversationSummary } from "./api";
import { ChevronIcon, PencilIcon, SearchIcon, TrashIcon } from "./icons";
import Pager from "./Pager";

const PAGE_SIZE = 8;

// "Today", "Yesterday", or the date: enough to tell chats apart without clutter
function when(iso: string): string {
  const d = new Date(iso);
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

// The "Chats" dropdown in the chat header: every saved conversation, with search, rename and delete.
export default function ChatHistory({
  activeId,
  onOpen,
  onDelete,
}: {
  activeId: number | null;
  onOpen: (id: number) => void;
  onDelete: (id: number) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [q, setQ] = useState(""); // `search` after a short pause, so we don't ask the server on every key
  const [page, setPage] = useState(1);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
      setPage(1); // a new search starts from its first page
    }, 250);
    return () => clearTimeout(t);
  }, [search]);

  // Key starts with "conversations", so invalidating that prefix refreshes every search too
  const list = useQuery({
    queryKey: ["conversations", q, page],
    queryFn: () => fetchConversations(q, page, PAGE_SIZE),
    placeholderData: (prev) => prev, // keep the old list on screen while a new search loads
  });
  const chats: ConversationSummary[] = list.data?.items ?? [];
  const matching = list.data?.total ?? 0;
  // The count in the button is for the full list, so it is only shown when not searching
  const total = q ? null : matching;

  // Deleting the last chat of a later page leaves that page empty: step back
  useEffect(() => {
    if (list.data && list.data.items.length === 0 && page > 1) setPage(page - 1);
  }, [list.data, page]);

  function close() {
    setOpen(false);
    setSearch("");
    setQ("");
    setPage(1);
    setRenamingId(null);
    setError(null);
  }

  // Close on a click outside or on Escape (same as the user menu)
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function startRename(c: ConversationSummary) {
    setRenamingId(c.id);
    setDraft(c.title ?? "");
    setError(null);
  }

  // Enter and the blur that follows it would both save: this makes the second one a no-op
  const saving = useRef(false);

  async function saveRename(c: ConversationSummary) {
    if (saving.current) return;
    const title = draft.trim();
    if (!title || title === c.title) {
      setRenamingId(null); // nothing to save
      return;
    }
    saving.current = true;
    try {
      await renameConversation(c.id, title);
      setRenamingId(null);
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename this chat");
    } finally {
      saving.current = false;
    }
  }

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="menu"
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
      >
        Chats{total ? <span className="text-slate-500">({total})</span> : null}
        <ChevronIcon className={`h-3.5 w-3.5 transition-transform ${open ? "-rotate-90" : "rotate-90"}`} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-30 mt-2 w-80 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-lg"
        >
          <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2">
            <SearchIcon className="h-4 w-4 shrink-0 text-slate-400" />
            <input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search chats…"
              maxLength={100}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-slate-500"
            />
          </div>

          {error && (
            <p role="alert" className="px-3 py-2 text-xs text-rose-700">
              {error}
            </p>
          )}

          {chats.length === 0 ? (
            <p className="px-3 py-4 text-center text-xs text-slate-500">
              {q ? `No chats match "${q}".` : "No saved chats yet. Ask a question to start one."}
            </p>
          ) : (
            <ul className="max-h-80 overflow-y-auto">
              {chats.map((c) => (
                <li key={c.id} className="flex items-center gap-0.5">
                  {renamingId === c.id ? (
                    <input
                      autoFocus
                      value={draft}
                      maxLength={120}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveRename(c);
                        if (e.key === "Escape") {
                          e.stopPropagation(); // close only the rename box, not the whole menu
                          setRenamingId(null);
                        }
                      }}
                      onBlur={() => void saveRename(c)}
                      className="m-1 min-w-0 flex-1 rounded-lg border border-indigo-400 bg-transparent px-2.5 py-1.5 text-sm outline-none ring-4 ring-indigo-500/10"
                    />
                  ) : (
                    <>
                      <button
                        role="menuitem"
                        onClick={() => {
                          close();
                          onOpen(c.id);
                        }}
                        className={`min-w-0 flex-1 rounded-lg px-3 py-2 text-left transition hover:bg-slate-100 ${
                          c.id === activeId ? "bg-indigo-50" : ""
                        }`}
                      >
                        <p className="truncate text-sm font-medium text-slate-800">
                          {c.title ?? "Untitled chat"}
                        </p>
                        <p className="text-[11px] text-slate-500">{when(c.updated_at)}</p>
                      </button>
                      <button
                        onClick={() => startRename(c)}
                        aria-label="Rename chat"
                        title="Rename chat"
                        className="shrink-0 rounded-lg p-2 text-slate-400 transition hover:bg-slate-100 hover:text-indigo-600"
                      >
                        <PencilIcon />
                      </button>
                      <button
                        onClick={() => {
                          if (window.confirm("Delete this chat? This cannot be undone.")) onDelete(c.id);
                        }}
                        aria-label="Delete chat"
                        title="Delete chat"
                        className="shrink-0 rounded-lg p-2 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                      >
                        <TrashIcon />
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="border-t border-slate-100 px-3 py-2 empty:hidden">
            <Pager page={page} pageSize={PAGE_SIZE} total={matching} onPage={setPage} />
          </div>
        </div>
      )}
    </div>
  );
}
