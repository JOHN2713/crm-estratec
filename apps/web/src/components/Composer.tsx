'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ApiError, sendMessage, uploadFile } from '@/lib/api';
import { TemplatePicker } from './TemplatePicker';

/**
 * Message input. Inside the 24h window: text + attachments (+ optional template).
 * Outside it: only the template picker (the backend enforces the same rule).
 */
export function Composer({
  conversationId,
  windowOpen,
  disabledReason,
  onSent,
}: {
  conversationId: string;
  windowOpen: boolean;
  disabledReason?: string | null;
  onSent: () => void;
}) {
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setText('');
    setFile(null);
    setError(null);
    setShowTemplates(false);
  }, [conversationId]);

  // auto-grow textarea
  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  if (disabledReason) {
    return <div className="border-t border-slate-200 bg-white px-4 py-3 text-center text-xs text-slate-500">{disabledReason}</div>;
  }

  if (!windowOpen || showTemplates) {
    return (
      <div className="border-t border-slate-200 bg-white px-4 py-3">
        {!windowOpen && (
          <p className="mb-2 text-xs text-amber-800">
            La ventana de 24 h está cerrada. Para escribirle al cliente solo puedes usar una plantilla aprobada.
          </p>
        )}
        <TemplatePicker
          conversationId={conversationId}
          onSent={() => {
            setShowTemplates(false);
            onSent();
          }}
          onCancel={windowOpen ? () => setShowTemplates(false) : undefined}
        />
      </div>
    );
  }

  async function send() {
    const body = text.trim();
    if (!body && !file) return;
    setBusy(true);
    setError(null);
    try {
      if (file) {
        const up = await uploadFile(file);
        await sendMessage(conversationId, {
          type: 'media',
          key: up.key,
          mime: up.mime,
          filename: file.name,
          caption: body || undefined,
        });
      } else {
        await sendMessage(conversationId, { type: 'text', body });
      }
      setText('');
      setFile(null);
      onSent();
      textRef.current?.focus();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar el mensaje');
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  }

  return (
    <div className="border-t border-slate-200 bg-white px-3 py-2">
      {file && (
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
        <textarea
          ref={textRef}
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={file ? 'Agrega un comentario (opcional)' : 'Escribe un mensaje'}
          className="max-h-40 min-h-[40px] flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-emerald-500"
        />
        <button
          onClick={() => void send()}
          disabled={busy || (!text.trim() && !file)}
          className="rounded-full bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          {busy ? '…' : 'Enviar'}
        </button>
      </div>
    </div>
  );
}
