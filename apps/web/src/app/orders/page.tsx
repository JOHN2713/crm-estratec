'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type OrderRow, type OrderStatus, type Product, type ShippingQuote } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';

const STATUS: Record<OrderStatus, { label: string; style: string }> = {
  pending_confirmation: { label: 'Por aprobar', style: 'bg-amber-100 text-amber-800' },
  confirmed: { label: 'Confirmado', style: 'bg-sky-100 text-sky-800' },
  shipped: { label: 'Enviado', style: 'bg-indigo-100 text-indigo-800' },
  delivered: { label: 'Entregado', style: 'bg-emerald-100 text-emerald-800' },
  rejected: { label: 'Rechazado por el cliente', style: 'bg-red-100 text-red-700' },
  cancelled: { label: 'Cancelado', style: 'bg-slate-100 text-slate-600' },
};

const DROPI: Record<string, string> = {
  not_configured: 'Dropi no conectado',
  not_connected: 'Dropi desconectado',
  pending_mapping: 'Producto sin vincular a Dropi',
  pending_send: 'Listo para Dropi',
  error: 'Error en Dropi',
  unknown: 'Respuesta dudosa de Dropi',
};

const dateFmt = new Intl.DateTimeFormat('es-EC', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/Guayaquil',
});

type OrderDraft = {
  id?: string;
  waId: string;
  customerName: string;
  productId: string;
  quantity: string;
  province: string;
  city: string;
  address: string;
  notes: string;
};

const emptyDraft: OrderDraft = { waId: '', customerName: '', productId: '', quantity: '1', province: '', city: '', address: '', notes: '' };

export default function OrdersPage() {
  const session = useRequireSession();
  const isAdmin = (session?.user as { role?: string } | undefined)?.role === 'admin';
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const [filter, setFilter] = useState<'pending' | 'all'>('all');
  const [flash, setFlash] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => setRows(await api<OrderRow[]>('/api/orders')), []);
  useEffect(() => {
    if (session) void load();
  }, [session, load]);
  useEffect(() => {
    if (isAdmin) void api<Product[]>('/api/products').then(setProducts).catch(() => {});
  }, [isAdmin]);

  async function saveDraft(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setBusyId(draft.id ?? 'new');
    setFlash(null);
    const body = JSON.stringify({
      ...(draft.id ? {} : { waId: draft.waId }),
      customerName: draft.customerName,
      productId: draft.productId,
      quantity: Number(draft.quantity),
      province: draft.province || null,
      city: draft.city,
      address: draft.address,
      notes: draft.notes || null,
    });
    try {
      if (draft.id) {
        await api(`/api/orders/${draft.id}`, { method: 'PUT', body });
        setFlash({ kind: 'ok', text: 'Pedido actualizado.' });
      } else {
        await api('/api/orders', { method: 'POST', body });
        setFlash({ kind: 'ok', text: 'Pedido creado y confirmado. Ya puedes enviarlo a Dropi.' });
      }
      setDraft(null);
      await load();
    } catch (err) {
      setFlash({ kind: 'error', text: err instanceof ApiError ? err.message : 'No se pudo guardar el pedido' });
    } finally {
      setBusyId(null);
    }
  }

  async function removeOrder(o: OrderRow['order']) {
    if (!confirm(`¿Eliminar el pedido #${o.number} de ${o.customerName}? Esta acción no se puede deshacer.`)) return;
    setBusyId(o.id);
    setFlash(null);
    try {
      await api(`/api/orders/${o.id}`, { method: 'DELETE' });
      setFlash({ kind: 'ok', text: `Pedido #${o.number} eliminado.` });
      await load();
    } catch (err) {
      setFlash({ kind: 'error', text: err instanceof ApiError ? err.message : 'No se pudo eliminar el pedido' });
    } finally {
      setBusyId(null);
    }
  }

  function editOrder({ order: o, contact: c }: OrderRow) {
    setDraft({
      id: o.id,
      waId: `+${c.waId}`,
      customerName: o.customerName,
      productId: products.find((p) => p.name === o.productName)?.id ?? '',
      quantity: String(o.quantity),
      province: o.province ?? '',
      city: o.city,
      address: o.address,
      notes: o.notes ?? '',
    });
    setFlash(null);
  }

  async function setStatus(id: string, status: OrderStatus) {
    setFlash(null);
    setRows((rs) => rs.map((r) => (r.order.id === id ? { ...r, order: { ...r.order, status } } : r)));
    try {
      await api(`/api/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    } catch {
      setFlash({ kind: 'error', text: 'No se pudo cambiar el estado del pedido. Intenta de nuevo.' });
      void load();
    }
  }

  // carrier picked per pending order (default: cheapest quoted)
  const [carrierPick, setCarrierPick] = useState<Record<string, number>>({});
  const usable = (q: ShippingQuote[] | null) => (q ?? []).filter((x) => x.cost != null && x.carrierId != null);

  async function quote(id: string) {
    setBusyId(id);
    setFlash(null);
    try {
      const r = await api<{ message: string }>(`/api/orders/${id}/quote`, { method: 'POST' });
      setFlash({ kind: 'ok', text: r.message });
    } catch (e) {
      setFlash({ kind: 'error', text: e instanceof ApiError ? e.message : 'No se pudo cotizar' });
    } finally {
      setBusyId(null);
      await load();
    }
  }

  async function review(id: string, decision: 'approve' | 'reject', carrierId?: number) {
    if (decision === 'reject' && !confirm('¿Rechazar este pedido? La conversación con el cliente quedará asignada a ti para que le escribas.')) return;
    setBusyId(id);
    setFlash(null);
    try {
      const r = await api<{ message: string }>(`/api/orders/${id}/${decision}`, {
        method: 'POST',
        body: JSON.stringify(decision === 'approve' && carrierId ? { carrierId } : {}),
      });
      setFlash({ kind: 'ok', text: r.message.replace(/\*/g, '') });
      await load();
    } catch (e) {
      setFlash({ kind: 'error', text: e instanceof ApiError ? e.message : 'No se pudo completar' });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function sendToDropi(id: string) {
    if (!confirm('Esto crea la orden REAL en Dropi (guía y envío). ¿Continuar?')) return;
    setBusyId(id);
    setFlash(null);
    try {
      const r = await api<{ message: string }>(`/api/orders/${id}/send-dropi`, { method: 'POST' });
      setFlash({ kind: 'ok', text: r.message });
    } catch (e) {
      setFlash({ kind: 'error', text: e instanceof ApiError ? e.message : 'No se pudo enviar a Dropi' });
    } finally {
      setBusyId(null);
      await load();
    }
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  const pending = rows.filter((r) => r.order.status === 'pending_confirmation').length;
  const visible = filter === 'pending' ? rows.filter((r) => r.order.status === 'pending_confirmation') : rows;

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 space-y-4 px-4 py-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="text-xl font-semibold">Pedidos</h1>
            <p className="text-sm text-slate-500">
              El agente registra el pedido como “Por aprobar” y avisa a los asesores por WhatsApp. Puedes aprobarlo desde aquí o con el botón del mensaje.
            </p>
          </div>
          <div className="flex gap-1 text-xs">
            {isAdmin && (
              <button onClick={() => { setDraft(draft ? null : emptyDraft); setFlash(null); }} className="rounded-full bg-emerald-600 px-3 py-1 text-white hover:bg-emerald-700">
                {draft ? 'Cerrar formulario' : '+ Nuevo pedido'}
              </button>
            )}
            <button onClick={() => setFilter('pending')} className={`rounded-full px-3 py-1 ${filter === 'pending' ? 'bg-amber-500 text-white' : 'bg-slate-100'}`}>
              Por aprobar ({pending})
            </button>
            <button onClick={() => setFilter('all')} className={`rounded-full px-3 py-1 ${filter === 'all' ? 'bg-emerald-600 text-white' : 'bg-slate-100'}`}>
              Todos
            </button>
          </div>
        </div>
        {flash && <p className={`rounded-md px-3 py-2 text-sm ${flash.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{flash.text}</p>}

        {draft && isAdmin && (
          <form onSubmit={saveDraft} className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-3">
            <h2 className="text-sm font-semibold sm:col-span-2 lg:col-span-3">{draft.id ? `Editar pedido #${rows.find((r) => r.order.id === draft.id)?.order.number ?? ''}` : 'Nuevo pedido manual'}</h2>
            {!draft.id && (
              <label className="text-sm">
                <span className="font-medium">WhatsApp del cliente</span>
                <input required value={draft.waId} onChange={(e) => setDraft({ ...draft, waId: e.target.value })} placeholder="0999 999 999" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
            )}
            <label className="text-sm">
              <span className="font-medium">Nombre del cliente</span>
              <input required minLength={2} value={draft.customerName} onChange={(e) => setDraft({ ...draft, customerName: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Producto</span>
              <select required value={draft.productId} onChange={(e) => setDraft({ ...draft, productId: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
                <option value="">Elige un producto…</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · ${p.price.toFixed(2)}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="font-medium">Cantidad</span>
              <input required type="number" min={1} max={999} value={draft.quantity} onChange={(e) => setDraft({ ...draft, quantity: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Provincia</span>
              <input value={draft.province} onChange={(e) => setDraft({ ...draft, province: e.target.value })} placeholder="Guayas" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Ciudad</span>
              <input required minLength={2} value={draft.city} onChange={(e) => setDraft({ ...draft, city: e.target.value })} placeholder="Guayaquil" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm sm:col-span-2">
              <span className="font-medium">Dirección de entrega</span>
              <input required minLength={4} value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm">
              <span className="font-medium">Notas (opcional)</span>
              <input value={draft.notes} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
            </label>
            <div className="flex items-end justify-end gap-2 sm:col-span-2 lg:col-span-3">
              <button type="button" onClick={() => setDraft(null)} className="rounded-md border border-slate-200 px-3 py-2 text-sm hover:bg-slate-50">
                Cancelar
              </button>
              <button type="submit" disabled={busyId !== null} className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                {busyId ? 'Guardando…' : draft.id ? 'Guardar cambios' : 'Crear pedido'}
              </button>
            </div>
          </form>
        )}
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[900px] text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Fecha</th>
                <th className="px-3 py-2">Cliente</th>
                <th className="px-3 py-2">Producto</th>
                <th className="px-3 py-2">Total</th>
                <th className="px-3 py-2">Entrega</th>
                <th className="px-3 py-2">Estado</th>
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-slate-500">
                    {filter === 'pending' ? 'No hay pedidos por aprobar.' : 'Todavía no hay pedidos.'}
                  </td>
                </tr>
              )}
              {visible.map(({ order: o, contact: c }) => (
                <tr key={o.id} className={`border-t border-slate-100 align-top ${o.status === 'pending_confirmation' ? 'bg-amber-50/40' : ''}`}>
                  <td className="px-3 py-2 font-medium">{o.number}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-slate-600">{dateFmt.format(new Date(o.createdAt))}</td>
                  <td className="px-3 py-2">
                    <p>{o.customerName}</p>
                    <p className="text-xs text-slate-500">+{c.waId}</p>
                  </td>
                  <td className="px-3 py-2">
                    {o.quantity} × {o.productName}
                    {o.createdByType === 'bot' && <span className="ml-1 text-xs" title="Registrado por el bot">🤖</span>}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-medium">${o.total.toFixed(2)}</td>
                  <td className="max-w-xs px-3 py-2">
                    <p>{[o.city, o.province].filter(Boolean).join(', ')}</p>
                    <p className="text-xs text-slate-500">{o.address}</p>
                    {o.notes && <p className="text-xs text-slate-400">{o.notes}</p>}
                  </td>
                  <td className="space-y-1 px-3 py-2">
                    {o.status === 'pending_confirmation' ? (
                      <div className="flex min-w-[190px] flex-col gap-1">
                        {usable(o.shippingQuotes).length > 0 ? (
                          <select
                            value={carrierPick[o.id] ?? usable(o.shippingQuotes)[0]!.carrierId!}
                            onChange={(e) => setCarrierPick((s) => ({ ...s, [o.id]: Number(e.target.value) }))}
                            className="rounded border border-slate-300 px-1 py-1 text-xs"
                            title="Transportadora para el envío"
                          >
                            {usable(o.shippingQuotes).map((q, i) => (
                              <option key={q.carrierId} value={q.carrierId!}>
                                🚚 {q.carrier} · ${q.cost!.toFixed(2)}
                                {i === 0 ? ' (más barata)' : ''}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <p className="text-[10px] text-slate-500">
                            {o.shippingQuotedAt ? 'Ninguna transportadora cotizó.' : 'Sin cotización de envío.'}
                          </p>
                        )}
                        {(o.shippingQuotes ?? [])
                          .filter((q) => q.cost == null && q.error)
                          .map((q) => (
                            <p key={q.carrier} className="text-[10px] text-slate-400" title={q.error!}>
                              {q.carrier}: no disponible
                            </p>
                          ))}
                        <button
                          disabled={busyId === o.id}
                          onClick={() => void quote(o.id)}
                          className="rounded-md border border-slate-200 px-2 py-0.5 text-[11px] hover:bg-slate-50 disabled:opacity-50"
                        >
                          {o.shippingQuotedAt ? '↻ Actualizar cotización' : '🚚 Cotizar envío'}
                        </button>
                        <button
                          disabled={busyId === o.id}
                          onClick={() => void review(o.id, 'approve', carrierPick[o.id] ?? usable(o.shippingQuotes)[0]?.carrierId ?? undefined)}
                          className="rounded-md bg-emerald-600 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                        >
                          ✅ Aprobar
                        </button>
                        <button
                          disabled={busyId === o.id}
                          onClick={() => void review(o.id, 'reject')}
                          className="rounded-md border border-red-200 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
                        >
                          ❌ Rechazar
                        </button>
                        {isAdmin && (
                          <button
                            disabled={busyId === o.id}
                            onClick={() => editOrder({ order: o, contact: c })}
                            className="rounded-md border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50"
                          >
                            ✏️ Editar
                          </button>
                        )}
                      </div>
                    ) : (
                      <select
                        value={o.status}
                        onChange={(e) => void setStatus(o.id, e.target.value as OrderStatus)}
                        className={`rounded px-1.5 py-1 text-xs ${STATUS[o.status].style}`}
                      >
                        {(Object.keys(STATUS) as OrderStatus[])
                          .filter((s) => s !== 'pending_confirmation')
                          .map((s) => (
                            <option key={s} value={s}>
                              {STATUS[s].label}
                            </option>
                          ))}
                      </select>
                    )}
                    {o.status !== 'pending_confirmation' && o.shippingCarrier && (
                      <p className="text-[10px] text-slate-600">
                        🚚 {o.shippingCarrier}
                        {o.shippingCost != null && ` · $${o.shippingCost.toFixed(2)}`}
                      </p>
                    )}
                    {o.dropiOrderId ? (
                      <p className="text-[10px] text-sky-700">
                        Dropi #{o.dropiOrderId} · {o.dropiStatus}
                      </p>
                    ) : (
                      o.dropiStatus && <p className="text-[10px] text-slate-500">{DROPI[o.dropiStatus] ?? o.dropiStatus}</p>
                    )}
                    {o.dropiError && !o.dropiOrderId && <p className="max-w-[220px] text-[10px] text-red-600">{o.dropiError}</p>}
                    {o.status === 'confirmed' && !o.dropiOrderId && (
                      <button
                        disabled={busyId === o.id}
                        onClick={() => void sendToDropi(o.id)}
                        className="rounded-md border border-sky-300 px-2 py-0.5 text-[11px] text-sky-800 hover:bg-sky-50 disabled:opacity-50"
                      >
                        {o.dropiStatus === 'unknown' ? 'Reintentar (revisa Dropi antes)' : 'Enviar a Dropi'}
                      </button>
                    )}
                    {isAdmin && !o.dropiOrderId && (
                      <button
                        disabled={busyId === o.id}
                        onClick={() => void removeOrder(o)}
                        className="rounded-md border border-red-200 px-2 py-0.5 text-[11px] text-red-700 hover:bg-red-50 disabled:opacity-50"
                      >
                        🗑 Eliminar
                      </button>
                    )}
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
