'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { API_URL, api, ApiError, uploadFile, type Product } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';
import { DropiImport } from '@/components/DropiImport';

type Draft = {
  id?: string;
  name: string;
  description: string;
  price: string;
  sku: string;
  sortOrder: string;
  isActive: boolean;
  imageKey: string | null;
  imageMime: string | null;
  dropiProductId: string;
  dropiVariationId: string;
};

const empty: Draft = {
  name: '',
  description: '',
  price: '',
  sku: '',
  sortOrder: '0',
  isActive: true,
  imageKey: null,
  imageMime: null,
  dropiProductId: '',
  dropiVariationId: '',
};

const toDraft = (p: Product): Draft => ({
  id: p.id,
  name: p.name,
  description: p.description ?? '',
  price: String(p.price),
  sku: p.sku ?? '',
  sortOrder: String(p.sortOrder),
  isActive: p.isActive,
  imageKey: p.imageKey,
  imageMime: p.imageMime,
  dropiProductId: p.dropiProductId ? String(p.dropiProductId) : '',
  dropiVariationId: p.dropiVariationId ? String(p.dropiVariationId) : '',
});

export default function ProductsPage() {
  const session = useRequireSession();
  const isAdmin = (session?.user as { role?: string } | undefined)?.role === 'admin';
  const [products, setProducts] = useState<Product[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);

  const load = useCallback(async () => setProducts(await api<Product[]>('/api/products')), []);
  useEffect(() => {
    if (session) void load();
  }, [session, load]);

  async function remove(p: Product) {
    if (!confirm(`¿Eliminar "${p.name}"? Los pedidos ya registrados conservan su nombre y precio.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/products/${p.id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo eliminar el producto');
    } finally {
      setBusy(false);
    }
  }

  function edit(d: Draft) {
    setDraft(d);
    setError(null);
    setPreview(d.id && d.imageKey ? `${API_URL}/api/products/${d.id}/image?v=${encodeURIComponent(d.imageKey)}` : null);
  }

  async function onImage(file: File | undefined) {
    if (!file || !draft) return;
    if (!['image/jpeg', 'image/png'].includes(file.type)) {
      setError('La foto debe ser JPG o PNG (es lo que acepta WhatsApp).');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const up = await uploadFile(file);
      setDraft({ ...draft, imageKey: up.key, imageMime: up.mime });
      setPreview(URL.createObjectURL(file));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'No se pudo subir la foto');
    } finally {
      setBusy(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setError(null);
    const body = JSON.stringify({
      name: draft.name,
      description: draft.description || null,
      price: Number(draft.price.replace(',', '.')),
      sku: draft.sku || null,
      sortOrder: Number(draft.sortOrder) || 0,
      isActive: draft.isActive,
      imageKey: draft.imageKey,
      imageMime: draft.imageMime,
      dropiProductId: draft.dropiProductId ? Number(draft.dropiProductId) : null,
      dropiVariationId: draft.dropiVariationId ? Number(draft.dropiVariationId) : null,
    });
    try {
      if (draft.id) await api(`/api/products/${draft.id}`, { method: 'PUT', body });
      else await api('/api/products', { method: 'POST', body });
      setDraft(null);
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? 'Revisa los datos: nombre (mín. 2 letras) y precio mayor a 0.' : 'No se pudo guardar');
    } finally {
      setBusy(false);
    }
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-4 px-4 py-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold">Productos</h1>
            <p className="text-sm text-slate-500">El bot muestra los productos activos, en este orden, con foto y precio.</p>
          </div>
          <button onClick={() => setShowImport((v) => !v)} className="rounded-md border border-sky-300 px-3 py-2 text-sm text-sky-800 hover:bg-sky-50">
            {showImport ? 'Cerrar importador' : '⇣ Importar de Dropi'}
          </button>
          <button onClick={() => edit(empty)} className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700">
            + Nuevo producto
          </button>
        </div>

        {showImport && <DropiImport onImported={() => void load()} />}

        {error && !draft && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {draft && (
          <form onSubmit={save} className="grid gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm md:grid-cols-[180px_1fr]">
            <div className="space-y-2">
              <div className="flex aspect-square items-center justify-center overflow-hidden rounded-lg bg-slate-100 text-xs text-slate-400">
                {preview ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={preview} alt="" className="h-full w-full object-cover" />
                ) : (
                  'Sin foto'
                )}
              </div>
              <label className="block cursor-pointer rounded-md border border-slate-200 px-2 py-1.5 text-center text-xs hover:bg-slate-50">
                {draft.imageKey ? 'Cambiar foto' : 'Subir foto (JPG/PNG)'}
                <input type="file" accept="image/jpeg,image/png" className="hidden" onChange={(e) => void onImage(e.target.files?.[0])} />
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm sm:col-span-2">
                <span className="font-medium">Nombre</span>
                <input required minLength={2} maxLength={120} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="text-sm">
                <span className="font-medium">Precio (USD)</span>
                <input required inputMode="decimal" value={draft.price} onChange={(e) => setDraft({ ...draft, price: e.target.value })} placeholder="29.99" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="text-sm">
                <span className="font-medium">SKU (opcional)</span>
                <input value={draft.sku} onChange={(e) => setDraft({ ...draft, sku: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="text-sm sm:col-span-2">
                <span className="font-medium">Descripción</span>
                <textarea rows={3} maxLength={1000} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="Beneficios, medidas, colores…" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="text-sm">
                <span className="font-medium">Orden en el catálogo</span>
                <input type="number" min={0} value={draft.sortOrder} onChange={(e) => setDraft({ ...draft, sortOrder: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} />
                Activo (visible para el bot)
              </label>
              <label className="text-sm">
                <span className="font-medium">ID del producto en Dropi</span>
                <input inputMode="numeric" value={draft.dropiProductId} onChange={(e) => setDraft({ ...draft, dropiProductId: e.target.value.replace(/\D/g, '') })} placeholder="173261" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 font-mono" />
                <span className="text-xs text-slate-500">Sin esto, los pedidos aprobados no se pueden crear en Dropi.</span>
              </label>
              <label className="text-sm">
                <span className="font-medium">ID de variante (si tiene)</span>
                <input inputMode="numeric" value={draft.dropiVariationId} onChange={(e) => setDraft({ ...draft, dropiVariationId: e.target.value.replace(/\D/g, '') })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 font-mono" />
              </label>
              {error && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 sm:col-span-2">{error}</p>}
              <div className="flex justify-end gap-2 sm:col-span-2">
                <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">
                  Cancelar
                </button>
                <button type="submit" disabled={busy} className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                  {busy ? 'Guardando…' : 'Guardar'}
                </button>
              </div>
            </div>
          </form>
        )}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {products.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-12 text-center text-sm text-slate-500 sm:col-span-2 lg:col-span-3">
              Aún no hay productos. Crea el primero para que el bot pueda mostrarlo.
            </div>
          )}
          {products.map((p) => (
            <article key={p.id} className={`flex flex-col overflow-hidden rounded-xl border bg-white shadow-sm ${p.isActive ? 'border-slate-200' : 'border-slate-200 opacity-70'}`}>
              <div className="relative aspect-[4/3] bg-slate-100">
                {p.imageKey ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={`${API_URL}/api/products/${p.id}/image?v=${encodeURIComponent(p.imageKey)}`} alt={p.name} className="h-full w-full object-cover" />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-slate-400">Sin foto</div>
                )}
                <span className={`absolute right-2 top-2 rounded-full px-2 py-0.5 text-[11px] font-medium ${p.isActive ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>
                  {p.isActive ? 'Activo' : 'Inactivo'}
                </span>
              </div>
              <div className="flex flex-1 flex-col gap-1.5 p-3">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="min-w-0 flex-1 font-medium leading-snug">{p.name}</h3>
                  <p className="whitespace-nowrap font-semibold text-emerald-700">${p.price.toFixed(2)}</p>
                </div>
                <p className="line-clamp-2 min-h-8 text-xs text-slate-500" title={p.description ?? undefined}>
                  {p.description || 'Sin descripción'}
                </p>
                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  {p.dropiProductId ? (
                    <span className="rounded bg-sky-100 px-1.5 py-0.5 text-sky-700">Dropi #{p.dropiProductId}</span>
                  ) : (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-amber-800">sin vincular a Dropi</span>
                  )}
                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">orden {p.sortOrder}</span>
                  {p.sku && <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-500">{p.sku}</span>}
                </div>
                <div className="mt-auto flex gap-2 pt-2">
                  <button onClick={() => edit(toDraft(p))} className="flex-1 rounded-md border border-slate-200 px-2 py-1.5 text-xs font-medium hover:bg-slate-50">
                    ✏️ Editar
                  </button>
                  {isAdmin && (
                    <button disabled={busy} onClick={() => void remove(p)} className="rounded-md border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                      🗑
                    </button>
                  )}
                </div>
              </div>
            </article>
          ))}
        </div>
      </main>
    </div>
  );
}
