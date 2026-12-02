import { and, eq, ne } from 'drizzle-orm';
import { activityLog, contacts, conversations, pipelineStages, type Db } from '@crm/db';

/**
 * Returns the contact's current (non-closed) conversation, or opens a new one owned by
 * the agent. Used to reach a contact proactively (e.g. a template from the Contacts page).
 */
export async function openConversationForAgent(db: Db, contactId: string, userId: string) {
  return db.transaction(async (tx) => {
    const [contact] = await tx.select().from(contacts).where(eq(contacts.id, contactId)).for('update');
    if (!contact) return null;

    const [existing] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.contactId, contactId), ne(conversations.status, 'closed')));
    if (existing) return { conversation: existing, created: false };

    const [conversation] = await tx
      .insert(conversations)
      .values({
        contactId,
        status: 'open',
        botActive: false,
        assignedTo: userId,
        // carry over the window: a recently closed chat may still be inside the 24h
        lastInboundAt: contact.lastInboundAt,
        windowExpiresAt: contact.lastInboundAt ? new Date(contact.lastInboundAt.getTime() + 86_400_000) : null,
      })
      .returning();
    await tx.insert(activityLog).values({
      entityType: 'conversation',
      entityId: conversation!.id,
      action: 'conversation.opened_by_agent',
      actorType: 'user',
      actorId: userId,
      data: { contactId },
    });
    return { conversation: conversation!, created: true };
  });
}

/** Moves a contact to any stage (agents can move backwards; the bot only advances). */
export async function setContactStage(db: Db, contactId: string, stageId: string, actor: { userId: string }) {
  const [stage] = await db.select().from(pipelineStages).where(eq(pipelineStages.id, stageId));
  if (!stage) return null;
  const [before] = await db.select({ stageId: contacts.pipelineStageId }).from(contacts).where(eq(contacts.id, contactId));
  if (!before) return null;
  if (before.stageId === stageId) return stage;

  await db.update(contacts).set({ pipelineStageId: stageId }).where(eq(contacts.id, contactId));
  await db.insert(activityLog).values({
    entityType: 'contact',
    entityId: contactId,
    action: 'contact.stage_changed',
    actorType: 'user',
    actorId: actor.userId,
    data: { stage: stage.name, fromStageId: before.stageId, toStageId: stageId },
  });
  return stage;
}
