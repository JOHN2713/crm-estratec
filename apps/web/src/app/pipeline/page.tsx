'use client';

import { useCallback, useEffect, useState, type DragEvent } from 'react';
import { api, type Stage, type Tag } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';
import { ContactPanel } from '@/components/ContactPanel';

interface Card {
  id: string;
  waId: string;
  name: string | null;
  profileName: string | null;
  city: string | null;
  stageId: string | null;
  lastInboundAt: string | null;
  tags: Tag[];
  lastOrderTotal: number | null;
}

const dateFmt = new Intl.DateTimeFormat('es-EC', { day: '2-digit', month: 'short', timeZone: 'America/Guayaquil' });

export default function PipelinePage() {
  const session = useRequireSession();
  const [stages, setStages] = useState<Stage[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overStage, setOverStage] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<{ stages: Stage[]; cards: Card[] }>('/api/pipeline');
    setStages(r.stages);
    setCards(r.cards);
  }, []);
  useEffect(() => {
    if (session) void load();
  }, [session, load]);

  async function move(cardId: string, stageId: string) {
    const card = cards.find((c) => c.id === cardId);
    if (!card || card.stageId === stageId) return;
    setError(null);
    setCards((cs) => cs.map((c) => (c.id === cardId ? { ...c, stageId } : c))); // optimistic
    try {
      await api(`/api/contacts/${cardId}`, { method: 'PATCH', body: JSON.stringify({ pipelineStageId: stageId }) });
    } catch {
      setError('No se pudo mover el contacto. Intenta de nuevo.');
      void load();
    }
  }

  function onDrop(e: DragEvent, stageId: string) {
    e.preventDefault();
    const id = e.dataTransfer.getData('text/plain') || dragId;
    setOverStage(null);
    setDragId(null);
    if (id) void move(id, stageId);
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  return (
    <div className="flex h-screen flex-col">
      <AppHeader />
      <div className="flex min-h-0 flex-1">
        <main className="flex min-w-0 flex-1 flex-col px-4 py-4">
          <div className="mb-3">
            <h1 className="text-xl font-semibold">Embudo de ventas</h1>
            <p className="text-sm text-slate-500">Arrastra a un contacto para cambiarlo de etapa. En el celular, ábrelo y cambia la etapa en su ficha.</p>
          </div>
          {error && <p className="mb-2 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
          <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
            {stages.map((s) => {
              const col = cards.filter((c) => c.stageId === s.id);
              const total = col.reduce((sum, c) => sum + (c.lastOrderTotal ?? 0), 0);
              return (
                <section
                  key={s.id}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOverStage(s.id);
                  }}
                  onDragLeave={() => setOverStage((o) => (o === s.id ? null : o))}
                  onDrop={(e) => onDrop(e, s.id)}
                  className={`flex w-64 shrink-0 flex-col rounded-xl border bg-slate-50 ${overStage === s.id ? 'border-emerald-400 bg-emerald-50' : 'border-slate-200'}`}
                >
                  <header className="flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
                    <span className="flex items-center gap-2 text-sm font-medium">
                      <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: s.color }} />
                      {s.name}
                    </span>
                    <span className="text-xs text-slate-500">
                      {col.length}
                      {total > 0 && ` · $${total.toFixed(0)}`}
                    </span>
                  </header>
                  <ul className="flex-1 space-y-2 overflow-y-auto p-2">
                    {col.map((c) => (
                      <li
                        key={c.id}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData('text/plain', c.id);
                          setDragId(c.id);
                        }}
                        onDragEnd={() => setDragId(null)}
                        onClick={() => setSelected(c.id)}
                        className={`cursor-grab rounded-lg border border-slate-200 bg-white p-2 text-sm shadow-sm active:cursor-grabbing ${dragId === c.id ? 'opacity-50' : ''}`}
                      >
                        <p className="truncate font-medium">{c.name ?? c.profileName ?? `+${c.waId}`}</p>
                        <p className="text-xs text-slate-500">
                          {c.city ?? `+${c.waId}`}
                          {c.lastInboundAt && ` · ${dateFmt.format(new Date(c.lastInboundAt))}`}
                        </p>
                        {(c.tags.length > 0 || c.lastOrderTotal) && (
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {c.lastOrderTotal != null && <span className="rounded bg-emerald-100 px-1 text-[10px] text-emerald-800">${c.lastOrderTotal.toFixed(2)}</span>}
                            {c.tags.map((t) => (
                              <span key={t.id} className="rounded-full px-1.5 text-[10px] text-white" style={{ backgroundColor: t.color }}>
                                {t.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </li>
                    ))}
                    {col.length === 0 && <li className="px-2 py-6 text-center text-xs text-slate-400">Suelta aquí</li>}
                  </ul>
                </section>
              );
            })}
          </div>
        </main>
        {selected && (
          <aside className="w-full max-w-sm shrink-0 overflow-y-auto border-l border-slate-200 bg-white max-md:fixed max-md:inset-0 max-md:z-40 max-md:max-w-none">
            <div className="flex justify-end px-4 pt-3">
              <button onClick={() => setSelected(null)} className="text-sm text-slate-500 hover:text-slate-800">
                Cerrar ✕
              </button>
            </div>
            <ContactPanel contactId={selected} onChanged={() => void load()} />
          </aside>
        )}
      </div>
    </div>
  );
}
