'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, type OrderRow, type OrderStatus } from '@/lib/api';
import { AppHeader, useRequireSession } from '@/components/AppHeader';

const STATUS: Record<OrderStatus, { label: string; style: string }> = {
  pending_confirmation: { label: 'Por confirmar', style: 'bg-amber-100 text-amber-800' },
  confirmed: { label: 'Confirmado', style: 'bg-sky-100 text-sky-800' },
  shipped: { label: 'Enviado', style: 'bg-indigo-100 text-indigo-800' },
  delivered: { label: 'Entregado', style: 'bg-emerald-100 text-emerald-800' },
  rejected: { label: 'Rechazado', style: 'bg-red-100 text-red-700' },
  cancelled: { label: 'Cancelado', style: 'bg-slate-100 text-slate-600' },
};

const dateFmt = new Intl.DateTimeFormat('es-EC', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'America/Guayaquil',
});

export default function OrdersPage() {
  const session = useRequireSession();
  const [rows, setRows] = useState<OrderRow[]>([]);

  const load = useCallback(async () => setRows(await api<OrderRow[]>('/api/orders')), []);
  useEffect(() => {
    if (session) void load();
  }, [session, load]);

  const [error, setError] = useState<string | null>(null);

  async function setStatus(id: string, status: OrderStatus) {
    setError(null);
    setRows((rs) => rs.map((r) => (r.order.id === id ? { ...r, order: { ...r.order, status } } : r)));
    try {
      await api(`/api/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    } catch {
      setError('No se pudo cambiar el estado del pedido. Intenta de nuevo.');
      void load();
    }
  }

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 space-y-4 px-4 py-6">
        <div>
          <h1 className="text-xl font-semibold">Pedidos</h1>
          <p className="text-sm text-slate-500">Pedidos contra entrega registrados por el bot o por los asesores.</p>
        </div>
        {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[800px] text-sm">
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
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-slate-500">
                    Todavía no hay pedidos.
                  </td>
                </tr>
              )}
              {rows.map(({ order: o, contact: c }) => (
                <tr key={o.id} className="border-t border-slate-100 align-top">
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
                    <p>{o.city}</p>
                    <p className="text-xs text-slate-500">{o.address}</p>
                  </td>
                  <td className="px-3 py-2">
                    <select
                      value={o.status}
                      onChange={(e) => void setStatus(o.id, e.target.value as OrderStatus)}
                      className={`rounded px-1.5 py-1 text-xs ${STATUS[o.status].style}`}
                    >
                      {(Object.keys(STATUS) as OrderStatus[]).map((s) => (
                        <option key={s} value={s}>
                          {STATUS[s].label}
                        </option>
                      ))}
                    </select>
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
