'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type ContactDetail, type Stage, type Tag } from '@/lib/api';
import { activityLabel } from '@/lib/activity';

const dateFmt = new Intl.DateTimeFormat('es-EC', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Guayaquil' });

const ORDER_STATUS: Record<string, string> = {
  pending_confirmation: 'Por confirmar',
  confirmed: 'Confirmado',
  shipped: 'Enviado',
  delivered: 'Entregado',
  rejected: 'Rechazado',
  cancelled: 'Cancelado',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-xs">
      <span className="text-slate-500">{label}</span>
      <div className="mt-0.5">{children}</div>
    </label>
  );
}

/** Editable contact sidebar: data, funnel stage, tags, orders and history. */
export function ContactPanel({
  contactId,
  refreshKey = 0,
  onChanged,
}: {
  contactId: string;
  refreshKey?: number;
  onChanged?: () => void;
}) {
  const [c, setC] = useState<ContactDetail | null>(null);
  const [stages, setStages] = useState<Stage[]>([]);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [newTag, setNewTag] = useState('');
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => setC(await api<ContactDetail>(`/api/contacts/${contactId}`)), [contactId]);

  useEffect(() => {
    setC(null);
    void load();
  }, [load, refreshKey]);
  useEffect(() => {
    api<Stage[]>('/api/stages').then(setStages).catch(() => {});
    api<Tag[]>('/api/tags').then(setAllTags).catch(() => {});
  }, []);

  async function patch(values: Record<string, unknown>) {
    await api(`/api/contacts/${contactId}`, { method: 'PATCH', body: JSON.stringify(values) });
    await load();
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
    onChanged?.();
  }

  async function setTags(tagIds: string[]) {
    await api(`/api/contacts/${contactId}/tags`, { method: 'PUT', body: JSON.stringify({ tagIds }) });
    await load();
  }

  async function addTag() {
    const name = newTag.trim();
    if (!name || !c) return;
    const tag = allTags.find((t) => t.name.toLowerCase() === name.toLowerCase()) ?? (await api<Tag>('/api/tags', { method: 'POST', body: JSON.stringify({ name }) }));
    if (!allTags.some((t) => t.id === tag.id)) setAllTags((ts) => [...ts, tag]);
    setNewTag('');
    if (!c.tags.some((t) => t.id === tag.id)) await setTags([...c.tags.map((t) => t.id), tag.id]);
  }

  if (!c) return <div className="p-4 text-xs text-slate-400">Cargando contacto…</div>;

  const input = 'w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm outline-none focus:border-emerald-500';
  const referral = c.referral as { headline?: string; source_url?: string } | null;

  return (
    <div className="space-y-4 p-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-semibold">{c.name ?? c.profileName ?? `+${c.waId}`}</p>
          <p className="text-xs text-slate-500">+{c.waId}{c.profileName && c.name && c.profileName !== c.name ? ` · WhatsApp: ${c.profileName}` : ''}</p>
        </div>
        {saved && <span className="text-xs text-emerald-600">Guardado ✓</span>}
      </div>

      {c.source === 'ctwa_ad' && (
        <div className="rounded-md bg-sky-50 px-2 py-1.5 text-xs text-sky-800">
          📣 Llegó por un anuncio{referral?.headline ? `: “${referral.headline}”` : ''}
        </div>
      )}

      <Field label="Etapa del embudo">
        <select value={c.pipelineStageId ?? ''} onChange={(e) => void patch({ pipelineStageId: e.target.value })} className={input}>
          {stages.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Etiquetas">
        <div className="flex flex-wrap gap-1">
          {c.tags.map((t) => (
            <span key={t.id} className="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-white" style={{ backgroundColor: t.color }}>
              {t.name}
              <button onClick={() => void setTags(c.tags.filter((x) => x.id !== t.id).map((x) => x.id))} aria-label={`Quitar ${t.name}`}>
                ×
              </button>
            </span>
          ))}
        </div>
        <div className="mt-1 flex gap-1">
          <input
            list="tag-options"
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void addTag()}
            placeholder="Agregar etiqueta…"
            className={input}
          />
          <datalist id="tag-options">
            {allTags.map((t) => (
              <option key={t.id} value={t.name} />
            ))}
          </datalist>
          <button onClick={() => void addTag()} className="rounded-md border border-slate-200 px-2 text-xs hover:bg-slate-50">
            +
          </button>
        </div>
      </Field>

      <div className="grid gap-2">
        <Field label="Nombre">
          <input defaultValue={c.name ?? ''} key={`n-${c.id}-${c.name}`} onBlur={(e) => e.target.value !== (c.name ?? '') && void patch({ name: e.target.value || null })} className={input} />
        </Field>
        <Field label="Ciudad">
          <input defaultValue={c.city ?? ''} key={`c-${c.id}-${c.city}`} onBlur={(e) => e.target.value !== (c.city ?? '') && void patch({ city: e.target.value || null })} className={input} />
        </Field>
        <Field label="Correo">
          <input type="email" defaultValue={c.email ?? ''} key={`e-${c.id}-${c.email}`} onBlur={(e) => e.target.value !== (c.email ?? '') && void patch({ email: e.target.value })} className={input} />
        </Field>
        <Field label="Notas del contacto">
          <textarea rows={3} defaultValue={c.notes ?? ''} key={`no-${c.id}-${c.notes}`} onBlur={(e) => e.target.value !== (c.notes ?? '') && void patch({ notes: e.target.value || null })} className={input} />
        </Field>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={c.optInMarketing} onChange={(e) => void patch({ optInMarketing: e.target.checked })} />
          Acepta recibir publicidad (opt-in)
        </label>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={c.blocked} onChange={(e) => void patch({ blocked: e.target.checked })} />
          Bloqueado (no se le pueden enviar mensajes)
        </label>
      </div>

      <div>
        <p className="mb-1 text-xs font-medium text-slate-500">Pedidos</p>
        {c.orders.length === 0 && <p className="text-xs text-slate-400">Sin pedidos.</p>}
        <ul className="space-y-1">
          {c.orders.map((o) => (
            <li key={o.id} className="rounded-md border border-slate-100 px-2 py-1.5 text-xs">
              <div className="flex justify-between">
                <span className="font-medium">#{o.number}</span>
                <span>${Number(o.total).toFixed(2)}</span>
              </div>
              <p className="text-slate-600">
                {o.quantity} × {o.productName}
              </p>
              <p className="text-slate-400">{ORDER_STATUS[o.status] ?? o.status}</p>
            </li>
          ))}
        </ul>
      </div>

      <div>
        <p className="mb-1 text-xs font-medium text-slate-500">Historial</p>
        <ol className="space-y-1.5 border-l border-slate-200 pl-3">
          {c.history.map((h) => (
            <li key={h.id} className="text-xs">
              <p className="text-slate-700">{activityLabel(h.action, h.data)}</p>
              <p className="text-slate-400">
                {dateFmt.format(new Date(h.createdAt))}
                {h.actorName ? ` · ${h.actorName}` : h.actorType === 'bot' ? ' · bot' : ''}
              </p>
            </li>
          ))}
          {c.history.length === 0 && <li className="text-xs text-slate-400">Sin actividad.</li>}
        </ol>
      </div>
    </div>
  );
}
