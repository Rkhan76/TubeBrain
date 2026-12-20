import { useEffect, useId, useState } from "react";

// Mermaid is big, so it is loaded only when the first diagram is shown (a separate bundle chunk).
// securityLevel "strict": no scripts, no click handlers, only safe link schemes. The backend also strips
// click/directive lines before the code ever gets here (check_mermaid in Backend/app/agent/workers.py).
async function renderMermaid(id: string, code: string, dark: boolean): Promise<string> {
  const mermaid = (await import("mermaid")).default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    // "base" in both modes: mermaid's own "dark" theme would bring back its purple
    theme: "base",
    // Diagrams use the brand teal instead of mermaid's default purple
    themeVariables: dark
      ? {
          darkMode: true,
          background: "#111a2b",
          primaryColor: "#134e4a",
          primaryBorderColor: "#2dd4bf",
          primaryTextColor: "#ccfbf1",
          textColor: "#ccfbf1",
          lineColor: "#5eead4",
          secondaryColor: "#164e63",
          tertiaryColor: "#0f2f2d",
          edgeLabelBackground: "#0f2f2d",
        }
      : {
          primaryColor: "#ccfbf1",
          primaryBorderColor: "#0d9488",
          primaryTextColor: "#134e4a",
          lineColor: "#0f766e",
          secondaryColor: "#cffafe",
          tertiaryColor: "#f0fdfa",
        },
  });
  const { svg } = await mermaid.render(id, code);
  return svg;
}

function isDark(): boolean {
  return document.documentElement.classList.contains("dark");
}

// Draws Mermaid code as an SVG. If the code can't be drawn, shows the error and the code itself,
// so the user still gets something useful (and can retry the task).
export default function MermaidDiagram({ code, onSvg }: { code: string; onSvg?: (svg: string) => void }) {
  const id = "mmd-" + useId().replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dark, setDark] = useState(isDark);

  // Redraw when the user switches light/dark mode
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(isDark()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    renderMermaid(id, code, dark)
      .then((out) => {
        if (cancelled) return;
        setSvg(out);
        setError(null);
        onSvg?.(out);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "This diagram could not be drawn");
      });
    return () => {
      cancelled = true;
    };
  }, [id, code, dark, onSvg]);

  if (error) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-rose-700">The diagram could not be drawn: {error}</p>
        <pre className="max-h-64 overflow-auto rounded-lg bg-slate-100 p-3 text-xs text-slate-800">{code}</pre>
      </div>
    );
  }
  if (!svg) {
    return <p className="py-6 text-center text-xs text-slate-500">Drawing the diagram…</p>;
  }
  return (
    <div
      className="overflow-x-auto rounded-lg bg-white p-2 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      // The SVG comes from mermaid in strict mode, which sanitises the output
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
