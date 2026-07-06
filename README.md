<div align="center">

# MailFlow

**A team-oriented email management system with AI assistance, ticket workflows, and analytics.**

**面向团队的邮件处理系统，集成 AI 辅助、工单流转与数据分析。**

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

## 中文

### 功能概览

**邮件与工单**
- 多邮箱账户统一收件，支持 IMAP / SMTP
- IMAP IDLE 实时推送，新邮件到达即触发同步，无需轮询
- 邮件自动建单，支持分配、分类、备注与处理状态流转
- 富文本回复编辑器，支持转发、附件、头像上传与发件人备注
- 同一发件人历史邮件、会话线程与摘要视图
- 跨账户全文搜索

**AI 辅助**
- 异步翻译队列，结果按邮件缓存（有效期 30 天）
- 普通润色与智能润色（流式输出）
- AI 垃圾邮件过滤，启发式规则兜底
- 自动回复草稿、审批、发布资料库与人工确认流程
- 回复 FAQ 资料管理与侧边栏辅助引用
- 会话线程摘要预生成与缓存
- AI 对话助手，内置工单查询、统计等工具调用
- 按功能独立分配 AI 提供方与模型，支持 fallback
- 全功能 Token 用量统计

**分析与报告**
- 周报生成，支持自定义 Prompt 与 AI 分析
- 报告分享链接与历史快照对比
- CSV / Excel 导出
- 回复审计、质检中心、质检池接单、质检统计与处理质量复核

**权限与安全**
- 角色权限：`superadmin`、`support`、`agent`，支持按部门授权
- 安全操作审计日志
- 邮箱账户凭据加密存储
- 出站请求 SSRF 防护
- 生产环境关键配置 fail-closed 校验

**集成**
- 外部 API Key 管理与查询日志
- 可选争议退款查询（对接第三方接口）
- 系统公告，支持定时与弹窗规则配置
- 动态业务线代码 `externalCode`，避免依赖固定邮箱域名或私有业务枚举

---

### 界面预览

以下截图使用公开示例数据，不包含真实邮箱、域名或私有业务信息。

#### 邮件工作台

![邮件工作台](docs/screenshots/mail-detail.png)

#### AI 配置中心

![AI 配置中心](docs/screenshots/ai-config.png)

#### 智能润色

![智能润色](docs/screenshots/smart-polish.png)

---

### 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | React 19 + TypeScript + Vite |
| 后端 | Node.js 20 + Express + Sequelize |
| 数据库 | PostgreSQL 15 |
| 容器化 | Docker + Docker Compose |
| 反向代理 | Nginx |

---

### 架构图

```mermaid
flowchart LR
    User["用户浏览器"]
    Frontend["前端应用<br/>React + Vite"]
    Backend["后端 API<br/>Express + Sequelize"]
    Auth["认证与权限"]
    MailSync["邮件同步与发送"]
    Tickets["工单流转"]
    AI["AI 能力层"]
    AutoReply["自动回复与资料库"]
    Reports["统计与报告"]
    Quality["质检中心<br/>工作台 / 质检池 / 统计"]
    External["外部查询接口"]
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

### 核心业务流程

```mermaid
flowchart TD
    A["用户登录"] --> B["加载邮箱账户与权限"]
    B --> C["查看邮件列表 / 工单列表"]
    C --> D["打开邮件详情 / 工单详情"]
    D --> E["更新分类、状态、备注、指派"]
    D --> F["触发 AI 翻译 / 润色 / 摘要 / 分析"]
    F --> G["缓存 AI 结果并记录用量"]
    D --> H["生成或编辑回复"]
    H --> I["人工确认后通过 SMTP 发信"]
    I --> J["更新处理状态并记录回复审计"]
    C --> K["定时或手动同步邮件"]
    K --> L["通过 IMAP 拉取邮件并自动建单"]
    L --> C
    J --> M["进入质检候选池"]
    M --> N["创建抽样 / 分类 / 手动质检任务"]
    N --> O["质检员接单复核并记录结论"]
    O --> P["生成质检统计 / CSV 导出"]
    C --> Q["生成周报 / 分享报告"]
    Q --> R["保存统计快照并提供分享链接"]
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
DB_PASSWORD=数据库密码
POSTGRES_PASSWORD=数据库密码
JWT_SECRET=至少32位随机字符串
MAIL_ENCRYPTION_KEY=64位十六进制字符串
BOOTSTRAP_ADMIN_PASSWORD=管理员初始密码
```

**2. 启动**

```bash
docker compose --env-file server/.env up -d --build
```

- 应用首页：[http://localhost:8080](http://localhost:8080)
- 健康检查：[http://localhost:8080/api/health](http://localhost:8080/api/health)

默认管理员用户名 `admin`，密码为 `BOOTSTRAP_ADMIN_PASSWORD` 的值，首次启动时自动创建。

本版本包含质检中心升级迁移：

- `20260630102000-add-quality-review-reviewer-ownership`
- `20260701090000-upgrade-quality-review-center`

升级已有数据库时，按项目迁移流程执行待迁移脚本后再启动新版服务。

**3. 停止**

```bash
docker compose --env-file server/.env down
# 同时删除数据库卷：
docker compose --env-file server/.env down -v
```

---

### 本地开发

```bash
# 安装依赖
npm install
npm install --prefix server
npm install --prefix client

# 如需使用 docker compose 启动完整环境
cp server/.env.example server/.env
docker compose --env-file server/.env up -d

# 如需本机直接运行 server，请自行准备一个可从 localhost:5432 访问的 PostgreSQL
# 例如临时启动一个开发数据库容器：
docker run -d --name mailflow-dev-postgres \
  -e POSTGRES_DB=mailflow \
  -e POSTGRES_USER=mailflow \
  -e POSTGRES_PASSWORD=change_me_database_password \
  -p 5432:5432 postgres:15-alpine

# 本机运行 server 时，将 server/.env 中 DB_HOST 改为 localhost

# 前后端同时启动
npm run dev
```

| 服务 | 地址 |
|------|------|
| 前端 | http://localhost:5173 |
| 后端 | http://localhost:3001 |

---

### 配置说明

**必须配置**

| 变量 | 说明 |
|------|------|
| `DB_PASSWORD` / `POSTGRES_PASSWORD` | 数据库密码 |
| `JWT_SECRET` | JWT 签名密钥（≥ 32 字符） |
| `MAIL_ENCRYPTION_KEY` | 64 位十六进制，用于加密邮箱凭据 |
| `BOOTSTRAP_ADMIN_PASSWORD` | 管理员初始密码 |

**按功能配置**

| 变量 | 对应功能 |
|------|---------|
| 后台 AI 配置页面 | 翻译、润色、垃圾邮件过滤、对话、分析 |
| `DISPUTE_API_URL` + `DISPUTE_API_KEY` | 争议退款查询 |
| `EXTERNAL_API_KEY` | 对外查询接口 |

以上可选项均可不配置，系统会正常启动，对应功能降级或不可用。

---

### 常见问题

<details>
<summary>docker compose 启动后应用无法连接数据库</summary>

检查 `server/.env` 中 `DB_NAME`/`POSTGRES_DB`、`DB_USER`/`POSTGRES_USER`、`DB_PASSWORD`/`POSTGRES_PASSWORD` 是否前后一致。

</details>

<details>
<summary>本地运行 server 时报数据库连接失败</summary>

将 `server/.env` 中 `DB_HOST=postgres` 改为 `DB_HOST=localhost`，并确认本机上已有 PostgreSQL 在 `5432` 监听，或使用 README 中给出的临时开发数据库容器命令。

</details>

<details>
<summary>登录失败</summary>

确认 `BOOTSTRAP_ADMIN_PASSWORD` 已设置，且容器已完成首次启动（账号自动创建）。如需重置，删除数据库卷后重启即可。

</details>

<details>
<summary>上传文件或 AI 配置重启后丢失</summary>

默认持久化仅有 `postgres_data` 卷与 `server/uploads/`。如需持久化其他文件，在 `docker-compose.yml` 中自行增加卷挂载。

</details>

---

### License

[MIT](./LICENSE)

---

### Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Elijah-s/MailFlow&type=Date)](https://www.star-history.com/#Elijah-s/MailFlow&Date)
