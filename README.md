# Lembrador de Contas

A personal bill-tracking web application. Keeps track of recurring bills, fetches values from email, table, or external API sources, and sends push notifications for upcoming payments.

## Features

- **Household Wallet SPA** (React 19 + Vite): `/carteira` with deep links `/app/casa`, `/app/fontes`, `/app/ajustes` and `/app/notificacoes`, plus legacy EJS pages
- Dashboard with per-user bill list, grouped by payment type (PIX, Dinheiro)
- Three value sources per bill: **Table** (manual entry), **Email** (parsed from Gmail), **API** (HTTP fetch + JSON path)
- CORSAN/Aegea connector (OAuth2 + API Gateway) for water bills via email and API
- Web Push notifications (PWA-ready, requires VAPID keys) via the JSON API `/api/notifications/push/*` and `/api/notifications/devices/*`
- Multi-layer authentication: Cloudflare Access JWT auto-login, email + shared password login, admin role for write operations
- Bill processing: computes active bills for previous / current / next month, with closed-period locking and SSE progress (`/api/sync/stream`)
- Bill reports: consolidated or per-user monthly bill reports with split summary, print/PDF view, and CSV export
- Database backup & restore: export all collections as a `.zip` archive and import `.zip` backups (full replace or merge by ID, admin only)

## Tech stack

- **Runtime:** Bun
- **Framework:** Express 4 + EJS templates (legacy) and a JSON/SSE API (`/api/*`)
- **Frontend:** React 19 + Vite + Tailwind (SPA in `client/`, served from `dist/client`), plus legacy EJS/Bootstrap 4/jQuery views
- **Database:** MongoDB (Mongoose ODM)
- **Security:** helmet, csrf-csrf, express-rate-limit, jose (Cloudflare Access JWT), SSRF guard on external API URLs (DNS resolution + no redirects)
- **Logging:** Pino
- **Testing:** Bun test runner

---

## Prerequisites

- [Bun](https://bun.sh) ≥ 1.3.5
- MongoDB instance (local or remote)

---

## Local setup (without Docker)

```bash
# 1. Clone the repo
git clone <repo-url>
cd lembrador-contas/volumes/lembrador-contas

# 2. Install dependencies
bun install

# 3. Configure environment
cp .env.example .env
# Edit .env and fill in your values (see Environment variables below)

# 4. Start the server
bun run start          # production
bun run dev            # watch mode (auto-restart on file change)
```

The app listens on `http://localhost:9090` by default.

---

## Docker setup

```bash
# 1. Copy and fill in the environment file at the repo root
cp volumes/lembrador-contas/.env.example .env
# Edit .env

# 2. Build and start both services (app + MongoDB)
docker compose -f docker-compose.amd64.yml up --build -d

# 3. View logs
docker compose -f docker-compose.amd64.yml logs -f lembrador-contas
```

The first `--build` compiles the image and runs `bun install` inside it.
Subsequent starts skip the install step (deps are cached in a named Docker volume).

To stop: `docker compose -f docker-compose.amd64.yml down`

> `docker-compose.arm32.yml` is kept in sync for security parity, but Bun does not publish 32-bit ARM builds, so it will not run on armv7 hosts — use amd64/arm64 hosts.

---

## Environment variables

Copy `.env.example` to `.env` and fill in the values below.

| Variable | Required | Description |
|---|---|---|
| `MONGODB_IP` | Yes | MongoDB host / IP |
| `MONGODB_PORT` | No | MongoDB port (default `27017`) |
| `MONGODB_USER` | Yes | MongoDB username |
| `MONGODB_PASSWORD` | Yes | MongoDB password |
| `MONGODB_DATABASE` | No | Database name (default `lembrador-contas`) |
| `PORT` | No | App HTTP port (default `9090`) |
| `APP_PASSWORD` | No | Shared password for email-based login. If unset, auth is disabled (dev mode) |
| `SESSION_SECRET` | Yes | Random secret for session encryption. Generate with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `VAPID_PUBLIC_KEY` | No | Web Push public key (push notifications disabled if missing) |
| `VAPID_PRIVATE_KEY` | No | Web Push private key |
| `VAPID_MAILTO` | No | Contact email for VAPID |
| `LOG_LEVEL` | No | Pino log level: `debug`, `info`, `warn`, `error` (default `info`) |
| `CF_ACCESS_TEAM_DOMAIN` | No | Cloudflare Access team domain. Enables auto-login via Cloudflare JWT when set with `CF_ACCESS_AUD` |
| `CF_ACCESS_AUD` | No | Cloudflare Access application audience tag |
| `GOOGLE_OAUTH_REDIRECT_URL` | No | OAuth redirect URL for Gmail integration (default: `http://localhost:9090/oauth2/callback`) |
| `GOOGLE_OAUTH_WAIT_TIMEOUT_MS` | No | Milliseconds to wait for the Google OAuth callback before failing (default `120000`) |
| `TRUST_PROXY` | No | Set to `1` when behind a reverse proxy (Cloudflare/Docker) so rate limiting sees the real client IP |
| `ALLOW_PRIVATE_API_URLS` | No | Set to `true` only if external bill APIs may use private/internal addresses (default blocked) |
| `CORSAN_*` | No | CORSAN/Aegea connector credentials: `CORSAN_CLIENT_ID`, `CORSAN_API_SCOPE`, `CORSAN_APIM_SUBSCRIPTION_KEY`, `CORSAN_TENANT_ID`, `CORSAN_CPF`, `CORSAN_MATRICULA`, `CORSAN_REFRESH_TOKEN` |
| `REMINDER_DAYS` | No | Days before due date to send reminders (default `3`) |
| `NOTIFICATION_CHECK_INTERVAL` | No | Scheduler interval in ms (default `3600000`) |
| `NOTIFICATION_DEDUPE_WINDOW_DAYS` | No | Days of reminder history loaded for dedupe checks (default `14`) |
| `DOWNLOADS_RETENTION_DAYS` | No | Days to retain downloaded PDFs before cleanup of unreferenced files (default `7`) |

### Generating VAPID keys

```bash
node -e "const wp=require('web-push'); const k=wp.generateVAPIDKeys(); console.log(JSON.stringify(k,null,2))"
```

---

## Security

- **Helmet** — sets security-related HTTP headers (CSP disabled because the app uses inline scripts and CDN resources)
- **CSRF** — double-submit cookie pattern via csrf-csrf; tokens are exposed to EJS views as `csrfToken` and validated on all POST requests (`_csrf` body field or `x-csrf-token` header)
- **Rate limiting** — 1000 requests per 15 minutes per IP on all routes; login route has a stricter 10-attempt / 15-minute limiter
- **Input validation** — `validateBody` middleware checks required fields, patterns, enums, and ranges; `validateObjectId` rejects malformed MongoDB ObjectIds with 400 (also on legacy `/update` routes and `/api/notifications/devices/:id`)
- **SSRF guard** — external API URLs are DNS-resolved before fetching and blocked if any resolved address is private/loopback/metadata; fetches use `redirect: 'error'` (no redirect following)
- **Push ownership** — `POST /notifications/test` with an `endpoint` only targets the caller's own devices (403 otherwise); push registration via `/api` is authenticated per user
- **Cloudflare Access** — optional auto-login via JWT verification when `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are set. Explicit login (email + password) overrides Cloudflare auth
- **Admin role** — User model has an `admin` boolean flag. The `requireAdmin` middleware protects write operations (bill processing, payments, and data deletion). Non-admin users can view but not modify data

---

## Bill value sources

Each bill has a **Value Source Type** that determines how the amount is fetched during processing:

| Type | Description |
|---|---|
| **TABLE** | Value entered manually per period (month/year) in the Tables section |
| **EMAIL** | Value parsed from a Gmail inbox using a configured parser |
| **API** | Value fetched from an HTTP endpoint; extracted via a dot-notation JSON path (e.g. `data.amount`) |

---

## Routes overview

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Redirect to dashboard |
| `GET` | `/dashboard` | Main dashboard |
| `GET` | `/dashboard/user-bill-list` | Filtered bill list by user and period |
| `POST` | `/dashboard/processBills` | Trigger bill processing (admin only) |
| `POST` | `/dashboard/paybill/:id` | Mark an active bill as paid (admin only) |
| `POST` | `/dashboard/deleteProcessed` | Delete all processed active bills (admin only) |
| `GET` | `/users/list` | User list |
| `GET/POST` | `/users/new`, `/users/add` | Create user |
| `GET/POST` | `/users/edit/:id`, `/users/update` | Edit user |
| `GET` | `/bills/list` | Bill list |
| `GET/POST` | `/bills/new`, `/bills/add` | Create bill |
| `GET/POST` | `/bills/edit/:id`, `/bills/update` | Edit bill |
| `GET` | `/tables/list` | Table list |
| `GET` | `/emails/list` | Email source list |
| `GET` | `/apis/list` | API source list |
| `GET` | `/notifications/push/public_key` | Get VAPID public key (legacy; SPA uses `/api/notifications/push/public_key`) |
| `POST` | `/notifications/push/register` | Register push subscription (legacy; SPA uses `/api/notifications/push/register`) |
| `POST` | `/notifications/push/send` | Send push notification to all subscribers (admin only; SPA uses `/api/notifications/push/send`) |
| `GET` | `/carteira` | Household Wallet SPA shell |
| `GET` | `/api/session` | Session status + CSRF token |
| `GET` | `/api/bootstrap` | Hydrate active bills, residents and closed periods |
| `GET` | `/api/sync/stream` | SSE progress for bill processing (heartbeat every 15s) |
| `POST` | `/api/active-bills/:id/toggle-paid` | Toggle paid state (admin only) |
| `POST` | `/api/notifications/push/register` | Register push subscription (authenticated) |
| `POST` | `/api/notifications/push/send` | Trigger reminder check (admin only) |
| `PATCH/DELETE` | `/api/notifications/devices/:id` | Rename/toggle/delete a device (owner or admin) |
| `GET` | `/reports` | Bill report page with filters, user split summary, and print/PDF layout |
| `GET` | `/reports/export.csv` | Export filtered bill report as `.csv` |
| `GET` | `/backup` | Database backup & restore management page (admin only) |
| `GET` | `/backup/download` | Download full database backup as `.zip` (admin only) |
| `POST` | `/backup/import` | Import database backup from `.zip` (`replace` or `merge`, admin only) |
| `GET` | `/health` | Health check (returns `{"status":"ok"}`) |
| `GET/POST` | `/login`, `/logout` | Authentication |

---

## Project structure

```
src/
  app.js                 # Express app setup, middleware pipeline
  bin/www                # Entry point
  db.js                  # Mongoose connection + model registry
  enums.js               # Shared enums (status, payment type, etc.)
  middleware/
    auth.js              # requireAuth, requireAdmin
    cfAccess.js          # Cloudflare Access JWT verification
    csrf.js              # CSRF token generation and validation
    validate.js          # Request body validation
    validateObjectId.js  # MongoDB ObjectId param validation
  models/                # Mongoose schemas (Bill, ActiveBill, User, Table, Email, API, etc.)
  routes/                # Express route modules
  util/
    asyncHandler.js      # Async error wrapper for route handlers
    billProcessing.js    # Bill processing logic (periods, grouping, totals)
    urlValidator.js      # SSRF guard (DNS resolution + private-IP block)
    googleAuth.js        # Gmail OAuth2 flow with timeout
    downloadsCleanup.js  # Retention cleanup preserving referenced PDFs
    notificationScheduler.js # Reminder evaluation and push dispatch
    periodLock.js        # Closed-period locking
    logger.js            # Pino logger instance
    base64Util.js        # Base64 encoding/decoding helpers
    emailUtils.js        # Email-related utilities
    gmail.js             # Gmail API integration
  parser/
    cpflEmailParser.js   # CPFL electricity bill email parser
    corsanEmailParser.js # CORSAN water bill email parser
  views/                 # EJS templates
  public/                # Static assets (CSS, JS, service worker)
  __tests__/             # Test files (Bun test runner)
client/                  # React 19 + Vite SPA (src/, built to dist/client)
```

---

## Development tips

- **Watch mode:** `bun run dev` restarts the server on any file change.
- **Skip auth locally:** leave `APP_PASSWORD` unset in `.env`.
- **MongoDB without credentials:** leave `MONGODB_USER` / `MONGODB_PASSWORD` unset for a local unauthenticated instance.
- **Log verbosity:** set `LOG_LEVEL=debug` to see all internal log messages.
- **API spec:** an OpenAPI 3.0 spec is available at `volumes/lembrador-contas/openapi.yaml`.

---

## Testing

Tests use Bun's built-in test runner. The `src/__tests__/` directory covers middleware, utilities, parsers, and route handlers (376 tests across 38 files at the time of writing, including the E2E flow in `e2e-flow.test.js`).

```bash
bun run test              # run all tests
bun run test:coverage     # run with coverage report
bun run test:watch        # watch mode (re-run on file change)
```

Tests require `SESSION_SECRET` (set automatically by the scripts above). No MongoDB connection is needed — route tests use an in-memory mock setup.

CI runs automatically via GitHub Actions on every push and pull request (`.github/workflows/test.yml`).
