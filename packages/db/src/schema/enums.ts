import { pgEnum } from 'drizzle-orm/pg-core';

export const userRole = pgEnum('user_role', ['admin', 'agent']);
export const contactSource = pgEnum('contact_source', ['organic', 'ctwa_ad', 'manual', 'import', 'tiktok_ad']);
export const campaignSource = pgEnum('campaign_source', ['meta', 'tiktok', 'other']);
/** how an inbound message is matched to a campaign */
export const campaignMatchType = pgEnum('campaign_match_type', ['ad_id', 'code', 'keyword']);
export const conversationStatus = pgEnum('conversation_status', ['bot', 'pending', 'open', 'closed']);
export const messageDirection = pgEnum('message_direction', ['inbound', 'outbound']);
export const senderType = pgEnum('sender_type', ['contact', 'agent', 'bot', 'system']);
export const messageType = pgEnum('message_type', [
  'text',
  'image',
  'audio',
  'video',
  'document',
  'sticker',
  'location',
  'contacts',
  'interactive',
  'button',
  'reaction',
  'template',
  'unsupported',
]);
export const messageStatus = pgEnum('message_status', [
  'pending',
  'sent',
  'delivered',
  'read',
  'failed',
  'received',
]);
export const templateCategory = pgEnum('template_category', ['MARKETING', 'UTILITY', 'AUTHENTICATION']);
export const templateStatus = pgEnum('template_status', [
  'APPROVED',
  'PENDING',
  'REJECTED',
  'PAUSED',
  'DISABLED',
]);
export const actorType = pgEnum('actor_type', ['user', 'bot', 'system', 'contact']);
export const orderStatus = pgEnum('order_status', [
  'pending_confirmation',
  'confirmed',
  'shipped',
  'delivered',
  'rejected',
  'cancelled',
]);
