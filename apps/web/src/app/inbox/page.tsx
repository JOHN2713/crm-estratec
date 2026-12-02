'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { SOCKET_EVENTS } from '@crm/shared';
import {
  API_URL,
  api,
  mediaUrl,
  type ChatMessage,
  type ConversationDetail,
  type ConversationRow,
} from '@/lib/api';
import { signOut, useSession } from '@/lib/auth-client';
import { friendlyMetaError } from '@/lib/meta-errors';
import { Composer } from '@/components/Composer';
import type { WhatsAppHealth } from '@/lib/api';

const FILTERS = [
  { id: 'all', label: 'Todas' },
  { id: 'mine', label: 'Mías' },
  { id: 'unassigned', label: 'Sin asignar' },
  { id: 'bot', label: 'Bot' },
  { id: 'closed', label: 'Cerradas' },
] as const;
type Filter = (typeof FILTERS)[number]['id'];

const STATUS_LABEL = { bot: 'Bot', pending: 'Pendiente', open: 'Abierta', closed: 'Cerrada' } as const;

const timeFmt = new Intl.DateTimeFormat('es-EC', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Guayaquil' });
const dateFmt = new Intl.DateTimeFormat('es-EC', { day: '2-digit', month: 'short', timeZone: 'America/Guayaquil' });

function displayName(c: { name: string | null; profileName: string | null; waId: string }) {
  return c.name ?? c.profileName ?? `+${c.waId}`;
}

function preview(m: ConversationRow['lastMessage']) {
  if (!m?.type) return '';
  const labels: Record<string, string> = {
    image: '📷 Foto', audio: '🎤 Audio', video: '🎥 Video', document: '📄 Documento',
    sticker: 'Sticker', location: '📍 Ubicación', contacts: '👤 Contacto', reaction: 'Reacción',
  };
  const text = m.body ?? labels[m.type] ?? m.type;
  return (m.direction === 'outbound' ? 'Tú: ' : '') + text;
}

function relativeTime(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  return Date.now() - d.getTime() < 86_400_000 ? timeFmt.format(d) : dateFmt.format(d);
}

function useWindowCountdown(expiresAt: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!expiresAt) return { open: false, label: 'Sin ventana' };
  const ms = new Date(expiresAt).getTime() - now;
  if (ms <= 0) return { open: false, label: 'Ventana de 24 h cerrada · solo plantillas' };
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return { open: true, label: `Ventana abierta · quedan ${h} h ${m} min` };
}

function Checks({ status }: { status: ChatMessage['status'] }) {
  if (status === 'pending') return <span title="Enviando">🕓</span>;
  if (status === 'failed') return <span className="text-red-600" title="Falló">⚠</span>;
  if (status === 'sent') return <span className="text-slate-400">✓</span>;
  if (status === 'delivered') return <span className="text-slate-400">✓✓</span>;
  if (status === 'read') return <span className="text-sky-500">✓✓</span>;
  return null;
}

function MessageContent({ m }: { m: ChatMessage }) {
  const media = m.hasMedia ? mediaUrl(m.id) : null;
  const pendingMedia = ['image', 'audio', 'video', 'document', 'sticker'].includes(m.type) && !m.hasMedia;
  return (
    <div className="space-y-1">
      {pendingMedia && <p className="text-xs italic text-slate-500">Descargando archivo…</p>}
      {media && (m.type === 'image' || m.type === 'sticker') && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={media} alt="" className="max-h-72 rounded-md" />
      )}
      {media && m.type === 'audio' && <audio controls src={media} className="w-64" />}
      {media && m.type === 'video' && <video controls src={media} className="max-h-72 rounded-md" />}
      {media && m.type === 'document' && (
        <a href={media} target="_blank" rel="noreferrer" className="text-sm text-emerald-700 underline">
          📄 Abrir documento
        </a>
      )}
      {m.type === 'location' && m.payload && (
        <a
          href={`https://maps.google.com/?q=${String(m.payload.latitude)},${String(m.payload.longitude)}`}
          target="_blank"
          rel="noreferrer"
          className="text-sm text-emerald-700 underline"
        >
          📍 Ver ubicación
        </a>
      )}
      {m.type === 'reaction' && <span className="text-2xl">{m.body}</span>}
      {m.type === 'unsupported' && <p className="text-xs italic text-slate-500">Tipo de mensaje no soportado</p>}
      {m.body && m.type !== 'reaction' && <p className="whitespace-pre-wrap break-words text-sm">{m.body}</p>}
      {m.status === 'failed' && (
        <p className="text-xs text-red-600">{friendlyMetaError(m.errorCode, m.errorTitle)}</p>
      )}
    </div>
  );
}

export default function InboxPage() {
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const [filter, setFilter] = useState<Filter>('all');
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [connected, setConnected] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  useEffect(() => {
    if (!isPending && !session) router.replace('/login');
  }, [isPending, session, router]);

  const loadList = useCallback(async () => {
    setRows(await api<ConversationRow[]>(`/api/conversations?filter=${filter}`));
  }, [filter]);

  const loadDetail = useCallback(async (id: string) => {
    const d = await api<ConversationDetail>(`/api/conversations/${id}/messages`);
    if (selectedRef.current !== id) return;
    setDetail(d);
    // the agent is looking at it: clear the unread badge
    if (d.conversation.unreadCount > 0) {
      void api(`/api/conversations/${id}/read`, { method: 'POST' }).catch(() => {});
    }
  }, []);

  const [health, setHealth] = useState<WhatsAppHealth | null>(null);
  const loadHealth = useCallback(async () => {
    const r = await api<{ health: WhatsAppHealth | null }>('/api/system/whatsapp/health').catch(() => null);
    setHealth(r?.health ?? null);
  }, []);
  useEffect(() => {
    if (session) void loadHealth();
  }, [session, loadHealth]);

  useEffect(() => {
    if (session) void loadList();
  }, [session, loadList]);

  useEffect(() => {
    setDetail(null);
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [detail?.messages.length]);

  // realtime
  useEffect(() => {
    if (!session) return;
    const socket = io(API_URL, { withCredentials: true });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    const refreshOpen = (data: { conversationId?: string }) => {
      const id = selectedRef.current;
      if (id && data.conversationId === id) void loadDetail(id);
    };
    socket.on(SOCKET_EVENTS.messageNew, (d: { conversationId: string }) => {
      refreshOpen(d);
      void loadList();
    });
    socket.on(SOCKET_EVENTS.messageStatus, refreshOpen);
    socket.on(SOCKET_EVENTS.messageUpdated, refreshOpen);
    socket.on(SOCKET_EVENTS.conversationUpdated, () => void loadList());
    socket.on(SOCKET_EVENTS.systemAlert, () => void loadHealth());
    return () => {
      socket.disconnect();
    };
  }, [session, loadList, loadDetail, loadHealth]);

  const countdown = useWindowCountdown(detail?.conversation.windowExpiresAt ?? null);

  if (isPending || !session) {
    return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;
  }

  return (
    <div className="flex h-screen flex-col">
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold">Bandeja</span>
          <span
            className={`inline-block h-2 w-2 rounded-full ${connected ? 'bg-emerald-500' : 'bg-slate-300'}`}
            title={connected ? 'Tiempo real conectado' : 'Sin conexión en tiempo real'}
          />
        </div>
        <div className="flex items-center gap-3 text-sm">
          <span className="text-slate-600">{session.user.name}</span>
          <button
            onClick={() => void signOut().then(() => router.replace('/login'))}
            className="rounded-md border border-slate-200 px-2 py-1 hover:bg-slate-50"
          >
            Salir
          </button>
        </div>
      </header>

      {health && !health.ok && (session.user as { role?: string }).role === 'admin' && (
        <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
          ⚠ La conexión con WhatsApp falló ({health.code ?? 'sin código'}): {friendlyMetaError(health.code, health.title)}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* conversation list */}
        <aside className={`${selectedId ? 'hidden md:flex' : 'flex'} w-full flex-col border-r border-slate-200 bg-white md:w-80`}>
          <nav className="flex flex-wrap gap-1 border-b border-slate-200 p-2">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={`whitespace-nowrap rounded-full px-3 py-1 text-xs ${
                  filter === f.id ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {f.label}
              </button>
            ))}
          </nav>
          <ul className="flex-1 overflow-y-auto">
            {rows.length === 0 && (
              <li className="p-6 text-center text-sm text-slate-500">No hay conversaciones todavía.</li>
            )}
            {rows.map((r) => (
              <li key={r.conversation.id}>
                <button
                  onClick={() => setSelectedId(r.conversation.id)}
                  className={`flex w-full flex-col gap-0.5 border-b border-slate-100 px-4 py-3 text-left hover:bg-slate-50 ${
                    selectedId === r.conversation.id ? 'bg-emerald-50' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{displayName(r.contact)}</span>
                    <span className="shrink-0 text-xs text-slate-400">{relativeTime(r.conversation.lastMessageAt)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-slate-500">{preview(r.lastMessage)}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {r.contact.source === 'ctwa_ad' && (
                        <span className="rounded bg-sky-100 px-1.5 text-[10px] text-sky-700">Anuncio</span>
                      )}
                      <span className="rounded bg-slate-100 px-1.5 text-[10px] text-slate-600">
                        {STATUS_LABEL[r.conversation.status]}
                      </span>
                      {r.conversation.unreadCount > 0 && (
                        <span className="rounded-full bg-emerald-600 px-1.5 text-[10px] text-white">
                          {r.conversation.unreadCount}
                        </span>
                      )}
                    </span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* chat */}
        <section className={`${selectedId ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col bg-[#efeae2]`}>
          {!selectedId && (
            <div className="m-auto text-sm text-slate-500">Selecciona una conversación</div>
          )}
          {selectedId && (
            <>
              <div className="flex items-center gap-3 border-b border-slate-200 bg-white px-4 py-2">
                <button onClick={() => setSelectedId(null)} className="text-slate-500 md:hidden" aria-label="Volver">
                  ←
                </button>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{detail ? displayName(detail.contact) : '…'}</p>
                  <p className="text-xs text-slate-500">{detail ? `+${detail.contact.waId}` : ''}</p>
                </div>
                <span
                  className={`ml-auto rounded px-2 py-0.5 text-xs ${
                    countdown.open ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {countdown.label}
                </span>
              </div>
              <div className="flex-1 space-y-2 overflow-y-auto px-4 py-4">
                {detail?.messages.map((m) => (
                  <div key={m.id} className={`flex ${m.direction === 'outbound' ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`max-w-[80%] rounded-lg px-3 py-1.5 shadow-sm md:max-w-md ${
                        m.direction === 'outbound' ? 'bg-[#d9fdd3]' : 'bg-white'
                      }`}
                    >
                      <MessageContent m={m} />
                      <div className="mt-0.5 flex items-center justify-end gap-1 text-[10px] text-slate-500">
                        {m.senderType === 'bot' && <span>🤖</span>}
                        <span>{timeFmt.format(new Date(m.createdAt))}</span>
                        {m.direction === 'outbound' && <Checks status={m.status} />}
                      </div>
                    </div>
                  </div>
                ))}
                <div ref={bottomRef} />
              </div>
              {detail && (
                <Composer
                  conversationId={detail.conversation.id}
                  windowOpen={countdown.open}
                  disabledReason={
                    detail.conversation.status === 'closed' ? 'La conversación está cerrada.' : null
                  }
                  onSent={() => void loadDetail(detail.conversation.id)}
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
