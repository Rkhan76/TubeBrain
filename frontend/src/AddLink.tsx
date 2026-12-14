import { LinkIcon } from "./icons";

type Props = {
  url: string;
  onChange: (url: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  pending: boolean;
  error: string | null;
  // "hero": the big centred box on the welcome screen. "card": the compact one inside the library card.
  variant: "hero" | "card";
};

// The "paste a YouTube link" box
export default function AddLink({ url, onChange, onSubmit, pending, error, variant }: Props) {
  const hero = variant === "hero";
  return (
    <div className={hero ? "mx-auto w-full max-w-2xl" : ""}>
      <form
        onSubmit={onSubmit}
        className={`flex items-center gap-2 border bg-white focus-within:border-indigo-400 focus-within:ring-4 focus-within:ring-indigo-500/10 ${
          hero
            ? "rounded-2xl border-slate-200 p-2 shadow-lg shadow-indigo-500/5"
            : "rounded-xl border-slate-300 p-1.5"
        }`}
      >
        <LinkIcon className={`shrink-0 text-slate-500 ${hero ? "ml-2 h-5 w-5" : "ml-1.5 h-4 w-4"}`} />
        <input
          type="url"
          value={url}
          onChange={(e) => onChange(e.target.value)}
          placeholder={hero ? "Paste a YouTube video or playlist link…" : "Paste a YouTube link…"}
          aria-label="YouTube video or playlist link"
          className={`min-w-0 flex-1 bg-transparent px-1 outline-none placeholder:text-slate-500 ${
            hero ? "py-2 text-sm sm:text-base" : "py-1.5 text-sm"
          }`}
          required
        />
        <button
          type="submit"
          disabled={pending}
          className={`shrink-0 bg-indigo-600 font-semibold text-white transition hover:bg-indigo-700 disabled:opacity-60 ${
            hero
              ? "rounded-xl px-5 py-2.5 text-sm shadow-md shadow-indigo-600/25"
              : "rounded-lg px-3.5 py-1.5 text-sm"
          }`}
        >
          {pending ? "Adding…" : hero ? "Add to library" : "Add"}
        </button>
      </form>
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
