import { Fragment, type ReactNode } from 'react';

/**
 * Renders WhatsApp text formatting as React elements (never as raw HTML):
 * *bold*  _italic_  ~strike~  `code`  ```monospace```  and clickable links.
 */
const TOKEN = /(```[\s\S]+?```|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|https?:\/\/[^\s<]+)/g;

export function formatWhatsApp(text: string): ReactNode {
  const parts = text.split(TOKEN);
  return parts.map((part, i) => {
    if (!part) return null;
    if (i % 2 === 0) return <Fragment key={i}>{part}</Fragment>;
    if (part.startsWith('```')) return <code key={i} className="rounded bg-black/5 px-1 font-mono text-[0.85em]">{part.slice(3, -3)}</code>;
    if (part.startsWith('`')) return <code key={i} className="rounded bg-black/5 px-1 font-mono text-[0.85em]">{part.slice(1, -1)}</code>;
    if (part.startsWith('*')) return <strong key={i}>{part.slice(1, -1)}</strong>;
    if (part.startsWith('_')) return <em key={i}>{part.slice(1, -1)}</em>;
    if (part.startsWith('~')) return <s key={i}>{part.slice(1, -1)}</s>;
    return (
      <a key={i} href={part} target="_blank" rel="noreferrer noopener" className="break-all text-sky-700 underline">
        {part}
      </a>
    );
  });
}
