'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { SOCKET_EVENTS } from '@crm/shared';
import {
  API_URL,
  api,
  ApiError,
  mediaUrl,
  type ChatMessage,
  type ConversationDetail,
  type ConversationRow,
} from '@/lib/api';
import { friendlyMetaError } from '@/lib/meta-errors';
import { AppHeader, useRequireSession } from '@/components/AppHeader';
import { Composer } from '@/components/Composer';
import { ContactPanel } from '@/components/ContactPanel';
import { formatWhatsApp } from '@/lib/whatsapp-format';
import type { Note } from '@/lib/api';

type TimelineItem = { kind: 'message'; at: number; m: ChatMessage } | { kind: 'note'; at: number; n: Note };

const FILTERS = [
  { id: 'all', label: 'Todas' },
  { id: 'mine', label: 'Mías' },
  { id: 'unassigned', label: 'Sin asignar' },
  { id: 'bot', label: 'Bot' },
  { id: 'closed', label: 'Cerradas' },
] as const;
type Filter = (typeof FILTERS)[number]['id'];

const STATUS_LABEL = { bot: 'Bot', pending: 'Pendiente', open: 'Abierta', closed: 'Cerrada' } as const;
const STATUS_STYLE = {
  bot: 'bg-violet-100 text-violet-700',
  pending: 'bg-amber-100 text-amber-800',
  open: 'bg-emerald-100 text-emerald-800',
  closed: 'bg-slate-100 text-slate-600',
} as const;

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

/** Buttons / list rows of an interactive message the bot sent. */
function InteractiveOptions({ payload }: { payload: Record<string, unknown> | null }) {
  if (!payload) return null;
  if (payload.kind === 'buttons') {
    const buttons = (payload.buttons as { id: string; title: string }[] | undefined) ?? [];
    return (
      <div className="mt-1 flex flex-col gap-1">
        {buttons.map((b) => (
          <span key={b.id} className="rounded-md border border-emerald-200 bg-white/70 px-2 py-1 text-center text-xs text-sky-700">
            {b.title}
          </span>
        ))}
      </div>
    );
  }
  if (payload.kind === 'list') {
    const sections = (payload.sections as { rows: { id: string; title: string; description?: string }[] }[] | undefined) ?? [];
    return (
      <ul className="mt-1 space-y-0.5 rounded-md border border-emerald-200 bg-white/70 p-1.5 text-xs">
        {sections.flatMap((s) => s.rows).map((r) => (
          <li key={r.id}>
            <span className="font-medium">{r.title}</span>
            {r.description && <span className="text-slate-500"> · {r.description}</span>}
          </li>
        ))}
      </ul>
    );
  }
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
      {m.type === 'interactive' && m.direction === 'inbound' && <p className="text-[10px] uppercase text-slate-400">Respuesta de botón</p>}
      {m.body && m.type !== 'reaction' && <p className="whitespace-pre-wrap break-words text-sm">{formatWhatsApp(m.body)}</p>}
      {m.type === 'interactive' && m.direction === 'outbound' && <InteractiveOptions payload={m.payload} />}
      {m.status === 'failed' && <p className="text-xs text-red-600">{friendlyMetaError(m.errorCode, m.errorTitle)}</p>}
    </div>
  );
}

export default function InboxPage() {
  const session = useRequireSession();
  const [filter, setFilter] = useState<Filter>('all');
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [connected, setConnected] = useState(false);
  const [healthKey, setHealthKey] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showPanel, setShowPanel] = useState(true);
  const [panelKey, setPanelKey] = useState(0);
  const bottomRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  const loadList = useCallback(async () => {
    setRows(await api<ConversationRow[]>(`/api/conversations?filter=${filter}`));
  }, [filter]);

  const loadDetail = useCallback(async (id: string) => {
    const d = await api<ConversationDetail>(`/api/conversations/${id}/messages`);
    if (selectedRef.current !== id) return;
    setDetail(d);
    if (d.conversation.unreadCount > 0) {
      void api(`/api/conversations/${id}/read`, { method: 'POST' }).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (session) void loadList();
  }, [session, loadList]);

  // deep link: /inbox?c=<conversationId> (e.g. from Contacts)
  useEffect(() => {
    const c = new URLSearchParams(window.location.search).get('c');
    if (c) setSelectedId(c);
  }, []);

  useEffect(() => {
    setDetail(null);
    setActionError(null);
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [detail?.messages.length, detail?.notes.length]);

  const timeline: TimelineItem[] = detail
    ? [
        ...detail.messages.map((m) => ({ kind: 'message' as const, at: +new Date(m.createdAt), m })),
        ...detail.notes.map((n) => ({ kind: 'note' as const, at: +new Date(n.createdAt), n })),
      ].sort((a, b) => a.at - b.at)
    : [];

  // realtime — one inbound message fires several events (message:new, conversation:updated…);
  // coalesce them so the list and the open chat reload once per burst, not once per event.
  useEffect(() => {
    if (!session) return;
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    let detailTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleList = () => {
      clearTimeout(listTimer);
      listTimer = setTimeout(() => void loadList(), 250);
    };
    const refreshOpen = (data: { conversationId?: string; conversation?: { id: string } }) => {
      const id = selectedRef.current;
      if (!id || (data.conversationId !== id && data.conversation?.id !== id)) return;
      clearTimeout(detailTimer);
      detailTimer = setTimeout(() => void loadDetail(id), 150);
    };

    const socket = io(API_URL, { withCredentials: true });
    socket.on('connect', () => setConnected(true));
    socket.on('disconnect', () => setConnected(false));
    socket.on(SOCKET_EVENTS.messageNew, (d: { conversationId: string }) => {
      refreshOpen(d);
      scheduleList();
    });
    socket.on(SOCKET_EVENTS.messageStatus, refreshOpen);
    socket.on(SOCKET_EVENTS.messageUpdated, refreshOpen);
    socket.on(SOCKET_EVENTS.conversationUpdated, (d: { conversation?: { id: string }; contactId?: string }) => {
      refreshOpen(d ?? {});
      if (d?.contactId) setPanelKey((k) => k + 1);
      scheduleList();
    });
    socket.on(SOCKET_EVENTS.conversationAssigned, scheduleList);
    socket.on(SOCKET_EVENTS.systemAlert, () => setHealthKey((k) => k + 1));
    return () => {
      clearTimeout(listTimer);
      clearTimeout(detailTimer);
      socket.disconnect();
    };
  }, [session, loadList, loadDetail]);

  const countdown = useWindowCountdown(detail?.conversation.windowExpiresAt ?? null);

  async function act(action: 'take' | 'return-to-bot' | 'close') {
    if (!detail) return;
    setActionError(null);
    try {
      await api(`/api/conversations/${detail.conversation.id}/${action}`, { method: 'POST' });
      await Promise.all([loadDetail(detail.conversation.id), loadList()]);
      setPanelKey((k) => k + 1);
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : 'No se pudo completar la acción');
    }
  }

  if (!session) {
    return <main className="flex min-h-screen items-center justify-center text-sm text-slate-500">Cargando…</main>;
  }

  const conv = detail?.conversation;
  const mine = conv?.assignedTo === session.user.id;

  return (
    <div className="flex h-screen flex-col">
      <AppHeader connected={connected} healthKey={healthKey} />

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
            {rows.length === 0 && <li className="p-6 text-center text-sm text-slate-500">No hay conversaciones aquí.</li>}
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
                  <span className="truncate text-xs text-slate-500">{preview(r.lastMessage)}</span>
                  <div className="flex items-center gap-1">
                    <span className={`rounded px-1.5 text-[10px] ${STATUS_STYLE[r.conversation.status]}`}>
                      {STATUS_LABEL[r.conversation.status]}
                    </span>
                    {r.assigneeName && <span className="truncate text-[10px] text-slate-500">· {r.assigneeName}</span>}
                    {r.contact.source === 'ctwa_ad' && <span className="rounded bg-sky-100 px-1.5 text-[10px] text-sky-700">Anuncio</span>}
                    {r.conversation.unreadCount > 0 && (
                      <span className="ml-auto rounded-full bg-emerald-600 px-1.5 text-[10px] text-white">{r.conversation.unreadCount}</span>
                    )}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* chat */}
        <section className={`${selectedId ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col bg-[#efeae2]`}>
          {!selectedId && <div className="m-auto text-sm text-slate-500">Selecciona una conversación</div>}
          {selectedId && (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-slate-200 bg-white px-4 py-2">
                <button onClick={() => setSelectedId(null)} className="text-slate-500 md:hidden" aria-label="Volver">
                  ←
                </button>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{detail ? displayName(detail.contact) : '…'}</p>
                  <p className="text-xs text-slate-500">
                    {detail ? `+${detail.contact.waId}` : ''}
                    {conv && (
                      <>
                        {' · '}
                        <span className={`rounded px-1 ${STATUS_STYLE[conv.status]}`}>{STATUS_LABEL[conv.status]}</span>
                        {detail?.assigneeName && ` · ${detail.assigneeName}`}
                      </>
                    )}
                  </p>
                </div>
                <div className="ml-auto flex flex-wrap items-center gap-1.5">
                  <span className={`rounded px-2 py-0.5 text-xs ${countdown.open ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
                    {countdown.label}
                  </span>
                  {conv && conv.status !== 'closed' && !mine && (
                    <button onClick={() => void act('take')} className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs text-white hover:bg-emerald-700">
                      Tomar
                    </button>
                  )}
                  {conv && conv.status !== 'closed' && !conv.botActive && (
                    <button onClick={() => void act('return-to-bot')} className="rounded-md border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50">
                      🤖 Devolver al bot
                    </button>
                  )}
                  {conv && conv.status !== 'closed' && (
                    <button onClick={() => void act('close')} className="rounded-md border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50">
                      Cerrar
                    </button>
                  )}
                  <button
                    onClick={() => setShowPanel((v) => !v)}
                    className={`rounded-md border px-2.5 py-1 text-xs ${showPanel ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 hover:bg-slate-50'}`}
                    title="Mostrar u ocultar los datos del contacto"
                  >
                    👤 Contacto
                  </button>
                </div>
              </div>

              {conv?.handoffReason && !conv.botActive && conv.status !== 'closed' && (
                <div className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
                  🙋 Pasó a asesor: {conv.handoffReason}
                </div>
              )}
              {actionError && <div className="bg-red-50 px-4 py-1.5 text-xs text-red-700">{actionError}</div>}

              <div className="flex-1 space-y-2 overflow-y-auto px-4 py-4">
                {timeline.map((item) =>
                  item.kind === 'note' ? (
                    <div key={`n-${item.n.id}`} className="flex justify-center">
                      <div className="max-w-[85%] rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm shadow-sm md:max-w-lg">
                        <p className="text-[10px] font-medium uppercase text-amber-700">🔒 Nota interna · {item.n.userName ?? 'Equipo'}</p>
                        <p className="whitespace-pre-wrap break-words text-amber-950">{formatWhatsApp(item.n.body)}</p>
                        <p className="text-right text-[10px] text-amber-700">{timeFmt.format(new Date(item.n.createdAt))}</p>
                      </div>
                    </div>
                  ) : (
                    <div key={item.m.id} className={`flex ${item.m.direction === 'outbound' ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-[80%] rounded-lg px-3 py-1.5 shadow-sm md:max-w-md ${
                          item.m.direction === 'outbound' ? (item.m.senderType === 'bot' ? 'bg-[#e7f6ff]' : 'bg-[#d9fdd3]') : 'bg-white'
                        }`}
                      >
                        <MessageContent m={item.m} />
                        <div className="mt-0.5 flex items-center justify-end gap-1 text-[10px] text-slate-500">
                          {item.m.senderType === 'bot' && <span title="Enviado por el bot">🤖</span>}
                          {item.m.senderType === 'agent' && item.m.senderName && <span>{item.m.senderName} ·</span>}
                          <span>{timeFmt.format(new Date(item.m.createdAt))}</span>
                          {item.m.direction === 'outbound' && <Checks status={item.m.status} />}
                        </div>
                      </div>
                    </div>
                  ),
                )}
                <div ref={bottomRef} />
              </div>

              {conv?.botActive && conv.status !== 'closed' && (
                <div className="border-t border-violet-200 bg-violet-50 px-4 py-1.5 text-xs text-violet-800">
                  🤖 El bot está atendiendo. Si escribes, tomas la conversación y el bot se detiene.
                </div>
              )}
              {detail && (
                <Composer
                  conversationId={detail.conversation.id}
                  windowOpen={countdown.open}
                  disabledReason={detail.conversation.status === 'closed' ? 'La conversación está cerrada.' : null}
                  contactName={detail.contact.name ?? detail.contact.profileName}
                  optInMarketing={detail.contact.optInMarketing}
                  onSent={() => void Promise.all([loadDetail(detail.conversation.id), loadList()])}
                />
              )}
            </>
          )}
        </section>

        {/* contact panel */}
        {detail && showPanel && (
          <aside className="hidden w-80 shrink-0 overflow-y-auto border-l border-slate-200 bg-white lg:block">
            <ContactPanel
              contactId={detail.contact.id}
              refreshKey={panelKey}
              onChanged={() => void Promise.all([loadList(), loadDetail(detail.conversation.id)])}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
