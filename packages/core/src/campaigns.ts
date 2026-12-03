import { and, eq, sql } from 'drizzle-orm';
import { activityLog, campaigns, contacts, products, type Db } from '@crm/db';

type Campaign = typeof campaigns.$inferSelect;

export interface CampaignSignal {
  /** text of the customer's message (TikTok pre-filled messages carry a code like #TT01) */
  text: string | null;
  /** Meta Click-to-WhatsApp referral object */
  referral: Record<string, unknown> | null;
}

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Finds the campaign a message comes from. Priority: exact Meta ad id, then a code
 * typed in the message, then keywords in the ad headline/body.
 */
export function matchCampaign(list: Campaign[], signal: CampaignSignal): Campaign | null {
  const active = list.filter((c) => c.isActive && c.matchValue.trim());
  const ref = signal.referral ?? {};
  const adId = typeof ref.source_id === 'string' ? ref.source_id : null;
  const adText = fold([ref.headline, ref.body].filter((x) => typeof x === 'string').join(' '));
  const text = signal.text ? fold(signal.text) : '';

  if (adId) {
    const byId = active.find((c) => c.matchType === 'ad_id' && c.matchValue.trim() === adId);
    if (byId) return byId;
  }
  if (text) {
    const byCode = active.find((c) => c.matchType === 'code' && text.includes(fold(c.matchValue)));
    if (byCode) return byCode;
  }
  if (adText) {
    const byKeyword = active.find((c) => {
      if (c.matchType !== 'keyword') return false;
      const words = fold(c.matchValue).split(' ').filter(Boolean);
      return words.length > 0 && words.every((w) => adText.includes(w));
    });
    if (byKeyword) return byKeyword;
  }
  return null;
}

export interface CampaignContext {
  id: string;
  name: string;
  source: 'meta' | 'tiktok' | 'other';
  angle: string | null;
  productId: string | null;
  productName: string | null;
  /** headline of the Meta ad, when we have it */
  adHeadline: string | null;
}

/**
 * Attributes the contact to a campaign when a message carries an ad signal, and returns
 * the campaign the contact belongs to (new or previously attributed) for the bot.
 */
export async function attributeCampaign(db: Db, contactId: string, signal: CampaignSignal): Promise<CampaignContext | null> {
  const [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId));
  if (!contact) return null;

  const hasSignal = !!signal.referral || !!signal.text;
  let campaignId = contact.campaignId;
  if (hasSignal) {
    const list = await db.select().from(campaigns).where(eq(campaigns.isActive, true));
    const found = matchCampaign(list, signal);
    if (found && found.id !== contact.campaignId) {
      campaignId = found.id;
      await db
        .update(contacts)
        .set({
          campaignId: found.id,
          // keep "ctwa_ad" set by the webhook; mark TikTok explicitly
          ...(found.source === 'tiktok' && { source: 'tiktok_ad' as const }),
        })
        .where(and(eq(contacts.id, contactId)));
      await db.insert(activityLog).values({
        entityType: 'contact',
        entityId: contactId,
        action: 'contact.campaign_attributed',
        actorType: 'system',
        data: { campaign: found.name, source: found.source },
      });
    }
  }
  if (!campaignId) return null;

  const [row] = await db
    .select({ campaign: campaigns, productName: products.name })
    .from(campaigns)
    .leftJoin(products, eq(products.id, campaigns.productId))
    .where(eq(campaigns.id, campaignId));
  if (!row) return null;
  const referral = (contact.referral ?? signal.referral ?? {}) as Record<string, unknown>;
  return {
    id: row.campaign.id,
    name: row.campaign.name,
    source: row.campaign.source,
    angle: row.campaign.angle,
    productId: row.campaign.productId,
    productName: row.productName,
    adHeadline: typeof referral.headline === 'string' ? referral.headline : null,
  };
}

/** Count of contacts per campaign (for the Campaigns screen). */
export async function campaignStats(db: Db) {
  return db
    .select({
      campaignId: contacts.campaignId,
      contacts: sql<number>`count(*)::int`,
      orders: sql<number>`(select count(*)::int from orders o where o.campaign_id = ${contacts.campaignId})`,
    })
    .from(contacts)
    .where(sql`${contacts.campaignId} is not null`)
    .groupBy(contacts.campaignId);
}
