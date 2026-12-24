"use client";
import { useState } from "react";
import { Download } from "lucide-react";

type Format = "json" | "plaintext" | "markdown";
interface Entry {
  time: string | null;
  label: string;
  text: string;
}

export function formatSession(entries: Entry[], format: Format) {
  if (format === "json") return JSON.stringify(entries, null, 2);
  return entries
    .map(({ time, label, text }) => {
      const heading = [time, label].filter(Boolean).join(" ");
      return format === "markdown" ? `### ${heading}\n\n${text}` : `${heading} ${text}`;
    })
    .join(format === "markdown" ? "\n\n" : "\n");
}

/** Task exports include server history. Other sessions can save the entries
 * already loaded by the viewer, even after a stream disconnects. */
export function SessionExport({
  serverExport,
  entries,
}: {
  serverExport?: (format: Format) => void;
  entries: () => Entry[];
}) {
  const [showExportMenu, setShowExportMenu] = useState(false);
  function handleExport(format: Format) {
    setShowExportMenu(false);
    if (serverExport) return serverExport(format);
    const blob = new Blob([formatSession(entries(), format)], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    link.download = "optio-session." + { json: "json", plaintext: "txt", markdown: "md" }[format];
    link.href = URL.createObjectURL(blob);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return (
    <div className="relative">
      <button
        onClick={() => setShowExportMenu(!showExportMenu)}
        className="p-1.5 rounded-md hover:bg-bg-hover text-text-muted/50 hover:text-text-muted transition-colors"
        title={serverExport ? "Export logs" : "Export loaded entries"}
      >
        <Download className="w-3.5 h-3.5" />
      </button>
      {showExportMenu && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setShowExportMenu(false)} />
          <div className="absolute right-0 top-full mt-1 z-20 glass-tooltip rounded-lg py-1 min-w-[140px]">
            {!serverExport && (
              <p className="px-3 py-1 text-xs text-text-muted">Loaded entries only</p>
            )}
            <button
              onClick={() => handleExport("json")}
              className="w-full px-3 py-1.5 text-left text-xs hover:bg-bg-hover transition-colors"
            >
              Export as JSON
            </button>
            <button
              onClick={() => handleExport("plaintext")}
              className="w-full px-3 py-1.5 text-left text-xs hover:bg-bg-hover transition-colors"
            >
              Export as Text
            </button>
            <button
              onClick={() => handleExport("markdown")}
              className="w-full px-3 py-1.5 text-left text-xs hover:bg-bg-hover transition-colors"
            >
              Export as Markdown
            </button>
          </div>
        </>
      )}
    </div>
  );
}
