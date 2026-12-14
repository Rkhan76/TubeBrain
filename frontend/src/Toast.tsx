import { useEffect } from "react";

export type ToastData = { kind: "success" | "error"; title: string; text?: string };

// A small notification in the top-right corner. It closes itself after a few seconds.
export default function Toast({ toast, onClose }: { toast: ToastData; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 6000);
    return () => clearTimeout(timer);
  }, [toast, onClose]);

  const ok = toast.kind === "success";
  return (
    <div className="pointer-events-none fixed inset-x-0 top-20 z-50 flex justify-center px-4 sm:px-6">
      <div
        role="status"
        className="toast-in pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xl shadow-slate-900/10"
      >
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
            ok ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700"
          }`}
        >
          {ok ? "✓" : "!"}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-900">{toast.title}</p>
          {toast.text && <p className="mt-0.5 truncate text-sm text-slate-600">{toast.text}</p>}
        </div>
        <button
          onClick={onClose}
          aria-label="Dismiss"
          className="shrink-0 text-slate-500 transition hover:text-slate-700"
        >
          ✕
        </button>
      </div>
    </div>
  );
}
