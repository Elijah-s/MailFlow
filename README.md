<div align="center">

# MailFlow

**A team-oriented email management system with AI assistance, ticket workflows, fine-grained RBAC, and analytics.**

**面向团队的开源邮件协作系统，集成 AI 辅助、工单流转、细粒度权限治理与数据分析。**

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

## 中文

### 功能概览

**邮件与工单工作台**
- 多邮箱账户统一收件，支持 IMAP / SMTP 与邮箱生命周期管理（软移除与恢复）
- IMAP IDLE 实时推送与增量回填，新邮件到达即触发同步
- 主动写信、富文本回复、无损转发与附件发送，内置发信幂等账本防重复发送
- 邮件内联图片外置持久化存储与鉴权代理，重启容器不丢失
- 邮件自动建单，支持分配、13 项通用默认问题分类、备注与处理状态流转
- 同一发件人历史邮件、会话线程、发件人备注与跨账户全文搜索

**AI 辅助**
- 异步翻译队列，结果按邮件缓存（默认有效期 45 天）
- 智能润色（回复与主动写信流式输出、中英对照审阅；后端同时提供标准文本润色接口 `/api/polish`）
- AI 垃圾邮件过滤，内置启发式规则兜底与失败退避机制
- 回复 FAQ 资料库与编辑器侧边栏一键引用
- 会话线程摘要预生成与缓存
- AI 对话助手，内置工单查询、统计等工具调用
- 按功能独立分配 AI 提供方与模型，支持自动故障转移（fallback）
- 全功能 Token 用量与成本统计

**分析、统计与质检**
- 扁平化数据看板、工作量与会话统计
- 周报生成，支持自定义 Prompt 与 AI 分析
- 报告分享链接（日志自动脱敏）与历史快照对比
- CSV / Excel 导出
- 回复审计与质检中心（质检工作台、质检池接单、质检统计与复核导出）

**细粒度权限与安全**
- v2 全新细粒度人员权限体系：35 项原子权限、3 个系统内置组（客服 / 支持 / 运营），支持附加组与个人权限覆写
- 纯本地账号密码 + JWT 认证，首次空库启动自动创建初始超级管理员（`BOOTSTRAP_ADMIN_*`）
- 邮箱账户凭据 AES-256-GCM 加密存储
- 出站请求 SSRF 防护、头像沙箱 CSP、安全操作审计日志与生产环境 fail-closed 校验
- 支持单容器开箱运行（`PROCESS_ROLE=all`），也支持按 `web` / `worker` 进程角色水平拆分

**可选扩展（默认全部关闭）**
- **外置知识库问答 / 文档管理 & AI 回复建议**：通过 `KNOWLEDGE_ENABLED` 与 `AI_REPLY_SUGGESTIONS_ENABLED` 按需启用（兼容自托管 WeKnora）
- **通用群机器人 Webhook 通知中心**：通过 `BOT_NOTIFICATION_ENABLED` 按需启用，支持标准 HTTPS Webhook、可选 HMAC-SHA256 签名、SSRF 防护与域名白名单
- **可选第三方争议查询**：配置 `DISPUTE_API_URL` / `DISPUTE_API_KEY` 后启用，未配置时自动静默跳过
- 外部 API Key 管理与调用日志、系统公告弹窗调度

---

### 界面预览

以下截图均基于全新 v2 界面与纯公开模拟数据生成，不包含任何真实邮箱、用户或企业信息。

#### 邮件工作台

![邮件工作台](docs/screenshots/mail-detail.png)

#### AI 控制中心

> 界面示例已开启知识库与 AI 回复建议扩展；默认部署下，这些可选配置项会自动隐藏。

![AI 控制中心](docs/screenshots/ai-config.png)

#### 智能润色

![智能润色](docs/screenshots/smart-polish.png)

#### 细粒度权限中心

![细粒度权限中心](docs/screenshots/permission-center.png)

---

### 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | React 19 + TypeScript 5 + Vite 7 |
| 后端 | Node.js 22 + Express + Sequelize |
| 数据库 | PostgreSQL 15+ (`pg_trgm`) |
| 容器化 | Docker + Docker Compose（Node 22 Alpine 多阶段构建） |
| 反向代理 | Nginx（静态资源、API/WS 代理与内联媒体鉴权透传） |

---

### 架构图

```mermaid
flowchart LR
    User["用户浏览器"]
    Nginx["Nginx 反向代理"]
    Frontend["前端应用<br/>React 19 + Vite 7"]
    Backend["后端服务<br/>Node.js 22 + Express<br/>(all / web + worker)"]
    Auth["本地认证与<br/>35 项细粒度权限"]
    MailSync["IMAP/SMTP 同步<br/>写信与幂等发信"]
    Tickets["工单流转与<br/>内联媒体存储"]
    AI["AI 能力层<br/>翻译 / 润色 / 过滤 / 对话"]
    Reports["看板、周报与<br/>质检中心"]
    Ext["可选扩展 (默认关闭)<br/>知识库 / Webhook / 争议查询"]
    DB["PostgreSQL 15+"]
    Mail["IMAP / SMTP 服务器"]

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

### 核心业务流程

```mermaid
flowchart TD
    A["用户登录 (本地账号 + JWT)"] --> B["解析细粒度有效权限与可见邮箱"]
    B --> C["进入工作台 / 邮件列表 / 主动写信"]
    C --> D["打开邮件详情与发件人历史会话"]
    D --> E["更新分类、状态、发件人备注与指派"]
    D --> F["触发 AI 翻译 / 线程摘要 / FAQ 参考"]
    F --> G["缓存 AI 结果并记录 Token 用量"]
    D --> H["编辑富文本回复 / 智能润色 / 附件与无损转发"]
    H --> I["经发信幂等账本通过 SMTP 发出"]
    I --> J["更新处理状态并写入回复审计"]
    C --> K["IMAP IDLE 实时推送 / 定时同步"]
    K --> L["拉取邮件、外置内联图片并自动建单"]
    L --> C
    J --> M["进入质检候选池"]
    M --> N["抽样 / 分类 / 手动创建质检任务"]
    N --> O["质检员接单复核并记录结论"]
    O --> P["输出质检统计、工作量周报与分享快照"]
```

---

### 快速部署

**前置条件：** Docker 与 Docker Compose。

**1. 配置环境变量**

```bash
cp server/.env.example server/.env
```

至少修改 `server/.env` 中以下字段：

```env
DB_PASSWORD=数据库强密码
JWT_SECRET=至少32位随机字符串
MAIL_ENCRYPTION_KEY=64位十六进制字符串
BOOTSTRAP_ADMIN_USERNAME=admin
BOOTSTRAP_ADMIN_PASSWORD=管理员初始密码
```

> 可使用 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 生成 `MAIL_ENCRYPTION_KEY`。

**2. 启动服务**

```bash
docker compose --env-file server/.env up -d --build
```

- 应用首页：[http://localhost:8080](http://localhost:8080)
- 健康检查：[http://localhost:8080/api/health](http://localhost:8080/api/health)
- 就绪探针：[http://localhost:8080/api/ready](http://localhost:8080/api/ready)

容器启动时默认 `AUTO_MIGRATE=true`，会自动幂等执行 v2 PostgreSQL 基准迁移并在空库时按 `BOOTSTRAP_ADMIN_*` 创建初始超级管理员（拥有全部 35 项权限）。若数据库连接或配置异常，入口脚本会立即报错并退出（Fail-Fast），便于快速定位问题。

**3. 数据备份与停止**

```bash
# 备份 PostgreSQL 数据库
./scripts/backup-db.sh

# 停止容器（保留数据卷）
docker compose --env-file server/.env down

# 停止并清空数据库卷
docker compose --env-file server/.env down -v
```

---

### 从 v1.x 升级至 v2.0.0

v2.0.0 是一次重大架构升级，包含以下关键变化：

1. **运行环境升级**：Node.js 升级至 **22 LTS**，前端构建升级至 **Vite 7**。
2. **干净的 v2 数据库基准迁移**：将历史碎片迁移收敛为两份幂等 PostgreSQL 基准迁移（`20261228000000-v2-core-schema.js` 与 `20261228000100-v2-optional-extensions-schema.js`），新部署开箱自动建表。
3. **旧版自动回复 v3 正式下线**：移除了旧版自动回复 v3 控制台、路由、规则引擎与相关权限项；如需智能辅助回复，请使用「智能润色 + 回复 FAQ」或启用可选扩展「外置知识库 + AI 回复建议」。
4. **权限体系升级**：从旧版 3 角色升级为 35 项细粒度权限 + 3 个内置组模型。
5. **持久化目录补充**：`docker-compose.yml` 新增 `./server/runtime-config:/app/server/runtime-config` 挂载，与 `./server/uploads:/app/server/uploads` 一起确保容器重启后内联图片与运行配置不丢失。

**升级与部署说明：**
- **全新安装 / 推荐方式**：v2.0.0 采用干净的全新 PostgreSQL 基准迁移，直接连接**空 PostgreSQL 15+ 数据库**启动，由 `AUTO_MIGRATE=true` 自动完成全部建表、权限目录与初始超级管理员引导。
- **已有 v1.x 实例说明**：v2.0.0 **不提供 v1.x → v2.0.0 的自动原地数据库结构升级迁移**（旧库表结构与旧 3 角色权限体系无法直接套用 v2 基准建表脚本）。如需从 v1.x 迁往 v2.0.0，请先通过 `./scripts/backup-db.sh` 或 `pg_dump` 完整备份旧库，使用全新 PostgreSQL 数据库部署 v2.0.0，重新配置或按需手工迁移业务数据后再切换流量。

---

### 可选扩展启用指南

所有扩展模块默认均为关闭状态（未开启时后端对应接口返回 `404`，前端自动隐藏入口；`AI_REPLY_SUGGESTIONS_ENABLED=false` 时即使开启知识库也会关闭建议回复路由），可按需在 `server/.env` 中开启：

| 扩展能力 | 环境变量 | 说明 |
|------|------|------|
| 外置知识库问答与文档管理 | `KNOWLEDGE_ENABLED=true`<br/>`KNOWLEDGE_WEKNORA_BASE_URL=http://weknora:8080`<br/>`KNOWLEDGE_WEKNORA_API_KEY=...`（或 `KNOWLEDGE_WEKNORA_API_KEY_FILE`）<br/>`KNOWLEDGE_WEKNORA_WRITE_API_KEY=...`（仅问答时可省略；启用文档写入功能时必填，支持环境变量或 `*_FILE`） | 对接自托管 WeKnora 等知识库服务，按邮箱范围授权问答与文档入库；支持环境变量或只读密钥文件挂载 |
| AI 回复建议 | `AI_REPLY_SUGGESTIONS_ENABLED=true` | 依赖 `KNOWLEDGE_ENABLED=true`，在邮件详情中结合知识库生成回复建议 |
| 通用群机器人 Webhook 通知 | `BOT_NOTIFICATION_ENABLED=true`<br/>`BOT_WEBHOOK_ALLOWED_HOSTS=hooks.example.com,*.example.org` | 支持通用 HTTPS Webhook、可选 HMAC-SHA256 签名（新建时留空即以无签名模式发送；已保存密钥编辑时留空沿用原密钥，勾选清除签名密钥可切回无签名模式）与域名白名单，内置 SSRF 拦截 |
| 第三方争议退款查询 | `DISPUTE_API_URL=https://...`<br/>`DISPUTE_API_KEY=...` | 未配置时自动静默跳过；支持在 `server/.env` 中按账户 `externalCode` 配置 `DISPUTE_API_URL_<CODE>` / `DISPUTE_API_KEY_<CODE>`（由 `docker-compose.yml` 自动加载 `server/.env` 传入容器） |
| 进程角色拆分 | `PROCESS_ROLE=web` / `worker` | 默认 `all` 单容器运行；拆分部署首次初始化空库时，请先启动配置好 `BOOTSTRAP_ADMIN_*` 的 `worker`（或 `all`）完成迁移、初始超级管理员与默认分类初始化后再启动 `web`（单独执行 `npm run migrate --prefix server -- --apply` 仅建表，不会自动创建初始管理员与默认分类） |

---

### 本地开发

要求本机安装 **Node.js 22+** 与可访问的 **PostgreSQL 15+**。

```bash
# 安装依赖
npm ci
npm ci --prefix server
npm ci --prefix client

# 准备环境变量（将 DB_HOST 保持为 localhost）
cp server/.env.example server/.env

# 启动临时开发用 PostgreSQL 容器
docker run -d --name mailflow-dev-postgres \
  -e POSTGRES_DB=mailflow \
  -e POSTGRES_USER=mailflow \
  -e POSTGRES_PASSWORD=change_me_use_a_strong_database_password \
  -p 5432:5432 postgres:15-alpine

# 执行数据库迁移
npm run migrate --prefix server -- --apply

# 同时启动前端与后端开发服务
npm run dev
```

| 服务 | 地址 |
|------|------|
| 前端 | http://localhost:5173 |
| 后端 | http://localhost:3001 |

---

### 常见问题

<details>
<summary>docker compose 启动后容器立即退出</summary>

v2 默认开启 `AUTO_MIGRATE=true` 且采用 Fail-Fast 策略。请使用 `docker compose logs app` 查看具体报错，重点检查 `DB_PASSWORD`、`JWT_SECRET`（≥32 字符）和 `MAIL_ENCRYPTION_KEY`（64 位十六进制）是否按 `server/.env.example` 正确填写。

</details>

<details>
<summary>首次启动如何登录管理员账号</summary>

程序本身不内置默认账号密码。当 `Users` 表为空且同时配置了 `BOOTSTRAP_ADMIN_USERNAME`（`server/.env.example` 模板示例值为 `admin`）与 `BOOTSTRAP_ADMIN_PASSWORD`（至少 6 位）时，系统会在 `PROCESS_ROLE=all` 或 `worker` 启动时自动创建拥有全部 35 项权限的初始超级管理员。若表内已有用户，bootstrap 不会重复覆盖。

</details>

<details>
<summary>为什么看不到知识库或机器人通知菜单</summary>

这两个模块属于 v2 可选扩展，默认关闭。请在 `server/.env` 中开启 `KNOWLEDGE_ENABLED=true` 或 `BOT_NOTIFICATION_ENABLED=true`，然后执行 `docker compose --env-file server/.env up -d --force-recreate app` 重新创建应用容器使新环境变量生效。

</details>

<details>
<summary>容器重启后内联图片或运行时配置会丢失吗</summary>

不会。默认 `docker-compose.yml` 已持久化 `postgres_data` 数据库卷，以及 `./server/uploads`（含头像与邮件内联图片）和 `./server/runtime-config` 目录。

</details>

---

### License

[MIT](./LICENSE)

---

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Elijah-s/MailFlow&type=Date)](https://www.star-history.com/#Elijah-s/MailFlow&Date)
