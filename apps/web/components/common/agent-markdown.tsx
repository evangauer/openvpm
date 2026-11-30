import React, { Fragment } from "react";

/** A deliberately small, text-only Markdown subset. No HTML, images or model-authored links. */
function inline(text: string) {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") ? (
      <strong key={i}>{part.slice(2, -2)}</strong>
    ) : part.startsWith("`") && part.endsWith("`") ? (
      <code key={i} className="rounded bg-black/5 px-1 break-all">
        {part.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={i}>{part}</Fragment>
    ),
  );
}
export function AgentMarkdown({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [line.replace(/^\s*[-*]\s+/, "")];
      while (i + 1 < lines.length && /^\s*[-*]\s+/.test(lines[i + 1]!))
        items.push(lines[++i]!.replace(/^\s*[-*]\s+/, ""));
      blocks.push(
        <ul key={i} className="my-2 list-disc space-y-1 pl-5">
          {items.map((item, j) => (
            <li key={j}>{inline(item)}</li>
          ))}
        </ul>,
      );
    } else if (/^#{1,4}\s+/.test(line)) {
      blocks.push(
        <p key={i} className="mt-3 font-semibold">
          {inline(line.replace(/^#{1,4}\s+/, ""))}
        </p>,
      );
    } else {
      blocks.push(
        <p key={i} className="min-h-2 whitespace-pre-wrap">
          {inline(line)}
        </p>,
      );
    }
  }
  return <div className="break-words [overflow-wrap:anywhere]">{blocks}</div>;
}
