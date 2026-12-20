import { useEffect, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminGet,
  adminSend,
  type AdminOverview,
  type AdminTask,
  type AdminUsage,
  type AdminUser,
  type AdminVideo,
  type AgentRunRow,
  type DayUsage,
  type EventLog,
  type Page,
  type RequestLog,
} from "./api";
import { useAuth } from "./auth";
import Logo from "./Logo";
import { ThemeToggle } from "./theme";
import UserMenu from "./UserMenu";

// ---------- small helpers ----------

const num = (n: number) => n.toLocaleString("en");
const compact = (n: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
const money = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`;
const duration = (v: number | null) => (v == null ? "-" : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);
const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "-";

type Params = Record<string, string | number | undefined | null>;
const PAGE = 50;

function useAdmin<T>(key: string, path: string, params: Params = {}, refresh: number | false = 10000) {
  return useQuery({
    queryKey: ["admin", key, params],
    queryFn: () => adminGet<T>(path, params),
    refetchInterval: refresh,
    placeholderData: keepPreviousData,
  });
}

function useDebounced<T>(value: T, ms = 400): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ---------- shared pieces ----------

const TONES = {
  good: "bg-emerald-50 text-emerald-700",
  warn: "bg-amber-50 text-amber-800",
  bad: "bg-rose-50 text-rose-700",
  none: "bg-slate-100 text-slate-600",
};
const STATUS_TONE: Record<string, keyof typeof TONES> = {
  done: "good", ready: "good", answered: "good", ok: "good", info: "good",
  running: "warn", queued: "warn", general: "warn", rate_limited: "warn", warning: "warn", not_found: "warn",
  transcribing: "warn", chunking: "warn", embedding: "warn", aborted: "none", cancelled: "none",
  failed: "bad", error: "bad", gave_up: "bad",
};

function Badge({ text }: { text: string }) {
  return (
    <span className={`inline-block rounded-md px-2 py-0.5 text-xs font-medium ${TONES[STATUS_TONE[text] ?? "none"]}`}>
      {text.replace("_", " ")}
    </span>
  );
}

function Card({ title, right, children }: { title?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      {(title || right) && (
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
          {right}
        </div>
      )}
      {children}
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-slate-500">{sub}</p>}
    </div>
  );
}

function Problem({ error }: { error: unknown }) {
  return <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">{error instanceof Error ? error.message : "Something went wrong"}</p>;
}

function Loading() {
  return <p className="py-6 text-center text-sm text-slate-500">Loading…</p>;
}

function Select<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: [T, string][] }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-700"
    >
      {options.map(([v, label]) => (
        <option key={v} value={v}>{label}</option>
      ))}
    </select>
  );
}

function Pager({ offset, total, onChange }: { offset: number; total: number; onChange: (o: number) => void }) {
  if (total <= PAGE) return <p className="mt-3 text-xs text-slate-500">{total} total</p>;
  return (
    <div className="mt-3 flex items-center justify-between text-xs text-slate-600">
      <span>{offset + 1}-{Math.min(offset + PAGE, total)} of {total}</span>
      <span className="flex gap-2">
        <button disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - PAGE))} className="rounded-lg border border-slate-200 px-3 py-1 disabled:opacity-40">Previous</button>
        <button disabled={offset + PAGE >= total} onClick={() => onChange(offset + PAGE)} className="rounded-lg border border-slate-200 px-3 py-1 disabled:opacity-40">Next</button>
      </span>
    </div>
  );
}

function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead>
          <tr className="border-b border-slate-200 text-xs text-slate-500">
            {head.map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">{children}</tbody>
      </table>
    </div>
  );
}

const td = "px-2 py-2 align-top text-slate-700";

// ---------- charts ----------

// Tokens per day. One series, so no legend; the exact numbers are in the hover tooltip and in the table below.
function DayChart({ series }: { series: DayUsage[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...series.map((d) => d.total_tokens));
  const label = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
  return (
    <div>
      <div className="relative">
        {/* faint guide lines at the top, middle and bottom, labelled with what they mean */}
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between text-[10px] text-slate-400">
          {[max, max / 2, 0].map((v, i) => (
            <div key={i} className="flex items-center gap-2">
              <span className="w-9 shrink-0 text-right tabular-nums">{compact(Math.round(v))}</span>
              <span className="h-px flex-1 bg-slate-200/70" />
            </div>
          ))}
        </div>
      <div className="relative ml-11 flex h-44 items-end gap-1 sm:gap-2" onMouseLeave={() => setHover(null)}>
        {series.map((d, i) => (
          <div key={d.day} className="relative flex h-full flex-1 items-end justify-center" onMouseEnter={() => setHover(i)}>
            <div
              className="w-full max-w-[3rem] rounded-t-md bg-indigo-500"
              style={{
                height: `${d.total_tokens > 0 ? Math.max((d.total_tokens / max) * 100, 1.5) : 0}%`,
                opacity: hover === null || hover === i ? 1 : 0.45,
              }}
            />
            {hover === i && (
              <div
                className={`pointer-events-none absolute top-0 z-10 w-44 rounded-lg border border-slate-200 bg-white p-2 text-xs shadow-lg ${
                  i < series.length / 2 ? "left-0" : "right-0"
                }`}
              >
                <p className="font-semibold text-slate-900">{label(d.day)}</p>
                <p className="text-slate-600">{num(d.total_tokens)} tokens</p>
                <p className="text-slate-500">in {num(d.prompt_tokens)} · out {num(d.completion_tokens)}</p>
                <p className="text-slate-500">{d.calls} calls{d.failed_calls ? ` · ${d.failed_calls} failed` : ""}</p>
              </div>
            )}
          </div>
        ))}
      </div>
      </div>
      {/* a label under every bar when there are few of them, otherwise just the first and the last day */}
      <div className="ml-11 mt-1.5 flex gap-1 text-[11px] text-slate-500 sm:gap-2">
        {series.map((d, i) => (
          <span key={d.day} className="flex-1 truncate text-center">
            {series.length <= 14 || i === 0 || i === series.length - 1 ? label(d.day) : ""}
          </span>
        ))}
      </div>
      <details className="mt-3 text-xs text-slate-600">
        <summary className="cursor-pointer select-none">Show as table</summary>
        <Table head={["Day", "Calls", "Prompt", "Completion", "Total", "Failed", "Est. cost"]}>
          {[...series].reverse().map((d) => (
            <tr key={d.day}>
              <td className={td}>{d.day}</td>
              <td className={td}>{num(d.calls)}</td>
              <td className={td}>{num(d.prompt_tokens)}</td>
              <td className={td}>{num(d.completion_tokens)}</td>
              <td className={td}>{num(d.total_tokens)}</td>
              <td className={td}>{d.failed_calls}</td>
              <td className={td}>{money(d.cost)}</td>
            </tr>
          ))}
        </Table>
      </details>
    </div>
  );
}

function RankList({ rows }: { rows: { label: string; value: number; sub?: string }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (rows.length === 0) return <p className="py-4 text-center text-sm text-slate-500">No data yet</p>;
  return (
    <ul className="space-y-2.5">
      {rows.map((r) => (
        <li key={r.label}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="truncate text-slate-700">{r.label}</span>
            <span className="shrink-0 font-medium text-slate-900">{compact(r.value)}</span>
          </div>
          <div className="mt-1 h-1.5 rounded-full bg-slate-100">
            <div className="h-1.5 rounded-full bg-indigo-500" style={{ width: `${Math.max((r.value / max) * 100, 1)}%` }} />
          </div>
          {r.sub && <p className="mt-0.5 text-xs text-slate-500">{r.sub}</p>}
        </li>
      ))}
    </ul>
  );
}

// ---------- tabs ----------

function Chips({ counts }: { counts: Record<string, number> }) {
  const entries = Object.entries(counts);
  if (entries.length === 0) return <span className="text-sm text-slate-500">none</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {entries.map(([k, v]) => (
        <span key={k} className="flex items-center gap-1 text-sm"><Badge text={k} /><span className="text-slate-700">{v}</span></span>
      ))}
    </span>
  );
}

function Overview() {
  const [days, setDays] = useState("7");
  const q = useAdmin<AdminOverview>("overview", "/overview", { days });
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  const o = q.data;
  const ready = o.videos.ready ?? 0;
  const totalVideos = Object.values(o.videos).reduce((a, b) => a + b, 0);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Tokens today" value={compact(o.usage.today.total_tokens)} sub={`${num(o.usage.today.calls)} calls · est. ${money(o.usage.today.cost)}`} />
        <Stat label={`Tokens, last ${days} days`} value={compact(o.usage.period.total_tokens)} sub={`${num(o.usage.period.calls)} calls · est. ${money(o.usage.period.cost)}`} />
        <Stat label={`Rate limited (${days}d)`} value={o.usage.rate_limited} sub={`${o.usage.errors} other failed calls`} />
        <Stat label="Errors (24h)" value={o.errors_24h.events} sub={`${o.errors_24h.server_errors} server 5xx responses`} />
        <Stat label="Users" value={o.users.total} sub={`${o.users.admins} admin · ${o.users.new} new in ${days}d`} />
        <Stat label="Videos ready" value={`${ready} / ${totalVideos}`} sub={`${o.videos.failed ?? 0} failed`} />
        <Stat label={`Tasks (${days}d)`} value={Object.values(o.tasks).reduce((a, b) => a + b, 0)} sub={`${o.tasks.failed ?? 0} failed · ${o.tasks.running ?? 0} running`} />
        <Stat label="Speech-to-text" value={`${Math.round(o.usage.period.audio_sec / 60)} min`} sub={`audio in ${days}d`} />
      </div>

      <Card
        title="Tokens per day"
        right={<Select value={days} onChange={setDays} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"]]} />}
      >
        <DayChart series={o.series} />
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Videos"><Chips counts={o.videos} /></Card>
        <Card title={`Tasks, last ${days} days`}><Chips counts={o.tasks} /></Card>
      </div>

      <Card title="Server settings (from .env)">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {Object.entries(o.config).map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3 border-b border-slate-100 py-1">
              <dt className="text-slate-500">{k}</dt>
              <dd className="font-medium text-slate-800">{String(v)}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}

function Usage() {
  const [days, setDays] = useState("14");
  const q = useAdmin<AdminUsage>("usage", "/usage", { days });
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  const u = q.data;
  const rows = (items: { key: string; total_tokens: number; calls: number; prompt_tokens: number; completion_tokens: number; audio_sec: number; cost: number }[]) =>
    items.map((r) => ({
      label: r.key || "(none)",
      value: r.total_tokens || Math.round(r.audio_sec),
      sub: r.total_tokens
        ? `${num(r.calls)} calls · in ${compact(r.prompt_tokens)} · out ${compact(r.completion_tokens)} · ${money(r.cost)}`
        : `${num(r.calls)} calls · ${Math.round(r.audio_sec / 60)} min of audio`,
    }));
  return (
    <div className="space-y-4">
      <Card title="Tokens per day" right={<Select value={days} onChange={setDays} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"], ["90", "90 days"]]} />}>
        <DayChart series={u.series} />
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="By kind (chat, background tasks, transcribe)"><RankList rows={rows(u.by_kind)} /></Card>
        <Card title="By model"><RankList rows={rows(u.by_model)} /></Card>
        <Card title="Top users (tokens)">
          <RankList
            rows={u.top_users.map((t) => ({
              label: t.email,
              value: t.total_tokens,
              sub: `${num(t.calls)} calls · in ${compact(t.prompt_tokens)} · out ${compact(t.completion_tokens)} · ${money(t.cost)}`,
            }))}
          />
        </Card>
        <Card title="Call results">
          <RankList rows={u.by_status.map((s) => ({ label: s.key, value: s.calls, sub: undefined }))} />
        </Card>
      </div>
    </div>
  );
}

function RunDetail({ id }: { id: number }) {
  const q = useAdmin<AgentRunRow>(`run-${id}`, `/runs/${id}`, {}, false);
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  const r = q.data;
  return (
    <div className="space-y-2 rounded-xl bg-slate-50 p-3 text-xs">
      <p className="text-slate-700">
        <span className="font-medium">Question: </span>
        {r.question ?? `hidden (${r.question_chars} characters). Set ADMIN_SHOW_QUESTIONS=true in .env to see questions.`}
      </p>
      {r.error && <p className="text-rose-700">Error: {r.error}</p>}
      <p className="font-medium text-slate-700">Tools used</p>
      {r.tools.length === 0 ? <p className="text-slate-500">none (answered directly)</p> : (
        <ol className="list-decimal pl-5 text-slate-600">
          {r.tools.map((t, i) => <li key={i}>{t.name} · {duration(t.ms)}{t.args ? ` · ${t.args}` : ""}</li>)}
        </ol>
      )}
      <p className="font-medium text-slate-700">Model calls</p>
      <ol className="list-decimal pl-5 text-slate-600">
        {(r.calls ?? []).map((c) => (
          <li key={c.id}>
            {c.status} · in {num(c.prompt_tokens)} / out {num(c.completion_tokens)} · {duration(c.latency_ms)}
            {c.error ? ` · ${c.error}` : ""}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Runs() {
  const [offset, setOffset] = useState(0);
  const [outcome, setOutcome] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const q = useAdmin<Page<AgentRunRow>>("runs", "/runs", { limit: PAGE, offset, outcome });
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  return (
    <Card
      title="Chat questions: what the agent did"
      right={
        <Select
          value={outcome}
          onChange={(v) => { setOutcome(v); setOffset(0); }}
          options={[["", "All outcomes"], ["answered", "Answered"], ["general", "General knowledge"], ["not_found", "Not found"], ["gave_up", "Gave up"], ["error", "Error"], ["aborted", "Aborted"]]}
        />
      }
    >
      <Table head={["Time", "User", "Outcome", "Steps", "Tools", "Tokens", "Took"]}>
        {q.data.items.flatMap((r) => [
          <tr key={r.id} onClick={() => setOpen(open === r.id ? null : r.id)} className="cursor-pointer hover:bg-slate-50">
            <td className={td}>{when(r.created_at)}</td>
            <td className={`${td} max-w-[12rem] truncate`}>{r.email ?? "-"}</td>
            <td className={td}><Badge text={r.outcome} /></td>
            <td className={td}>{r.steps}</td>
            <td className={td}>{r.tools.length ? r.tools.map((t) => t.name).join(", ") : "-"}</td>
            <td className={td}>{num(r.total_tokens)}</td>
            <td className={td}>{duration(r.duration_ms)}</td>
          </tr>,
          ...(open === r.id ? [<tr key={`${r.id}-d`}><td colSpan={7} className="px-2 pb-3"><RunDetail id={r.id} /></td></tr>] : []),
        ])}
      </Table>
      <Pager offset={offset} total={q.data.total} onChange={setOffset} />
    </Card>
  );
}

function Logs() {
  const [kind, setKind] = useState<"requests" | "events">("requests");
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState("");
  const [path, setPath] = useState("");
  const [level, setLevel] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const debouncedPath = useDebounced(path);
  const requests = useAdmin<Page<RequestLog>>("logs-requests", "/logs/requests", { limit: PAGE, offset, status_min: status, path: debouncedPath }, kind === "requests" ? 10000 : false);
  const events = useAdmin<Page<EventLog>>("logs-events", "/logs/events", { limit: PAGE, offset, level }, kind === "events" ? 10000 : false);
  const q = kind === "requests" ? requests : events;

  return (
    <Card
      title="Logs"
      right={
        <div className="flex flex-wrap items-center gap-2">
          <Select value={kind} onChange={(v) => { setKind(v); setOffset(0); }} options={[["requests", "API requests"], ["events", "Errors & events"]]} />
          {kind === "requests" ? (
            <>
              <Select value={status} onChange={(v) => { setStatus(v); setOffset(0); }} options={[["", "All statuses"], ["400", "4xx and 5xx"], ["500", "5xx only"]]} />
              <input
                value={path}
                onChange={(e) => { setPath(e.target.value); setOffset(0); }}
                placeholder="Filter by path"
                className="w-40 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm"
              />
            </>
          ) : (
            <Select value={level} onChange={(v) => { setLevel(v); setOffset(0); }} options={[["", "All levels"], ["error", "Errors"], ["warning", "Warnings"], ["info", "Info (admin actions)"]]} />
          )}
        </div>
      }
    >
      {q.isError ? <Problem error={q.error} /> : !q.data ? <Loading /> : kind === "requests" ? (
        <>
          <Table head={["Time", "Request", "Status", "Took", "User"]}>
            {(requests.data?.items ?? []).map((r) => (
              <tr key={r.id}>
                <td className={td}>{when(r.created_at)}</td>
                <td className={`${td} font-mono text-xs`}>{r.method} {r.path}</td>
                <td className={td}><Badge text={r.status >= 500 ? "error" : r.status >= 400 ? "warning" : "ok"} /> <span className="ml-1">{r.status}</span></td>
                <td className={td}>{duration(r.duration_ms)}</td>
                <td className={`${td} max-w-[12rem] truncate`}>{r.email ?? "-"}</td>
              </tr>
            ))}
          </Table>
          <Pager offset={offset} total={requests.data?.total ?? 0} onChange={setOffset} />
        </>
      ) : (
        <>
          <Table head={["Time", "Level", "Source", "Message"]}>
            {(events.data?.items ?? []).flatMap((e) => [
              <tr key={e.id} onClick={() => e.detail && setOpen(open === e.id ? null : e.id)} className={e.detail ? "cursor-pointer hover:bg-slate-50" : ""}>
                <td className={td}>{when(e.created_at)}</td>
                <td className={td}><Badge text={e.level} /></td>
                <td className={`${td} font-mono text-xs`}>{e.source}</td>
                <td className={td}>{e.message}{e.detail && <span className="ml-2 text-xs text-indigo-600">{open === e.id ? "hide" : "traceback"}</span>}</td>
              </tr>,
              ...(open === e.id && e.detail ? [<tr key={`${e.id}-d`}><td colSpan={4} className="px-2 pb-3"><pre className="max-h-72 overflow-auto rounded-xl bg-slate-50 p-3 text-xs text-slate-700">{e.detail}</pre></td></tr>] : []),
            ])}
          </Table>
          <Pager offset={offset} total={events.data?.total ?? 0} onChange={setOffset} />
        </>
      )}
    </Card>
  );
}

function useAction(invalidate: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ method, path, body }: { method: "POST" | "PATCH"; path: string; body?: unknown }) => adminSend(method, path, body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["admin", invalidate] }),
  });
}

function Tasks() {
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState("");
  const q = useAdmin<Page<AdminTask>>("tasks", "/tasks", { limit: PAGE, offset, status });
  const act = useAction("tasks");
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  return (
    <Card
      title="Background tasks (all users)"
      right={<Select value={status} onChange={(v) => { setStatus(v); setOffset(0); }} options={[["", "All"], ["running", "Running"], ["queued", "Queued"], ["failed", "Failed"], ["done", "Done"], ["cancelled", "Cancelled"]]} />}
    >
      {act.isError && <Problem error={act.error} />}
      <Table head={["Created", "User", "Task", "Status", "Took", "Details", ""]}>
        {q.data.items.map((t) => (
          <tr key={t.id}>
            <td className={td}>{when(t.created_at)}</td>
            <td className={`${td} max-w-[10rem] truncate`}>{t.email}</td>
            <td className={td}>{t.type}: {t.title}</td>
            <td className={td}><Badge text={t.status} /></td>
            <td className={td}>{t.seconds == null ? "-" : `${t.seconds}s`}</td>
            <td className={`${td} max-w-xs text-xs text-slate-500`}>{t.error ?? t.progress ?? ""}</td>
            <td className={`${td} whitespace-nowrap`}>
              {(t.status === "running" || t.status === "queued") && (
                <button onClick={() => act.mutate({ method: "POST", path: `/tasks/${t.id}/cancel` })} className="text-xs font-medium text-rose-600 hover:underline">Cancel</button>
              )}
              {(t.status === "failed" || t.status === "cancelled") && (
                <button onClick={() => act.mutate({ method: "POST", path: `/tasks/${t.id}/retry` })} className="text-xs font-medium text-indigo-600 hover:underline">Retry</button>
              )}
            </td>
          </tr>
        ))}
      </Table>
      <Pager offset={offset} total={q.data.total} onChange={setOffset} />
    </Card>
  );
}

function Videos() {
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState("");
  const q = useAdmin<Page<AdminVideo>>("videos", "/videos", { limit: PAGE, offset, status });
  const act = useAction("videos");
  if (q.isError) return <Problem error={q.error} />;
  if (!q.data) return <Loading />;
  return (
    <Card
      title="Videos (shared by all users)"
      right={<Select value={status} onChange={(v) => { setStatus(v); setOffset(0); }} options={[["", "All"], ["failed", "Failed"], ["ready", "Ready"], ["queued", "Queued"], ["transcribing", "Transcribing"], ["embedding", "Embedding"]]} />}
    >
      {act.isError && <Problem error={act.error} />}
      <Table head={["Added", "Video", "Source", "Status", "Chunks", "Users", "Error", ""]}>
        {q.data.items.map((v) => (
          <tr key={v.id}>
            <td className={td}>{when(v.created_at)}</td>
            <td className={`${td} max-w-xs truncate`}>{v.title ?? v.youtube_video_id ?? `#${v.id}`}</td>
            <td className={td}>{v.source}</td>
            <td className={td}><Badge text={v.status} /></td>
            <td className={td}>{v.chunks ?? "-"}</td>
            <td className={td}>{v.owners}</td>
            <td className={`${td} max-w-xs text-xs text-slate-500`}>{v.error_message ?? ""}</td>
            <td className={td}>
              {v.status === "failed" && (
                <button onClick={() => act.mutate({ method: "POST", path: `/videos/${v.id}/reprocess` })} className="text-xs font-medium text-indigo-600 hover:underline">Reprocess</button>
              )}
            </td>
          </tr>
        ))}
      </Table>
      <Pager offset={offset} total={q.data.total} onChange={setOffset} />
    </Card>
  );
}

function Users() {
  const { user: me } = useAuth();
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search);
  const q = useAdmin<Page<AdminUser>>("users", "/users", { limit: PAGE, offset, q: debounced });
  const act = useAction("users");

  function changeRole(u: AdminUser) {
    const makeAdmin = u.role !== "admin";
    const text = makeAdmin
      ? `Make ${u.email} an admin? They will see all users' usage, logs and be able to manage roles.`
      : `Remove admin rights from ${u.email}?`;
    if (window.confirm(text)) act.mutate({ method: "PATCH", path: `/users/${u.id}/role`, body: { role: makeAdmin ? "admin" : "user" } });
  }

  return (
    <Card
      title="Users and roles"
      right={
        <input
          value={search}
          onChange={(e) => { setSearch(e.target.value); setOffset(0); }}
          placeholder="Search email"
          className="w-48 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm"
        />
      }
    >
      {act.isError && <div className="mb-3"><Problem error={act.error} /></div>}
      {q.isError ? <Problem error={q.error} /> : !q.data ? <Loading /> : (
        <>
          <Table head={["User", "Role", "Joined", "Videos", "Chats", "Tasks", "Tokens (30d)", "Last active", ""]}>
            {q.data.items.map((u) => (
              <tr key={u.id}>
                <td className={`${td} max-w-[14rem] truncate`}>{u.email}</td>
                <td className={td}>{u.role === "admin" ? <span className="rounded-md bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-700">admin</span> : "user"}</td>
                <td className={td}>{when(u.created_at)}</td>
                <td className={td}>{u.videos}</td>
                <td className={td}>{u.chats}</td>
                <td className={td}>{u.tasks}</td>
                <td className={td}>{num(u.tokens_30d)}</td>
                <td className={td}>{when(u.last_active)}</td>
                <td className={`${td} whitespace-nowrap`}>
                  {u.id === me?.id ? (
                    <span className="text-xs text-slate-400">you</span>
                  ) : (
                    <button onClick={() => changeRole(u)} disabled={act.isPending} className={`text-xs font-medium hover:underline ${u.role === "admin" ? "text-rose-600" : "text-indigo-600"}`}>
                      {u.role === "admin" ? "Remove admin" : "Make admin"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
          <Pager offset={offset} total={q.data.total} onChange={setOffset} />
        </>
      )}
    </Card>
  );
}

// ---------- the page ----------

const TABS = [
  ["overview", "Overview", Overview],
  ["usage", "Usage", Usage],
  ["runs", "Agent runs", Runs],
  ["logs", "Logs", Logs],
  ["tasks", "Tasks", Tasks],
  ["videos", "Videos", Videos],
  ["users", "Users", Users],
] as const;

export default function Admin() {
  const { user, logout } = useAuth();
  const [tab, setTab] = useState<string>(() => localStorage.getItem("tubebrain_admin_tab") ?? "overview");
  const Current = (TABS.find(([id]) => id === tab) ?? TABS[0])[2];

  return (
    <div className="page-glow flex min-h-screen flex-col">
      <header className="z-20 shrink-0 border-b border-slate-200/70 bg-white/80 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-[1400px] items-center justify-between px-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-2.5">
            <Logo />
            <span className="text-lg font-semibold tracking-tight">TubeBrain</span>
            <span className="rounded-md bg-indigo-100 px-2 py-0.5 text-xs font-semibold text-indigo-700">Admin</span>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={() => { window.location.hash = ""; }} className="text-sm font-medium text-slate-600 hover:text-slate-900">
              ← Back to app
            </button>
            <ThemeToggle />
            <UserMenu email={user?.email ?? ""} isAdmin={user?.is_admin} onLogout={logout} />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1400px] flex-1 space-y-5 px-4 py-6 sm:px-6 lg:px-8">
        <nav className="flex flex-wrap gap-1 border-b border-slate-200">
          {TABS.map(([id, label]) => (
            <button
              key={id}
              onClick={() => { setTab(id); localStorage.setItem("tubebrain_admin_tab", id); }}
              className={`-mb-px border-b-2 px-3.5 py-2 text-sm font-medium transition ${
                tab === id ? "border-indigo-600 text-indigo-700" : "border-transparent text-slate-500 hover:text-slate-800"
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
        <Current />
      </main>
    </div>
  );
}
