'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Campaign, type Product } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';

type Draft = Omit<Campaign, 'id' | 'productName' | 'contacts' | 'orders'> & { id?: string };

const EMPTY: Draft = { name: '', source: 'tiktok', matchType: 'code', matchValue: '', productId: null, angle: '', isActive: true };

const SOURCE = { meta: 'Facebook / Instagram', tiktok: 'TikTok', other: 'Otro' } as const;
const MATCH = {
  ad_id: 'ID del anuncio (Meta)',
  code: 'Código en el mensaje',
  keyword: 'Palabras del título del anuncio (Meta)',
} as const;

const HELP: Record<Draft['matchType'], string> = {
  code: 'Pon un código corto en el mensaje precargado del anuncio, por ejemplo: "Hola, quiero el reloj X9 #TT01". Aquí escribe solo el código: #TT01. Es la única forma para TikTok.',
  ad_id: 'En el Administrador de anuncios de Meta, copia el ID del anuncio (Click to WhatsApp). WhatsApp nos lo envía automáticamente cuando el cliente escribe.',
  keyword: 'Palabras que aparecen en el título del anuncio de Meta. Todas deben estar presentes. Úsalo si no tienes el ID.',
};

export default function CampaignsPage() {
  const session = useRequireSession();
  const [rows, setRows] = useState<Campaign[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => setRows(await api<Campaign[]>('/api/campaigns')), []);
  useEffect(() => {
    if (!session) return;
    void load();
    api<Product[]>('/api/products').then(setProducts).catch(() => {});
  }, [session, load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setError(null);
    const { id, ...body } = draft;
    try {
      await api(id ? `/api/campaigns/${id}` : '/api/campaigns', {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify({ ...body, productId: body.productId || null, angle: body.angle || null }),
      });
      setDraft(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo guardar');
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  const input = 'mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm';

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-4 px-4 py-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold">Campañas</h1>
            <p className="text-sm text-slate-500">
              Conecta cada anuncio con su producto para que el agente de IA sepa qué vio el cliente y cómo venderle.
            </p>
          </div>
          <button onClick={() => setDraft(EMPTY)} className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700">
            + Nueva campaña
          </button>
        </div>

        {draft && (
          <form onSubmit={save} className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-2">
            <label className="text-sm sm:col-span-2">
              <span className="font-medium">Nombre</span>
              <input required minLength={2} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Impresora E300 — TikTok diciembre" className={input} />
            </label>
            <label className="text-sm">
              <span className="font-medium">Plataforma</span>
              <select
                value={draft.source}
                onChange={(e) => {
                  const source = e.target.value as Draft['source'];
                  setDraft({ ...draft, source, matchType: source === 'tiktok' ? 'code' : draft.matchType });
                }}
                className={input}
              >
                {Object.entries(SOURCE).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="font-medium">Cómo reconocerla</span>
              <select value={draft.matchType} onChange={(e) => setDraft({ ...draft, matchType: e.target.value as Draft['matchType'] })} className={input}>
                {Object.entries(MATCH)
                  .filter(([k]) => draft.source !== 'tiktok' || k === 'code')
                  .map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
              </select>
            </label>
            <label className="text-sm sm:col-span-2">
              <span className="font-medium">{MATCH[draft.matchType]}</span>
              <input required minLength={2} value={draft.matchValue} onChange={(e) => setDraft({ ...draft, matchValue: e.target.value })} placeholder={draft.matchType === 'code' ? '#TT01' : draft.matchType === 'ad_id' ? '120210000000000' : 'impresora portatil'} className={`${input} font-mono`} />
              <span className="mt-1 block text-xs text-slate-500">{HELP[draft.matchType]}</span>
            </label>
            <label className="text-sm">
              <span className="font-medium">Producto del anuncio</span>
              <select value={draft.productId ?? ''} onChange={(e) => setDraft({ ...draft, productId: e.target.value || null })} className={input}>
                <option value="">— Ninguno —</option>
                {products.filter((p) => p.isActive).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (${p.price.toFixed(2)})
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} />
              Activa
            </label>
            <label className="text-sm sm:col-span-2">
              <span className="font-medium">Enfoque de venta para el agente</span>
              <textarea
                rows={3}
                maxLength={1000}
                value={draft.angle ?? ''}
                onChange={(e) => setDraft({ ...draft, angle: e.target.value })}
                placeholder="Ej.: el anuncio promete envío gratis y 2x1 hasta el domingo. Destaca que imprime sin tinta desde el celular. Público: emprendedores."
                className={input}
              />
            </label>
            {error && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 sm:col-span-2">{error}</p>}
            <div className="flex justify-end gap-2 sm:col-span-2">
              <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">
                Cancelar
              </button>
              <button disabled={busy} className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                {busy ? 'Guardando…' : 'Guardar'}
              </button>
            </div>
          </form>
        )}

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Campaña</th>
                <th className="px-3 py-2">Se reconoce por</th>
                <th className="px-3 py-2">Producto</th>
                <th className="px-3 py-2">Contactos</th>
                <th className="px-3 py-2">Pedidos</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-slate-500">
                    Aún no hay campañas. Crea una por cada anuncio que envíe clientes a WhatsApp.
                  </td>
                </tr>
              )}
              {rows.map((c) => (
                <tr key={c.id} className={`border-t border-slate-100 ${c.isActive ? '' : 'opacity-50'}`}>
                  <td className="px-3 py-2">
                    <p className="font-medium">{c.name}</p>
                    <p className="text-xs text-slate-500">{SOURCE[c.source]}</p>
                  </td>
                  <td className="px-3 py-2">
                    <span className="font-mono text-xs">{c.matchValue}</span>
                    <p className="text-xs text-slate-500">{MATCH[c.matchType]}</p>
                  </td>
                  <td className="px-3 py-2">{c.productName ?? '—'}</td>
                  <td className="px-3 py-2">{c.contacts}</td>
                  <td className="px-3 py-2">{c.orders}</td>
                  <td className="px-3 py-2 text-right">
                    <button
                      onClick={() => setDraft({ id: c.id, name: c.name, source: c.source, matchType: c.matchType, matchValue: c.matchValue, productId: c.productId, angle: c.angle ?? '', isActive: c.isActive })}
                      className="rounded-md border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50"
                    >
                      Editar
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </main>
    </div>
  );
}
