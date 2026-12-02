'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, type ContactRow, type Stage, type Tag } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';
import { ContactPanel } from '@/components/ContactPanel';
import { TemplatePicker } from '@/components/TemplatePicker';

const dateFmt = new Intl.DateTimeFormat('es-EC', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'America/Guayaquil' });

export default function ContactsPage() {
  const session = useRequireSession();
  const router = useRouter();
  const [q, setQ] = useState('');
  const [stageId, setStageId] = useState('');
  const [tagId, setTagId] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState<{ rows: ContactRow[]; hasMore: boolean }>({ rows: [], hasMore: false });
  const [stages, setStages] = useState<Stage[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [selected, setSelected] = useState<ContactRow | null>(null);
  const [templateFor, setTemplateFor] = useState<ContactRow | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page) });
    if (q.trim()) params.set('q', q.trim());
    if (stageId) params.set('stageId', stageId);
    if (tagId) params.set('tagId', tagId);
    setData(await api(`/api/contacts?${params}`));
  }, [q, stageId, tagId, page]);

  useEffect(() => {
    if (!session) return;
    const t = setTimeout(() => void load(), 250); // debounce search typing
    return () => clearTimeout(t);
  }, [session, load]);

  useEffect(() => {
    if (!session) return;
    api<Stage[]>('/api/stages').then(setStages).catch(() => {});
    api<Tag[]>('/api/tags').then(setTags).catch(() => {});
  }, [session]);

  useEffect(() => setPage(0), [q, stageId, tagId]);

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  const select = 'rounded-md border border-slate-300 bg-white px-2 py-2 text-sm';

  return (
    <div className="flex h-screen flex-col">
      <AppHeader />
      <div className="flex min-h-0 flex-1">
        <main className="min-w-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          <div>
            <h1 className="text-xl font-semibold">Contactos</h1>
            <p className="text-sm text-slate-500">Busca, filtra y edita a tus clientes. Desde aquí puedes enviarles una plantilla aunque su ventana de 24 h esté cerrada.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar por nombre, teléfono o ciudad…"
              className="min-w-[220px] flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm"
            />
            <select value={stageId} onChange={(e) => setStageId(e.target.value)} className={select}>
              <option value="">Todas las etapas</option>
              {stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <select value={tagId} onChange={(e) => setTagId(e.target.value)} className={select}>
              <option value="">Todas las etiquetas</option>
              {tags.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>

          {templateFor && (
            <div className="rounded-xl border border-emerald-200 bg-white p-4 shadow-sm">
              <p className="mb-2 text-sm font-medium">
                Enviar plantilla a {templateFor.name ?? templateFor.profileName ?? `+${templateFor.waId}`}
              </p>
              <TemplatePicker
                contactId={templateFor.id}
                optInMarketing={templateFor.optInMarketing}
                onCancel={() => setTemplateFor(null)}
                onSent={({ conversationId }) => {
                  setTemplateFor(null);
                  setToast('Plantilla enviada ✓');
                  setTimeout(() => setToast(null), 2500);
                  if (conversationId) router.push(`/inbox?c=${conversationId}`);
                }}
              />
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2">Contacto</th>
                  <th className="px-3 py-2">Ciudad</th>
                  <th className="px-3 py-2">Etapa</th>
                  <th className="px-3 py-2">Etiquetas</th>
                  <th className="px-3 py-2">Últ. mensaje</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {data.rows.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-slate-500">
                      No hay contactos con esos filtros.
                    </td>
                  </tr>
                )}
                {data.rows.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() => setSelected(c)}
                    className={`cursor-pointer border-t border-slate-100 hover:bg-slate-50 ${selected?.id === c.id ? 'bg-emerald-50' : ''}`}
                  >
                    <td className="px-3 py-2">
                      <p className="font-medium">
                        {c.name ?? c.profileName ?? `+${c.waId}`}
                        {c.source === 'ctwa_ad' && <span className="ml-1 rounded bg-sky-100 px-1 text-[10px] text-sky-700">Anuncio</span>}
                        {c.blocked && <span className="ml-1 rounded bg-red-100 px-1 text-[10px] text-red-700">Bloqueado</span>}
                      </p>
                      <p className="text-xs text-slate-500">+{c.waId}</p>
                    </td>
                    <td className="px-3 py-2 text-slate-600">{c.city ?? '—'}</td>
                    <td className="px-3 py-2">
                      {c.stage && (
                        <span className="rounded px-1.5 py-0.5 text-xs text-white" style={{ backgroundColor: c.stage.color }}>
                          {c.stage.name}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">
                        {c.tags.map((t) => (
                          <span key={t.id} className="rounded-full px-1.5 text-[10px] text-white" style={{ backgroundColor: t.color }}>
                            {t.name}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-slate-500">{c.lastInboundAt ? dateFmt.format(new Date(c.lastInboundAt)) : '—'}</td>
                    <td className="px-3 py-2 text-right">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setTemplateFor(c);
                          window.scrollTo({ top: 0 });
                        }}
                        disabled={c.blocked}
                        className="rounded-md border border-slate-200 px-2 py-1 text-xs hover:bg-white disabled:opacity-40"
                      >
                        📋 Plantilla
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex justify-between text-sm">
            <button disabled={page === 0} onClick={() => setPage((p) => p - 1)} className="rounded-md border border-slate-200 px-3 py-1 disabled:opacity-40">
              ← Anterior
            </button>
            <span className="text-slate-500">Página {page + 1}</span>
            <button disabled={!data.hasMore} onClick={() => setPage((p) => p + 1)} className="rounded-md border border-slate-200 px-3 py-1 disabled:opacity-40">
              Siguiente →
            </button>
          </div>
        </main>

        {selected && (
          <aside className="w-full max-w-sm shrink-0 overflow-y-auto border-l border-slate-200 bg-white max-md:fixed max-md:inset-0 max-md:z-40 max-md:max-w-none">
            <div className="flex justify-end px-4 pt-3">
              <button onClick={() => setSelected(null)} className="text-sm text-slate-500 hover:text-slate-800">
                Cerrar ✕
              </button>
            </div>
            <ContactPanel contactId={selected.id} onChanged={() => void load()} />
          </aside>
        )}
      </div>
      {toast && <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2 text-sm text-white shadow-lg">{toast}</div>}
    </div>
  );
}
