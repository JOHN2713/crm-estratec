'use client';

import { useState, type FormEvent } from 'react';
import { api, ApiError, type DropiProduct } from '@/lib/api';

/** Short label for a Dropi variation (they have no name, only attributes). */
function variationLabel(v: Record<string, unknown>): string {
  const attrs = v.attributes ?? v.attribute_values ?? v.values;
  const text = Array.isArray(attrs)
    ? attrs
        .map((a) => (typeof a === 'object' && a ? Object.values(a as Record<string, unknown>).filter((x) => typeof x === 'string').join(': ') : String(a)))
        .join(' · ')
    : typeof attrs === 'object' && attrs
      ? Object.values(attrs as Record<string, unknown>).join(' · ')
      : '';
  return `#${String(v.id)}${text ? ` — ${text}` : ''}${v.stock != null ? ` (stock ${String(v.stock)})` : ''}`;
}

/** Search Dropi's catalog and create linked products in the CRM. */
export function DropiImport({ onImported }: { onImported: () => void }) {
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<DropiProduct[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [choice, setChoice] = useState<Record<number, { price: string; variationId: string }>>({});

  async function find(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ items: DropiProduct[] }>(`/api/integrations/dropi/products?search=${encodeURIComponent(search)}`);
      setItems(r.items);
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Dropi no respondió' });
    } finally {
      setBusy(false);
    }
  }

  async function importProduct(p: DropiProduct) {
    const c = choice[p.id] ?? { price: String(p.suggestedPrice || ''), variationId: '' };
    const price = Number(c.price.replace(',', '.'));
    if (!(price > 0)) return setMsg({ kind: 'error', text: 'Escribe el precio de venta al cliente.' });
    if (p.variations.length && !c.variationId) return setMsg({ kind: 'error', text: 'Este producto tiene variantes: elige cuál vendes.' });
    setBusy(true);
    try {
      const r = await api<{ imageNote: string | null }>('/api/integrations/dropi/import', {
        method: 'POST',
        body: JSON.stringify({
          dropiProductId: p.id,
          dropiVariationId: c.variationId ? Number(c.variationId) : null,
          name: p.name,
          price,
          imageUrl: p.imageUrl,
        }),
      });
      setMsg({ kind: 'ok', text: `“${p.name}” importado y vinculado a Dropi.${r.imageNote ? ` ${r.imageNote}` : ''}` });
      onImported();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'No se pudo importar' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-sky-200 bg-white p-4 shadow-sm">
      <form onSubmit={find} className="flex gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar en Dropi: impresora, reloj, audífonos…" className="flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm" />
        <button disabled={busy} className="rounded-md bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-700 disabled:opacity-50">
          {busy ? 'Buscando…' : 'Buscar'}
        </button>
      </form>
      <p className="text-xs text-slate-500">
        El precio de venta es lo que paga el cliente al recibir (Dropi te sugiere uno). Al aprobar un pedido, el CRM crea la orden en Dropi con este producto y ese precio.
      </p>
      {msg && <p className={`rounded-md px-3 py-2 text-sm ${msg.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{msg.text}</p>}
      {items && items.length === 0 && <p className="text-sm text-slate-500">Sin resultados en Dropi.</p>}
      <ul className="divide-y divide-slate-100">
        {items?.map((p) => {
          const c = choice[p.id] ?? { price: String(p.suggestedPrice || ''), variationId: '' };
          const set = (patch: Partial<typeof c>) => setChoice((s) => ({ ...s, [p.id]: { ...c, ...patch } }));
          return (
            <li key={p.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
              <div className="h-12 w-12 shrink-0 overflow-hidden rounded bg-slate-100">
                {p.imageUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={p.imageUrl} alt="" className="h-full w-full object-cover" />
                )}
              </div>
              <div className="min-w-[200px] flex-1">
                <p className="font-medium">{p.name}</p>
                <p className="text-xs text-slate-500">
                  Dropi #{p.id} · costo ${p.salePrice.toFixed(2)} · sugerido ${p.suggestedPrice.toFixed(2)}
                  {p.stock != null && ` · stock ${p.stock}`}
                </p>
                {p.variations.length > 0 && (
                  <select value={c.variationId} onChange={(e) => set({ variationId: e.target.value })} className="mt-1 w-full rounded border border-slate-200 px-1 py-1 text-xs">
                    <option value="">Elige la variante…</option>
                    {p.variations.map((v) => (
                      <option key={String(v.id)} value={String(v.id)}>
                        {variationLabel(v)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <label className="text-xs">
                Precio de venta $
                <input value={c.price} onChange={(e) => set({ price: e.target.value })} inputMode="decimal" className="ml-1 w-20 rounded border border-slate-300 px-1.5 py-1" />
              </label>
              <button onClick={() => void importProduct(p)} disabled={busy} className="rounded-md border border-sky-300 px-2 py-1 text-xs text-sky-800 hover:bg-sky-50 disabled:opacity-50">
                Importar
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
