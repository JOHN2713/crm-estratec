# Desplegar el CRM para un cliente nuevo (Railway)

Guía paso a paso para levantar una instancia **independiente** del CRM para otro negocio: su propio número de WhatsApp, su propia base de datos y sus propios asesores. Tiempo estimado: 1–2 horas si el cliente ya tiene Meta Business verificado; si no, la verificación de Meta puede tardar días.

> Regla de oro: **un proyecto de Railway por cliente**. Nunca compartir base de datos, Redis ni volumen entre clientes.

---

## 0. Qué debe tener el cliente antes de empezar

| Requisito | Para qué | Dónde se consigue |
|---|---|---|
| **Meta Business Manager** (idealmente verificado) | Dueño de la cuenta de WhatsApp | business.facebook.com |
| **App de Meta** tipo *Business* con el producto **WhatsApp** | Webhook y API | developers.facebook.com → Mis apps |
| **Número de WhatsApp** que NO esté usado en la app de WhatsApp normal | El número del CRM | WhatsApp Manager → Números de teléfono |
| **Usuario del sistema** con token **permanente** (permisos `whatsapp_business_messaging`, `whatsapp_business_management`) | `WHATSAPP_ACCESS_TOKEN` | Business Settings → Usuarios del sistema → Generar token |
| **Método de pago en la WABA** | Enviar plantillas (conversaciones de marketing/utilidad) | WhatsApp Manager → Facturación |
| **Clave de Gemini** (opcional, para el bot IA) | `GEMINI_API_KEY` | aistudio.google.com |
| **Cuenta de Dropi** (opcional) | Crear pedidos y cotizar transportadoras | app.dropi.ec — usar un **usuario dedicado al CRM** (Dropi permite una sola sesión por usuario) |

Datos que hay que anotar del panel de Meta: **App ID**, **App Secret**, **Phone Number ID**, **WhatsApp Business Account ID (WABA)**.

> ⚠️ El token temporal de 24 h del panel "API Setup" **no sirve** en producción: caduca y el CRM deja de enviar (error 190).

---

## 1. ¿En qué cuenta de Railway va?

| Opción | Cuándo | Quién paga |
|---|---|---|
| **A. Cuenta de Railway del cliente** (recomendada) | Clientes que pagan su propia infraestructura | El cliente, directo a Railway. Tú entras como miembro o con su acceso |
| **B. Tu workspace** | Clientes a los que les cobras una mensualidad que incluye el hosting | Tú (ver sección 9 sobre el plan) |

En ambos casos el procedimiento es el mismo.

---

## 2. Código: de dónde se despliega

Todos los clientes usan el mismo repositorio (`JOHN2713/crm-estratec`). Para que un `git push` no actualice a todos los clientes a la vez sin control:

1. Crear una rama estable, p. ej. `release` (o una por cliente: `cliente/nombre`).
2. En Railway, cada servicio del cliente apunta a esa rama (Settings → Source → Branch).
3. Cuando una versión está probada en tu instancia (`main`), se hace merge a `release` y se despliega a los clientes.

---

## 3. Crear el proyecto en Railway

1. **New Project → Empty project**. Renombrarlo con el nombre del cliente (p. ej. `crm-ferreteria-lopez`).
2. Región: **US East** (la más cercana a Ecuador).

### 3.1 Postgres
- **+ New → Database → PostgreSQL**.
- El CRM necesita la extensión `vector` (la primera migración ejecuta `CREATE EXTENSION IF NOT EXISTS vector`). La plantilla de Postgres 18 de Railway que usamos en la instancia actual la trae. Si al arrancar el backend ves `extension "vector" is not available`, borra ese Postgres y crea uno con la imagen Docker `pgvector/pgvector:pg16` y un volumen en `/var/lib/postgresql/data`.

### 3.2 Redis
- **+ New → Database → Redis**.

### 3.3 Backend (API + worker en un solo servicio)
- **+ New → GitHub Repo →** `crm-estratec` (rama del paso 2).
- Nombre del servicio: `backend`.
- Settings:
  - **Start command:** `node scripts/start-backend.mjs` (aplica migraciones y arranca API + worker).
  - **Volume:** montar en `/data` (aquí se guardan fotos, audios y documentos).
  - **Networking → Generate Domain** (será la URL pública del API y del webhook).
- Variables (sección 4).

### 3.4 Web (panel de asesores)
- **+ New → GitHub Repo →** mismo repo y rama.
- Nombre del servicio: `web`.
- Settings:
  - **Build command:** `pnpm --filter @crm/web build`
  - **Start command:** `pnpm --filter @crm/web start`
  - **Networking → Generate Domain**.
- Variables: `NODE_ENV=production` y `NEXT_PUBLIC_API_URL=https://<dominio-del-backend>`.
- ⚠️ `NEXT_PUBLIC_API_URL` se incrusta **al compilar**: si la cambias, hay que **volver a desplegar** el servicio web (Redeploy), no basta con reiniciar.

---

## 4. Variables del backend

| Variable | Valor |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (referencia, no copiar a mano) |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `WEB_URL` | `https://<dominio-del-web>` |
| `BETTER_AUTH_URL` | `https://<dominio-del-backend>` |
| `BETTER_AUTH_SECRET` | Cadena aleatoria **nueva** de 32+ caracteres (nunca reutilizar la de otro cliente) |
| `STORAGE_DRIVER` | `local` |
| `STORAGE_LOCAL_PATH` | `/data` |
| `GRAPH_API_VERSION` | La vigente, p. ej. `v26.0` |
| `META_APP_ID` / `META_APP_SECRET` | De la app de Meta **del cliente** |
| `WHATSAPP_ACCESS_TOKEN` | Token permanente del usuario del sistema |
| `WHATSAPP_PHONE_NUMBER_ID` | Del número del cliente |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | WABA del cliente |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Cadena aleatoria **nueva** (8+ caracteres) |
| `GEMINI_API_KEY` | Opcional. Lo normal es configurar la IA desde **Ajustes → Integraciones** (paso 7); esta variable solo es el respaldo si el panel está vacío |
| `BUSINESS_TIMEZONE` | Opcional, por defecto `America/Guayaquil` |
| `DEFAULT_COUNTRY_CODE` | Opcional, por defecto `593` |

Generar secretos aleatorios (PowerShell):
```powershell
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 48 | % {[char]$_})
```

**No definir `PUBLIC_WEBHOOK_URL`** en Railway: activa el modo "túnel" de desarrollo local, que bloquea todo salvo el webhook.

Nunca pegar estos valores en chats, correos ni capturas: solo en el panel de variables de Railway.

---

## 5. Primer arranque: datos iniciales

Un cliente nuevo **empieza de cero: no hay que migrar nada**. Al arrancar, el backend crea solo todas las tablas (las migraciones corren en cada inicio). Lo único que falta es el usuario administrador, las etapas del embudo y los ajustes por defecto. Para crearlos, una sola vez:

```bash
railway link                     # elegir el proyecto del cliente
railway ssh -s backend -- sh -c "SEED_ADMIN_PASSWORD='<contraseña-fuerte>' pnpm db:seed"
```

- Crea el usuario `admin@local.test` con esa contraseña. Si no pasas `SEED_ADMIN_PASSWORD` queda `admin12345`: cámbiala de inmediato.
- **Los asesores los crea el admin desde el CRM**: Ajustes → Asesores → nombre, correo y rol. El CRM genera una contraseña y la muestra una sola vez para entregársela al asesor.
- La migración de datos y medios que se hizo para Estratec (de la PC a Railway) **solo aplica a quien ya usaba el CRM en local**.

## 6. Conectar WhatsApp (Meta)

1. developers.facebook.com → app del cliente → **WhatsApp → Configuración → Webhook**:
   - **URL de devolución de llamada:** `https://<dominio-del-backend>/webhooks/whatsapp`
   - **Token de verificación:** el mismo `WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
   - Pulsar **Verificar y guardar** (debe quedar en verde).
2. En **Campos del webhook** suscribir: `messages` y `message_template_status_update`.
3. Suscribir la app a la WABA (una vez):
   ```bash
   curl -X POST "https://graph.facebook.com/v26.0/<WABA_ID>/subscribed_apps" -H "Authorization: Bearer <TOKEN>"
   ```
   Respuesta esperada: `{"success":true}`.
4. Si la app está en modo **Desarrollo**, solo recibe mensajes de números de prueba: pasarla a **En vivo** (requiere política de privacidad publicada).

---

## 7. Configuración dentro del CRM (como admin)

En `https://<dominio-del-web>`:

1. **Cambiar la contraseña del admin** (y, si se quiere, su correo).
2. **Ajustes → Horario**: nombre del negocio (lo usa el bot al saludar), horario de atención y mensaje fuera de horario.
3. **Ajustes → Asesores**: número de WhatsApp de cada asesor y si recibe avisos de pedidos. Marcar a los asesores en línea.
4. **Ajustes → Conexión Meta**: "Probar token" debe mostrar el número y su calidad.
5. **Plantillas → Sincronizar**. Crear la plantilla de aviso a asesores desde **Ajustes → Bot IA** (`nuevo_pedido_asesor`) y esperar la aprobación de Meta.
6. **Productos**: cargar el catálogo (o importarlo desde Dropi).
7. **Ajustes → Integraciones** (modelo de IA): elegir proveedor (**Gemini**, **OpenAI/ChatGPT** o **Claude**), pegar la API key del cliente, **Probar clave y cargar modelos**, elegir el modelo y **Guardar**. La clave queda cifrada en la base y se aplica desde el siguiente mensaje, sin reiniciar. Usar siempre una clave **de pago** (con saldo o facturación): las suscripciones ChatGPT Plus o Claude Pro no sirven para la API, y el plan gratuito de Gemini puede usar las conversaciones para entrenar. Si no se configura nada aquí, el CRM usa `GEMINI_API_KEY` del servidor (si existe) o solo el bot de reglas.
8. **Ajustes → Bot IA**: dejar en modo **Prueba** con el número del dueño en la lista; pasar a **Activo para todos** cuando se haya probado.
9. **Ajustes → Dropi** (opcional): **Conectar** inicia sesión con el usuario de Dropi del cliente. La URL de retorno usa `BETTER_AUTH_URL`, por eso debe ser el dominio público del backend.

---

## 8. Lista de verificación final

- [ ] `https://<backend>/health` responde OK.
- [ ] Login funciona en PC **y en el celular** (Safari incluido).
- [ ] Enviar "hola" desde un teléfono al número del cliente → aparece en la bandeja y el bot responde.
- [ ] Escribir "asesor" → la conversación pasa a un asesor en línea y le llega el aviso por WhatsApp.
- [ ] Responder desde la bandeja → el cliente lo recibe y se ven ✓✓.
- [ ] Una foto entrante se ve en el chat (prueba del volumen `/data`).
- [ ] (Dropi) Un pedido de prueba aprobado aparece en Dropi. **Hacerlo con el cliente presente: es un pedido real con envío real.**

---

## 9. Costos y capacidad en Railway

Medido en la instancia actual (Estratec, uso real de diciembre 2026):

| Servicio | RAM en uso | CPU |
|---|---|---|
| backend (API + worker) | ~470 MB | < 0,01 vCPU |
| web | ~185 MB | < 0,01 vCPU |
| Postgres | ~70 MB | < 0,01 vCPU |
| Redis | ~25 MB | < 0,01 vCPU |
| **Total** | **~750 MB** | casi nada |

Railway cobra por consumo: ~**$10 por GB de RAM al mes**, ~$20 por vCPU al mes y $0,15 por GB de volumen. **Cada instancia del CRM cuesta aprox. $7–8 al mes** con tráfico normal (sube un poco con mucho volumen de chats, más que nada en RAM).

| Plan | Mensualidad | Incluye de consumo | Límite de volumen | Para cuántos CRM |
|---|---|---|---|---|
| Hobby | $5 | $5 | 5 GB por volumen | Técnicamente varios. Cada uno suma ~$7–8 de consumo extra |
| Pro | $20 | $20 | 50 GB (ampliable) | ~3 CRM quedan cubiertos por el crédito incluido; registros de 30 días; miembros de equipo |

Cuándo pasar a Pro:
- Desde **3 clientes alojados en tu workspace** el costo es prácticamente el mismo y obtienes más volumen, registros más largos y acceso para tu equipo.
- Si un cliente se acerca a **5 GB de medios** (fotos/audios). Hoy la instancia actual usa ~0,1 GB.
### Límite de gasto (hazlo antes de sumar clientes)

**Desde el panel:** railway.com → menú de tu workspace (arriba a la izquierda) → **Settings → Usage** (o **Billing**) → sección **Usage Limits**:
- **Custom email alert** (límite suave): te avisa por correo al llegar a ese monto, p. ej. $30.
- **Hard limit** (límite duro): al alcanzarlo Railway **apaga los servicios** de todo el workspace hasta el siguiente ciclo. Ponlo con holgura (p. ej. $50), porque apagarse significa que los CRM dejan de recibir WhatsApp.

**Desde la terminal (equivalente):**
```bash
railway usage limit set --target workspace --soft 30 --hard 50
railway usage limit status
```

Los límites son por **workspace**, no por proyecto: cubren a todos los clientes alojados en tu cuenta. Si un cliente usa su propia cuenta de Railway, configúralo también allí.

Comandos útiles:
```bash
railway usage                     # gasto del mes
railway usage projects            # gasto por cliente (proyecto)
railway metrics --all --since 1d  # RAM/CPU por servicio
```

---

## 10. Mantenimiento

- **Actualizar a un cliente:** merge a su rama (`release`) → Railway despliega solo; las migraciones corren al arrancar.
- **Respaldos:** programar respaldos del volumen de Postgres (pestaña *Backups* del servicio, según disponibilidad del plan) o un `pg_dump` periódico.
- **Rotar el token de Meta** si se filtra: generar uno nuevo en el usuario del sistema, actualizar `WHATSAPP_ACCESS_TOKEN` en Railway y reiniciar el backend.
- **Webhook caído:** revisar `railway logs -s backend`; Meta reintenta durante horas, y los eventos repetidos no duplican mensajes (idempotencia por `wamid`).
