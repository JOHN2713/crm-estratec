import { boolean, index, integer, numeric, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './_common';
import { users } from './auth';
import { contacts, conversations } from './crm';
import { orderStatus } from './enums';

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
    city: text().notNull(),
    address: text().notNull(),
    notes: text(),
    status: orderStatus().notNull().default('pending_confirmation'),
    createdByType: text().notNull().default('bot'), // bot | user
    createdByUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
  },
  (t) => [index().on(t.contactId), index().on(t.status)],
);
