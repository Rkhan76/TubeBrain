import ReactMarkdown from "react-markdown";

import type { Citation } from "./api";
import { usePlayer } from "./Player";

// "[1]" or "[1, 3]" in the answer -> markdown links "#cite-1" that we draw as small chips below
function withCitationLinks(text: string): string {
  return text.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (_m, group: string) =>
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
          <code className="rounded bg-slate-100 px-1 py-0.5 text-[0.85em] text-slate-800">{children}</code>
        ),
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
            "mx-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 align-text-top text-[11px] font-semibold";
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

