# CRM WhatsApp de Ventas — Instrucciones para Claude Code

## Contexto del proyecto

Construimos un CRM de ventas conectado a **WhatsApp Cloud API (Meta)**, pensado para un negocio de **dropshipping contra entrega en Ecuador**. En el futuro tendrá un chatbot con RAG, transcripción de audios, pagos e integración con Dropi, pero **esta etapa es solo el núcleo del CRM y la conexión con WhatsApp**, corriendo **en local**.

Idioma: la interfaz y los textos al cliente van en **español (Ecuador)**. El código, los nombres de variables, tablas y commits van en **inglés**.

### Fuera de alcance en esta etapa (no implementar todavía)
- RAG, embeddings y base de conocimiento (solo dejar la extensión `pgvector` habilitada y la interfaz `BotEngine` preparada).
- LLM / agente de IA real (usar el bot de reglas de la Fase 3).
- Transcripción de audios (solo guardar el archivo; dejar el campo `transcription` en null).
- Pagos, Dropi, Shopify, API de Conversiones de Meta.
- Despliegue en Vercel / Railway (pero el código debe quedar listo para eso: nada atado a la máquina local salvo el almacenamiento de archivos, que va detrás de una interfaz).

---

## Stack (no cambiar sin preguntar)

| Capa | Tecnología |
|---|---|
| Monorepo | pnpm workspaces + Turborepo |
| Lenguaje | TypeScript estricto (`strict: true`) en todo |
| API + webhook | Fastify (`apps/api`) |
| Worker de colas | BullMQ (`apps/worker`) |
| Cola / caché | Redis 7 (Docker) |
| Base de datos | PostgreSQL 16 + pgvector (imagen `pgvector/pgvector:pg16`, Docker) |
| ORM / migraciones | Drizzle ORM + drizzle-kit (`packages/db`) |
| Validación | Zod (payloads, env, DTOs) |
| Frontend (bandeja + CRM) | Next.js (App Router) + Tailwind + shadcn/ui (`apps/web`) |
| Tiempo real | Socket.IO (servidor en `apps/api`, cliente en `apps/web`) |
| Auth de asesores | Better Auth (email + contraseña), roles `admin` / `agent` |
| Logs | pino (nunca loguear tokens, secretos ni el cuerpo completo de medios) |
| Tests | Vitest + fixtures JSON de webhooks reales |
| Túnel local | ngrok o cloudflared (Meta necesita HTTPS público) |

Si necesitas una dependencia fuera de esta lista, **pregunta primero**.

---

## Estructura del repositorio

```
/
├─ apps/
│  ├─ api/            # Fastify: webhook WhatsApp, REST para el front, Socket.IO
│  ├─ worker/         # BullMQ: procesa mensajes entrantes, envíos, descarga de medios, sync de plantillas
│  └─ web/            # Next.js: login, bandeja, contactos, embudo, plantillas, ajustes
├─ packages/
│  ├─ db/             # esquema Drizzle, migraciones, seed, cliente
│  ├─ whatsapp/       # cliente tipado de la Cloud API (envío, medios, plantillas, firmas)
│  ├─ core/           # lógica de dominio: conversaciones, asignación, ventana 24h, BotEngine
│  └─ shared/         # tipos, esquemas zod compartidos, constantes, env loader
├─ storage/           # archivos de medios en local (gitignored)
├─ fixtures/          # payloads de webhook de ejemplo para tests
├─ docker-compose.yml # postgres(pgvector) + redis
├─ .env.example
└─ CLAUDE.md
```

---

## Variables de entorno (`.env.example`)

```bash
# Meta / WhatsApp
GRAPH_API_VERSION=v26.0              # nunca hardcodear la versión en el código
META_APP_ID=
META_APP_SECRET=                     # para validar X-Hub-Signature-256
WHATSAPP_ACCESS_TOKEN=               # token permanente de System User
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_BUSINESS_ACCOUNT_ID=        # WABA ID
WHATSAPP_WEBHOOK_VERIFY_TOKEN=       # string aleatorio que tú defines

# Infra local
DATABASE_URL=postgres://crm:crm@localhost:5432/crm
REDIS_URL=redis://localhost:6379
API_PORT=3001
WEB_URL=http://localhost:3000
PUBLIC_WEBHOOK_URL=                  # URL https del túnel (solo informativa)

# Auth
BETTER_AUTH_SECRET=
BETTER_AUTH_URL=http://localhost:3001

# Almacenamiento
STORAGE_DRIVER=local                 # local | s3 (futuro)
STORAGE_LOCAL_PATH=./storage

# Negocio
BUSINESS_TIMEZONE=America/Guayaquil
DEFAULT_COUNTRY_CODE=593
```

Cargar y validar con zod en `packages/shared/env.ts`; si falta una variable obligatoria, el proceso debe fallar al arrancar con un mensaje claro.

---

## Modelo de datos (Drizzle, `packages/db/schema`)

Todas las tablas: `id uuid pk default gen_random_uuid()`, `created_at`, `updated_at` (timestamptz).

- **users** — asesores. `name`, `email` (unique), `role` (`admin`|`agent`), `is_active`, `is_online`, `max_open_chats` (default 20). (Tablas de sesión las gestiona Better Auth.)
- **contacts** — `wa_id` (unique, formato E.164 sin `+`), `phone`, `profile_name` (de WhatsApp), `name` (editable), `email`, `city`, `notes`, `owner_id` → users, `pipeline_stage_id` → pipeline_stages, `source` (`organic`|`ctwa_ad`|`manual`|`import`), `referral` jsonb (objeto `referral` de anuncios Click-to-WhatsApp), `opt_in_marketing` bool + `opt_in_at`, `last_inbound_at`, `blocked` bool.
- **tags** y **contact_tags** (n:m).
- **conversations** — una abierta por contacto a la vez. `contact_id`, `status` (`bot`|`pending`|`open`|`closed`), `assigned_to` → users (null si la atiende el bot), `bot_active` bool, `handoff_reason` text, `last_message_at`, `last_inbound_at`, `window_expires_at` (= last_inbound_at + 24h), `unread_count`.
- **messages** — `conversation_id`, `contact_id`, `wamid` (**unique**, idempotencia), `direction` (`inbound`|`outbound`), `sender_type` (`contact`|`agent`|`bot`|`system`), `sender_user_id`, `type` (`text`|`image`|`audio`|`video`|`document`|`sticker`|`location`|`contacts`|`interactive`|`button`|`reaction`|`template`|`unsupported`), `body` text, `payload` jsonb (contenido estructurado: botones, ubicación, etc.), `media_id`, `media_mime`, `media_path`, `media_sha256`, `transcription` (null por ahora), `reply_to_wamid`, `status` (`pending`|`sent`|`delivered`|`read`|`failed`|`received`), `error_code`, `error_title`, `template_name`, `raw` jsonb, `sent_at`, `delivered_at`, `read_at`.
- **message_templates** — espejo de Meta: `meta_id`, `name`, `language`, `category` (`MARKETING`|`UTILITY`|`AUTHENTICATION`), `status` (`APPROVED`|`PENDING`|`REJECTED`|`PAUSED`|`DISABLED`), `components` jsonb, `rejected_reason`, `last_synced_at`. Unique (`name`, `language`).
- **pipeline_stages** — `name`, `order`, `color`, `is_won`, `is_lost`. Seed: Lead, Interesado, Pedido creado, Confirmado, Enviado, Entregado (won), Rechazado (lost).
- **notes** — notas internas en la conversación: `conversation_id`, `user_id`, `body`.
- **activity_log** — eventos de auditoría: `entity_type`, `entity_id`, `action`, `actor_type`, `actor_id`, `data` jsonb (asignaciones, cambios de etapa, handoffs, envíos de plantilla).
- **webhook_events** — log crudo de todo lo que manda Meta: `payload` jsonb, `signature_valid`, `processed_at`, `error`. Retener 30 días.
- **quick_replies** — respuestas rápidas de asesores: `shortcut`, `body`.
- **settings** — clave/valor jsonb (horario de atención, mensaje fuera de horario, estrategia de asignación).

Habilitar `CREATE EXTENSION IF NOT EXISTS vector;` en la primera migración (se usará en la fase del RAG).

Índices: `messages(conversation_id, created_at)`, `conversations(status, assigned_to)`, `contacts(wa_id)`, `contacts(pipeline_stage_id)`.

---

## Flujos clave (reglas que el código debe respetar)

### 1. Webhook de WhatsApp (`apps/api`)
- `GET /webhooks/whatsapp`: verificación de Meta. Si `hub.mode === 'subscribe'` y `hub.verify_token === WHATSAPP_WEBHOOK_VERIFY_TOKEN`, responder `200` con `hub.challenge` en texto plano; si no, `403`.
- `POST /webhooks/whatsapp`:
  1. Leer el **raw body** (configurar Fastify para conservarlo) y validar `X-Hub-Signature-256` = `sha256=` + HMAC-SHA256(raw body, `META_APP_SECRET`) con comparación en tiempo constante. Si es inválida: guardar en `webhook_events` con `signature_valid=false` y responder `401`.
  2. Guardar el payload en `webhook_events`.
  3. Encolar en BullMQ (`incoming`) y responder **200 inmediatamente** (meta: < 1 s). Nunca procesar lógica pesada dentro del request: Meta reintenta si no recibe 200 y eso duplica eventos.
- El worker separa `entry[].changes[].value`:
  - `messages[]` → mensajes entrantes.
  - `statuses[]` → actualizaciones de estado de mensajes salientes (`sent`, `delivered`, `read`, `failed` con `errors[]`).
  - campo `message_template_status_update` → actualizar `message_templates`.
- **Idempotencia**: insertar mensajes con `ON CONFLICT (wamid) DO NOTHING`. Los estados nunca retroceden (no pasar de `read` a `delivered` si llegan desordenados).

### 2. Mensaje entrante (worker)
1. Upsert del contacto por `wa_id` (actualizar `profile_name`, `last_inbound_at`). Si trae `referral`, guardar y marcar `source = 'ctwa_ad'`.
2. Buscar conversación no cerrada o crear una nueva (`status = 'bot'`, `bot_active = true`).
3. Actualizar `last_inbound_at` y `window_expires_at = now + 24h`.
4. Si es medio (`image`, `audio`, `video`, `document`, `sticker`): encolar job `download-media` (ver abajo).
5. Marcar como leído (y mostrar el indicador de escritura si el bot va a responder) vía `POST /{PHONE_NUMBER_ID}/messages` con `status: "read"`.
6. Emitir por Socket.IO `message:new` y `conversation:updated`.
7. Si `bot_active` → llamar a `BotEngine.handle()`. Si no → incrementar `unread_count` y notificar al asesor asignado.

### 3. Descarga de medios
- `GET /{media-id}` → devuelve `url` temporal (expira pronto: descargar de inmediato).
- `GET <url>` con header `Authorization: Bearer <token>` → binario.
- Guardar vía `StorageDriver` (`local` ahora; `s3` después) en `storage/{yyyy}/{mm}/{wamid}.{ext}`; guardar `media_path`, `media_mime`, `media_sha256`.
- El front pide los medios por `GET /api/media/:messageId` (con auth), nunca por ruta directa.

### 4. Envío de mensajes (worker, cola `outgoing`)
- Todo envío pasa por la cola: se crea el registro con `status = 'pending'`, se llama a la API y se guarda el `wamid` devuelto.
- Tipos a soportar en `packages/whatsapp`: `sendText`, `sendTemplate` (con componentes y variables), `sendInteractiveButtons` (máx. 3 botones), `sendInteractiveList`, `sendMedia` (subir primero con `POST /{PHONE_NUMBER_ID}/media` o usar link), `sendReaction`, `markAsRead`.
- Reintentos: backoff exponencial solo para errores transitorios (429, 5xx, `130429` rate limit). No reintentar errores de negocio.

### 5. Ventana de 24 horas (regla dura)
- Solo se puede enviar mensaje libre si `now < window_expires_at`.
- Fuera de la ventana, la API y la UI **solo permiten plantillas aprobadas**. La UI muestra el contador de tiempo restante y, al vencer, reemplaza el input de texto por el selector de plantillas.
- Validar en el backend también (no confiar solo en el front).

### 6. Errores de Meta que hay que manejar explícitamente
| Código | Significado | Acción |
|---|---|---|
| `131047` | Pasaron más de 24 h (re-engagement) | Marcar `failed`, avisar en UI: "usa una plantilla" |
| `131026` | Mensaje no entregable (número sin WhatsApp, etc.) | `failed`, marcar contacto |
| `130429` | Rate limit de throughput | Reintentar con backoff |
| `131056` | Demasiados mensajes al mismo usuario en poco tiempo | Reintentar más lento |
| `190` | Token inválido o expirado | Log `fatal`, alerta en UI de admin |
| `132xxx` | Errores de plantilla (variables, no aprobada) | `failed` con detalle legible |

Guardar siempre `error_code` y `error_title` en el mensaje.

### 7. Handoff bot → asesor y asignación
- `BotEngine` (`packages/core/bot`) es una interfaz:
  ```ts
  interface BotEngine {
    handle(ctx: BotContext): Promise<BotResult>;
  }
  type BotResult =
    | { action: 'reply'; messages: OutgoingMessage[] }
    | { action: 'handoff'; reason: string; messages?: OutgoingMessage[] }
    | { action: 'noop' };
  ```
- En esta etapa implementar `RuleBasedBot`:
  - Saludo + menú con botones interactivos ("Ver productos", "Hacer un pedido", "Hablar con un asesor").
  - Palabras clave (`asesor`, `humano`, `persona`, `ayuda`) → handoff.
  - Audio, documento o algo que no entiende 2 veces seguidas → handoff.
  - Fuera del horario de atención (`settings`) → mensaje de horario y deja la conversación en `pending`.
- La fase del RAG reemplazará `RuleBasedBot` por `AiSalesBot` **sin tocar el resto del flujo**.
- Al hacer handoff: `bot_active = false`, `status = 'pending'`, se ejecuta el asignador.
- Asignador (`packages/core/assignment`): estrategia `round_robin` entre asesores `is_active && is_online` con menos de `max_open_chats` abiertos. Si no hay nadie disponible, queda en `pending` en la cola general. Registrar en `activity_log`.
- Un asesor puede devolver la conversación al bot (`bot_active = true`) o cerrarla.

### 8. Plantillas
- `POST /api/templates/sync`: `GET /{WABA_ID}/message_templates` (paginado) → upsert en `message_templates`. También correr el sync cada 30 min en el worker.
- `POST /api/templates`: crear plantilla vía `POST /{WABA_ID}/message_templates` (nombre en `snake_case`, idioma `es`, categoría, componentes con ejemplos de variables). Queda `PENDING` hasta que llegue el webhook o el próximo sync.
- UI: lista con estado, vista previa estilo WhatsApp y formulario de envío con relleno de variables.

---

## Frontend (`apps/web`)

Pantallas en orden de prioridad:
1. **Login**.
2. **Bandeja** (3 columnas): lista de conversaciones con filtros (Mías / Sin asignar / Bot / Todas / Cerradas) → chat con burbujas estilo WhatsApp, estados (✓ ✓✓ azul), medios, notas internas en otro color, respuestas rápidas con `/`, contador de la ventana de 24 h → panel lateral del contacto (datos, etiquetas, etapa del embudo, asignado, historial).
3. **Contactos**: tabla con búsqueda, filtros por etiqueta y etapa, edición.
4. **Embudo (kanban)**: columnas por `pipeline_stages`, arrastrar contactos entre etapas.
5. **Plantillas**: lista, crear, sincronizar, enviar.
6. **Ajustes** (solo admin): asesores, horario de atención, mensaje fuera de horario, estado de la conexión con Meta (probar token, ver número y calidad).

Tiempo real: el cliente Socket.IO se une a la sala `user:{id}` y a `inbox`. Eventos: `message:new`, `message:status`, `conversation:updated`, `conversation:assigned`.

---

## Fases de implementación (seguir en orden; no avanzar sin cumplir los criterios)

### Fase 0 — Infra
- Monorepo, `docker-compose.yml` (postgres pgvector + redis), env con zod, Drizzle con migración inicial y seed (admin `admin@local.test`, etapas del embudo).
- ✅ Hecho cuando: `pnpm dev` levanta api, worker y web; `pnpm db:migrate && pnpm db:seed` funciona.

### Fase 1 — Webhook y recepción
- Verificación GET, firma, log crudo, cola, procesamiento de `messages` y `statuses`, idempotencia.
- Tests con fixtures: texto, imagen, audio, botón interactivo, referral CTWA, status failed, firma inválida, wamid duplicado.
- ✅ Hecho cuando: un mensaje enviado desde un teléfono real al número de prueba aparece en la tabla `messages` y en la bandeja.

### Fase 2 — Envío y bandeja
- Cliente `packages/whatsapp`, cola `outgoing`, bandeja funcional, regla de 24 h, medios entrantes y salientes, estados en tiempo real.
- ✅ Hecho cuando: un asesor responde desde la bandeja, el cliente lo recibe y se ven los checks de entregado y leído.

### Fase 3 — Bot de reglas + handoff + asignación
- `RuleBasedBot`, menú con botones, handoff, round-robin, horario de atención.
- ✅ Hecho cuando: escribir "asesor" pasa la conversación a un asesor en línea y el bot deja de responder.

### Fase 4 — CRM
- Contactos, etiquetas, embudo kanban, notas, respuestas rápidas, plantillas (sync, creación y envío), ajustes.
- ✅ Hecho cuando: se puede enviar una plantilla aprobada a un contacto con la ventana cerrada y moverlo por el embudo.

---

## Comandos

```bash
docker compose up -d          # postgres + redis
pnpm install
pnpm db:generate              # drizzle-kit generate
pnpm db:migrate
pnpm db:seed
pnpm dev                      # api :3001, web :3000, worker
pnpm test
pnpm lint && pnpm typecheck
ngrok http 3001               # o: cloudflared tunnel --url http://localhost:3001
```

---

## Reglas de trabajo para Claude Code

- Antes de cada fase, mostrar un plan corto y los archivos a crear o modificar.
- Escribir tests para el parser del webhook, la regla de 24 h, la idempotencia y el asignador **antes** de dar la fase por terminada.
- Nunca hardcodear tokens, IDs de Meta ni la versión de la Graph API: todo desde env.
- Nunca loguear `WHATSAPP_ACCESS_TOKEN`, `META_APP_SECRET` ni URLs firmadas de medios.
- Toda llamada a Meta pasa por `packages/whatsapp` (un solo lugar para versión, auth, errores y reintentos).
- Toda escritura de mensajes salientes pasa por la cola `outgoing`.
- Los payloads de Meta se validan con zod, pero tolerando campos desconocidos (`.passthrough()`): Meta agrega campos sin aviso.
- Si la documentación oficial de Meta contradice este archivo, seguir la documentación y avisar del cambio: https://developers.facebook.com/documentation/business-messaging/whatsapp
- Commits pequeños por funcionalidad, mensajes en inglés (conventional commits).

## Preparado para fases futuras (no implementar, solo no bloquear)
- `BotEngine` intercambiable → `AiSalesBot` con LLM + RAG (pgvector) + tool calling (buscar producto, crear pedido, handoff).
- Campo `messages.transcription` → job `transcribe-audio` en el worker.
- `StorageDriver` → implementación `s3` / Supabase Storage.
- Tablas futuras: `products`, `orders`, `shipments`, `kb_documents`, `kb_chunks`.
- Despliegue: `apps/web` en Vercel; `apps/api` y `apps/worker` en Railway con Postgres y Redis gestionados.
