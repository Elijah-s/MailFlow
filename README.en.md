<div align="center">

# MailFlow

**A team-oriented email management system with AI assistance, ticket workflows, and analytics.**

[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js](https://img.shields.io/badge/Node.js-20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](https://www.docker.com)
[![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)](https://vite.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[中文](./README.md) · [English](./README.en.md)

</div>

---

## Features

**Mail & Ticket Management**
- Unified inbox across multiple mailboxes via IMAP/SMTP
- Real-time email push with IMAP IDLE (no polling delay)
- Automatic ticket creation, assignment, categorization, and status flow
- Rich-text replies with forwarding, attachments, avatar uploads, and sender notes
- Same-sender history, thread timeline, and summary views
- Full-text email search across all accounts

**AI Assistance**
- Async translation with per-email caching (30-day TTL)
- Basic polish and smart AI polish with streaming output
- AI-powered spam filter with heuristic fallback
- Auto-reply drafts, approval workflow, published materials, and human review gates
- Reply FAQ management with editor-side reference assistance
- Thread summary preloading and caching
- AI chat assistant with built-in tools (ticket lookup, stats queries)
- Per-feature model assignment with fallback provider support
- Token usage tracking across all AI features

**Analytics & Reporting**
- Weekly reports with custom prompts and AI-generated analysis
- Shareable report links and historical snapshot comparison
- CSV/Excel export
- Reply audit, quality review center, review pool claiming, review statistics, and handling-quality checks

**Access Control & Security**
- Role-based permissions: `superadmin`, `support`, `agent`, with department-aware access
- Audit log for all security-relevant actions
- Encrypted mail account credentials at rest
- SSRF protection for outbound requests
- Fail-closed checks for production-critical configuration

**Integrations**
- External API with API key management and query logs
- Optional dispute/refund lookup via a configurable third-party endpoint
- Announcement system with schedule and popup rules
- Dynamic account `externalCode` values, avoiding hardcoded private business-line enums

---

## Screenshots

Screenshots use public demo data only. They do not contain real mailboxes, domains, or private business data.

### Mail Workspace

![Mail Workspace](docs/screenshots/mail-detail.png)

### AI Control Center

![AI Control Center](docs/screenshots/ai-config.png)

### Smart Polish

![Smart Polish](docs/screenshots/smart-polish.png)

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript + Vite |
| Backend | Node.js 20 + Express + Sequelize |
| Database | PostgreSQL 15 |
| Container | Docker + Docker Compose |
| Proxy | Nginx |

---

## Architecture

```mermaid
flowchart LR
    User["Browser"]
    Frontend["Frontend App<br/>React + Vite"]
    Backend["Backend API<br/>Express + Sequelize"]
    Auth["Auth & Permissions"]
    MailSync["Mail Sync & Delivery"]
    Tickets["Ticket Workflow"]
    AI["AI Capability Layer"]
    AutoReply["Auto Reply & Knowledge Base"]
    Reports["Analytics & Reports"]
    Quality["Quality Review Center<br/>Workbench / Pool / Stats"]
    External["External Query API"]
    DB["PostgreSQL"]
    Mail["IMAP / SMTP"]

    User --> Frontend
    Frontend --> Backend
    Backend --> Auth
    Backend --> MailSync
    Backend --> Tickets
    Backend --> AI
    Backend --> AutoReply
    Backend --> Reports
    Backend --> Quality
    Backend --> External
    Auth --> DB
    MailSync --> DB
    Tickets --> DB
    AI --> DB
    AutoReply --> DB
    Reports --> DB
    Quality --> DB
    External --> DB
    MailSync --> Mail
    AI --> AutoReply
    Tickets --> Quality
```

---

## Core Flow

```mermaid
flowchart TD
    A["User signs in"] --> B["Load mail accounts and permissions"]
    B --> C["Open mailbox / ticket views"]
    C --> D["Open mail / ticket detail"]
    D --> E["Update category, status, note, assignee"]
    D --> F["Run AI translation / polish / summary / analysis"]
    F --> G["Cache AI results and record usage"]
    D --> H["Generate or edit reply"]
    H --> I["Send through SMTP after human confirmation"]
    I --> J["Update handling status and reply audit"]
    C --> K["Manual or scheduled sync"]
    K --> L["Fetch mail via IMAP and create tickets"]
    L --> C
    J --> M["Enter quality review candidate pool"]
    M --> N["Create sampled / category / manual review tasks"]
    N --> O["Reviewer claims cases, reviews, and records decisions"]
    O --> P["Generate quality stats / CSV export"]
    C --> Q["Generate weekly report / share report"]
    Q --> R["Save snapshot and expose share link"]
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
DB_PASSWORD=your_database_password
POSTGRES_PASSWORD=your_database_password
JWT_SECRET=a_random_string_with_32_or_more_characters
MAIL_ENCRYPTION_KEY=a_64_character_hex_string
BOOTSTRAP_ADMIN_PASSWORD=your_admin_password
```

**2. Start**

```bash
docker compose --env-file server/.env up -d --build
```

- App: [http://localhost:8080](http://localhost:8080)
- Health check: [http://localhost:8080/api/health](http://localhost:8080/api/health)

The default admin username is `admin`. The password is the value of `BOOTSTRAP_ADMIN_PASSWORD`.

This version includes quality review center migrations:

- `20260630102000-add-quality-review-reviewer-ownership`
- `20260701090000-upgrade-quality-review-center`

For existing databases, run pending project migrations before starting the upgraded service.

**3. Stop**

```bash
docker compose --env-file server/.env down
# remove database volume as well:
docker compose --env-file server/.env down -v
```

---

## Local Development

```bash
# install dependencies
npm install
npm install --prefix server
npm install --prefix client

# if you want the full stack in Docker
cp server/.env.example server/.env
docker compose --env-file server/.env up -d

# if you want to run the backend directly on your host, prepare a PostgreSQL
# instance reachable at localhost:5432, for example:
docker run -d --name mailflow-dev-postgres \
  -e POSTGRES_DB=mailflow \
  -e POSTGRES_USER=mailflow \
  -e POSTGRES_PASSWORD=change_me_database_password \
  -p 5432:5432 postgres:15-alpine

# when running the server locally, change DB_HOST to localhost

# start frontend + backend
npm run dev
```

| Service | URL |
|---------|-----|
| Frontend | http://localhost:5173 |
| Backend | http://localhost:3001 |

---

## Configuration

**Required**

| Variable | Purpose |
|----------|---------|
| `DB_PASSWORD` / `POSTGRES_PASSWORD` | Database password |
| `JWT_SECRET` | JWT signing secret (32+ chars) |
| `MAIL_ENCRYPTION_KEY` | 64-char hex string for encrypting mail credentials |
| `BOOTSTRAP_ADMIN_PASSWORD` | Initial admin password |

**Optional**

| Variable / Config | Feature |
|-------------------|---------|
| AI provider settings in admin UI | Translation, polish, spam filter, chat, analytics |
| `DISPUTE_API_URL` + `DISPUTE_API_KEY` | Dispute/refund lookup |
| `EXTERNAL_API_KEY` | External email-check API |

All optional features can remain unset. The system will still start and those features will simply be unavailable.

---

## FAQ

<details>
<summary>The app cannot connect to PostgreSQL after docker compose up</summary>

Check that `DB_NAME`/`POSTGRES_DB`, `DB_USER`/`POSTGRES_USER`, and `DB_PASSWORD`/`POSTGRES_PASSWORD` match in `server/.env`.

</details>

<details>
<summary>The backend cannot connect to PostgreSQL when running locally</summary>

Set `DB_HOST=localhost` in `server/.env`, and make sure PostgreSQL is reachable on `localhost:5432`. You can use a local PostgreSQL installation or the temporary development container shown above.

</details>

<details>
<summary>Login fails</summary>

Make sure `BOOTSTRAP_ADMIN_PASSWORD` is set and the container finished its first startup so the bootstrap admin can be created. To reset it, remove the database volume and start again.

</details>

<details>
<summary>Uploaded files or AI config disappear after restart</summary>

By default only the `postgres_data` volume and `server/uploads/` are persisted. Add more mounts to `docker-compose.yml` if needed.

</details>

---

## License

[MIT](./LICENSE)

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Elijah-s/MailFlow&type=Date)](https://www.star-history.com/#Elijah-s/MailFlow&Date)
