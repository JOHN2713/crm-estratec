import { and, eq } from 'drizzle-orm';
import { contacts, conversations, messageTemplates, users, type Db } from '@crm/db';
import type { Publisher } from '@crm/shared';
import { conversationFor, sendSystem } from './approvals';
import { isWindowOpen } from './window';

/** Name of the UTILITY template used when the assigned agent's 24h window is closed. */
export const HANDOFF_TEMPLATE_NAME = 'nueva_conversacion_asesor';

/** Suggested content for that template (created from Ajustes → Bot IA). */
export const HANDOFF_TEMPLATE = {
  name: HANDOFF_TEMPLATE_NAME,
  language: 'es',
  category: 'UTILITY' as const,
  body: '🙋 Tienes un chat nuevo por atender.\n\nCliente: {{1}}\nMotivo: {{2}}\n\nEntra a la bandeja del CRM para responderlo.',
  examples: { body: ['María Pérez', 'Pidió hablar con un asesor'] },
};

export interface AgentAlertDeps {
  db: Db;
  publisher: Publisher;
  enqueueOutgoing: (messageId: string) => Promise<unknown>;
  /** public web URL: adds a deep link to the inbox when set */
  webUrl?: string;
}

export type AgentAlertResult =
  | { sent: true; via: 'text' | 'template' }
  | { sent: false; reason: 'no_agent' | 'opted_out' | 'no_phone' | 'no_conversation' | 'window_closed_no_template' };

/**
 * WhatsApp heads-up to the agent who just got a conversation assigned (bot handoff,
 * manual assignment or queue drain). Inside their 24h window: free-form text.
 * Outside: the approved handoff template, if any. Best-effort: never throws.
 */
export async function notifyAssignedAgent(
  deps: AgentAlertDeps,
  conversationId: string,
  userId: string,
): Promise<AgentAlertResult> {
  const { db } = deps;

  const [agent] = await db
    .select({ name: users.name, phone: users.whatsappPhone, notify: users.notifyHandoffs, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, userId));
  if (!agent?.isActive) return { sent: false, reason: 'no_agent' };
  if (!agent.notify) return { sent: false, reason: 'opted_out' };
  if (!agent.phone) return { sent: false, reason: 'no_phone' };

  const [row] = await db
    .select({ conversation: conversations, contact: contacts })
    .from(conversations)
    .innerJoin(contacts, eq(contacts.id, conversations.contactId))
    .where(eq(conversations.id, conversationId));
  if (!row) return { sent: false, reason: 'no_conversation' };

  // Agents are WhatsApp contacts of the business number too (same pattern as order approvals)
  const [agentContact] = await db
    .insert(contacts)
    .values({ waId: agent.phone, phone: `+${agent.phone}`, name: agent.name, source: 'manual' })
    .onConflictDoUpdate({ target: contacts.waId, set: { waId: agent.phone } })
    .returning();
  const agentConv = await conversationFor(db, agentContact!.id);

  const clientName = row.contact.name ?? row.contact.profileName ?? `+${row.contact.waId}`;
  const reason = row.conversation.handoffReason ?? 'Conversación asignada';

  if (isWindowOpen(agentConv.windowExpiresAt)) {
    const lines = [
      '🙋 *Tienes un chat nuevo por atender*',
      '',
      `👤 ${clientName}`,
      `📱 +${row.contact.waId}`,
      `💬 ${reason}`,
      ...(deps.webUrl ? ['', `👉 Ábrelo aquí: ${deps.webUrl}/inbox`] : []),
    ];
    const sent = await sendSystem(deps, agentConv.id, { kind: 'text', body: lines.join('\n') });
    return sent ? { sent: true, via: 'text' } : { sent: false, reason: 'window_closed_no_template' };
  }

  const [template] = await db
    .select()
    .from(messageTemplates)
    .where(and(eq(messageTemplates.name, HANDOFF_TEMPLATE_NAME), eq(messageTemplates.status, 'APPROVED')));
  if (!template) return { sent: false, reason: 'window_closed_no_template' };

  const sent = await sendSystem(deps, agentConv.id, {
    kind: 'template',
    name: template.name,
    language: template.language,
    components: [
      {
        type: 'body',
        parameters: [clientName, reason].map((text) => ({ type: 'text' as const, text: text.slice(0, 900) })),
      },
    ],
  });
  return sent ? { sent: true, via: 'template' } : { sent: false, reason: 'window_closed_no_template' };
}
