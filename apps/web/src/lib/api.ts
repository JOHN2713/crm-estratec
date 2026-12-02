export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: { error?: string; message?: string; missing?: string[] } = {},
  ) {
    super(message);
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: { error?: string; message?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* empty */
  }
  return new ApiError(res.status, body.message ?? `${res.status} ${res.statusText}`, body);
}

/** Fetch JSON from the API with the session cookie. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: 'include',
    headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

export const mediaUrl = (messageId: string) => `${API_URL}/api/media/${messageId}`;

export interface UploadResult {
  key: string;
  mime: string;
  mediaType: 'image' | 'audio' | 'video' | 'document' | 'sticker';
  size: number;
  filename: string | null;
}

/** Uploads a file as raw bytes (the API stores it; the worker sends it to Meta). */
export async function uploadFile(file: File): Promise<UploadResult> {
  const res = await fetch(`${API_URL}/api/uploads?filename=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as UploadResult;
}

export type SendPayload =
  | { type: 'text'; body: string }
  | { type: 'media'; key: string; mime: string; filename?: string; caption?: string }
  | { type: 'template'; templateId: string; values: { header?: Record<string, string>; body?: Record<string, string> } };

export const sendMessage = (conversationId: string, payload: SendPayload) =>
  api<{ message: ChatMessage }>(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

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
    handoffReason: string | null;
  };
  contact: { id: string; waId: string; name: string | null; profileName: string | null; source: string };
  lastMessage: { body: string | null; type: string | null; direction: 'inbound' | 'outbound' | null } | null;
  assigneeName: string | null;
}

export interface Product {
  id: string;
  name: string;
  description: string | null;
  price: number;
  imageKey: string | null;
  imageMime: string | null;
  sku: string | null;
  isActive: boolean;
  sortOrder: number;
  updatedAt: string;
}

export type OrderStatus = 'pending_confirmation' | 'confirmed' | 'shipped' | 'delivered' | 'rejected' | 'cancelled';

export interface OrderRow {
  order: {
    id: string;
    number: number;
    productName: string;
    quantity: number;
    unitPrice: number;
    total: number;
    customerName: string;
    city: string;
    address: string;
    status: OrderStatus;
    createdByType: string;
    conversationId: string | null;
    createdAt: string;
  };
  contact: { id: string; waId: string; name: string | null; profileName: string | null };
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
  assigneeName: string | null;
  messages: ChatMessage[];
}

export interface Template {
  id: string;
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  components: unknown[];
  variables: { header: string[]; body: string[]; named: boolean };
  preview: string;
}

export interface WhatsAppHealth {
  ok: boolean;
  code: number | null;
  title: string | null;
  at: string;
}
