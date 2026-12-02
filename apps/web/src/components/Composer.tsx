'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError, sendMessage, uploadFile, type QuickReply } from '@/lib/api';
import { TemplatePicker } from './TemplatePicker';

type Mode = 'reply' | 'note';

/** Quick replies may use {nombre} to insert the customer's first name. */
function fillQuickReply(body: string, contactName: string | null) {
  const first = contactName?.trim().split(/\s+/)[0] ?? '';
  return body.replace(/\{nombre\}/gi, first).replace(/\s+([,.!?])/g, '$1');
}

/**
 * Message input.
 * - Reply: inside the 24h window text + attachments (+ templates); outside it only templates.
 * - Internal note: always available, never sent to the customer.
 */
export function Composer({
  conversationId,
  windowOpen,
  disabledReason,
  contactName,
  optInMarketing,
  onSent,
}: {
  conversationId: string;
  windowOpen: boolean;
  disabledReason?: string | null;
  contactName: string | null;
  optInMarketing?: boolean;
  onSent: () => void;
}) {
  const [mode, setMode] = useState<Mode>('reply');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [qrIndex, setQrIndex] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setText('');
    setFile(null);
    setError(null);
    setShowTemplates(false);
    setMode('reply');
  }, [conversationId]);

  useEffect(() => {
    api<QuickReply[]>('/api/quick-replies').then(setQuickReplies).catch(() => {});
  }, []);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text, mode]);

  // "/atajo" at the start of the input opens the quick reply menu
  const qrQuery = mode === 'reply' && /^\/\S*$/.test(text) ? text.slice(1).toLowerCase() : null;
  const qrMatches = useMemo(
    () => (qrQuery === null ? [] : quickReplies.filter((q) => q.shortcut.includes(qrQuery)).slice(0, 6)),
    [qrQuery, quickReplies],
  );
  useEffect(() => setQrIndex(0), [qrQuery]);

  function pickQuickReply(q: QuickReply) {
    setText(fillQuickReply(q.body, contactName));
    textRef.current?.focus();
  }

  if (disabledReason) {
    return <div className="border-t border-slate-200 bg-white px-4 py-3 text-center text-xs text-slate-500">{disabledReason}</div>;
  }

  async function send() {
    const body = text.trim();
    if (!body && !file) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === 'note') {
        await api(`/api/conversations/${conversationId}/notes`, { method: 'POST', body: JSON.stringify({ body }) });
      } else if (file) {
        const up = await uploadFile(file);
        await sendMessage(conversationId, { type: 'media', key: up.key, mime: up.mime, filename: file.name, caption: body || undefined });
      } else {
        await sendMessage(conversationId, { type: 'text', body });
      }
      setText('');
      setFile(null);
      onSent();
      textRef.current?.focus();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar');
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (qrMatches.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setQrIndex((i) => (i + 1) % qrMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setQrIndex((i) => (i - 1 + qrMatches.length) % qrMatches.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickQuickReply(qrMatches[qrIndex]!);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  const tabs = (
    <div className="flex gap-1 text-xs">
      {(['reply', 'note'] as const).map((m) => (
        <button
          key={m}
          onClick={() => {
            setMode(m);
            setShowTemplates(false);
            setError(null);
          }}
          className={`rounded-t-md px-3 py-1 ${
            mode === m ? (m === 'note' ? 'bg-amber-100 font-medium text-amber-900' : 'bg-white font-medium text-slate-900') : 'text-slate-500 hover:text-slate-800'
          }`}
        >
          {m === 'reply' ? 'Responder' : '🔒 Nota interna'}
        </button>
      ))}
    </div>
  );

  // Reply mode outside the window (or template picker opened)
  if (mode === 'reply' && (!windowOpen || showTemplates)) {
    return (
      <div className="border-t border-slate-200 bg-slate-100 pt-1">
        <div className="px-3">{tabs}</div>
        <div className="bg-white px-4 py-3">
          {!windowOpen && (
            <p className="mb-2 text-xs text-amber-800">
              La ventana de 24 h está cerrada. Para escribirle al cliente solo puedes usar una plantilla aprobada.
            </p>
          )}
          <TemplatePicker
            conversationId={conversationId}
            optInMarketing={optInMarketing}
            onSent={() => {
              setShowTemplates(false);
              onSent();
            }}
            onCancel={windowOpen ? () => setShowTemplates(false) : undefined}
          />
        </div>
      </div>
    );
  }

  const isNote = mode === 'note';
  return (
    <div className="border-t border-slate-200 bg-slate-100 pt-1">
      <div className="px-3">{tabs}</div>
      <div className={`relative px-3 py-2 ${isNote ? 'bg-amber-50' : 'bg-white'}`}>
        {qrMatches.length > 0 && (
          <ul className="absolute bottom-full left-3 right-3 mb-1 max-h-64 overflow-y-auto rounded-lg border border-slate-200 bg-white text-sm shadow-lg">
            {qrMatches.map((q, i) => (
              <li key={q.id}>
                <button
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickQuickReply(q);
                  }}
                  className={`block w-full px-3 py-2 text-left ${i === qrIndex ? 'bg-emerald-50' : 'hover:bg-slate-50'}`}
                >
                  <span className="font-mono text-xs text-emerald-700">/{q.shortcut}</span>
                  <span className="ml-2 line-clamp-1 text-slate-600">{q.body}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {file && !isNote && (
          <div className="mb-2 flex items-center gap-2 rounded-md bg-slate-100 px-3 py-1.5 text-xs">
            <span className="truncate">📎 {file.name}</span>
            <span className="text-slate-500">({Math.ceil(file.size / 1024)} KB)</span>
            <button onClick={() => setFile(null)} className="ml-auto text-slate-500 hover:text-slate-800" aria-label="Quitar archivo">
              ✕
            </button>
          </div>
        )}
        {error && <p className="mb-2 rounded-md bg-red-50 px-3 py-1.5 text-xs text-red-700">{error}</p>}
        <div className="flex items-end gap-2">
          {!isNote && (
            <>
              <button
                onClick={() => fileRef.current?.click()}
                disabled={busy}
                className="rounded-full p-2 text-lg text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                title="Adjuntar archivo"
                aria-label="Adjuntar archivo"
              >
                📎
              </button>
              <input
                ref={fileRef}
                type="file"
                className="hidden"
                accept="image/jpeg,image/png,video/mp4,video/3gpp,audio/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
              <button
                onClick={() => setShowTemplates(true)}
                disabled={busy}
                className="rounded-full p-2 text-sm text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                title="Enviar plantilla"
              >
                📋
              </button>
            </>
          )}
          <textarea
            ref={textRef}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={
              isNote
                ? 'Nota visible solo para el equipo…'
                : file
                  ? 'Agrega un comentario (opcional)'
                  : 'Escribe un mensaje · / para respuestas rápidas'
            }
            className={`max-h-40 min-h-[40px] flex-1 resize-none rounded-lg border px-3 py-2 text-sm outline-none ${
              isNote ? 'border-amber-300 bg-white focus:border-amber-500' : 'border-slate-300 focus:border-emerald-500'
            }`}
          />
          <button
            onClick={() => void send()}
            disabled={busy || (!text.trim() && !file)}
            className={`rounded-full px-4 py-2 text-sm font-medium text-white disabled:opacity-50 ${
              isNote ? 'bg-amber-500 hover:bg-amber-600' : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            {busy ? '…' : isNote ? 'Guardar nota' : 'Enviar'}
          </button>
        </div>
      </div>
    </div>
  );
}
