import { eq } from 'drizzle-orm';
import { orders, type Db } from '@crm/db';
import type { DropiMcp } from '@crm/dropi';
import { sendOrderToDropi } from './dropi-orders';

/**
 * What happens after an agent approves an order: create it in Dropi when connected;
 * otherwise it stays confirmed in the CRM, marked so it can be sent later.
 */
export function createDropiHook(db: Db, opts: { dropi: DropiMcp | null; countryCode?: string }) {
  return async (orderId: string) => {
    if (opts.dropi && (await opts.dropi.isConnected())) {
      return sendOrderToDropi(db, opts.dropi, orderId, { countryCode: opts.countryCode });
    }
    await db.update(orders).set({ dropiStatus: 'not_configured' }).where(eq(orders.id, orderId));
    return { ok: false, message: 'Dropi no está conectado: el pedido quedó confirmado solo en el CRM.' };
  };
}
