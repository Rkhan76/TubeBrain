import { ChevronIcon } from "./icons";

// "1–10 of 37" with Prev / Next. Renders nothing when everything fits on one page.
// page starts at 1. Used by the chat list and by every group of the video library.
export default function Pager({
  page,
  pageSize,
  total,
  onPage,
  compact = false,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  compact?: boolean; // smaller text and no "of N" label, for tight spaces
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;

  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const btn =
    "inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition hover:bg-slate-50 hover:text-slate-900 disabled:pointer-events-none disabled:opacity-40";

  return (
    <nav
      aria-label="Pagination"
      className={`flex items-center justify-between gap-2 ${compact ? "text-[11px]" : "text-xs"} text-slate-500`}
    >
      <span className="tabular-nums">
        {from}–{to}
        {!compact && ` of ${total}`}
      </span>
      <span className="flex items-center gap-1.5">
        <button
          type="button"
          className={btn}
          disabled={page <= 1}
          onClick={() => onPage(page - 1)}
          aria-label="Previous page"
        >
          <ChevronIcon className="h-3.5 w-3.5 rotate-180" />
        </button>
        <span className="tabular-nums">
          {page}/{pages}
        </span>
        <button
          type="button"
          className={btn}
          disabled={page >= pages}
          onClick={() => onPage(page + 1)}
          aria-label="Next page"
        >
          <ChevronIcon className="h-3.5 w-3.5" />
        </button>
      </span>
    </nav>
  );
}
