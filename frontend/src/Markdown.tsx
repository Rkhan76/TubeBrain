import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import type { Citation } from "./api";
import { usePlayer } from "./Player";

// The model sometimes cites in other shapes: full-width 【1】, or with a line range like [1†L1-L7] or 【2†L10-L14】.
// All of them mean "excerpt n", so they are turned into plain [n]. While the answer is still streaming, a half
// written marker at the very end (like "【1†L1") is hidden instead of flashing on screen.
export function normaliseCitations(text: string): string {
  return text
    .replace(/[\[【]\s*(\d+)\s*†[^\]】]*[\]】]/g, "[$1]")
    .replace(/【\s*(\d+)\s*】/g, "[$1]")
    .replace(/[\[【]\s*\d*\s*†?[^\]】\n]{0,24}$/, (tail) => (/†|【/.test(tail) ? "" : tail));
}

// The model sometimes writes a whole table on ONE line, without line breaks:
//   "| Aspect | gRPC | REST | |------|------|------| | Speed | fast | slow | | Format | binary | JSON |"
// Markdown only reads a table when every row is on its own line, so it would show up as a row of pipes.
// Here the rows are cut apart again: the number of columns is the number of header cells before the
// "|---|---|" row, and every row is that many cells, with one empty piece between two rows ("| |").
export function repairTables(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  lines.forEach((line, at) => {
    const cells = line.trim().startsWith("|") ? line.trim().split("|") : [];
    const d = cells.findIndex((c, i) => i > 0 && /^\s*:?-{3,}:?\s*$/.test(c));
    // d is where the "---" cells start; on a one-line table the cell before them is the empty piece between rows
    if (d < 3 || cells[d - 1].trim() !== "") {
      out.push(line);
      return;
    }
    const columns = d - 2;
    const rows: string[] = [];
    let pos = 1;
    while (pos < cells.length) {
      const row = cells.slice(pos, pos + columns).map((c) => c.trim());
      pos += columns;
      if (row.every((c) => c === "")) break;   // the empty piece after the last pipe
      while (row.length < columns) row.push("");   // a row still being streamed
      rows.push("| " + row.join(" | ") + " |");
      if (pos < cells.length && cells[pos].trim() === "") pos += 1;   // the empty piece between two rows
    }
    // A table needs a blank line before it when it follows a paragraph
    if (at > 0 && lines[at - 1].trim() !== "" && out.length) out.push("");
    out.push(...rows);
  });
  return out.join("\n");
}

// "[1]" or "[1, 3]" in the answer -> markdown links "#cite-1" that we draw as small chips below
function withCitationLinks(text: string): string {
  return normaliseCitations(repairTables(text)).replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (_m, group: string) =>
    group
      .split(",")
      .map((n) => `[${n.trim()}](#cite-${n.trim()})`)
      .join(" "),
  );
}

// Renders the model's answer (markdown: bold, lists, headings) nicely.
// [n] markers become chips. Once the sources have arrived, a chip links to that video at that second.
export default function Markdown({ text, citations }: { text: string; citations: Citation[] }) {
  const { playOnClick } = usePlayer();
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <p className="mb-3 last:mb-0">{children}</p>,
        strong: ({ children }) => <strong className="font-semibold text-slate-900">{children}</strong>,
        em: ({ children }) => <em className="italic">{children}</em>,
        h1: ({ children }) => <h3 className="mb-2 mt-4 text-base font-semibold text-slate-900">{children}</h3>,
        h2: ({ children }) => <h3 className="mb-2 mt-4 text-base font-semibold text-slate-900">{children}</h3>,
        h3: ({ children }) => <h4 className="mb-1.5 mt-3 text-sm font-semibold text-slate-900">{children}</h4>,
        ul: ({ children }) => <ul className="mb-3 list-disc space-y-1.5 pl-5 marker:text-slate-500">{children}</ul>,
        ol: ({ children }) => <ol className="mb-3 list-decimal space-y-2 pl-5 marker:font-semibold marker:text-indigo-500">{children}</ol>,
        li: ({ children }) => <li className="pl-1">{children}</li>,
        blockquote: ({ children }) => (
          <blockquote className="mb-3 border-l-4 border-indigo-200 pl-3 text-slate-600">{children}</blockquote>
        ),
        code: ({ children }) => (
          <code className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[0.85em] text-slate-800">{children}</code>
        ),
        pre: ({ children }) => (
          <pre className="mb-3 overflow-x-auto rounded-xl bg-slate-900 p-4 text-[13px] leading-6 text-slate-100 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit">
            {children}
          </pre>
        ),
        hr: () => <hr className="my-4 border-slate-200" />,
        table: ({ children }) => (
          <div className="mb-3 overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full border-collapse text-left text-sm">{children}</table>
          </div>
        ),
        thead: ({ children }) => <thead className="bg-slate-50 text-xs text-slate-600">{children}</thead>,
        th: ({ children }) => <th className="border-b border-slate-200 px-3 py-2 font-semibold">{children}</th>,
        td: ({ children }) => <td className="border-b border-slate-100 px-3 py-2 align-top">{children}</td>,
        a: ({ href, children }) => {
          const n = href?.startsWith("#cite-") ? Number(href.slice(6)) : null;
          if (n === null) {
            return (
              <a href={href} target="_blank" rel="noreferrer" className="text-indigo-600 underline">
                {children}
              </a>
            );
          }
          const c = citations.find((x) => x.n === n);
          const chip =
            "mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-px items-center justify-center rounded-md px-1 align-middle text-[10.5px] font-semibold";
          return c ? (
            <a
              href={c.url}
              target="_blank"
              rel="noreferrer"
              onClick={playOnClick({
                youtubeId: c.youtube_video_id ?? undefined,
                mediaUrl: c.source === "upload" ? (c.media_url ?? undefined) : undefined,
                start: c.start_sec,
                title: c.video_title,
              })}
              title={`${c.video_title ?? "Video"} @ ${Math.floor(c.start_sec / 60)}:${String(Math.floor(c.start_sec % 60)).padStart(2, "0")}`}
              className={`${chip} bg-indigo-100 text-indigo-700 no-underline transition hover:bg-indigo-200`}
            >
              {n}
            </a>
          ) : (
            <span className={`${chip} bg-slate-200 text-slate-600`}>{n}</span>
          );
        },
      }}
    >
      {withCitationLinks(text)}
    </ReactMarkdown>
  );
}

