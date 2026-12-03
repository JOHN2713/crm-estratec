'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, type WhatsAppHealth } from '@/lib/api';
import { signOut, useSession } from '@/lib/auth-client';
import { friendlyMetaError } from '@/lib/meta-errors';

const LINKS = [
  { href: '/inbox', label: 'Bandeja' },
  { href: '/contacts', label: 'Contactos' },
  { href: '/pipeline', label: 'Embudo' },
  { href: '/orders', label: 'Pedidos' },
  { href: '/products', label: 'Productos' },
  { href: '/campaigns', label: 'Campañas' },
  { href: '/templates', label: 'Plantillas' },
  { href: '/settings', label: 'Ajustes', adminOnly: true },
];

/** Redirects to /login when there is no session. Returns the session (or null while loading). */
export function useRequireSession() {
  const router = useRouter();
  const { data: session, isPending } = useSession();
  useEffect(() => {
    if (!isPending && !session) router.replace('/login');
  }, [isPending, session, router]);
  return session ?? null;
}

export function AppHeader({ connected, healthKey = 0 }: { connected?: boolean; healthKey?: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const { data: session } = useSession();
  const [online, setOnline] = useState<boolean | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [health, setHealth] = useState<WhatsAppHealth | null>(null);

  const isAdmin = (session?.user as { role?: string } | undefined)?.role === 'admin';

  useEffect(() => {
    if (!session) return;
    api<{ online: boolean }>('/api/me/presence')
      .then((r) => setOnline(r.online))
      .catch(() => setOnline(false));
  }, [session]);

  const loadHealth = useCallback(async () => {
    const r = await api<{ health: WhatsAppHealth | null }>('/api/system/whatsapp/health').catch(() => null);
    setHealth(r?.health ?? null);
  }, []);
  useEffect(() => {
    if (session) void loadHealth();
  }, [session, loadHealth, healthKey]);

  async function togglePresence() {
    const next = !online;
    setOnline(next);
    try {
      const r = await api<{ online: boolean; assigned: number }>('/api/me/presence', {
        method: 'POST',
        body: JSON.stringify({ online: next }),
      });
      if (r.assigned) {
        setToast(`Te asignamos ${r.assigned} conversación${r.assigned === 1 ? '' : 'es'} de la fila`);
        setTimeout(() => setToast(null), 4000);
      }
    } catch {
      setOnline(!next);
    }
  }

  return (
    <>
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-200 bg-white px-4 py-2">
        <nav className="flex flex-wrap items-center gap-1">
          {LINKS.filter((l) => !l.adminOnly || isAdmin).map((l) => (
            <Link
              key={l.href}
              href={l.href}
              className={`rounded-md px-2.5 py-1 text-sm ${
                pathname.startsWith(l.href) ? 'bg-slate-100 font-semibold' : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              {l.label}
            </Link>
          ))}
          {connected !== undefined && (
            <span
              className={`ml-1 inline-block h-2 w-2 rounded-full ${connected ? 'bg-emerald-500' : 'bg-slate-300'}`}
              title={connected ? 'Tiempo real conectado' : 'Sin conexión en tiempo real'}
            />
          )}
        </nav>
        <div className="ml-auto flex items-center gap-3 text-sm">
          <button
            onClick={() => void togglePresence()}
            disabled={online === null}
            className={`flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${
              online ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-slate-50 text-slate-600'
            }`}
            title="Solo los asesores en línea reciben conversaciones nuevas"
          >
            <span className={`h-2 w-2 rounded-full ${online ? 'bg-emerald-500' : 'bg-slate-400'}`} />
            {online ? 'En línea' : 'Desconectado'}
          </button>
          <span className="hidden text-slate-600 sm:inline">{session?.user.name}</span>
          <button
            onClick={() => void signOut().then(() => router.replace('/login'))}
            className="rounded-md border border-slate-200 px-2 py-1 hover:bg-slate-50"
          >
            Salir
          </button>
        </div>
      </header>
      {health && !health.ok && isAdmin && (
        <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
          ⚠ La conexión con WhatsApp falló ({health.code ?? 'sin código'}): {friendlyMetaError(health.code, health.title)}
        </div>
      )}
      {toast && (
        <div className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2 text-sm text-white shadow-lg">
          {toast}
        </div>
      )}
    </>
  );
}
