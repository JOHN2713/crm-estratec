import { SERVICE_WINDOW_MS } from '@crm/shared';

/** 24h customer-service window rule: free-form messages only while now < windowExpiresAt. */
export function computeWindowExpiry(lastInboundAt: Date): Date {
  return new Date(lastInboundAt.getTime() + SERVICE_WINDOW_MS);
}

export function isWindowOpen(windowExpiresAt: Date | null | undefined, now = new Date()): boolean {
  return windowExpiresAt != null && now.getTime() < windowExpiresAt.getTime();
}
