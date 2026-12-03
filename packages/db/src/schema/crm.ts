import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { id, timestamps } from './_common';
import { users } from './auth';
import { campaigns } from './commerce';
import {
  actorType,
  contactSource,
  conversationStatus,
  messageDirection,
  messageStatus,
  messageType,
  senderType,
  templateCategory,
  templateStatus,
} from './enums';

export const pipelineStages = pgTable('pipeline_stages', {
  id: id(),
  name: text().notNull(),
  order: integer().notNull(),
  color: text().notNull().default('#64748b'),
  isWon: boolean().notNull().default(false),
  isLost: boolean().notNull().default(false),
  ...timestamps,
});

export const contacts = pgTable(
  'contacts',
  {
    id: id(),
    waId: text().notNull().unique(), // E.164 without '+'
    phone: text(),
    profileName: text(),
    name: text(),
    email: text(),
    city: text(),
    notes: text(),
    ownerId: uuid().references(() => users.id, { onDelete: 'set null' }),
    pipelineStageId: uuid().references(() => pipelineStages.id, { onDelete: 'set null' }),
    source: contactSource().notNull().default('organic'),
    referral: jsonb(),
    /** ad campaign the contact came from (Meta CTWA ad or TikTok code) */
    campaignId: uuid().references((): AnyPgColumn => campaigns.id, { onDelete: 'set null' }),
    optInMarketing: boolean().notNull().default(false),
    optInAt: timestamp({ withTimezone: true }),
    lastInboundAt: timestamp({ withTimezone: true }),
    blocked: boolean().notNull().default(false),
    ...timestamps,
  },
  (t) => [
    index().on(t.waId),
    index().on(t.pipelineStageId),
    // contacts list and kanban are sorted by most recent customer message
    index('contacts_last_inbound_at_index').on(sql`${t.lastInboundAt} desc nulls last`),
  ],
);

export const tags = pgTable('tags', {
  id: id(),
  name: text().notNull().unique(),
  color: text().notNull().default('#64748b'),
  ...timestamps,
});

export const contactTags = pgTable(
  'contact_tags',
  {
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    tagId: uuid()
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.contactId, t.tagId] })],
);

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    status: conversationStatus().notNull().default('bot'),
    assignedTo: uuid().references(() => users.id, { onDelete: 'set null' }),
    botActive: boolean().notNull().default(true),
    handoffReason: text(),
    lastMessageAt: timestamp({ withTimezone: true }),
    lastInboundAt: timestamp({ withTimezone: true }),
    windowExpiresAt: timestamp({ withTimezone: true }),
    unreadCount: integer().notNull().default(0),
    /** RuleBasedBot position in the conversation (step, draft order, misunderstood count) */
    botState: jsonb(),
    ...timestamps,
  },
  (t) => [
    index().on(t.status, t.assignedTo),
    index().on(t.contactId),
    // inbox list is sorted by last activity
    index('conversations_last_message_at_index').on(sql`${t.lastMessageAt} desc nulls last`),
    // at most one non-closed conversation per contact
    uniqueIndex('conversations_one_open_per_contact')
      .on(t.contactId)
      .where(sql`${t.status} <> 'closed'`),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: id(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    wamid: text().unique(), // null while an outbound message is pending; unique for idempotency
    direction: messageDirection().notNull(),
    senderType: senderType().notNull(),
    senderUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    type: messageType().notNull(),
    body: text(),
    payload: jsonb(),
    mediaId: text(),
    mediaMime: text(),
    mediaPath: text(),
    mediaSha256: text(),
    transcription: text(),
    replyToWamid: text(),
    status: messageStatus().notNull(),
    errorCode: integer(),
    errorTitle: text(),
    templateName: text(),
    raw: jsonb(),
    sentAt: timestamp({ withTimezone: true }),
    deliveredAt: timestamp({ withTimezone: true }),
    readAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [index().on(t.conversationId, t.createdAt)],
);

export const messageTemplates = pgTable(
  'message_templates',
  {
    id: id(),
    metaId: text(),
    name: text().notNull(),
    language: text().notNull(),
    category: templateCategory().notNull(),
    status: templateStatus().notNull(),
    components: jsonb().notNull().default([]),
    rejectedReason: text(),
    lastSyncedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [unique().on(t.name, t.language)],
);

export const notes = pgTable(
  'notes',
  {
    id: id(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: uuid().references(() => users.id, { onDelete: 'set null' }),
    body: text().notNull(),
    ...timestamps,
  },
  (t) => [index().on(t.conversationId)],
);

export const activityLog = pgTable(
  'activity_log',
  {
    id: id(),
    entityType: text().notNull(),
    entityId: uuid().notNull(),
    action: text().notNull(),
    actorType: actorType().notNull(),
    actorId: uuid(),
    data: jsonb(),
    ...timestamps,
  },
  (t) => [
    index().on(t.entityType, t.entityId),
    // contact history looks up several entity ids at once (contact + its orders + conversations)
    index('activity_log_entity_id_created_at_index').on(t.entityId, t.createdAt),
  ],
);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: id(),
    payload: jsonb().notNull(),
    signatureValid: boolean().notNull(),
    processedAt: timestamp({ withTimezone: true }),
    error: text(),
    ...timestamps,
  },
  (t) => [index().on(t.createdAt)],
);

export const quickReplies = pgTable('quick_replies', {
  id: id(),
  shortcut: text().notNull().unique(),
  body: text().notNull(),
  ...timestamps,
});

export const settings = pgTable('settings', {
  id: id(),
  key: text().notNull().unique(),
  value: jsonb().notNull(),
  ...timestamps,
});
