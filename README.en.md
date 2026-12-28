<div align="center">

# MailFlow

**An open-source AI email workspace built for support & operations teams**

Unify multi-mailbox real-time sync, proactive compose, end-to-end AI assistance, flat operational analytics, quality review, and 35-permission RBAC in one self-hosted platform.

[![Release](https://img.shields.io/badge/Release-v2.0.0-2563EB?style=flat-square)](https://github.com/Elijah-s/MailFlow/releases/tag/v2.0.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-10B981?style=flat-square)](./LICENSE)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111827)](https://react.dev)
[![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js 22](https://img.shields.io/badge/Node.js-22_LTS-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![PostgreSQL 15+](https://img.shields.io/badge/PostgreSQL-15%2B-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com)

[简体中文](./README.md) · **English** · [Changelog](./CHANGELOG.md)

[Highlights](#highlights) · [Screenshots](#screenshots) · [Quick Start](#quick-start) · [Optional Extensions](#extensions) · [Architecture](#architecture) · [v1 → v2 Upgrade](#upgrade) · [FAQ](#faq)

<br />

<img src="docs/screenshots/mail-detail.png" alt="MailFlow v2.0.0 Unified Mail & Ticket Workspace" width="100%" />

<sub>MailFlow v2.0.0 Mail Workspace: unified multi-account inbox, side-by-side translation, AI thread summaries, and ticket workflow in one view (synthetic demo data)</sub>

</div>

---

<a id="highlights"></a>

## Why MailFlow?

Shared mailboxes break down quickly as support and operations teams scale: **unclear ownership, duplicate replies, slow cross-language drafting, zero visibility into response speed or reply quality, and all-or-nothing access controls**.

**MailFlow v2.0.0** brings real-time multi-account email, embedded AI workflows, ticket tracking, flat analytics, quality review, and fine-grained RBAC into a clean, self-hosted workspace—ready in a single Docker container out of the box, with optional extensions and `web`/`worker` process splitting whenever you need to scale.

### Key Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>📬 Unified Multi-Mailbox &amp; Proactive Compose</h3>
      <p>Bring every team mailbox into one real-time workspace with zero missed threads or duplicate sends.</p>
      <ul>
        <li><strong>Real-Time Sync &amp; Lifecycle</strong>: Multi-account IMAP/SMTP with IMAP IDLE push, incremental backfill, and soft account removal/restoration that preserves historical tickets and audit trails.</li>
        <li><strong>Complete Outbound Workflow</strong>: Proactive compose, rich-text replies, lossless inline-image forwarding, attachments, and an <strong>idempotent outbound send ledger</strong> to prevent duplicate deliveries.</li>
        <li><strong>Durable Media &amp; Tickets</strong>: Inline images are externalized to persistent storage behind an authenticated proxy so media survives container restarts. Auto-ticketing with 13 generic default categories, sender notes, full sender history, and <code>pg_trgm</code> cross-account search.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>✨ End-to-End AI Assistance</h3>
      <p>AI woven directly into reading, translating, drafting, filtering, and analytics—never bolted on as an afterthought.</p>
      <ul>
        <li><strong>Async Translation &amp; Summaries</strong>: Background translation queue cached per email (45-day default TTL) plus preloaded thread summaries for long customer histories.</li>
        <li><strong>Streaming Bilingual Smart Polish</strong>: Stream polished replies and outbound emails with side-by-side bilingual review (plus a standard <code>/api/polish</code> API endpoint) and one-click Reply FAQ snippets in the editor.</li>
        <li><strong>Filtering, Chat &amp; Model Failover</strong>: AI spam filtering with heuristic fallback and backoff, an AI chat assistant with ticket/analytics tools, per-feature provider/model routing with automatic fallback, and full token/cost tracking.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📊 Flat Analytics &amp; Quality Review</h3>
      <p>Move beyond raw inbox counts to actionable visibility across volume, turnaround speed, and reply quality.</p>
      <ul>
        <li><strong>Redesigned Flat Dashboard</strong>: Period-over-period trends, top issue categories, 24-hour arrival peaks, conversation coverage and completion funnels, ticket resolution speed, and agent workload metrics.</li>
        <li><strong>AI Weekly Reports &amp; Safe Sharing</strong>: Generate custom-prompt AI weekly reports, compare historical snapshots, export CSV/Excel, and share report links with automatic access-log redaction.</li>
        <li><strong>Reply Audit &amp; Quality Review Center</strong>: Queue cases via random sampling, category filters, or manual batches; claim cases from the review pool, inspect bilingual email/reply pairs, and export QA metrics.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔐 35-Permission RBAC &amp; Hardened Security</h3>
      <p>Built around real team roles and fail-closed production defaults for confident self-hosting.</p>
      <ul>
        <li><strong>35 Atomic Permissions</strong>: 3 built-in system groups (Customer Service / Support / Operations), custom subgroups, additional group memberships, per-user overrides, effective-access inspection, and audit logs.</li>
        <li><strong>Local Auth &amp; Security Baseline</strong>: Local username/password + JWT with first-run <code>BOOTSTRAP_ADMIN_*</code> superadmin creation, AES-256-GCM encrypted mail credentials, outbound SSRF protection, sandboxed avatar CSP, and fail-closed startup checks.</li>
        <li><strong>Flexible Topology</strong>: Starts as a single container (<code>PROCESS_ROLE=all</code>) and scales horizontally into dedicated <code>web</code> and <code>worker</code> roles when needed.</li>
      </ul>
    </td>
  </tr>
</table>

> [!TIP]
> **Zero-Overhead Optional Extensions (All Disabled by Default)**: Core MailFlow runs cleanly with no external extension dependencies. Opt in via `server/.env` whenever you want **External Knowledge Base QA / Document Management & AI Reply Suggestions** (compatible with self-hosted WeKnora), **Generic Group Bot HTTPS Webhooks** (optional HMAC-SHA256 signing + host allowlist), or **Third-Party Dispute Lookup**, alongside built-in external API key management and scheduled announcements.

---

<a id="screenshots"></a>

## Visual Tour

> All screenshots below are captured from the real MailFlow v2.0.0 UI using 100% synthetic demo data—zero real mailboxes, users, or organizations.

### 1. Flat Operational Dashboard & Quality Review Center

An editorial-style flat dashboard surfaces volume changes, category distribution, and conversation completion funnels at a glance, while the Quality Review workbench unifies task queues, AI thread summaries, bilingual email review, and QA decisions.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/dashboard-overview.png" alt="Flat Operational Dashboard" width="100%" />
      <br />
      <strong>Flat Operational Dashboard</strong>
      <br />
      <sub>Period-over-period trends, top issue categories, conversation completion funnel, and resolution speed</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/quality-review.png" alt="Quality Review Center Workbench" width="100%" />
      <br />
      <strong>Quality Review Center</strong>
      <br />
      <sub>Live QA KPIs, claimable review queues, cached thread summaries, and side-by-side bilingual review</sub>
    </td>
  </tr>
</table>

### 2. Proactive Compose & Streaming Bilingual Smart Polish

Send proactive emails from any active team mailbox, draft in your native language, and stream a polished multilingual version alongside a bilingual review column before sending.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/compose-workspace.png" alt="Proactive Compose Workspace" width="100%" />
      <br />
      <strong>Proactive Compose Workspace</strong>
      <br />
      <sub>Multi-mailbox sender switcher, To/Cc/Bcc chips, rich-text inline images &amp; attachments, and AI polish language selector</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/smart-polish.png" alt="Streaming Bilingual Smart Polish" width="100%" />
      <br />
      <strong>Streaming Bilingual Smart Polish</strong>
      <br />
      <sub>Draft on the left, polished target-language copy in the middle, and review translation on the right</sub>
    </td>
  </tr>
</table>

### 3. Fine-Grained Permission Center & AI Control Center

Configure member and team-leader capabilities across 35 atomic permissions with automatic dependency resolution, and assign independent primary and fallback models to every AI capability.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/permission-center.png" alt="Fine-Grained Permission Center" width="100%" />
      <br />
      <strong>Fine-Grained Permission Center</strong>
      <br />
      <sub>35 atomic permissions, member vs. leader scopes, automatic prerequisite syncing, and change audit trail</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/screenshots/ai-config.png" alt="AI Control Center" width="100%" />
      <br />
      <strong>AI Control Center</strong>
      <br />
      <sub>Per-feature primary/fallback provider routing (Knowledge Base &amp; AI Reply Suggestions rows are shown enabled here and stay hidden by default)</sub>
    </td>
  </tr>
</table>

---

<a id="quick-start"></a>

## 5-Minute Quick Start (Docker Compose)

**Prerequisites**: Docker and Docker Compose.

### Step 1: Configure Environment

```bash
git clone https://github.com/Elijah-s/MailFlow.git
cd MailFlow
cp server/.env.example server/.env
```

Edit `server/.env` and set at least these **5 required variables**:

| Variable | Requirement | Example |
|---|---|---|
| `DB_PASSWORD` | Strong PostgreSQL password | `your_strong_db_password` |
| `JWT_SECRET` | Random signing secret (32+ characters) | `replace_with_32+_random_chars` |
| `MAIL_ENCRYPTION_KEY` | AES-256-GCM key (**64-character hex string**) | Generate with command below |
| `BOOTSTRAP_ADMIN_USERNAME` | Initial superadmin username created on an empty DB | `admin` |
| `BOOTSTRAP_ADMIN_PASSWORD` | Initial superadmin password (6+ characters) | `your_admin_password` |

```bash
# Generate a 64-character hex MAIL_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Step 2: Build & Start

```bash
docker compose --env-file server/.env up -d --build
```

Once healthy, open:

- **Web App**: [http://localhost:8080](http://localhost:8080) (customize via `APP_PORT`)
- **Health Check**: [http://localhost:8080/api/health](http://localhost:8080/api/health)
- **Readiness Probe**: [http://localhost:8080/api/ready](http://localhost:8080/api/ready)

> [!NOTE]
> `AUTO_MIGRATE=true` is enabled by default. When started against a **fresh empty PostgreSQL 15+ database**, container startup idempotently applies the v2 baseline migrations, seeds built-in groups and default categories, and creates the initial superadmin (with all 35 permissions) from `BOOTSTRAP_ADMIN_*`. Any database or critical config error triggers a fail-fast exit so you can inspect `docker compose logs app` immediately.

### Common Operations

```bash
# Back up PostgreSQL (writes gzipped SQL dump into ./backups/)
./scripts/backup-db.sh

# Recreate the app container after editing server/.env so new env vars take effect
docker compose --env-file server/.env up -d --force-recreate app

# Stop containers (preserves database volume and mounted directories)
docker compose --env-file server/.env down

# Stop containers and remove the database volume (destructive)
docker compose --env-file server/.env down -v
```

---

<a id="extensions"></a>

## Optional Extensions & Process Splitting

### Optional Extensions Matrix (All Disabled by Default)

Disabled extensions return `404` on backend routes and hide their UI entries automatically. When `AI_REPLY_SUGGESTIONS_ENABLED=false`, reply-suggestion endpoints remain unmounted even if `KNOWLEDGE_ENABLED=true`. After updating `server/.env`, run `docker compose --env-file server/.env up -d --force-recreate app` to apply changes.

| Extension | Key Environment Variables | Behavior & Requirements |
|---|---|---|
| **External Knowledge Base QA & Docs** | `KNOWLEDGE_ENABLED=true`<br/>`KNOWLEDGE_WEKNORA_BASE_URL=http://weknora:8080`<br/>`KNOWLEDGE_WEKNORA_API_KEY=...` (or `KNOWLEDGE_WEKNORA_API_KEY_FILE`)<br/>`KNOWLEDGE_WEKNORA_WRITE_API_KEY=...` (or `*_FILE`) | Connects to a self-hosted knowledge service (e.g. WeKnora) with per-mailbox scoped access. Accepts env vars or mounted read-only secret files (`*_FILE` takes precedence). **`KNOWLEDGE_WEKNORA_WRITE_API_KEY` is optional for QA-only usage and required when enabling document write/publish features.** |
| **AI Reply Suggestions** | `AI_REPLY_SUGGESTIONS_ENABLED=true` | Requires `KNOWLEDGE_ENABLED=true`; generates knowledge-grounded reply drafts inside mail detail. |
| **Generic Group Bot Webhooks** | `BOT_NOTIFICATION_ENABLED=true`<br/>`BOT_WEBHOOK_ALLOWED_HOSTS=hooks.example.com,*.example.org` | Standard HTTPS webhook delivery with SSRF protection, host allowlisting, and **optional HMAC-SHA256 signing**: leave the signing secret blank on creation for unsigned delivery; when editing an existing signed robot, leaving it blank preserves the saved secret, or check "Clear signing secret" to switch back to unsigned mode. |
| **Third-Party Dispute Lookup** | `DISPUTE_API_URL=https://...`<br/>`DISPUTE_API_KEY=...` | Silently skipped when unset. Supports per-account `externalCode` overrides via `DISPUTE_API_URL_<CODE>` / `DISPUTE_API_KEY_<CODE>` in `server/.env` (automatically loaded by `docker-compose.yml`). |

### Splitting Web & Worker Processes (`PROCESS_ROLE`)

By default, MailFlow runs everything inside one container (`PROCESS_ROLE=all`). To scale independently, set `PROCESS_ROLE=web` for HTTP/WebSocket traffic and `PROCESS_ROLE=worker` for migrations, IMAP IDLE sync, and background AI queues.

> [!IMPORTANT]
> **First-run initialization order for split deployments**: On a fresh empty database, start `worker` (or `all`) with `BOOTSTRAP_ADMIN_*` configured **first** so baseline migrations, the bootstrap superadmin, and default ticket categories are initialized before starting `web`. Running `npm run migrate --prefix server -- --apply` alone creates schema tables without bootstrapping the initial superadmin or default categories.

---

<a id="architecture"></a>

## Architecture & Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | React 19 + TypeScript 5 + Vite 7 + TipTap + Recharts |
| **Backend** | Node.js 22 LTS + Express + Sequelize |
| **Database** | PostgreSQL 15+ (`pg_trgm`) |
| **Reverse Proxy** | Nginx (static assets, API/WebSocket proxy, authenticated inline media proxy) |
| **Container & Storage** | Docker Compose (Node 22 Alpine multi-stage build) + `postgres_data`, `./server/uploads`, `./server/runtime-config` |

```mermaid
flowchart LR
    subgraph Entry["Entry Layer"]
        User["Browser"]
        Nginx["Nginx Reverse Proxy<br/>Assets · API/WS · Media Auth"]
        Frontend["Frontend App<br/>React 19 + Vite 7"]
    end

    subgraph Core["Backend Services · Node.js 22 (all / web + worker)"]
        Auth["Local Auth &<br/>35-Permission RBAC"]
        MailSync["IMAP IDLE / SMTP Sync,<br/>Compose & Idempotent Ledger"]
        Tickets["Ticket Workflow &<br/>Externalized Inline Media"]
        AI["AI Layer<br/>Translate · Polish · Summary · Spam · Chat"]
        Analytics["Flat Dashboard,<br/>AI Reports & Quality Review"]
    end

    subgraph Ext["Optional Extensions · Off by Default"]
        OptExt["Knowledge Base / AI Suggestions<br/>Bot Webhooks / Dispute Lookup"]
    end

    subgraph Infra["Storage & External"]
        DB[("PostgreSQL 15+<br/>pg_trgm")]
        Uploads[("Persistent Mounts<br/>uploads & runtime-config")]
        MailSrv["IMAP / SMTP Servers"]
    end

    User --> Nginx
    Nginx --> Frontend
    Nginx --> Core
    Core --> Ext
    Core --> DB
    Ext --> DB
    Tickets --> Uploads
    MailSync <--> MailSrv
```

<details>
<summary>Expand Core End-to-End Flow (Ingest → AI Assist → Idempotent Send → Quality Review)</summary>

```mermaid
flowchart TD
    A["Sign in (Local Account + JWT)"] --> B["Resolve 35-permission effective access & visible mailboxes"]
    B --> C["Open workspace / inbox / proactive compose"]
    K["IMAP IDLE push / scheduled sync"] --> L["Ingest mail, externalize inline images & auto-create tickets"] --> C
    C --> D["Inspect email detail & same-sender thread history"]
    D --> E["Update category, handling status, sender notes & assignee"]
    D --> F["Run async translation / thread summary / FAQ reference"] --> G["Cache AI outputs & track token cost"]
    D --> H["Draft rich-text reply / bilingual smart polish / lossless forward"]
    H --> I["Deliver via SMTP through idempotent send ledger"]
    I --> J["Update ticket state & record reply audit"]
    J --> M["Enter quality review pool (random / category / manual batch)"]
    M --> N["Reviewer claims cases & records QA verdicts"]
    N --> O["Generate QA metrics, AI weekly reports & redacted share links"]
```

</details>

---

<a id="upgrade"></a>

## Upgrading from v1.x to v2.0.0

> [!IMPORTANT]
> - **Fresh deployments (recommended)**: v2.0.0 consolidates schema initialization into two clean, idempotent PostgreSQL baseline migrations (`20261228000000-v2-core-schema.js` and `20261228000100-v2-optional-extensions-schema.js`). Point v2.0.0 at a **fresh empty PostgreSQL 15+ database** and let `AUTO_MIGRATE=true` bootstrap everything automatically.
> - **Existing v1.x deployments**: v2.0.0 **does not provide automated in-place v1.x → v2.0.0 schema migration** (legacy v1 tables and the old 3-role model cannot be upgraded in place by the clean baseline scripts). Back up your v1 instance first with `./scripts/backup-db.sh` or `pg_dump`, deploy v2.0.0 against a fresh PostgreSQL database, and migrate mailboxes/custom data explicitly before cutover.

**Key v2.0.0 highlights** (full details in [CHANGELOG.md](./CHANGELOG.md)):
- **Runtime upgrade**: Backend and Docker image upgraded to **Node.js 22 LTS**; frontend bundler upgraded to **Vite 7**.
- **Fine-grained RBAC**: Replaced the legacy 3-role model with **35 atomic permissions, 3 built-in groups, additional groups, and per-user overrides**.
- **Legacy AutoReply v3 retired**: Removed legacy AutoReply v3 routes, rules, and console; use Smart Polish + Reply FAQ or opt into the External Knowledge Base + AI Reply Suggestions extension.
- **Persistence mounts**: `docker-compose.yml` now mounts `./server/runtime-config:/app/server/runtime-config` alongside `./server/uploads` and `postgres_data`.

---

## Local Development

Requires **Node.js 22+** and a reachable **PostgreSQL 15+** instance.

```bash
# 1. Install workspace, server, and client dependencies
npm ci
npm ci --prefix server
npm ci --prefix client

# 2. Prepare environment file (DB_HOST defaults to localhost)
cp server/.env.example server/.env

# 3. Start a local PostgreSQL 15 container for development
docker run -d --name mailflow-dev-postgres \
  -e POSTGRES_DB=mailflow \
  -e POSTGRES_USER=mailflow \
  -e POSTGRES_PASSWORD=change_me_use_a_strong_database_password \
  -p 5432:5432 postgres:15-alpine

# 4. Apply v2 baseline migrations
npm run migrate --prefix server -- --apply

# 5. Run frontend and backend dev servers together
npm run dev
```

| Service | Local URL | Useful Commands |
|---|---|---|
| Frontend (Vite 7) | `http://localhost:5173` | `npm run build` / `npm run lint` |
| Backend (Express) | `http://localhost:3001` | `npm test` |

---

<a id="faq"></a>

## FAQ

<details>
<summary><strong>1. Why does the app container exit immediately after docker compose up?</strong></summary>

`AUTO_MIGRATE=true` runs with fail-fast startup in v2. Inspect `docker compose logs app` and verify that `DB_PASSWORD`, `JWT_SECRET` (32+ characters), and `MAIL_ENCRYPTION_KEY` (64-character hex string) are properly configured in `server/.env`.

</details>

<details>
<summary><strong>2. How do I sign in on a fresh deployment?</strong></summary>

MailFlow never hardcodes default credentials in application code. When the `Users` table is empty and both `BOOTSTRAP_ADMIN_USERNAME` (set to `admin` in `server/.env.example`) and `BOOTSTRAP_ADMIN_PASSWORD` (6+ characters) are configured, starting under `PROCESS_ROLE=all` or `worker` automatically creates a superadmin with all 35 permissions. Existing users are never overwritten.

</details>

<details>
<summary><strong>3. Why are Knowledge Base and Bot Notification menus hidden?</strong></summary>

Both are optional extensions disabled by default. Enable `KNOWLEDGE_ENABLED=true` or `BOT_NOTIFICATION_ENABLED=true` in `server/.env`, then recreate the container so Docker Compose applies the updated environment variables:

```bash
docker compose --env-file server/.env up -d --force-recreate app
```

</details>

<details>
<summary><strong>4. Do inline mail images or runtime configs survive container restarts?</strong></summary>

Yes. `docker-compose.yml` mounts `postgres_data`, `./server/uploads` (avatars and externalized inline images under `mail-inline`), and `./server/runtime-config` by default.

</details>

---

## License

Released under the [MIT License](./LICENSE).

---

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Elijah-s/MailFlow&type=Date)](https://www.star-history.com/#Elijah-s/MailFlow&Date)
