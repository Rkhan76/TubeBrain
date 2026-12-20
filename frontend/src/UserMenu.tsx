import { useEffect, useRef, useState } from "react";

import { ChevronIcon, LogoutIcon } from "./icons";

// The email pill in the header. Clicking it opens a small dropdown with "Log out".
export default function UserMenu({
  email,
  isAdmin,
  onLogout,
}: {
  email: string;
  isAdmin?: boolean;
  onLogout: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close on a click outside or on Escape
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex items-center gap-2 rounded-full bg-slate-100 py-1 pl-1 pr-2.5 text-sm text-slate-600 transition hover:bg-slate-200/70"
      >
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br from-cyan-500 to-indigo-600 text-xs font-semibold uppercase text-white">
          {email.charAt(0)}
        </span>
        <span className="hidden max-w-[16rem] truncate sm:block">{email}</span>
        <ChevronIcon className={`h-4 w-4 transition-transform ${open ? "-rotate-90" : "rotate-90"}`} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-30 mt-2 w-56 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-lg"
        >
          <p className="truncate px-3 py-2 text-xs text-slate-500">
            {email}
            {isAdmin && <span className="ml-2 rounded bg-indigo-100 px-1.5 py-0.5 font-semibold text-indigo-700">Admin</span>}
          </p>
          {isAdmin && (
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                window.location.hash = "#/admin";
              }}
              className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-700 transition hover:bg-slate-100 hover:text-slate-900"
            >
              Admin panel
            </button>
          )}
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-slate-700 transition hover:bg-slate-100 hover:text-slate-900"
          >
            <LogoutIcon />
            Log out
          </button>
        </div>
      )}
    </div>
  );
}
