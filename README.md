# CRM WhatsApp de Ventas — Estratec

CRM de ventas conectado a la **API oficial de WhatsApp Cloud (Meta)** para un negocio de **dropshipping con pago contra entrega en Ecuador**.

Un **agente de ventas con IA** atiende a los clientes que llegan por anuncios de Meta y TikTok, les muestra el catálogo y toma el pedido. Un **asesor aprueba el pedido desde su WhatsApp** y elige la transportadora, y la orden se crea automáticamente en **Dropi**. El equipo trabaja la bandeja, los contactos y el embudo desde una aplicación web.

> Las reglas de trabajo, la arquitectura objetivo y las fases del proyecto están en [`CLAUDE.md`](CLAUDE.md).

---

## Índice

1. [Qué hace](#qué-hace)
2. [Flujo de una venta](#flujo-de-una-venta)
3. [Arquitectura](#arquitectura)
4. [Estructura del repositorio](#estructura-del-repositorio)
5. [Instalación y arranque](#instalación-y-arranque)
6. [Variables de entorno](#variables-de-entorno)
7. [Integraciones](#integraciones)
8. [Pantallas](#pantallas)
9. [Seguridad](#seguridad)
10. [Pruebas](#pruebas)
11. [Comandos](#comandos)
12. [Historial de fases](#historial-de-fases)
13. [Pendientes y próximos pasos](#pendientes-y-próximos-pasos)

---

## Qué hace

| Área | Funcionalidad |
|---|---|
| **WhatsApp** | Recibe mensajes con firma verificada. Envía texto, fotos, documentos, botones, listas y plantillas. Muestra los estados ✓ / ✓✓ / ✓✓ azul en tiempo real y descarga los archivos de los clientes. |
| **Regla de 24 h** | Fuera de la ventana de atención solo se permiten plantillas aprobadas. Se valida en el servidor, no solo en la pantalla. |
| **Agente de IA (Gemini)** | Conversa en español de Ecuador, recomienda productos del catálogo, envía fotos, responde con la información del negocio, arma el pedido (producto, cantidad, nombre, provincia, ciudad, dirección) y pasa a un asesor cuando hace falta. No inventa precios ni condiciones. |
| **Bot de reglas** | Menú con botones, catálogo en lista y toma de pedido guiada. Responde cuando la IA está apagada, en modo prueba para clientes que no son de prueba, o si Gemini falla. |
| **Campañas** | Reconoce de qué anuncio viene cada cliente: Meta por ID o por palabras del título; TikTok por un código en el mensaje precargado (ej. `#TT01`). Le pasa al agente el producto y el enfoque de venta de esa campaña. |
| **Aprobación por WhatsApp** | El pedido queda *Por aprobar* y el asesor recibe un mensaje con el resumen, la huella del comprador en Dropi y una lista de transportadoras con sus precios. **Un toque aprueba con la transportadora elegida.** |
| **Dropi** | Conexión con el MCP oficial: cotiza envíos, crea la orden contra entrega con la transportadora elegida, importa productos del catálogo y sincroniza el estado de la guía cada 30 min. |
| **Asignación** | Pasa la conversación a un asesor (round-robin entre asesores *En línea* con cupo). Si no hay nadie, queda en la fila *Sin asignar*, y fuera del horario envía el mensaje correspondiente. |
| **CRM** | Contactos con búsqueda y filtros, etiquetas, embudo kanban (arrastrar y soltar), notas internas, respuestas rápidas con `/`, historial por contacto y pedidos. |
| **Administración** | Asesores (alta, baja, contraseña, cupo, WhatsApp), horario, mensajes, modo del agente de IA, plantillas y conexión con Meta y con Dropi. |

---

## Flujo de una venta

```mermaid
sequenceDiagram
    autonumber
    participant C as Cliente (WhatsApp)
    participant M as Meta Cloud API
    participant API as API (webhook)
    participant W as Worker
    participant IA as Agente IA (Gemini)
    participant D as Dropi (MCP)
    participant A as Asesor (WhatsApp)

    C->>M: Escribe desde un anuncio (#TT01 / anuncio de Meta)
    M->>API: Webhook firmado
    API->>W: Cola "incoming" (responde 200 al instante)
    W->>W: Guarda contacto, mensaje y campaña de origen
    W->>IA: Historial + catálogo + campaña + info del negocio
    IA-->>W: Respuesta / foto / pedido registrado
    W->>M: Cola "outgoing" → respuesta al cliente
    W->>D: Cotiza el envío (quote_shipping) + huella del comprador
    W->>A: Resumen del pedido + lista de transportadoras
    A->>M: Elige "✅ GINTRACOM · $4,30"
    M->>API: Webhook (respuesta del asesor)
    W->>D: create_order (contra entrega, transportadora elegida)
    W->>C: "Tu pedido #1005 está confirmado"
    loop cada 30 min
        W->>D: get_order → Enviado / Entregado / Devolución
    end
```

---

## Arquitectura

| Capa | Tecnología |
|---|---|
| Monorepo | pnpm workspaces + Turborepo |
| Lenguaje | TypeScript estricto |
| API + webhook + tiempo real | Fastify, Socket.IO |
| Colas | BullMQ sobre Redis 7 |
| Base de datos | PostgreSQL 16 + pgvector, Drizzle ORM (migraciones en `packages/db/migrations`) |
| Web | Next.js (App Router) + Tailwind |
| Autenticación | Better Auth (correo y contraseña, roles `admin` / `agent`) |
| IA | Google Gemini (`@google/genai`), detrás de la interfaz `BotEngine` |
| Dropi | MCP oficial (`@modelcontextprotocol/sdk`, OAuth con PKCE) |
| Validación | Zod |
| Pruebas | Vitest |

**Principios del diseño:**

- **El webhook nunca procesa en línea.** Guarda el evento, lo encola y responde `200` en menos de un segundo; el worker hace el resto.
- **Idempotencia**: cada mensaje es único por `wamid`, los estados de entrega nunca retroceden y un pedido nunca se envía dos veces a Dropi.
- **Una sola puerta por servicio externo**: todo lo de Meta pasa por `packages/whatsapp` y todo lo de Dropi por `packages/dropi`.
- **Todo mensaje saliente pasa por la cola `outgoing`**, con reintentos solo para errores transitorios.
- **Motor del bot intercambiable**: `RuleBasedBot` y `AiSalesBot` implementan la misma interfaz. El proveedor de IA está detrás de `LlmClient`, así que se puede cambiar a un plan de pago u otro proveedor sin tocar el flujo.

---

## Estructura del repositorio

```
apps/
  api/        Fastify: webhook de WhatsApp, REST para la web, Socket.IO, login
  worker/     BullMQ: mensajes entrantes, envíos, archivos, plantillas, sincronización con Dropi
  web/        Next.js: bandeja, contactos, embudo, pedidos, productos, campañas, plantillas, ajustes
packages/
  db/         Esquema Drizzle, migraciones, seed y script para crear usuarios
  whatsapp/   Cliente de la Cloud API: parser del webhook, firma, envíos, plantillas
  dropi/      Cliente del MCP oficial de Dropi (OAuth, herramientas, cifrado de credenciales)
  core/       Lógica del negocio: conversaciones, ventana 24 h, bots, asignación, aprobación, Dropi
  shared/     Variables de entorno (zod), constantes y eventos de tiempo real
fixtures/     Webhooks de ejemplo para las pruebas
storage/      Archivos de medios en local (no se sube a git)
iniciar-crm.cmd / detener-crm.cmd   Arranque y apagado con doble clic (Windows)
```

---

## Instalación y arranque

### Requisitos

- Node.js 22 o superior y **pnpm**
- **Docker Desktop** (Postgres y Redis)
- **ngrok** con authtoken y un dominio fijo (gratuito) para recibir el webhook de Meta
- Una app de Meta con WhatsApp Cloud API, un número verificado y un token permanente de *System User*

### Primera vez

```bash
pnpm install
cp .env.example .env        # completar los valores (ver la sección siguiente)
docker compose up -d
pnpm db:migrate
pnpm db:seed                # admin inicial y etapas del embudo
```

### Día a día (Windows)

- **`iniciar-crm.cmd`** (doble clic): abre Docker si está cerrado, levanta Postgres y Redis, aplica migraciones, cierra instancias viejas, abre el túnel ngrok (minimizado), compila la web si hubo cambios y abre el navegador en http://localhost:3000. **Deja esa ventana abierta.**
- **`detener-crm.cmd`**: apaga todo. Los datos se conservan en los volúmenes de Docker.
- **`iniciar-crm.cmd -Dev`**: modo desarrollo, con recarga en vivo al editar código.

### Configurar Meta (una vez)

En **developers.facebook.com → tu app → WhatsApp → Configuración → Webhook**:

- URL de devolución: `https://<tu-dominio-ngrok>/webhooks/whatsapp`
- Token de verificación: el valor de `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
- Campos suscritos: `messages` y `message_template_status_update`

### Primer ingreso

Entra con `admin@local.test` y la contraseña de `SEED_ADMIN_PASSWORD`, y **cámbiala de inmediato** en *Ajustes → Asesores → Nueva contraseña*. Crea los asesores desde la misma pantalla o con:

```bash
pnpm user:create --name "Nombre Apellido" --email correo@dominio.com [--role admin]
```

---

## Variables de entorno

Se validan con zod al arrancar (`packages/shared/src/env.ts`): si falta una obligatoria, el proceso se detiene con un mensaje claro. **El archivo `.env` nunca se sube a git.**

| Variable | Uso |
|---|---|
| `GRAPH_API_VERSION` | Versión de la Graph API de Meta (no se escribe en el código) |
| `META_APP_ID`, `META_APP_SECRET` | App de Meta; el secreto valida la firma `X-Hub-Signature-256` |
| `WHATSAPP_ACCESS_TOKEN` | Token permanente del *System User* |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID` | Número y cuenta de WhatsApp Business (WABA) |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Texto aleatorio para la verificación del webhook |
| `DATABASE_URL`, `REDIS_URL` | Postgres y Redis |
| `API_PORT`, `WEB_URL` | Puerto de la API y dirección de la web |
| `PUBLIC_WEBHOOK_URL` | URL pública del túnel. **Por ese dominio solo se atiende el webhook** (ver *Seguridad*) |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | Sesiones. El secreto también cifra las credenciales de Dropi |
| `STORAGE_DRIVER`, `STORAGE_LOCAL_PATH` | Dónde se guardan los archivos (`local` por ahora) |
| `GEMINI_API_KEY` | Agente de IA. Sin key, responde el bot de reglas |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL` | Modelo principal y de respaldo (por defecto `gemini-3.5-flash-lite` y `gemini-3.8-flash`) |
| `BUSINESS_TIMEZONE`, `DEFAULT_COUNTRY_CODE` | `America/Guayaquil` y `593` |
| `SEED_ADMIN_PASSWORD` | Contraseña del admin inicial (solo para el seed) |

---

## Integraciones

### WhatsApp Cloud API (Meta)

- **Webhook** `GET/POST /webhooks/whatsapp`: verificación, firma HMAC-SHA256 en tiempo constante, registro crudo en `webhook_events` (se conserva 30 días) y cola.
- **Errores manejados**: `131047` (ventana cerrada), `131026` (número sin WhatsApp), `130429` y `131056` (límites, con reintentos espaciados), `190` (token vencido, con alerta al admin) y `132xxx` (errores de plantilla).
- **Plantillas**: se sincronizan cada 30 min. Se crean desde la web con validación previa (nombre, variables en orden, ejemplos, sin variable al inicio ni al final).

### Agente de IA (Google Gemini)

- **Modos** (*Ajustes → Bot IA*):
  - **Apagado**: responde el bot de reglas para todos.
  - **Prueba**: la IA atiende solo a los números autorizados.
  - **Activo**: la IA atiende a todos.
- **Herramientas del agente**: `enviar_foto_producto`, `registrar_pedido` (valida provincia, cantidad y dirección) y `pasar_a_asesor`.
- **Resistencia**: reintenta y prueba el modelo de respaldo si Gemini está saturado. Si aun así falla, responde el bot de reglas: el cliente nunca queda sin respuesta.
- **Información del negocio**: un texto editable con lo que el agente puede afirmar (tiempos de entrega, garantía, devoluciones). Lo que no está ahí, no lo promete.

> ⚠ **Privacidad**: en el **plan gratuito**, Google puede usar las conversaciones para mejorar sus productos y revisores humanos pueden leerlas. Usa el modo **Prueba** hasta activar la facturación en Google; con un plan de pago, los datos no se usan para entrenar.

### Dropi (MCP oficial)

- **Conexión**: *Ajustes → Dropi → Conectar*. Inicias sesión en la página de Dropi eligiendo **Ecuador**; el CRM nunca ve tu contraseña. Recibe un permiso OAuth (registro dinámico + PKCE) que se guarda **cifrado** (AES-256-GCM) y se renueva solo.
- **Herramientas usadas**: `list_products`, `search_cities`, `list_departments`, `list_carriers`, `quote_shipping`, `create_order`, `get_order` y `get_customer_fingerprint_profile`.
- **Al aprobar un pedido**:
  1. Se busca la ciudad exacta dentro de la provincia.
  2. Se crea la orden contra entrega con la transportadora elegida y la referencia `CRM #número`.
  3. Se guarda el número de orden de Dropi.
  - Nunca se envía dos veces. Ante una respuesta dudosa, el pedido queda marcado para revisar antes de reintentar.
- **Estados**: cada 30 min se consulta la guía y se actualizan el pedido y el embudo (*Enviado*, *Entregado*, *Rechazado*).
- **Catálogo**: *Productos → Importar de Dropi* busca productos y los crea en el CRM ya vinculados, con su foto (JPG/PNG).
- **Una sesión por cuenta**: Dropi permite una sola sesión abierta por cuenta. Lo ideal es un usuario de Dropi exclusivo para el CRM.

---

## Pantallas

| Pantalla | Para qué |
|---|---|
| **Bandeja** | Conversaciones con filtros (Todas, Mías, Sin asignar, Bot, Cerradas), chat estilo WhatsApp con formato, notas internas, respuestas rápidas `/`, plantillas, adjuntos, contador de 24 h y panel del contacto |
| **Contactos** | Búsqueda, filtros por etapa y etiqueta, ficha editable, envío de plantilla aunque la ventana esté cerrada |
| **Embudo** | Kanban por etapa: Lead → Interesado → Pedido creado → Confirmado → Enviado → Entregado / Rechazado |
| **Pedidos** | Por aprobar (transportadora y precio, Aprobar / Rechazar), estado en Dropi, reenvío |
| **Productos** | Catálogo del bot con foto y precio; vínculo e importación desde Dropi |
| **Campañas** | Anuncio o código → producto + enfoque de venta, con contactos y pedidos por campaña |
| **Plantillas** | Lista con su estado en Meta, vista previa estilo WhatsApp y creación |
| **Ajustes** *(admin)* | Asesores, Bot IA, Dropi, horario y mensajes, respuestas rápidas, conexión con Meta |

---

## Seguridad

- **Firma de Meta obligatoria** en cada webhook; los eventos con firma inválida se registran y se rechazan con `401`.
- **El túnel público solo expone el webhook**: el login, la API y Socket.IO responden `404`/`403` cuando llegan por el dominio de ngrok. El CRM solo se usa desde la red local.
- **Login**: máximo 5 intentos por minuto. Las sesiones viven 7 días, y al desactivar a un asesor se cierra su sesión y sus chats vuelven a la fila.
- **Aprobaciones**: un botón Aprobar/Rechazar solo se acepta si viene del WhatsApp de un usuario activo registrado. Un cliente no puede aprobar aunque reenvíe el código.
- **Secretos**: nunca se registran en los logs tokens, el secreto de la app ni las URL firmadas de archivos. Las credenciales de Dropi se guardan cifradas.
- **Archivos**: los medios solo se sirven por la API con sesión (`/api/media/:id`), nunca por ruta directa. La importación de fotos solo descarga desde el CDN de Dropi.

---

## Pruebas

```bash
pnpm test         # todas las pruebas (usan bases de datos *_test aparte; no tocan tus datos)
pnpm typecheck
```

Cubren, entre otros:

- **Webhook y WhatsApp**: el parser con webhooks reales de ejemplo (texto, imagen, audio, botón, anuncio, estado fallido, plantilla) y la firma.
- **Mensajes**: idempotencia, incluidos mensajes duplicados que llegan al mismo tiempo; la regla de 24 h; los estados que nunca retroceden.
- **Asignación y bots**: el round-robin con cupos, el horario, el bot de reglas y el agente de IA con un modelo simulado.
- **Ventas**: campañas, aprobación con transportadora, envío a Dropi con un MCP simulado y el cifrado de credenciales.

Ninguna prueba envía mensajes ni crea órdenes reales.

---

## Comandos

| Comando | Qué hace |
|---|---|
| `pnpm dev` | API, worker y web en modo desarrollo |
| `pnpm build:web` / `pnpm start` | Compila la web y arranca en modo rápido |
| `pnpm db:generate` | Genera una migración a partir del esquema |
| `pnpm db:migrate` / `pnpm db:seed` | Aplica migraciones / carga datos iniciales |
| `pnpm user:create --name … --email …` | Crea un usuario (muestra la contraseña una sola vez) |
| `pnpm test` / `pnpm typecheck` | Pruebas / verificación de tipos |

---

## Despliegue en Railway

Cuatro servicios dentro de un mismo proyecto (la red privada `*.railway.internal` los conecta sin configuración extra):

| Servicio | Tipo | Notas |
|---|---|---|
| `postgres` | Imagen Docker `pgvector/pgvector:pg16` | Volumen en `/var/lib/postgresql/data`. El Postgres nativo de Railway **no** incluye pgvector y la primera migración hace `CREATE EXTENSION vector` |
| `redis` | Database → Redis | Referenciar `${{Redis.REDIS_URL}}` en el backend |
| `backend` | Repo de GitHub | Start: `node scripts/start-backend.mjs` (aplica migraciones y corre API + worker juntos). Volumen en `/data` y `STORAGE_LOCAL_PATH=/data` |
| `web` | Repo de GitHub | Build: `pnpm --filter @crm/web build`. Start: `pnpm --filter @crm/web start`. Variable `NEXT_PUBLIC_API_URL=https://<dominio-backend>` |

Reglas del despliegue:

- **No definir `PUBLIC_WEBHOOK_URL`** en Railway: esa variable activa el modo "túnel solo-webhook" que bloquea la API y Socket.IO; allí el dominio público es el único que existe.
- API y worker corren en el mismo servicio para compartir el volumen de medios (Railway no comparte volúmenes entre servicios). Para separarlos hace falta implementar el `StorageDriver` S3.
- `NODE_ENV=production` activa cookies `SameSite=None; Secure` (web y API viven en dominios distintos) y el puerto lo asigna Railway vía `PORT`.
- `WHATSAPP_ACCESS_TOKEN` debe ser el token **permanente de System User**, no el temporal de 24 h del panel de Meta.

---

## Historial de fases

| Fase | Contenido |
|---|---|
| **0 — Infraestructura** | Monorepo, Docker (Postgres + pgvector, Redis), entorno validado, esquema y migraciones |
| **1 — Webhook y recepción** | Webhook con firma, cola de entrada, mensajes y estados idempotentes, archivos, login y bandeja |
| **2 — Envío y bandeja** | Envío por cola con reintentos, regla de 24 h, adjuntos, plantillas, errores de Meta, alerta de token |
| **3 — Bot, asignación y pedidos** | Bot de reglas, paso a asesor, round-robin, horario, productos y pedidos |
| **4 — CRM** | Contactos, etiquetas, embudo kanban, notas, respuestas rápidas, creación de plantillas, ajustes |
| **Agente de IA y campañas** | Agente con Gemini (con respaldo al bot de reglas), atribución Meta/TikTok, aprobación por WhatsApp |
| **Dropi** | MCP oficial: OAuth, catálogo, cotización, transportadora elegida por el asesor, creación de órdenes, estados |
| **Operación** | Scripts de arranque, modo rápido, protección del túnel, índices de rendimiento |

---

## Pendientes y próximos pasos

- **Almacenamiento S3** para los medios (hoy van en un volumen de Railway) y así poder separar API y worker en servicios independientes.
- **Gemini de pago** antes de activar el agente para todos los clientes.
- **Plantilla `nuevo_pedido_asesor`** aprobada en Meta, para avisar a asesores fuera de su ventana de 24 h. Se crea desde *Ajustes → Bot IA*.
- **Transcripción de audios** (el campo `messages.transcription` ya existe).
- **Base de conocimiento (RAG)** con pgvector para respuestas más ricas del agente.
- **Ajustes de interfaz** con shadcn/ui.
