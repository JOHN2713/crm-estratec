import { eq } from 'drizzle-orm';
import type { FastifyReply } from 'fastify';
import {
  buildTemplateComponents,
  createOutboundMessage,
  OutboundRejectedError,
  renderTemplateText,
  TemplateVariablesError,
  type TemplateValues,
} from '@crm/core';
import { messageTemplates } from '@crm/db';
import { OUTGOING_JOB_OPTIONS, SOCKET_EVENTS } from '@crm/shared';
import type { OutgoingContent } from '@crm/whatsapp';
import type { AppDeps } from './app';

/** Error with an HTTP status, mapped to a JSON reply by `replyError`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** Maps domain errors to HTTP answers; rethrows anything unexpected. */
export function replyError(reply: FastifyReply, err: unknown) {
  if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
  if (err instanceof OutboundRejectedError) {
    return reply.code(err.reason === 'not_found' ? 404 : 409).send({ error: err.reason, message: err.message });
  }
  if (err instanceof TemplateVariablesError) {
    return reply.code(422).send({ error: 'template_variables', message: err.message, missing: err.missing });
  }
  throw err;
}

/** Loads an APPROVED template and fills its variables. */
export async function templateContent(deps: Pick<AppDeps, 'db'>, templateId: string, values: TemplateValues) {
  const [tpl] = await deps.db.select().from(messageTemplates).where(eq(messageTemplates.id, templateId));
  if (!tpl) throw new HttpError(404, 'template_not_found', 'La plantilla no existe');
  if (tpl.status !== 'APPROVED') throw new HttpError(409, 'template_not_approved', 'La plantilla no está aprobada por Meta');
  const content: OutgoingContent = {
    kind: 'template',
    name: tpl.name,
    language: tpl.language,
    components: buildTemplateComponents(tpl.components, values),
  };
  return { content, displayBody: renderTemplateText(tpl.components, values), template: tpl };
}

/** Records an agent's message, puts it in the outgoing queue and notifies the inbox. */
export async function sendAgentMessage(
  deps: Pick<AppDeps, 'db' | 'outgoingQueue' | 'publisher'>,
  input: {
    conversationId: string;
    userId: string;
    content: OutgoingContent;
    displayBody?: string | null;
    replyToWamid?: string | null;
  },
) {
  const { message, conversation, contact } = await createOutboundMessage(deps.db, {
    conversationId: input.conversationId,
    content: input.content,
    displayBody: input.displayBody,
    sender: { type: 'agent', userId: input.userId },
    replyToWamid: input.replyToWamid ?? null,
  });

  await deps.outgoingQueue.add('send', { messageId: message.id }, { ...OUTGOING_JOB_OPTIONS, jobId: message.id });
  await deps.publisher.emit(SOCKET_EVENTS.messageNew, { message, conversationId: conversation.id }, { userId: conversation.assignedTo });
  await deps.publisher.emit(
    SOCKET_EVENTS.conversationUpdated,
    { conversation, contact: { id: contact.id, waId: contact.waId, name: contact.name, profileName: contact.profileName } },
    { userId: conversation.assignedTo },
  );
  return { message, conversation };
}
