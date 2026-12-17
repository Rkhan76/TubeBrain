import { useRef } from "react";

import { MAX_UPLOAD_MB } from "./api";
import { LinkIcon, UploadIcon } from "./icons";

type Props = {
  url: string;
  onChange: (url: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  pending: boolean;
  error: string | null;
  // "hero": the big centred box on the welcome screen. "card": the compact one at the top of the sidebar.
  variant: "hero" | "card";
  onUpload: (file: File) => void; // the user picked a video file from their computer
  uploadPercent: number | null; // 0..100 while a file is being sent, null when not uploading
};

// The "paste a YouTube link" box
export default function AddLink({
  url,
  onChange,
  onSubmit,
  pending,
  error,
  variant,
  onUpload,
  uploadPercent,
}: Props) {
  const hero = variant === "hero";
  const fileInput = useRef<HTMLInputElement | null>(null);
  const uploading = uploadPercent !== null;
  return (
    <div className={hero ? "mx-auto w-full max-w-2xl" : ""}>
      <form
        onSubmit={onSubmit}
        className={`flex items-center gap-2 border bg-white focus-within:border-indigo-400 focus-within:ring-4 focus-within:ring-indigo-500/10 ${
          hero
            ? "rounded-2xl border-slate-200 p-2 shadow-lg shadow-indigo-500/5"
            : "rounded-xl border-slate-200 p-1 shadow-sm"
        }`}
      >
        <LinkIcon className={`shrink-0 text-slate-500 ${hero ? "ml-2 h-5 w-5" : "ml-1.5 h-4 w-4"}`} />
        <input
          type="url"
          value={url}
          onChange={(e) => onChange(e.target.value)}
          placeholder={hero ? "Paste a YouTube video or playlist link…" : "Paste a YouTube link"}
          aria-label="YouTube video or playlist link"
          className={`min-w-0 flex-1 bg-transparent px-1 outline-none placeholder:text-slate-500 ${
            hero ? "py-2 text-sm sm:text-base" : "py-1.5 text-[13px]"
          }`}
          required
        />
        <button
          type="submit"
          disabled={pending}
          className={`shrink-0 bg-indigo-600 font-semibold text-white transition hover:bg-indigo-700 disabled:opacity-60 ${
            hero
              ? "rounded-xl px-5 py-2.5 text-sm shadow-md shadow-indigo-600/25"
              : "rounded-lg px-3 py-1.5 text-[13px]"
          }`}
        >
          {pending ? "Adding…" : hero ? "Add to library" : "Add"}
        </button>
      </form>
      <input
        ref={fileInput}
        type="file"
        accept="video/*,.mkv"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // so picking the same file again still triggers onChange
          if (file) onUpload(file);
        }}
      />
      {uploading ? (
        <div className="mt-3 text-left" role="status">
          <div className="mb-1 flex justify-between text-xs font-medium text-slate-600">
            <span>{uploadPercent < 100 ? "Uploading your video…" : "Saving your video…"}</span>
            <span>{uploadPercent < 100 ? `${uploadPercent}%` : ""}</span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
            <div
              className={`h-full rounded-full bg-indigo-600 transition-all ${uploadPercent >= 100 ? "animate-pulse" : ""}`}
              style={{ width: `${uploadPercent}%` }}
            />
          </div>
        </div>
      ) : (
        <p className={`text-xs text-slate-500 ${hero ? "mt-3 text-center" : "mt-2 px-1"}`}>
          or{" "}
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            disabled={pending}
            className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline disabled:opacity-50"
          >
            <UploadIcon className="h-3.5 w-3.5" /> upload a file
          </button>{" "}
          <span className="text-slate-400">· up to {MAX_UPLOAD_MB} MB</span>
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-left text-sm text-rose-700"
        >
          {error}
        </div>
      )}
    </div>
  );
}
