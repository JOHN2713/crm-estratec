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
  dropiProductId: number | null;
  dropiVariationId: number | null;
  isActive: boolean;
  sortOrder: number;
  updatedAt: string;
}

export interface ShippingQuote {
  carrierId: number | null;
  carrier: string;
  cost: number | null;
  error: string | null;
}

export interface DropiProduct {
  id: number;
  name: string;
  salePrice: number;
  suggestedPrice: number;
  stock: number | null;
  imageUrl: string | null;
  variations: Record<string, unknown>[];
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
    province: string | null;
    city: string;
    address: string;
    notes: string | null;
    status: OrderStatus;
    dropiStatus: string | null;
    dropiOrderId: string | null;
    dropiError: string | null;
    shippingQuotes: ShippingQuote[] | null;
    shippingQuotedAt: string | null;
    distributionCompanyId: number | null;
    shippingCarrier: string | null;
    shippingCost: number | null;
    reviewedAt: string | null;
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
  senderName?: string | null;
  createdAt: string;
}

export interface ConversationDetail {
  conversation: ConversationRow['conversation'];
  contact: ConversationRow['contact'] & {
    phone: string | null;
    referral: Record<string, unknown> | null;
    optInMarketing: boolean;
  };
  assigneeName: string | null;
  messages: ChatMessage[];
  notes: Note[];
}

export interface Template {
  id: string;
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  components: unknown[];
  rejectedReason: string | null;
  variables: { header: string[]; body: string[]; named: boolean };
  preview: string;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface Stage {
  id: string;
  name: string;
  order: number;
  color: string;
  isWon: boolean;
  isLost: boolean;
}

export interface ContactRow {
  id: string;
  waId: string;
  name: string | null;
  profileName: string | null;
  email: string | null;
  city: string | null;
  source: string;
  optInMarketing: boolean;
  blocked: boolean;
  lastInboundAt: string | null;
  createdAt: string;
  stage: { id: string; name: string; color: string } | null;
  tags: Tag[];
  orders: number;
}

export interface ContactDetail {
  id: string;
  waId: string;
  phone: string | null;
  name: string | null;
  profileName: string | null;
  email: string | null;
  city: string | null;
  notes: string | null;
  source: string;
  referral: Record<string, unknown> | null;
  optInMarketing: boolean;
  blocked: boolean;
  pipelineStageId: string | null;
  ownerName: string | null;
  lastInboundAt: string | null;
  createdAt: string;
  tags: Tag[];
  orders: OrderRow['order'][];
  conversations: { id: string; status: ConversationStatus; createdAt: string; lastMessageAt: string | null }[];
  history: { id: string; action: string; actorType: string; actorName: string | null; data: Record<string, unknown> | null; createdAt: string }[];
}

export interface Note {
  id: string;
  body: string;
  createdAt: string;
  userName: string | null;
}

export interface QuickReply {
  id: string;
  shortcut: string;
  body: string;
}

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'agent';
  isActive: boolean;
  isOnline: boolean;
  maxOpenChats: number;
  openChats: number;
  whatsappPhone: string | null;
  notifyOrders: boolean;
  notifyHandoffs: boolean;
}

export interface AiBotConfig {
  settings: { mode: 'off' | 'test' | 'on'; testNumbers: string[]; businessInfo: string };
  configured: boolean;
  model: string;
  provider: AiProviderId | null;
  dropiConfigured: boolean;
}

export type AiProviderId = 'gemini' | 'openai' | 'anthropic';

export interface AiProviderStatus {
  /** panel: saved in Ajustes → Integraciones · env: GEMINI_API_KEY of the server · none */
  source: 'panel' | 'env' | 'none';
  provider: AiProviderId | null;
  model: string | null;
  keyHint: string | null;
  updatedAt: string | null;
}

export interface AiIntegration {
  status: AiProviderStatus;
  suggested: Record<AiProviderId, string[]>;
}

export interface Campaign {
  id: string;
  name: string;
  source: 'meta' | 'tiktok' | 'other';
  matchType: 'ad_id' | 'code' | 'keyword';
  matchValue: string;
  productId: string | null;
  productName: string | null;
  angle: string | null;
  isActive: boolean;
  contacts: number;
  orders: number;
}

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

export interface BusinessSettings {
  business_name: string;
  out_of_hours_message: string;
  business_hours: { timezone: string; days: Record<Weekday, [string, string][]> };
}

export interface WhatsAppHealth {
  ok: boolean;
  code: number | null;
  title: string | null;
  at: string;
}
