import { boolean, index, integer, jsonb, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './_common';
import { users } from './auth';
import { contacts, conversations } from './crm';
import { campaignMatchType, campaignSource, orderStatus } from './enums';

/** Catalog the bot shows to customers. Prepared to be synced with Dropi later. */
export const products = pgTable(
  'products',
  {
    id: id(),
    name: text().notNull(),
    description: text(),
    /** USD, 2 decimals */
    price: numeric({ precision: 10, scale: 2, mode: 'number' }).notNull(),
    /** key in the StorageDriver (uploaded from the CRM) */
    imageKey: text(),
    imageMime: text(),
    sku: text(),
    /** Dropi product this item is fulfilled with (orders are created in Dropi with it) */
    dropiProductId: integer(),
    /** required when the Dropi product has variations (VARIABLE) */
    dropiVariationId: integer(),
    isActive: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    ...timestamps,
  },
  (t) => [index().on(t.isActive, t.sortOrder)],
);

/** Cash-on-delivery order captured by the bot or an agent. */
export const orders = pgTable(
  'orders',
  {
    id: id(),
    number: integer().generatedAlwaysAsIdentity({ startWith: 1001 }).notNull().unique(),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
    conversationId: uuid().references(() => conversations.id, { onDelete: 'set null' }),
    productId: uuid().references(() => products.id, { onDelete: 'set null' }),
    /** snapshot: the product may change or be deleted later */
    productName: text().notNull(),
    quantity: integer().notNull(),
    unitPrice: numeric({ precision: 10, scale: 2, mode: 'number' }).notNull(),
    total: numeric({ precision: 10, scale: 2, mode: 'number' }).notNull(),
    customerName: text().notNull(),
    /** Ecuador province as Dropi names it (e.g. PICHINCHA) */
    province: text(),
    city: text().notNull(),
    address: text().notNull(),
    notes: text(),
    status: orderStatus().notNull().default('pending_confirmation'),
    createdByType: text().notNull().default('bot'), // bot | user
    createdByUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    /** agent who approved (or rejected) the order */
    reviewedByUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp({ withTimezone: true }),
    campaignId: uuid().references(() => campaigns.id, { onDelete: 'set null' }),
    /** carriers quoted by Dropi for this order: [{ carrierId, carrier, cost, error }] sorted by cost */
    shippingQuotes: jsonb(),
    shippingQuotedAt: timestamp({ withTimezone: true }),
    /** carrier chosen by the agent when approving (Dropi distribution_company_id) */
    distributionCompanyId: integer(),
    shippingCarrier: text(),
    shippingCost: numeric({ precision: 10, scale: 2, mode: 'number' }),
    dropiOrderId: text(),
    dropiStatus: text(),
    dropiError: text(),
    dropiSentAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (t) => [index().on(t.contactId), index().on(t.status)],
);

/** Ads that send people to WhatsApp, so the bot knows what the customer saw. */
export const campaigns = pgTable(
  'campaigns',
  {
    id: id(),
    name: text().notNull(),
    source: campaignSource().notNull(),
    /** ad_id: Meta ad id from the CTWA referral · code: text inside the pre-filled message (TikTok) · keyword: words in the ad headline */
    matchType: campaignMatchType().notNull(),
    matchValue: text().notNull(),
    productId: uuid().references(() => products.id, { onDelete: 'set null' }),
    /** sales angle the bot should use for people coming from this ad */
    angle: text(),
    isActive: boolean().notNull().default(true),
    ...timestamps,
  },
  (t) => [index().on(t.isActive)],
);
