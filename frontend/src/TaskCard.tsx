import { useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { cancelTask, fetchTask, retryTask, type Citation, type Task } from "./api";
import Markdown from "./Markdown";
import DiagramViewer from "./DiagramViewer";
import MermaidDiagram from "./MermaidDiagram";

const LABELS: Record<Task["type"], string> = { diagram: "Diagram", notes: "Notes", summary: "Summary" };

const STATUS_STYLE: Record<Task["status"], string> = {
  queued: "bg-slate-100 text-slate-600",
  running: "bg-indigo-50 text-indigo-700",
  done: "bg-emerald-50 text-emerald-700",
  failed: "bg-rose-50 text-rose-700",
  cancelled: "bg-slate-100 text-slate-500",
};

// Each kind of task gets its own quiet colour, so a row of cards is easy to tell apart
const TYPE_STYLE: Record<Task["type"], string> = {
  diagram: "bg-indigo-50 text-indigo-700",
  notes: "bg-emerald-50 text-emerald-700",
  summary: "bg-amber-50 text-amber-800",
};

function safeName(title: string): string {
  return title.replace(/[\\/:*?"<>|]+/g, "").slice(0, 80).trim() || "tubebrain";
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function mmss(sec: number): string {
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
}

// "Download PDF": the browser's own print-to-PDF. It handles every script (Hindi too), keeps the links
// clickable, and needs no PDF library. The rendered notes are copied into a hidden iframe with print
// styles, plus a numbered list of sources at the end.
function printAsPdf(title: string, bodyHtml: string, citations: Citation[]) {
  const sources = citations
    .map(
      (c) =>
        `<li value="${c.n}"><a href="${escapeHtml(c.url)}">${escapeHtml(c.video_title ?? "Video")} @ ${mmss(c.start_sec)}</a></li>`,
    )
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body { font: 12pt/1.6 system-ui, -apple-system, "Segoe UI", "Noto Sans", "Noto Sans Devanagari", sans-serif; color: #111; margin: 0; }
  h1 { font-size: 20pt; margin: 0 0 4pt; } h2, h3 { margin: 16pt 0 6pt; } h4 { margin: 12pt 0 4pt; }
  ul, ol { padding-left: 18pt; } li { margin: 2pt 0; }
  a { color: #115e59; text-decoration: none; }
  a[href*="t="] { font-size: 8pt; vertical-align: super; padding: 0 2pt; }
  .meta { color: #666; font-size: 9pt; margin-bottom: 16pt; }
  .sources { margin-top: 24pt; border-top: 1px solid #ccc; padding-top: 8pt; font-size: 10pt; }
  .sources a { font-size: 10pt; vertical-align: baseline; }
  hr { border: 0; border-top: 1px solid #ddd; margin: 16pt 0; }
  @page { margin: 18mm; }
</style></head><body>
<h1>${escapeHtml(title)}</h1>
<div class="meta">Made with TubeBrain · ${new Date().toLocaleDateString()}</div>
${bodyHtml}
${sources ? `<div class="sources"><h3>Sources</h3><ol>${sources}</ol></div>` : ""}
</body></html>`;

  const frame = document.createElement("iframe");
  frame.style.position = "fixed";
  frame.style.width = frame.style.height = "0";
  frame.style.border = "0";
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  setTimeout(() => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
    setTimeout(() => frame.remove(), 1000);
  }, 300);
}

const button =
  "rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50";

// One background task (diagram / notes / summary) shown in the chat. Polls the backend every 2 seconds
// while the worker agent is busy, then shows the result.
export default function TaskCard({ id }: { id: number }) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<string | null>(null);
  // The drawn diagram, kept in state too so the full-page viewer shows the current (light/dark) version
  const [svgMarkup, setSvgMarkup] = useState<string | null>(null);
  const [fullScreen, setFullScreen] = useState(false);
  const onSvg = useCallback((svg: string) => {
    svgRef.current = svg;
    setSvgMarkup(svg);
  }, []);

  const query = useQuery({
    queryKey: ["task", id],
    queryFn: () => fetchTask(id),
    refetchInterval: (q) => {
      const status = q.state.data?.status;
      return status === "queued" || status === "running" || status === undefined ? 2000 : false;
    },
  });
  const task = query.data;

  async function act(fn: (id: number) => Promise<Task>) {
    setBusy(true);
    setActionError(null);
    try {
      queryClient.setQueryData(["task", id], await fn(id));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "That did not work");
    } finally {
      setBusy(false);
    }
  }

  if (!task) {
    return (
      <div className="rounded-xl border border-slate-200 p-3 text-xs text-slate-500">
        {query.isError ? "Could not load this task." : "Loading task…"}
      </div>
    );
  }

  const active = task.status === "queued" || task.status === "running";
  const markdown = task.result?.markdown ?? "";
  const citations = task.result?.citations ?? [];
  const long = markdown.length > 1500;

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-2 border-b border-slate-100 bg-slate-50/70 px-3.5 py-2.5">
        <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${TYPE_STYLE[task.type]}`}>
          {LABELS[task.type]}
        </span>
        <p className="min-w-0 flex-1 truncate text-sm font-medium text-slate-900" title={task.title}>
          {task.title}
        </p>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[task.status]}`}>
          {task.status}
        </span>
      </div>

      <div className="px-3.5 py-3.5">
        {active && (
          <div className="flex items-center gap-3">
            <span className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-indigo-400 border-t-transparent" />
            <p className="min-w-0 flex-1 text-xs text-slate-600">
              {task.progress ?? "Working…"}
              <span className="block text-[11px] text-slate-500">
                A separate agent is making this in the background. You can keep chatting.
              </span>
            </p>
            <button className={button} disabled={busy} onClick={() => void act(cancelTask)}>
              Cancel
            </button>
          </div>
        )}
        {active && (
          <div className="mt-3 h-1 overflow-hidden rounded-full bg-slate-100">
            <div className="h-full w-1/3 animate-pulse rounded-full bg-indigo-400" />
          </div>
        )}

        {(task.status === "failed" || task.status === "cancelled") && (
          <div className="flex items-center gap-3">
            <p className="min-w-0 flex-1 text-xs text-slate-600">
              {task.status === "failed" ? task.error ?? "This task failed." : "Cancelled."}
            </p>
            <button className={button} disabled={busy} onClick={() => void act(retryTask)}>
              Retry
            </button>
          </div>
        )}

        {task.status === "done" && task.type === "diagram" && task.result?.mermaid && (
          <div className="space-y-3">
            <div
              onDoubleClick={() => svgMarkup && setFullScreen(true)}
              title={svgMarkup ? "Double-click to open full screen" : undefined}
              className="max-h-[24rem] overflow-auto rounded-xl border border-slate-100 bg-slate-50/60 p-3"
            >
              <MermaidDiagram code={task.result.mermaid} onSvg={onSvg} />
            </div>
            {task.result.caption && <p className="text-xs leading-5 text-slate-500">{task.result.caption}</p>}
            <div className="flex flex-wrap gap-2">
              <button className={button} disabled={!svgMarkup} onClick={() => setFullScreen(true)}>
                Full screen
              </button>
              <button
                className={button}
                onClick={() => svgRef.current && download(`${safeName(task.title)}.svg`, svgRef.current, "image/svg+xml")}
              >
                Download SVG
              </button>
              <button className={button} onClick={() => void navigator.clipboard.writeText(task.result?.mermaid ?? "")}>
                Copy Mermaid code
              </button>
            </div>
            {fullScreen && svgMarkup && (
              <DiagramViewer
                svg={svgMarkup}
                title={task.title}
                onClose={() => setFullScreen(false)}
                onDownload={() => download(`${safeName(task.title)}.svg`, svgMarkup, "image/svg+xml")}
              />
            )}
          </div>
        )}

        {task.status === "done" && task.type !== "diagram" && markdown && (
          <div className="space-y-3">
            <div
              ref={bodyRef}
              className={`text-sm leading-6 text-slate-700 ${long && !expanded ? "max-h-80 overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent)]" : ""}`}
            >
              <Markdown text={markdown} citations={citations} />
            </div>
            <div className="flex flex-wrap gap-2">
              {long && (
                <button className={button} onClick={() => setExpanded((e) => !e)}>
                  {expanded ? "Show less" : "Show all"}
                </button>
              )}
              <button
                className={button}
                onClick={() => bodyRef.current && printAsPdf(task.title, bodyRef.current.innerHTML, citations)}
              >
                Download PDF
              </button>
              <button className={button} onClick={() => download(`${safeName(task.title)}.md`, markdown, "text/markdown")}>
                Download .md
              </button>
              <button className={button} onClick={() => void navigator.clipboard.writeText(markdown)}>
                Copy
              </button>
            </div>
          </div>
        )}

        {actionError && <p className="mt-2 text-xs text-rose-700">{actionError}</p>}
      </div>
    </div>
  );
}
