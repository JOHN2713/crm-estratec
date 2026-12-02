/** Human-readable Spanish explanations for Meta error codes shown on failed messages. */
export function friendlyMetaError(code: number | null, fallback: string | null): string {
  switch (code) {
    case 131047:
      return 'Pasaron más de 24 h desde el último mensaje del cliente. Usa una plantilla.';
    case 131026:
      return 'No se pudo entregar: el número no tiene WhatsApp o no puede recibir mensajes.';
    case 130429:
      return 'WhatsApp limitó la velocidad de envío. Se reintentó sin éxito.';
    case 131056:
      return 'Demasiados mensajes seguidos a este cliente. Espera un momento.';
    case 190:
      return 'El token de WhatsApp es inválido o expiró. Avisa al administrador.';
    case 131051:
      return 'Tipo de mensaje no soportado por WhatsApp.';
    case 131052:
      return 'No se pudo descargar el archivo del cliente.';
    case 131053:
      return 'No se pudo subir el archivo a WhatsApp (formato o tamaño no permitido).';
  }
  if (code != null && code >= 132000 && code < 133000) {
    return `Error en la plantilla: ${fallback ?? 'revisa las variables o que esté aprobada'}`;
  }
  return fallback ?? 'No se pudo enviar el mensaje.';
}
