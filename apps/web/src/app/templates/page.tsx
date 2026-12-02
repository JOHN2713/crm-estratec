'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, ApiError, type Template } from '@/lib/api';
import { formatWhatsApp } from '@/lib/whatsapp-format';
import { AppHeader, useRequireSession } from '@/components/AppHeader';

const STATUS: Record<Template['status'], { label: string; style: string }> = {
  APPROVED: { label: 'Aprobada', style: 'bg-emerald-100 text-emerald-800' },
  PENDING: { label: 'En revisión', style: 'bg-amber-100 text-amber-800' },
  REJECTED: { label: 'Rechazada', style: 'bg-red-100 text-red-700' },
  PAUSED: { label: 'Pausada', style: 'bg-slate-200 text-slate-700' },
  DISABLED: { label: 'Desactivada', style: 'bg-slate-200 text-slate-500' },
};
const CATEGORY: Record<string, string> = { MARKETING: 'Marketing', UTILITY: 'Utilidad', AUTHENTICATION: 'Autenticación' };

const VAR = /\{\{\s*(\d+)\s*\}\}/g;
const varCount = (text: string) => new Set([...text.matchAll(VAR)].map((m) => m[1])).size;
const fill = (text: string, examples: string[]) => text.replace(VAR, (m, n: string) => examples[Number(n) - 1]?.trim() || m);

type Draft = {
  name: string;
  category: 'UTILITY' | 'MARKETING';
  header: string;
  body: string;
  footer: string;
  buttons: string[];
  headerExample: string;
  bodyExamples: string[];
};

const EMPTY: Draft = {
  name: '',
  category: 'UTILITY',
  header: '',
  body: 'Hola {{1}}, tu pedido de {{2}} fue confirmado ✅ Te llegará el {{3}}. Recuerda que pagas al recibir.',
  footer: '',
  buttons: [],
  headerExample: '',
  bodyExamples: ['María', 'Impresora E300', 'jueves 10 de diciembre'],
};

function Bubble({ header, body, footer, buttons }: { header?: string; body: string; footer?: string; buttons?: string[] }) {
  return (
    <div className="rounded-lg bg-[#efeae2] p-3">
      <div className="max-w-sm rounded-lg bg-white px-3 py-2 text-sm shadow-sm">
        {header && <p className="mb-1 font-semibold">{header}</p>}
        <p className="whitespace-pre-wrap break-words">{formatWhatsApp(body)}</p>
        {footer && <p className="mt-1 text-xs text-slate-500">{footer}</p>}
      </div>
      {!!buttons?.length && (
        <div className="mt-1 max-w-sm space-y-1">
          {buttons.map((b, i) => (
            <div key={i} className="rounded-lg bg-white py-1.5 text-center text-sm text-sky-600 shadow-sm">
              {b}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function parts(t: Template) {
  const comps = t.components as { type?: string; text?: string; buttons?: { text?: string }[] }[];
  const get = (type: string) => comps.find((c) => c.type?.toUpperCase() === type);
  return {
    header: get('HEADER')?.text,
    body: get('BODY')?.text ?? '',
    footer: get('FOOTER')?.text,
    buttons: get('BUTTONS')?.buttons?.map((b) => b.text ?? '') ?? [],
  };
}

export default function TemplatesPage() {
  const session = useRequireSession();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [selected, setSelected] = useState<Template | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => setTemplates(await api<Template[]>('/api/templates')), []);
  useEffect(() => {
    if (session) void load();
  }, [session, load]);

  async function sync() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ fetched: number }>('/api/templates/sync', { method: 'POST' });
      await load();
      setMsg({ kind: 'ok', text: `Sincronizadas ${r.fetched} plantillas desde Meta` });
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof ApiError ? e.message : 'No se pudo sincronizar' });
    } finally {
      setBusy(false);
    }
  }

  const bodyVars = draft ? varCount(draft.body) : 0;
  const headerVars = draft ? varCount(draft.header) : 0;
  const preview = useMemo(
    () =>
      draft && {
        header: draft.header ? fill(draft.header, [draft.headerExample]) : undefined,
        body: fill(draft.body, draft.bodyExamples),
        footer: draft.footer || undefined,
        buttons: draft.buttons.filter((b) => b.trim()),
      },
    [draft],
  );

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setMsg(null);
    try {
      await api('/api/templates', {
        method: 'POST',
        body: JSON.stringify({
          name: draft.name,
          language: 'es',
          category: draft.category,
          header: draft.header || null,
          body: draft.body,
          footer: draft.footer || null,
          buttons: draft.buttons.filter((b) => b.trim()),
          examples: { header: headerVars ? [draft.headerExample] : [], body: draft.bodyExamples.slice(0, bodyVars) },
        }),
      });
      setDraft(null);
      await load();
      setMsg({ kind: 'ok', text: 'Plantilla enviada a revisión. Meta suele responder entre unos minutos y 24 h; el estado se actualiza solo.' });
    } catch (e) {
      setMsg({ kind: 'error', text: e instanceof ApiError ? e.message : 'No se pudo crear la plantilla' });
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  const input = 'mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm';

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 space-y-4 px-4 py-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold">Plantillas de WhatsApp</h1>
            <p className="text-sm text-slate-500">Las plantillas aprobadas son la única forma de escribirle a un cliente pasadas 24 h desde su último mensaje.</p>
          </div>
          <div className="flex gap-2">
            <button onClick={() => void sync()} disabled={busy} className="rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50 disabled:opacity-50">
              ↻ Sincronizar con Meta
            </button>
            <button
              onClick={() => {
                setDraft(EMPTY);
                setMsg(null);
              }}
              className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700"
            >
              + Nueva plantilla
            </button>
          </div>
        </div>

        {msg && <p className={`rounded-md px-3 py-2 text-sm ${msg.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{msg.text}</p>}

        {draft && (
          <form onSubmit={create} className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:grid-cols-[1fr_360px]">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">
                <span className="font-medium">Nombre interno</span>
                <input
                  required
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]+/g, '_') })}
                  placeholder="confirmacion_pedido"
                  className={`${input} font-mono`}
                />
                <span className="text-xs text-slate-500">Minúsculas y guion bajo. No se puede cambiar después.</span>
              </label>
              <label className="text-sm">
                <span className="font-medium">Categoría</span>
                <select value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as Draft['category'] })} className={input}>
                  <option value="UTILITY">Utilidad (pedidos, envíos, confirmaciones)</option>
                  <option value="MARKETING">Marketing (ofertas, promociones)</option>
                </select>
                <span className="text-xs text-slate-500">Meta puede reclasificarla; marketing cuesta más por mensaje.</span>
              </label>
              <label className="text-sm sm:col-span-2">
                <span className="font-medium">Encabezado (opcional, máx. 60)</span>
                <input maxLength={60} value={draft.header} onChange={(e) => setDraft({ ...draft, header: e.target.value })} placeholder="Pedido {{1}}" className={input} />
              </label>
              {headerVars > 0 && (
                <label className="text-sm sm:col-span-2">
                  <span className="text-slate-600">Ejemplo para {'{{1}}'} del encabezado</span>
                  <input value={draft.headerExample} onChange={(e) => setDraft({ ...draft, headerExample: e.target.value })} placeholder="#1024" className={input} />
                </label>
              )}
              <label className="text-sm sm:col-span-2">
                <span className="font-medium">Mensaje (máx. 1024)</span>
                <textarea
                  required
                  rows={5}
                  maxLength={1024}
                  value={draft.body}
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                  className={input}
                />
                <span className="text-xs text-slate-500">
                  Usa {'{{1}}'}, {'{{2}}'}… para datos que cambian (nombre, producto, fecha). Se admite *negrita* y _cursiva_. No empieces ni termines con una variable.
                </span>
              </label>
              {Array.from({ length: bodyVars }, (_, i) => (
                <label key={i} className="text-sm">
                  <span className="text-slate-600">Ejemplo para {`{{${i + 1}}}`}</span>
                  <input
                    required
                    value={draft.bodyExamples[i] ?? ''}
                    onChange={(e) => {
                      const ex = [...draft.bodyExamples];
                      ex[i] = e.target.value;
                      setDraft({ ...draft, bodyExamples: ex });
                    }}
                    className={input}
                  />
                </label>
              ))}
              <label className="text-sm sm:col-span-2">
                <span className="font-medium">Pie (opcional, máx. 60)</span>
                <input maxLength={60} value={draft.footer} onChange={(e) => setDraft({ ...draft, footer: e.target.value })} placeholder="Estratec · Pago contra entrega" className={input} />
              </label>
              <div className="text-sm sm:col-span-2">
                <span className="font-medium">Botones de respuesta rápida (opcional, máx. 3)</span>
                <div className="mt-1 grid gap-2 sm:grid-cols-3">
                  {[0, 1, 2].map((i) => (
                    <input
                      key={i}
                      maxLength={25}
                      value={draft.buttons[i] ?? ''}
                      onChange={(e) => {
                        const b = [...draft.buttons];
                        b[i] = e.target.value;
                        setDraft({ ...draft, buttons: b });
                      }}
                      placeholder={['Confirmar', 'Cambiar fecha', 'Hablar con asesor'][i]}
                      className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
                    />
                  ))}
                </div>
              </div>
              <div className="flex justify-end gap-2 sm:col-span-2">
                <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">
                  Cancelar
                </button>
                <button type="submit" disabled={busy} className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                  {busy ? 'Enviando a Meta…' : 'Enviar a revisión'}
                </button>
              </div>
            </div>
            <div>
              <p className="mb-2 text-xs font-medium uppercase text-slate-500">Vista previa</p>
              {preview && <Bubble {...preview} />}
            </div>
          </form>
        )}

        <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2">Nombre</th>
                  <th className="px-3 py-2">Idioma</th>
                  <th className="px-3 py-2">Categoría</th>
                  <th className="px-3 py-2">Estado</th>
                </tr>
              </thead>
              <tbody>
                {templates.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-3 py-8 text-center text-slate-500">
                      No hay plantillas. Pulsa “Sincronizar con Meta” o crea una nueva.
                    </td>
                  </tr>
                )}
                {templates.map((t) => (
                  <tr
                    key={t.id}
                    onClick={() => setSelected(t)}
                    className={`cursor-pointer border-t border-slate-100 hover:bg-slate-50 ${selected?.id === t.id ? 'bg-emerald-50' : ''}`}
                  >
                    <td className="px-3 py-2 font-mono text-xs">{t.name}</td>
                    <td className="px-3 py-2">{t.language}</td>
                    <td className="px-3 py-2">{CATEGORY[t.category] ?? t.category}</td>
                    <td className="px-3 py-2">
                      <span className={`rounded px-1.5 py-0.5 text-xs ${STATUS[t.status].style}`}>{STATUS[t.status].label}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            {selected ? (
              <div className="space-y-2">
                <p className="text-xs font-medium uppercase text-slate-500">{selected.name}</p>
                <Bubble {...parts(selected)} />
                {selected.status === 'REJECTED' && (
                  <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">
                    Meta la rechazó{selected.rejectedReason ? `: ${selected.rejectedReason}` : ''}. Crea una nueva con otro nombre corrigiendo el texto.
                  </p>
                )}
                <p className="text-xs text-slate-500">Para enviarla: abre una conversación en la Bandeja (📋) o usa “📋 Plantilla” en Contactos.</p>
              </div>
            ) : (
              <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-400">Selecciona una plantilla para ver cómo la recibe el cliente.</p>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
