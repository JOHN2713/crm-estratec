/** Spanish labels for activity_log actions shown in contact history. */
export function activityLabel(action: string, data: Record<string, unknown> | null): string {
  const d = data ?? {};
  switch (action) {
    case 'contact.stage_changed':
      return `Etapa → ${String(d.stage ?? '')}`;
    case 'contact.undeliverable':
      return 'No se pudo entregar un mensaje (número sin WhatsApp)';
    case 'conversation.handoff':
      return `Pasó a asesor: ${String(d.reason ?? '')}`;
    case 'conversation.assigned':
      return `Asignada a ${String(d.userName ?? 'un asesor')}${d.strategy === 'manual' ? ' (manual)' : ''}`;
    case 'conversation.queued':
      return 'En la fila: no había asesores disponibles';
    case 'conversation.taken':
    case 'conversation.taken_over':
      return 'Un asesor tomó la conversación';
    case 'conversation.returned_to_bot':
      return 'Devuelta al bot';
    case 'conversation.closed':
      return 'Conversación cerrada';
    case 'conversation.opened_by_agent':
      return 'Conversación iniciada por un asesor';
    case 'template.sent':
      return `Plantilla enviada: ${String(d.template ?? '')}`;
    case 'order.created':
      return `Pedido #${String(d.number ?? '')} creado (${String(d.quantity ?? '')} × ${String(d.product ?? '')})`;
    case 'order.status_changed':
      return `Pedido → ${String(d.status ?? '')}`;
    default:
      return action;
  }
}
