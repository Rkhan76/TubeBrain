import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
const STEP = 1.25;
const clamp = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

const bar =
  "inline-flex h-8 min-w-8 items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium text-slate-700 transition hover:border-indigo-300 hover:text-indigo-700 focus-visible:outline-2 focus-visible:outline-indigo-500 disabled:opacity-40";

// A diagram shown over the whole page. The SVG is already drawn (and sanitised by mermaid in strict mode)
// by MermaidDiagram; this only scales and scrolls it.
//   zoom 1 = as wide as the screen. Buttons, Ctrl+wheel or + / - zoom; drag the picture to move around; Esc closes.
export default function DiagramViewer({
  svg,
  title,
  onClose,
  onDownload,
}: {
  svg: string;
  title: string;
  onClose: () => void;
  onDownload: () => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [availW, setAvailW] = useState(0);
  const [dragging, setDragging] = useState(false);
  const scroller = useRef<HTMLDivElement | null>(null);
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  // Natural size of the drawing, from its viewBox (mermaid always writes one)
  const [vbW, vbH] = (() => {
    const m = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/);
    return m ? [parseFloat(m[1]), parseFloat(m[2])] : [1000, 600];
  })();
  // 100% = as wide as the screen, but a small diagram is not blown up more than 1.5x its natural size
  const baseW = Math.max(1, Math.min(availW, vbW * 1.5));

  const zoomBy = useCallback((factor: number) => setZoom((z) => clamp(z * factor)), []);

  // Make the whole diagram fit on screen (both width and height)
  const fit = useCallback(() => {
    const box = scroller.current;
    if (!box) return;
    const h = box.clientHeight - 80; // padding of the scroll area and of the white card
    setZoom(clamp(Math.min(1, h / ((vbH / vbW) * baseW))));
  }, [vbH, vbW, baseW]);

  // Width of the scroll area (minus its padding), kept up to date when the window is resized
  useEffect(() => {
    const measure = () => setAvailW(Math.max(200, (scroller.current?.clientWidth ?? 0) - 80));
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden"; // the page behind must not scroll
    closeButton.current?.focus();
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      else if (e.key === "+" || e.key === "=") zoomBy(STEP);
      else if (e.key === "-") zoomBy(1 / STEP);
      else if (e.key === "0") setZoom(1);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, zoomBy]);

  // Ctrl + wheel (or a pinch on a trackpad) zooms; a normal wheel scrolls. Needs a non-passive listener.
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    function onWheel(e: WheelEvent) {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
    }
    box.addEventListener("wheel", onWheel, { passive: false });
    return () => box.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  function startDrag(e: React.PointerEvent<HTMLDivElement>) {
    const box = scroller.current;
    if (!box || e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, left: box.scrollLeft, top: box.scrollTop };
    setDragging(true);
    box.setPointerCapture(e.pointerId);
  }
  function moveDrag(e: React.PointerEvent<HTMLDivElement>) {
    const box = scroller.current;
    const start = drag.current;
    if (!box || !start) return;
    box.scrollLeft = start.left - (e.clientX - start.x);
    box.scrollTop = start.top - (e.clientY - start.y);
  }
  function endDrag() {
    drag.current = null;
    setDragging(false);
  }

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-50 flex flex-col bg-slate-100">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2.5">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-900" title={title}>
          {title}
        </p>
        <div className="flex items-center gap-1.5">
          <button className={bar} onClick={() => zoomBy(1 / STEP)} disabled={zoom <= MIN_ZOOM} aria-label="Zoom out" title="Zoom out (-)">
            −
          </button>
          <button className={`${bar} w-16 tabular-nums`} onClick={() => setZoom(1)} title="Reset to full width (0)">
            {Math.round(zoom * 100)}%
          </button>
          <button className={bar} onClick={() => zoomBy(STEP)} disabled={zoom >= MAX_ZOOM} aria-label="Zoom in" title="Zoom in (+)">
            +
          </button>
          <button className={bar} onClick={fit} title="Fit the whole diagram on the screen">
            Fit
          </button>
        </div>
        <button className={bar} onClick={onDownload}>
          Download SVG
        </button>
        <button ref={closeButton} className={bar} onClick={onClose} aria-label="Close" title="Close (Esc)">
          Close ✕
        </button>
      </div>

      <div
        ref={scroller}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`min-h-0 flex-1 touch-none overflow-auto p-6 ${dragging ? "cursor-grabbing" : "cursor-grab"}`}
      >
        <div
          style={{ width: `${zoom * baseW}px` }}
          className="mx-auto select-none rounded-xl bg-white p-4 shadow-sm [&_svg]:h-auto [&_svg]:w-full [&_svg]:!max-w-none"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
      <p className="border-t border-slate-200 bg-white px-4 py-1.5 text-center text-[11px] text-slate-500">
        Drag to move · Ctrl + scroll or + / − to zoom · Esc to close
      </p>
    </div>,
    document.body,
  );
}
