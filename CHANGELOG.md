# Changelog

All notable changes to **MailFlow** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.0.0] - 2026-12-28

### Added
- **Fine-Grained Personnel Authorization (RBAC v2)**: Introduced 35 atomic permissions, 3 built-in system groups (Customer Service, Support, Operations), additional group memberships, per-user permission overrides, effective access inspection, and authorization audit logs.
- **Proactive Email Compose & Idempotent Outbound Ledger**: Added full compose workspace, attachment handling, lossless inline-media forwarding, and an idempotent outbound send ledger to prevent duplicate deliveries.
- **Externalized Inline Mail Image Storage**: Inline images are stored under `/app/server/uploads/mail-inline` and served through an authenticated Nginx/Express proxy so media remains intact across container restarts.
- **Mailbox Lifecycle Management**: Added soft removal and restoration for mail accounts while preserving historical tickets and audit trails.
- **Optional Extensions (Off by Default)**:
  - **External Knowledge Base QA & Document Management** (`KNOWLEDGE_ENABLED=false`) and **AI Reply Suggestions** (`AI_REPLY_SUGGESTIONS_ENABLED=false`) with scoped mailbox authorization.
  - **Generic Group Bot Webhook Notifications** (`BOT_NOTIFICATION_ENABLED=false`) supporting generic HTTPS webhooks, optional HMAC-SHA256 signing, SSRF protection, and `BOT_WEBHOOK_ALLOWED_HOSTS` allowlisting.
- **Process Role Splitting**: Added `PROCESS_ROLE=all|web|worker` runtime support so deployments can run in a single container by default or split HTTP and background sync workers independently.
- **Clean v2 PostgreSQL Baseline Migrations**: Consolidated schema setup into two idempotent PostgreSQL baseline migrations (`20261228000000-v2-core-schema.js` and `20261228000100-v2-optional-extensions-schema.js`) for fresh PostgreSQL 15+ deployments with fail-fast `AUTO_MIGRATE=true` startup in `docker-entrypoint.sh` (automated in-place v1.x → v2.0.0 schema migration is not included).
- **Database Backup Utility**: Added `scripts/backup-db.sh` for streamlined PostgreSQL backups.
- **Redesigned Flat Workspace UI**: Modernized inbox, dashboard, ticket analytics, quality review center, and personnel administration interfaces.

### Changed
- **Runtime & Toolchain Upgrade**: Upgraded Docker and backend runtime to **Node.js 22 LTS** and frontend build pipeline to **Vite 7**.
- **Spam Filter & IMAP Sync Hardening**: Upgraded spam filtering with backoff and recovery safeguards, hardened IMAP IDLE and missing-body backfill leases, and added `pg_trgm` search indexes.
- **Security Hardening**: Enforced local username/password + JWT authentication with automatic first-run `BOOTSTRAP_ADMIN_*` creation, sandboxed avatar CSP headers, log redaction for shared report links, and stricter SSRF / upload content validation.
- **Generic Default Categories**: Replaced legacy presets with 13 industry-neutral default ticket categories.
- **Docker Compose Persistence**: Added `./server/runtime-config` volume mount alongside `./server/uploads` and `postgres_data`.

### Removed
- **Legacy AutoReply v3**: Retired the legacy AutoReply v3 engine, approval console, routes, migrations, and permissions.
- **Legacy Incremental v1 Migrations**: Replaced 9 v1 incremental migrations with the clean v2 PostgreSQL baseline.

---

## [1.0.0] - 2026-07-06

### Added
- Initial public release of MailFlow with multi-account IMAP/SMTP inbox, IMAP IDLE sync, ticket workflow, AI translation/polish/spam filter/chat, Reply FAQ, analytics & shareable reports, and Quality Review Center.
