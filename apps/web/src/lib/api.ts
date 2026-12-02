export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Fetch JSON from the API with the session cookie. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  if (!res.ok) throw new ApiError(res.status, `${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

export const mediaUrl = (messageId: string) => `${API_URL}/api/media/${messageId}`;

// ---- response types ----

export type ConversationStatus = 'bot' | 'pending' | 'open' | 'closed';

export interface ConversationRow {
  conversation: {
    id: string;
    status: ConversationStatus;
    assignedTo: string | null;
    botActive: boolean;
    lastMessageAt: string | null;
    windowExpiresAt: string | null;
    unreadCount: number;
  };
  contact: { id: string; waId: string; name: string | null; profileName: string | null; source: string };
  lastMessage: { body: string | null; type: string | null; direction: 'inbound' | 'outbound' | null } | null;
}

export interface ChatMessage {
  id: string;
  wamid: string | null;
  direction: 'inbound' | 'outbound';
  senderType: 'contact' | 'agent' | 'bot' | 'system';
  type: string;
  body: string | null;
  payload: Record<string, unknown> | null;
  mediaMime: string | null;
  hasMedia: boolean;
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';
  errorCode: number | null;
  errorTitle: string | null;
  createdAt: string;
}

export interface ConversationDetail {
  conversation: ConversationRow['conversation'];
  contact: ConversationRow['contact'] & { phone: string | null; referral: Record<string, unknown> | null };
  messages: ChatMessage[];
}
