import { and, asc, eq, sql } from 'drizzle-orm';
import { activityLog, contacts, orders, pipelineStages, products, type Db } from '@crm/db';
import type { BotProduct } from './bot/types';

export async function activeProducts(db: Db): Promise<BotProduct[]> {
  return db
    .select({
      id: products.id,
      name: products.name,
      description: products.description,
      price: products.price,
      imageKey: products.imageKey,
      imageMime: products.imageMime,
    })
    .from(products)
    .where(eq(products.isActive, true))
    .orderBy(asc(products.sortOrder), asc(products.name));
}

/** Moves the contact to `stageName` only if it is further down the funnel than the current stage. */
export async function advanceStage(db: Db, contactId: string, stageName: string) {
  const [target] = await db.select().from(pipelineStages).where(eq(pipelineStages.name, stageName));
  if (!target) return false;
  const updated = await db
    .update(contacts)
    .set({ pipelineStageId: target.id })
    .where(
      and(
        eq(contacts.id, contactId),
        sql`coalesce((select "order" from pipeline_stages where id = ${contacts.pipelineStageId}), 0) < ${target.order}`,
      ),
    )
    .returning({ id: contacts.id });
  if (updated.length) {
    await db.insert(activityLog).values({
      entityType: 'contact',
      entityId: contactId,
      action: 'contact.stage_changed',
      actorType: 'bot',
      data: { stage: stageName },
    });
  }
  return updated.length > 0;
}

export interface NewOrder {
  contactId: string;
  conversationId: string | null;
  productId: string;
  quantity: number;
  customerName: string;
  city: string;
  address: string;
  province?: string | null;
  notes?: string | null;
  createdBy: { type: 'bot' } | { type: 'user'; userId: string };
}

/** Creates a COD order with a product snapshot; fills the contact's name/city if empty. */
export async function createOrder(db: Db, o: NewOrder) {
  return db.transaction(async (tx) => {
    const [product] = await tx.select().from(products).where(eq(products.id, o.productId));
    if (!product) throw new Error('product not found');

    const [order] = await tx
      .insert(orders)
      .values({
        contactId: o.contactId,
        conversationId: o.conversationId,
        productId: product.id,
        productName: product.name,
        quantity: o.quantity,
        unitPrice: product.price,
        total: Math.round(product.price * o.quantity * 100) / 100,
        customerName: o.customerName,
        province: o.province ?? null,
        city: o.city,
        address: o.address,
        notes: o.notes ?? null,
        // the order is credited to the campaign the customer came from
        campaignId: sql`(select campaign_id from contacts where id = ${o.contactId})`,
        createdByType: o.createdBy.type,
        createdByUserId: o.createdBy.type === 'user' ? o.createdBy.userId : null,
      })
      .returning();

    await tx
      .update(contacts)
      .set({
        name: sql`coalesce(${contacts.name}, ${o.customerName})`,
        city: sql`coalesce(${contacts.city}, ${o.city})`,
      })
      .where(eq(contacts.id, o.contactId));

    await tx.insert(activityLog).values({
      entityType: 'order',
      entityId: order!.id,
      action: 'order.created',
      actorType: o.createdBy.type === 'bot' ? 'bot' : 'user',
      actorId: o.createdBy.type === 'user' ? o.createdBy.userId : null,
      data: { number: order!.number, product: product.name, quantity: o.quantity, total: order!.total },
    });
    return order!;
  });
}
