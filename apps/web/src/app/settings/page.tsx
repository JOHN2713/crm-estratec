'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type AdminUser, type BusinessSettings, type QuickReply, type Weekday, type WhatsAppHealth } from '@/lib/api';
import { useSession } from '@/lib/auth-client';
import { friendlyMetaError } from '@/lib/meta-errors';
import { AppHeader, useRequireSession } from '@/components/AppHeader';

const TABS = [
  { id: 'agents', label: 'Asesores' },
  { id: 'hours', label: 'Horario y mensajes' },
  { id: 'quick', label: 'Respuestas rápidas' },
  { id: 'meta', label: 'Conexión con Meta' },
] as const;
type Tab = (typeof TABS)[number]['id'];

const DAYS: { id: Weekday; label: string }[] = [
  { id: 'mon', label: 'Lunes' },
  { id: 'tue', label: 'Martes' },
  { id: 'wed', label: 'Miércoles' },
  { id: 'thu', label: 'Jueves' },
  { id: 'fri', label: 'Viernes' },
  { id: 'sat', label: 'Sábado' },
  { id: 'sun', label: 'Domingo' },
];

const input = 'rounded-md border border-slate-300 px-3 py-2 text-sm';
const card = 'rounded-xl border border-slate-200 bg-white p-4 shadow-sm';

function useFlash() {
  const [flash, setFlash] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const show = (kind: 'ok' | 'error', text: string) => {
    setFlash({ kind, text });
    if (kind === 'ok') setTimeout(() => setFlash(null), 3000);
  };
  const node = flash && (
    <p className={`rounded-md px-3 py-2 text-sm ${flash.kind === 'ok' ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{flash.text}</p>
  );
  return { show, node };
}

// ---------------- agents ----------------

function Agents() {
  const { data: session } = useSession();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [form, setForm] = useState({ name: '', email: '', role: 'agent' as 'agent' | 'admin', maxOpenChats: 20 });
  const [secret, setSecret] = useState<{ email: string; password: string } | null>(null);
  const flash = useFlash();

  const load = useCallback(async () => setUsers(await api<AdminUser[]>('/api/admin/users')), []);
  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      const r = await api<{ password: string }>('/api/admin/users', { method: 'POST', body: JSON.stringify(form) });
      setSecret({ email: form.email, password: r.password });
      setForm({ name: '', email: '', role: 'agent', maxOpenChats: 20 });
      await load();
    } catch (err) {
      flash.show('error', err instanceof ApiError ? err.message : 'No se pudo crear el usuario');
    }
  }

  async function update(id: string, values: Partial<AdminUser>) {
    try {
      await api(`/api/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(values) });
      await load();
      flash.show('ok', 'Cambios guardados');
    } catch (err) {
      flash.show('error', err instanceof ApiError ? err.message : 'No se pudo guardar');
    }
  }

  async function resetPassword(u: AdminUser) {
    if (!confirm(`¿Generar una contraseña nueva para ${u.name}? Su sesión actual se cerrará.`)) return;
    const r = await api<{ password: string }>(`/api/admin/users/${u.id}/reset-password`, { method: 'POST' });
    setSecret({ email: u.email, password: r.password });
  }

  return (
    <div className="space-y-4">
      {flash.node}
      {secret && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-sm">
          <p className="font-medium">Contraseña para {secret.email}</p>
          <p className="mt-1 font-mono text-lg">{secret.password}</p>
          <p className="mt-1 text-xs text-emerald-800">Cópiala y entrégala al asesor por un canal seguro. No se vuelve a mostrar.</p>
          <button onClick={() => setSecret(null)} className="mt-2 rounded-md border border-emerald-300 px-2 py-1 text-xs">
            Ya la copié
          </button>
        </div>
      )}
      <form onSubmit={create} className={`${card} grid gap-2 sm:grid-cols-[1fr_1fr_auto_auto_auto]`}>
        <input required minLength={2} placeholder="Nombre y apellido" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={input} />
        <input required type="email" placeholder="correo@ejemplo.com" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={input} />
        <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as 'agent' | 'admin' })} className={input}>
          <option value="agent">Asesor</option>
          <option value="admin">Administrador</option>
        </select>
        <input type="number" min={1} max={200} title="Máximo de chats abiertos" value={form.maxOpenChats} onChange={(e) => setForm({ ...form, maxOpenChats: Number(e.target.value) })} className={`${input} w-24`} />
        <button className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700">Crear asesor</button>
      </form>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">Usuario</th>
              <th className="px-3 py-2">Rol</th>
              <th className="px-3 py-2">Estado</th>
              <th className="px-3 py-2">Chats abiertos / máx.</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const me = u.id === session?.user.id;
              return (
                <tr key={u.id} className={`border-t border-slate-100 ${u.isActive ? '' : 'opacity-50'}`}>
                  <td className="px-3 py-2">
                    <p className="font-medium">
                      {u.name} {me && <span className="text-xs text-slate-400">(tú)</span>}
                    </p>
                    <p className="text-xs text-slate-500">{u.email}</p>
                  </td>
                  <td className="px-3 py-2">
                    <select value={u.role} disabled={me} onChange={(e) => void update(u.id, { role: e.target.value as AdminUser['role'] })} className="rounded border border-slate-200 px-1 py-1 text-xs">
                      <option value="agent">Asesor</option>
                      <option value="admin">Administrador</option>
                    </select>
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {!u.isActive ? 'Desactivado' : u.isOnline ? <span className="text-emerald-700">● En línea</span> : <span className="text-slate-500">○ Desconectado</span>}
                  </td>
                  <td className="px-3 py-2">
                    {u.openChats} /{' '}
                    <input
                      type="number"
                      min={1}
                      max={200}
                      defaultValue={u.maxOpenChats}
                      onBlur={(e) => Number(e.target.value) !== u.maxOpenChats && void update(u.id, { maxOpenChats: Number(e.target.value) })}
                      className="w-16 rounded border border-slate-200 px-1 py-0.5 text-xs"
                    />
                  </td>
                  <td className="space-x-1 whitespace-nowrap px-3 py-2 text-right">
                    <button onClick={() => void resetPassword(u)} className="rounded-md border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50">
                      Nueva contraseña
                    </button>
                    {!me && (
                      <button
                        onClick={() => void update(u.id, { isActive: !u.isActive })}
                        className={`rounded-md border px-2 py-1 text-xs ${u.isActive ? 'border-red-200 text-red-700 hover:bg-red-50' : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50'}`}
                      >
                        {u.isActive ? 'Desactivar' : 'Reactivar'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-500">Al desactivar a alguien se cierra su sesión y sus chats abiertos vuelven a la fila “Sin asignar”.</p>
    </div>
  );
}

// ---------------- hours & messages ----------------

function Hours() {
  const [s, setS] = useState<BusinessSettings | null>(null);
  const flash = useFlash();

  useEffect(() => {
    api<BusinessSettings>('/api/admin/settings').then((r) =>
      setS({
        business_name: r.business_name ?? 'Estratec',
        out_of_hours_message: r.out_of_hours_message ?? '',
        business_hours: r.business_hours ?? { timezone: 'America/Guayaquil', days: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } },
      }),
    );
  }, []);

  if (!s) return <p className="text-sm text-slate-500">Cargando…</p>;

  const setDay = (d: Weekday, ranges: [string, string][]) => setS({ ...s, business_hours: { ...s.business_hours, days: { ...s.business_hours.days, [d]: ranges } } });

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(s) });
      flash.show('ok', 'Horario y mensajes guardados. El bot los usa desde el siguiente mensaje.');
    } catch (err) {
      flash.show('error', err instanceof ApiError ? err.message : 'No se pudo guardar');
    }
  }

  return (
    <form onSubmit={save} className="space-y-4">
      {flash.node}
      <div className={`${card} space-y-3`}>
        <p className="font-medium">Horario de atención de asesores</p>
        <p className="text-xs text-slate-500">El bot atiende siempre. Fuera de este horario, quien pida un asesor recibe el mensaje de abajo y queda en la fila. Zona horaria: {s.business_hours.timezone}.</p>
        <div className="space-y-2">
          {DAYS.map((d) => {
            const range = s.business_hours.days[d.id]?.[0];
            return (
              <div key={d.id} className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex w-32 items-center gap-2">
                  <input type="checkbox" checked={!!range} onChange={(e) => setDay(d.id, e.target.checked ? [['08:00', '22:00']] : [])} />
                  {d.label}
                </label>
                {range ? (
                  <>
                    <input type="time" value={range[0]} onChange={(e) => setDay(d.id, [[e.target.value, range[1]]])} className={input} />
                    <span>a</span>
                    <input type="time" value={range[1]} onChange={(e) => setDay(d.id, [[range[0], e.target.value]])} className={input} />
                  </>
                ) : (
                  <span className="text-slate-400">Cerrado</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className={`${card} space-y-3`}>
        <label className="block text-sm">
          <span className="font-medium">Nombre del negocio (lo usa el bot en el saludo)</span>
          <input required maxLength={60} value={s.business_name} onChange={(e) => setS({ ...s, business_name: e.target.value })} className={`${input} mt-1 w-full`} />
        </label>
        <label className="block text-sm">
          <span className="font-medium">Mensaje fuera de horario</span>
          <textarea required rows={4} maxLength={1000} value={s.out_of_hours_message} onChange={(e) => setS({ ...s, out_of_hours_message: e.target.value })} className={`${input} mt-1 w-full`} />
        </label>
      </div>
      <button className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700">Guardar</button>
    </form>
  );
}

// ---------------- quick replies ----------------

function QuickReplies() {
  const [rows, setRows] = useState<QuickReply[]>([]);
  const [form, setForm] = useState<{ id?: string; shortcut: string; body: string }>({ shortcut: '', body: '' });
  const flash = useFlash();

  const load = useCallback(async () => setRows(await api<QuickReply[]>('/api/quick-replies')), []);
  useEffect(() => {
    void load();
  }, [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      const body = JSON.stringify({ shortcut: form.shortcut, body: form.body });
      if (form.id) await api(`/api/quick-replies/${form.id}`, { method: 'PUT', body });
      else await api('/api/quick-replies', { method: 'POST', body });
      setForm({ shortcut: '', body: '' });
      await load();
    } catch (err) {
      flash.show('error', err instanceof ApiError ? err.message : 'No se pudo guardar');
    }
  }

  async function remove(id: string) {
    if (!confirm('¿Eliminar esta respuesta rápida?')) return;
    await api(`/api/quick-replies/${id}`, { method: 'DELETE' });
    await load();
  }

  return (
    <div className="space-y-4">
      {flash.node}
      <form onSubmit={save} className={`${card} grid gap-2`}>
        <p className="text-sm text-slate-600">
          En la bandeja, escribe <span className="font-mono">/atajo</span> para insertarla. Usa <span className="font-mono">{'{nombre}'}</span> para el primer nombre del cliente.
        </p>
        <div className="flex gap-2">
          <span className="self-center font-mono text-slate-500">/</span>
          <input required placeholder="envio" value={form.shortcut} onChange={(e) => setForm({ ...form, shortcut: e.target.value })} className={`${input} w-40 font-mono`} />
          <textarea required rows={2} placeholder="Hola {nombre}, el envío tarda de 24 a 48 horas y pagas al recibir 🚚" value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} className={`${input} flex-1`} />
        </div>
        <div className="flex justify-end gap-2">
          {form.id && (
            <button type="button" onClick={() => setForm({ shortcut: '', body: '' })} className="rounded-md border border-slate-200 px-3 py-2 text-sm">
              Cancelar
            </button>
          )}
          <button className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-700">{form.id ? 'Guardar cambios' : 'Agregar'}</button>
        </div>
      </form>
      <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white">
        {rows.length === 0 && <li className="p-6 text-center text-sm text-slate-500">Aún no hay respuestas rápidas.</li>}
        {rows.map((r) => (
          <li key={r.id} className="flex items-start gap-3 px-4 py-3 text-sm">
            <span className="w-28 shrink-0 font-mono text-emerald-700">/{r.shortcut}</span>
            <span className="flex-1 whitespace-pre-wrap text-slate-700">{r.body}</span>
            <button onClick={() => setForm(r)} className="text-xs text-slate-500 hover:text-slate-800">
              Editar
            </button>
            <button onClick={() => void remove(r.id)} className="text-xs text-red-600 hover:text-red-800">
              Eliminar
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------- Meta connection ----------------

function MetaConnection() {
  const [r, setR] = useState<{
    configured: boolean;
    health: WhatsAppHealth | null;
    phone: { display_phone_number: string; verified_name: string; quality_rating: string; messaging_limit_tier?: string } | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const check = useCallback(async () => {
    setBusy(true);
    try {
      setR(await api('/api/system/whatsapp'));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void check();
  }, [check]);

  const QUALITY: Record<string, string> = { GREEN: '🟢 Alta', YELLOW: '🟡 Media', RED: '🔴 Baja', UNKNOWN: 'Sin datos aún (número nuevo)' };
  const TIER: Record<string, string> = { TIER_250: '250 clientes nuevos / día', TIER_1K: '1.000 / día', TIER_10K: '10.000 / día', TIER_100K: '100.000 / día', TIER_UNLIMITED: 'Ilimitado' };

  return (
    <div className={`${card} space-y-3 text-sm`}>
      {!r && <p className="text-slate-500">Consultando a Meta…</p>}
      {r && !r.configured && <p className="text-red-700">WhatsApp no está configurado en el servidor (faltan variables en .env).</p>}
      {r?.configured && (
        <>
          <p className={`font-medium ${r.health?.ok ? 'text-emerald-700' : 'text-red-700'}`}>
            {r.health?.ok ? '✅ Conectado: el token funciona' : `⚠ Falló: ${friendlyMetaError(r.health?.code ?? null, r.health?.title ?? null)}`}
          </p>
          {r.phone && (
            <dl className="grid grid-cols-[160px_1fr] gap-y-1">
              <dt className="text-slate-500">Número</dt>
              <dd>{r.phone.display_phone_number}</dd>
              <dt className="text-slate-500">Nombre verificado</dt>
              <dd>{r.phone.verified_name}</dd>
              <dt className="text-slate-500">Calidad</dt>
              <dd>{QUALITY[r.phone.quality_rating] ?? r.phone.quality_rating}</dd>
              <dt className="text-slate-500">Límite de mensajería</dt>
              <dd>{TIER[r.phone.messaging_limit_tier ?? ''] ?? r.phone.messaging_limit_tier ?? '—'}</dd>
            </dl>
          )}
        </>
      )}
      <button onClick={() => void check()} disabled={busy} className="rounded-md border border-slate-200 px-3 py-2 hover:bg-slate-50 disabled:opacity-50">
        {busy ? 'Probando…' : 'Probar conexión'}
      </button>
    </div>
  );
}

export default function SettingsPage() {
  const session = useRequireSession();
  const [tab, setTab] = useState<Tab>('agents');
  const isAdmin = (session?.user as { role?: string } | undefined)?.role === 'admin';

  if (!session) return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;

  return (
    <div className="flex min-h-screen flex-col">
      <AppHeader />
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-4 px-4 py-6">
        <h1 className="text-xl font-semibold">Ajustes</h1>
        {!isAdmin ? (
          <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">Solo los administradores pueden ver los ajustes.</p>
        ) : (
          <>
            <nav className="flex flex-wrap gap-1 border-b border-slate-200">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === t.id ? 'border-emerald-600 font-medium text-emerald-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}
                >
                  {t.label}
                </button>
              ))}
            </nav>
            {tab === 'agents' && <Agents />}
            {tab === 'hours' && <Hours />}
            {tab === 'quick' && <QuickReplies />}
            {tab === 'meta' && <MetaConnection />}
          </>
        )}
      </main>
    </div>
  );
}
