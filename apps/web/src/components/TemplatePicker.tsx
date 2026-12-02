'use client';

import { useEffect, useMemo, useState } from 'react';
import { api, ApiError, sendMessage, type Template } from '@/lib/api';

function fill(text: string, vals: Record<string, string>) {
  return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (m, k: string) => vals[k]?.trim() || m);
}

/** Choose an approved template, fill its variables, preview it and send it. */
export function TemplatePicker({
  conversationId,
  contactId,
  optInMarketing,
  onSent,
  onCancel,
}: {
  /** send inside this conversation… */
  conversationId?: string;
  /** …or to a contact (opens a conversation if needed) */
  contactId?: string;
  /** shows a warning before sending MARKETING templates to contacts without opt-in */
  optInMarketing?: boolean;
  onSent: (r: { conversationId?: string }) => void;
  onCancel?: () => void;
}) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [selectedId, setSelectedId] = useState<string>('');
  const [header, setHeader] = useState<Record<string, string>>({});
  const [body, setBody] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<Template[]>('/api/templates?status=APPROVED')
      .then(setTemplates)
      .catch(() => setTemplates([]));

  useEffect(() => {
    void load();
  }, []);

  const selected = templates?.find((t) => t.id === selectedId) ?? null;

  useEffect(() => {
    setHeader({});
    setBody({});
    setError(null);
  }, [selectedId]);

  const preview = useMemo(() => {
    if (!selected) return '';
    const comps = selected.components as { type?: string; text?: string }[];
    return comps
      .map((c) => {
        const t = c.type?.toUpperCase();
        if (t === 'HEADER' && c.text) return fill(c.text, header);
        if (t === 'BODY' && c.text) return fill(c.text, body);
        if (t === 'FOOTER' && c.text) return c.text;
        return null;
      })
      .filter(Boolean)
      .join('\n\n');
  }, [selected, header, body]);

  async function sync() {
    setBusy(true);
    setError(null);
    try {
      await api('/api/templates/sync', { method: 'POST' });
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo sincronizar');
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      if (conversationId) {
        await sendMessage(conversationId, { type: 'template', templateId: selected.id, values: { header, body } });
        onSent({ conversationId });
      } else if (contactId) {
        const r = await api<{ conversationId: string }>(`/api/contacts/${contactId}/template`, {
          method: 'POST',
          body: JSON.stringify({ templateId: selected.id, values: { header, body } }),
        });
        onSent({ conversationId: r.conversationId });
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo enviar la plantilla');
    } finally {
      setBusy(false);
    }
  }

  const missing =
    !!selected &&
    [...selected.variables.header.map((k) => header[k]), ...selected.variables.body.map((k) => body[k])].some(
      (v) => !v?.trim(),
    );

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <select
          value={selectedId}
          onChange={(e) => setSelectedId(e.target.value)}
          className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 py-2 text-sm"
        >
          <option value="">{templates === null ? 'Cargando plantillas…' : 'Elige una plantilla aprobada'}</option>
          {templates?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} · {t.language} · {t.category.toLowerCase()}
            </option>
          ))}
        </select>
        <button
          onClick={() => void sync()}
          disabled={busy}
          className="shrink-0 rounded-md border border-slate-200 px-2 py-2 text-xs hover:bg-slate-50 disabled:opacity-50"
          title="Traer plantillas desde Meta"
        >
          ↻ Sincronizar
        </button>
        {onCancel && (
          <button onClick={onCancel} className="shrink-0 px-2 text-sm text-slate-500 hover:text-slate-800" aria-label="Cerrar">
            ✕
          </button>
        )}
      </div>

      {templates?.length === 0 && (
        <p className="text-xs text-slate-500">No hay plantillas aprobadas. Pulsa “Sincronizar” o créalas en Meta.</p>
      )}

      {selected && (
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-2">
            {selected.variables.header.map((k) => (
              <label key={`h-${k}`} className="block text-xs">
                <span className="text-slate-600">Encabezado {`{{${k}}}`}</span>
                <input
                  value={header[k] ?? ''}
                  onChange={(e) => setHeader((s) => ({ ...s, [k]: e.target.value }))}
                  className="mt-0.5 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                />
              </label>
            ))}
            {selected.variables.body.map((k) => (
              <label key={`b-${k}`} className="block text-xs">
                <span className="text-slate-600">Variable {`{{${k}}}`}</span>
                <input
                  value={body[k] ?? ''}
                  onChange={(e) => setBody((s) => ({ ...s, [k]: e.target.value }))}
                  className="mt-0.5 w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm"
                />
              </label>
            ))}
            {!selected.variables.header.length && !selected.variables.body.length && (
              <p className="text-xs text-slate-500">Esta plantilla no tiene variables.</p>
            )}
          </div>
          <div className="rounded-lg bg-[#efeae2] p-3">
            <div className="whitespace-pre-wrap rounded-lg bg-[#d9fdd3] px-3 py-2 text-sm shadow-sm">{preview}</div>
          </div>
        </div>
      )}

      {selected?.category === 'MARKETING' && optInMarketing === false && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Este contacto no aceptó recibir publicidad (opt-in). Meta puede bajar la calidad de tu número si los clientes
          reportan mensajes de marketing no solicitados.
        </p>
      )}

      {error && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}

      {selected && (
        <div className="flex justify-end">
          <button
            onClick={() => void send()}
            disabled={busy || missing}
            className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            {busy ? 'Enviando…' : 'Enviar plantilla'}
          </button>
        </div>
      )}
    </div>
  );
}
