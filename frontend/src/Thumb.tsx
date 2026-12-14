import { useState } from "react";

import { PlayIcon } from "./icons";

// A video thumbnail. YouTube videos use YouTube's picture, uploaded videos use the frame stored with
// them. If the picture can't be loaded, a plain placeholder is shown instead of a broken image.
export default function Thumb({
  youtubeId,
  url,
  className = "h-12 w-20",
}: {
  youtubeId: string | null;
  url?: string | null;
  className?: string;
}) {
  const [broken, setBroken] = useState(false);
  const src = url ?? (youtubeId ? `https://i.ytimg.com/vi/${youtubeId}/mqdefault.jpg` : null);
  if (!src || broken)
    return (
      <div className={`flex shrink-0 items-center justify-center rounded-lg bg-slate-200 text-slate-500 ${className}`}>
        <PlayIcon className="h-4 w-4" />
      </div>
    );
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setBroken(true)}
      className={`shrink-0 rounded-lg object-cover ${className}`}
    />
  );
}
