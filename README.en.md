<div align="center">

# MailFlow

**A team-oriented email management system with AI assistance, ticket workflows, fine-grained RBAC, and analytics.**

[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](https://www.docker.com)
[![Vite](https://img.shields.io/badge/Vite-7-646CFF?logo=vite&logoColor=white)](https://vite.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[中文](./README.md) · [English](./README.en.md) · [Changelog](./CHANGELOG.md)

</div>

---

## Features

**Mail & Ticket Workspace**
- Unified inbox across multiple mailboxes via IMAP/SMTP with account lifecycle management (soft removal and restoration)
- Real-time email push via IMAP IDLE with incremental backfill
- Proactive email compose, rich-text replies, lossless forwarding, attachments, and idempotent outbound send ledger
- Externalized inline mail image storage with authenticated proxy so media survives container restarts
- Automatic ticket creation, assignment, 13 generic default categories, sender notes, and handling status flows
- Same-sender history, thread timeline, and full-text search across all mailboxes

**AI Assistance**
- Async translation queue with per-email caching (45-day default TTL)
- Streaming smart polish for replies and proactive compose with side-by-side bilingual review (plus a standard text polish API endpoint `/api/polish`)
- AI-powered spam filter with heuristic fallback and failure backoff
- Reply FAQ library with editor-side quick reference
- Thread summary preloading and caching
- AI chat assistant with built-in ticket and analytics tools
- Per-feature AI provider/model routing with automatic fallback
- Full-feature token usage and cost tracking

**Analytics & Quality Review**
- Flat operational dashboard, agent workload, and conversation metrics
- Weekly reports with custom prompts and AI analysis
- Shareable report links (redacted in access logs) and historical snapshot comparison
- CSV/Excel export
- Reply audit and Quality Review Center (workbench, review pool claiming, stats, and exports)

**Fine-Grained RBAC & Security**
- v2 fine-grained personnel authorization: 35 atomic permissions, 3 built-in groups (Customer Service / Support / Operations), additional groups, and per-user overrides
- Local username/password + JWT authentication with automatic first-run bootstrap superadmin (`BOOTSTRAP_ADMIN_*`)
- AES-256-GCM encryption at rest for mail account credentials
- Outbound SSRF guard, sandboxed avatar CSP, security audit logs, and fail-closed production checks
- Single-container default (`PROCESS_ROLE=all`) with optional `web` / `worker` process split

**Optional Extensions (Disabled by Default)**
- **External Knowledge Base QA / Document Management & AI Reply Suggestions**: opt in via `KNOWLEDGE_ENABLED` and `AI_REPLY_SUGGESTIONS_ENABLED` (compatible with self-hosted WeKnora)
- **Generic Group Bot Webhook Notifications**: opt in via `BOT_NOTIFICATION_ENABLED`, supporting standard HTTPS webhooks, optional HMAC-SHA256 signing, SSRF protection, and host allowlists
- **Optional Third-Party Dispute Lookup**: automatically enabled when `DISPUTE_API_URL` / `DISPUTE_API_KEY` are configured; silently skipped otherwise
- External API key management with invocation logs and scheduled announcements

---

## Screenshots

All screenshots are captured from the v2 UI using pure synthetic demo data with zero real mailboxes, users, or company information.

### Mail Workspace

![Mail Workspace](docs/screenshots/mail-detail.png)

### AI Control Center

> This screenshot shows the Knowledge Base and AI Reply Suggestions extensions enabled; these optional configuration rows are hidden by default.

![AI Control Center](docs/screenshots/ai-config.png)

### Smart Polish

![Smart Polish](docs/screenshots/smart-polish.png)

### Fine-Grained Permission Center

![Fine-Grained Permission Center](docs/screenshots/permission-center.png)

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript 5 + Vite 7 |
| Backend | Node.js 22 + Express + Sequelize |
| Database | PostgreSQL 15+ (`pg_trgm`) |
| Container | Docker + Docker Compose (Node 22 Alpine multi-stage build) |
| Proxy | Nginx (static assets, API/WS proxy, authenticated inline media proxy) |

---

## Architecture

```mermaid
flowchart LR
    User["Browser"]
    Nginx["Nginx Reverse Proxy"]
    Frontend["Frontend App<br/>React 19 + Vite 7"]
    Backend["Backend Server<br/>Node.js 22 + Express<br/>(all / web + worker)"]
    Auth["Local Auth &<br/>35-Permission RBAC"]
    MailSync["IMAP/SMTP Sync,<br/>Compose & Idempotent Send"]
    Tickets["Ticket Workflow &<br/>Inline Media Storage"]
    AI["AI Layer<br/>Translate / Polish / Spam / Chat"]
    Reports["Dashboard, Reports &<br/>Quality Review Center"]
    Ext["Optional Extensions (Off by Default)<br/>Knowledge / Webhook / Dispute"]
    DB["PostgreSQL 15+"]
    Mail["IMAP / SMTP Servers"]

    User --> Nginx
    Nginx --> Frontend
    Nginx --> Backend
    Backend --> Auth
    Backend --> MailSync
    Backend --> Tickets
    Backend --> AI
    Backend --> Reports
    Backend --> Ext
    Auth --> DB
    MailSync --> DB
    Tickets --> DB
    AI --> DB
    Reports --> DB
    Ext --> DB
    MailSync --> Mail
    Tickets --> Reports
```

---

## Core Flow

```mermaid
flowchart TD
    A["User signs in (Local Account + JWT)"] --> B["Resolve fine-grained effective permissions & mailboxes"]
    B --> C["Open workspace / inbox / proactive compose"]
    C --> D["Inspect email detail & sender thread history"]
    D --> E["Update category, status, sender note, and assignee"]
    D --> F["Run AI translation / thread summary / FAQ lookup"]
    F --> G["Cache AI outputs and track token usage"]
    D --> H["Draft rich-text reply / smart polish / lossless forward"]
    H --> I["Deliver via SMTP with idempotent send ledger"]
    I --> J["Update ticket state and write reply audit"]
    C --> K["IMAP IDLE push / scheduled sync"]
    K --> L["Ingest emails, externalize inline images & create tickets"]
    L --> C
    J --> M["Enter quality review candidate pool"]
    M --> N["Create sampled / category / manual review tasks"]
    N --> O["Reviewer claims cases and records decisions"]
    O --> P["Generate quality metrics, weekly reports & shareable snapshots"]
```

---

## Quick Start

**Prerequisites:** Docker and Docker Compose.

**1. Configure environment**

```bash
cp server/.env.example server/.env
```

Update at least:

```env
DB_PASSWORD=your_strong_database_password
JWT_SECRET=a_random_string_with_32_or_more_characters
MAIL_ENCRYPTION_KEY=a_64_character_hex_string
BOOTSTRAP_ADMIN_USERNAME=admin
BOOTSTRAP_ADMIN_PASSWORD=your_admin_password
```

> Generate `MAIL_ENCRYPTION_KEY` with: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

**2. Start**

```bash
docker compose --env-file server/.env up -d --build
```

- App: [http://localhost:8080](http://localhost:8080)
- Health check: [http://localhost:8080/api/health](http://localhost:8080/api/health)
- Readiness probe: [http://localhost:8080/api/ready](http://localhost:8080/api/ready)

With `AUTO_MIGRATE=true` (default), container startup automatically applies the idempotent v2 PostgreSQL migrations and creates the initial superadmin account (with all 35 permissions) when the `Users` table is empty. If database connectivity or configuration fails, the entrypoint fails fast with a non-zero exit code.

**3. Backup & Stop**

```bash
# Backup PostgreSQL database
./scripts/backup-db.sh

# Stop containers (preserve data)
docker compose --env-file server/.env down

# Stop and delete database volume
docker compose --env-file server/.env down -v
```

---

## Upgrading from v1.x to v2.0.0

v2.0.0 is a major release with the following architectural changes:

1. **Runtime upgrade**: Upgraded backend runtime to **Node.js 22 LTS** and frontend bundler to **Vite 7**.
2. **Clean v2 PostgreSQL baseline migrations**: Consolidated legacy incremental migrations into two idempotent PostgreSQL baseline scripts (`20261228000000-v2-core-schema.js` and `20261228000100-v2-optional-extensions-schema.js`).
3. **Legacy AutoReply v3 retired**: Removed legacy AutoReply v3 routes, rule engine, approval UI, and permissions. Use Smart Polish + Reply FAQ or opt into the External Knowledge Base + AI Reply Suggestions extension instead.
4. **Fine-grained RBAC**: Replaced the 3-role model with 35 atomic permissions, 3 built-in groups, additional group memberships, and per-user overrides.
5. **Persistent volumes**: `docker-compose.yml` mounts both `./server/uploads` and `./server/runtime-config` so inline images and runtime configs persist across restarts.

**Deployment & upgrade notes:**
- **Fresh deployments (recommended)**: v2.0.0 ships a clean PostgreSQL baseline designed for a **fresh PostgreSQL 15+ database**. With `AUTO_MIGRATE=true`, startup automatically creates all tables, built-in groups, permissions, and the bootstrap superadmin.
- **Existing v1.x deployments**: v2.0.0 **does not provide automated in-place v1.x → v2.0.0 schema migration** (legacy v1 table definitions and the old 3-role schema are not upgraded in place by the clean baseline scripts). Back up your v1 instance first via `./scripts/backup-db.sh` or `pg_dump`, provision a fresh PostgreSQL database for v2.0.0, and migrate mailboxes/custom data explicitly before cutover.

---

## Optional Extensions Guide

All optional extensions default to disabled (backend routes return `404` and UI entries stay hidden until enabled in `server/.env`; when `AI_REPLY_SUGGESTIONS_ENABLED=false`, reply-suggestion endpoints remain unmounted even if `KNOWLEDGE_ENABLED=true`):

| Extension | Environment Variables | Notes |
|-----------|-----------------------|-------|
| External Knowledge Base QA & Docs | `KNOWLEDGE_ENABLED=true`<br/>`KNOWLEDGE_WEKNORA_BASE_URL=http://weknora:8080`<br/>`KNOWLEDGE_WEKNORA_API_KEY=...` (or `KNOWLEDGE_WEKNORA_API_KEY_FILE`)<br/>`KNOWLEDGE_WEKNORA_WRITE_API_KEY=...` (optional for QA-only; required for document write/publish features, via env var or `*_FILE`) | Connects to a self-hosted knowledge service (e.g. WeKnora) with per-mailbox scoped access; supports direct env vars or mounted read-only secret files |
| AI Reply Suggestions | `AI_REPLY_SUGGESTIONS_ENABLED=true` | Requires `KNOWLEDGE_ENABLED=true`; generates grounded reply suggestions inside mail detail |
| Generic Bot Webhook Notifications | `BOT_NOTIFICATION_ENABLED=true`<br/>`BOT_WEBHOOK_ALLOWED_HOSTS=hooks.example.com,*.example.org` | Standard HTTPS webhook with optional HMAC-SHA256 signing (leave signing secret blank on creation for unsigned delivery; editing an existing signed robot keeps the saved secret when blank, or check clear signing secret to switch to unsigned mode), SSRF protection, and host allowlist |
| Third-Party Dispute Lookup | `DISPUTE_API_URL=https://...`<br/>`DISPUTE_API_KEY=...` | Silently skipped when unset; supports per-account `DISPUTE_API_URL_<CODE>` / `DISPUTE_API_KEY_<CODE>` overrides via `server/.env` (automatically loaded by `docker-compose.yml`) |
| Process Role Split | `PROCESS_ROLE=web` / `worker` | Defaults to `all` in a single container; on a fresh split deployment, start `worker` (or `all`) with `BOOTSTRAP_ADMIN_*` first to run migrations, create the bootstrap superadmin, and seed default categories before starting `web` (running `npm run migrate --prefix server -- --apply` alone creates schema tables without bootstrapping admin/categories) |

---

## Local Development

Requires **Node.js 22+** and a reachable **PostgreSQL 15+** instance.

```bash
# Install dependencies
npm ci
npm ci --prefix server
npm ci --prefix client

# Configure environment (DB_HOST defaults to localhost)
cp server/.env.example server/.env

# Start a temporary PostgreSQL container for development
docker run -d --name mailflow-dev-postgres \
  -e POSTGRES_DB=mailflow \
  -e POSTGRES_USER=mailflow \
  -e POSTGRES_PASSWORD=change_me_use_a_strong_database_password \
  -p 5432:5432 postgres:15-alpine

# Apply v2 baseline migrations
npm run migrate --prefix server -- --apply

# Start frontend and backend together
npm run dev
```

| Service | URL |
|---------|-----|
| Frontend | http://localhost:5173 |
| Backend | http://localhost:3001 |

---

## FAQ

<details>
<summary>Container exits immediately after docker compose up</summary>

`AUTO_MIGRATE=true` uses fail-fast startup in v2. Inspect `docker compose logs app` and verify `DB_PASSWORD`, `JWT_SECRET` (32+ chars), and `MAIL_ENCRYPTION_KEY` (64 hex chars) in `server/.env`.

</details>

<details>
<summary>How do I sign in on a fresh deployment?</summary>

MailFlow does not hardcode default credentials in application code. When the `Users` table is empty and both `BOOTSTRAP_ADMIN_USERNAME` (set to `admin` in `server/.env.example`) and `BOOTSTRAP_ADMIN_PASSWORD` (6+ chars) are provided, startup under `PROCESS_ROLE=all` or `worker` automatically bootstraps a superadmin with all 35 permissions enabled. Existing user rows are never overwritten.

</details>

<details>
<summary>Why are Knowledge Base and Bot Notification menus hidden?</summary>

Both are optional extensions disabled by default. Set `KNOWLEDGE_ENABLED=true` or `BOT_NOTIFICATION_ENABLED=true` in `server/.env`, then recreate the app container with `docker compose --env-file server/.env up -d --force-recreate app` so Compose applies the updated environment variables.

</details>

<details>
<summary>Do inline images or runtime configs survive container restarts?</summary>

Yes. `docker-compose.yml` mounts `postgres_data`, `./server/uploads` (avatars and inline mail images), and `./server/runtime-config` by default.

</details>

---

## License

[MIT](./LICENSE)

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Elijah-s/MailFlow&type=Date)](https://www.star-history.com/#Elijah-s/MailFlow&Date)
