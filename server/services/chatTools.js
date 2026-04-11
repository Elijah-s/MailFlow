/**
 * Chat Tools Service
 * Gemini Function Calling 工具定义与执行器
 */

const { Email, EmailTicket, EmailCategory, User, MailAccount, sequelize } = require('../models');
const { Op } = require('sequelize');

// ============================================
// 时区处理辅助函数 (中国时区 UTC+8)
// ============================================

const CHINA_TIMEZONE_OFFSET_MS = 8 * 60 * 60 * 1000; // 8 hours in milliseconds

/**
 * 获取中国时区的"今日开始时间"（转换为 UTC）
 * @returns {Date} UTC 时间
 */
function getChinaTodayStartUTC() {
    const now = new Date();
    const chinaTime = new Date(now.getTime() + CHINA_TIMEZONE_OFFSET_MS);
    return new Date(Date.UTC(
        chinaTime.getUTCFullYear(),
        chinaTime.getUTCMonth(),
        chinaTime.getUTCDate()
    ) - CHINA_TIMEZONE_OFFSET_MS);
}

/**
 * 将本地日期字符串（YYYY-MM-DD）转换为中国时区的 UTC 时间范围
 * @param {string} dateStr - 本地日期字符串 (YYYY-MM-DD)
 * @param {'start'|'end'} type - 'start' 返回当日开始时间, 'end' 返回当日结束时间
 * @returns {Date} UTC 时间
 */
function toUTCFromChinaDate(dateStr, type = 'start') {
    const [year, month, day] = dateStr.split('-').map(Number);
    // 中国时区该日 00:00:00 对应的 UTC 时间 = 中国时间 - 8小时
    const chinaStartUTC = new Date(Date.UTC(year, month - 1, day) - CHINA_TIMEZONE_OFFSET_MS);
    if (type === 'start') {
        return chinaStartUTC;
    }
    // 当日结束 = 开始 + 24小时 - 1毫秒
    return new Date(chinaStartUTC.getTime() + 24 * 60 * 60 * 1000 - 1);
}

// ============================================
// Tool Declarations (供 Gemini API 使用)
// ============================================

const TOOL_DECLARATIONS = [
    {
        name: 'get_statistics_overview',
        description: '获取邮件系统总览统计，包括总收件数、总回复数、今日新增、待处理数量等核心指标',
        parameters: {
            type: 'object',
            properties: {
                startDate: {
                    type: 'string',
                    description: '起始日期 (YYYY-MM-DD 格式)，可选'
                },
                endDate: {
                    type: 'string',
                    description: '结束日期 (YYYY-MM-DD 格式)，可选'
                },
                period: {
                    type: 'string',
                    enum: ['7d', '30d', '90d'],
                    description: '预设时间范围，默认 30d。如果指定了 startDate/endDate 则忽略此参数'
                }
            }
        }
    },
    {
        name: 'get_ticket_list',
        description: '查询工单列表，支持按处理状态、问题类型、客服、发件人、日期筛选。返回符合条件的工单摘要',
        parameters: {
            type: 'object',
            properties: {
                handlingStatus: {
                    type: 'string',
                    enum: ['replied_closed', 'replied_followup', 'pending_verification', 'on_hold'],
                    description: '处理状态：replied_closed=回复完结, replied_followup=回复跟进, pending_verification=等待核实, on_hold=挂起'
                },
                category: {
                    type: 'string',
                    description: '问题类型名称，如 refund（退款）, technical_support（技术支持）等'
                },
                assignedTo: {
                    type: 'integer',
                    description: '客服用户ID，用于筛选指派给特定客服的工单'
                },
                from: {
                    type: 'string',
                    description: '发件人邮箱或名称关键词'
                },
                startDate: {
                    type: 'string',
                    description: '起始日期 (YYYY-MM-DD)'
                },
                endDate: {
                    type: 'string',
                    description: '结束日期 (YYYY-MM-DD)'
                },
                limit: {
                    type: 'integer',
                    description: '返回条数，默认10，最大50'
                }
            }
        }
    },
    {
        name: 'get_agent_stats',
        description: '获取客服工作量统计，包括指派工单数、已处理数、完成率。可查询单个客服或全部客服',
        parameters: {
            type: 'object',
            properties: {
                userId: {
                    type: 'integer',
                    description: '指定客服用户ID，不传则返回全部客服统计'
                },
                agentName: {
                    type: 'string',
                    description: '客服姓名关键词，用于模糊匹配'
                },
                startDate: {
                    type: 'string',
                    description: '统计起始日期 (YYYY-MM-DD)'
                },
                endDate: {
                    type: 'string',
                    description: '统计结束日期 (YYYY-MM-DD)'
                },
                period: {
                    type: 'string',
                    enum: ['7d', '30d', '90d'],
                    description: '预设时间范围'
                }
            }
        }
    },
    {
        name: 'get_category_distribution',
        description: '获取邮件问题类型分布统计，返回各类型的数量和占比',
        parameters: {
            type: 'object',
            properties: {
                startDate: {
                    type: 'string',
                    description: '起始日期 (YYYY-MM-DD)'
                },
                endDate: {
                    type: 'string',
                    description: '结束日期 (YYYY-MM-DD)'
                }
            }
        }
    },
    {
        name: 'get_email_detail',
        description: '根据邮件ID获取邮件详细内容，包括主题、发件人、收件人、正文、附件列表等',
        parameters: {
            type: 'object',
            properties: {
                emailId: {
                    type: 'integer',
                    description: '邮件ID'
                }
            },
            required: ['emailId']
        }
    },
    {
        name: 'get_daily_trend',
        description: '获取指定范围内每天的收件数量趋势，用于分析邮件流量变化',
        parameters: {
            type: 'object',
            properties: {
                days: {
                    type: 'integer',
                    description: '最近N天的数据，默认30天'
                },
                startDate: {
                    type: 'string',
                    description: '起始日期 (YYYY-MM-DD)，优先于 days 参数'
                },
                endDate: {
                    type: 'string',
                    description: '结束日期 (YYYY-MM-DD)'
                }
            }
        }
    },
    {
        name: 'search_inbox',
        description: '搜索收件箱邮件，支持主题、发件人、内容关键词搜索',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: '综合搜索关键词，会匹配主题和发件人'
                },
                subject: {
                    type: 'string',
                    description: '主题包含的关键词'
                },
                from: {
                    type: 'string',
                    description: '发件人包含的关键词'
                },
                hasAttachment: {
                    type: 'boolean',
                    description: '是否有附件'
                },
                isRead: {
                    type: 'boolean',
                    description: '是否已读'
                },
                limit: {
                    type: 'integer',
                    description: '返回条数，默认10，最大50'
                }
            }
        }
    },
    {
        name: 'get_system_status',
        description: '获取系统运行状态，包括数据库连接状态、邮箱账号数量、最近同步时间等',
        parameters: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'query_database',
        description: '直接查询数据库，执行只读 SQL 查询。可用表：Users（用户）、Emails（邮件）、EmailTickets（工单）、EmailCategories（分类）、MailAccounts（邮箱账号）、EmailTicketAssignments（工单指派）。返回最多100条记录。',
        parameters: {
            type: 'object',
            properties: {
                sql: {
                    type: 'string',
                    description: 'SQL SELECT 查询语句。只允许 SELECT 查询，禁止 INSERT/UPDATE/DELETE。例如: SELECT id, username, "displayName", role FROM "Users"'
                },
                description: {
                    type: 'string',
                    description: '对查询目的的简短描述，帮助理解查询意图'
                }
            },
            required: ['sql']
        }
    }
];

// ============================================
// Tool Executor (工具执行分发)
// ============================================

async function executeTool(toolName, args = {}) {
    console.log(`[ChatTools] Executing tool: ${toolName}`, args);

    try {
        switch (toolName) {
            case 'get_statistics_overview':
                return await executeGetStatisticsOverview(args);
            case 'get_ticket_list':
                return await executeGetTicketList(args);
            case 'get_agent_stats':
                return await executeGetAgentStats(args);
            case 'get_category_distribution':
                return await executeGetCategoryDistribution(args);
            case 'get_email_detail':
                return await executeGetEmailDetail(args);
            case 'get_daily_trend':
                return await executeGetDailyTrend(args);
            case 'search_inbox':
                return await executeSearchInbox(args);
            case 'get_system_status':
                return await executeGetSystemStatus(args);
            case 'query_database':
                return await executeQueryDatabase(args);
            default:
                return { error: `Unknown tool: ${toolName}` };
        }
    } catch (error) {
        console.error(`[ChatTools] Tool execution error:`, error);
        return { error: error.message || 'Tool execution failed' };
    }
}

// ============================================
// Tool Implementations
// ============================================

/**
 * 获取统计概览
 */
async function executeGetStatisticsOverview(args) {
    const { startDate, endDate, period = '30d' } = args;

    // 计算日期范围
    let dateFilter = {};
    if (startDate && endDate) {
        dateFilter = {
            receivedAt: {
                [Op.gte]: toUTCFromChinaDate(startDate, 'start'),
                [Op.lte]: toUTCFromChinaDate(endDate, 'end')
            }
        };
    } else {
        const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
        const todayStart = getChinaTodayStartUTC();
        const fromDate = new Date(todayStart.getTime() - days * 24 * 60 * 60 * 1000);
        dateFilter = {
            receivedAt: { [Op.gte]: fromDate }
        };
    }

    // In-scope 过滤（收件箱 + 垃圾邮件）
    const inScopeFilter = {
        direction: 'incoming',
        folder: { [Op.or]: ['INBOX', '收件箱', '垃圾邮件', 'Junk', 'Spam'] }
    };

    // 总收件
    const totalReceived = await Email.count({
        where: { ...inScopeFilter, ...dateFilter }
    });

    // 总回复（发件）
    const totalSent = await Email.count({
        where: {
            direction: 'outgoing',
            ...dateFilter
        }
    });

    // 今日新增
    const todayStart = getChinaTodayStartUTC();
    const todayNew = await Email.count({
        where: {
            ...inScopeFilter,
            receivedAt: { [Op.gte]: todayStart }
        }
    });

    // 待处理（未设置处理状态的收件）
    const pending = await Email.count({
        where: {
            ...inScopeFilter,
            handlingStatus: null
        }
    });

    return {
        totalReceived,
        totalSent,
        todayNew,
        pending,
        dateRange: startDate && endDate
            ? `${startDate} 至 ${endDate}`
            : `最近 ${period.replace('d', '')} 天`
    };
}

/**
 * 获取工单列表
 */
async function executeGetTicketList(args) {
    const { handlingStatus, category, assignedTo, from, startDate, endDate, limit = 10 } = args;

    const where = {};
    const emailWhere = {};

    if (category) {
        where.category = category;
    }

    if (assignedTo) {
        where.assignedTo = assignedTo;
    }

    if (startDate) {
        where.receivedAt = { ...where.receivedAt, [Op.gte]: toUTCFromChinaDate(startDate, 'start') };
    }

    if (endDate) {
        where.receivedAt = { ...where.receivedAt, [Op.lte]: toUTCFromChinaDate(endDate, 'end') };
    }

    if (handlingStatus) {
        emailWhere.handlingStatus = handlingStatus;
    }

    if (from) {
        emailWhere.from = { [Op.iLike]: `%${from}%` };
    }

    const tickets = await EmailTicket.findAll({
        where,
        include: [
            {
                model: Email,
                as: 'email',
                where: Object.keys(emailWhere).length > 0 ? emailWhere : undefined,
                attributes: ['id', 'subject', 'from', 'receivedAt', 'handlingStatus', 'isReplied']
            },
            {
                model: User,
                as: 'assignee',
                attributes: ['id', 'displayName']
            }
        ],
        order: [['receivedAt', 'DESC']],
        limit: Math.min(limit, 50)
    });

    return {
        count: tickets.length,
        tickets: tickets.map(t => ({
            ticketId: t.id,
            subject: t.email?.subject || '(无主题)',
            from: t.email?.from,
            receivedAt: t.email?.receivedAt,
            category: t.category,
            handlingStatus: t.email?.handlingStatus,
            isReplied: t.email?.isReplied,
            assignee: t.assignee?.displayName || '未指派'
        }))
    };
}

/**
 * 获取客服统计
 */
async function executeGetAgentStats(args) {
    const { userId, agentName, startDate, endDate, period = '30d' } = args;

    // 计算日期范围
    let dateFilter = {};
    if (startDate && endDate) {
        dateFilter = {
            assignedAt: {
                [Op.gte]: toUTCFromChinaDate(startDate, 'start'),
                [Op.lte]: toUTCFromChinaDate(endDate, 'end')
            }
        };
    } else {
        const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
        const todayStart = getChinaTodayStartUTC();
        const fromDate = new Date(todayStart.getTime() - days * 24 * 60 * 60 * 1000);
        dateFilter = {
            assignedAt: { [Op.gte]: fromDate }
        };
    }

    // 查询客服（包括 superadmin、admin 和 agent）
    const userWhere = { role: { [Op.in]: ['superadmin', 'admin', 'agent'] } };
    if (userId) {
        userWhere.id = userId;
    }
    if (agentName) {
        userWhere.displayName = { [Op.iLike]: `%${agentName}%` };
    }

    // 排除系统账号
    const excludeUsernames = (process.env.EXCLUDED_HANDLER_USERNAMES || '').split(',').filter(Boolean);
    userWhere.username = { [Op.notIn]: excludeUsernames };

    const agents = await User.findAll({
        where: userWhere,
        attributes: ['id', 'username', 'displayName', 'role']
    });

    const results = [];

    for (const agent of agents) {
        // 指派数
        const assignedCount = await EmailTicket.count({
            where: {
                assignedTo: agent.id,
                ...dateFilter
            }
        });

        // 已处理数（关联邮件的 handlingStatus 在处理状态列表中）
        const handledCount = await EmailTicket.count({
            where: {
                assignedTo: agent.id,
                ...dateFilter
            },
            include: [{
                model: Email,
                as: 'email',
                where: {
                    handlingStatus: { [Op.in]: ['replied_closed', 'replied_followup', 'pending_verification', 'on_hold'] }
                },
                required: true
            }]
        });

        const completionRate = assignedCount > 0
            ? ((handledCount / assignedCount) * 100).toFixed(1) + '%'
            : 'N/A';

        results.push({
            userId: agent.id,
            name: agent.displayName,
            role: agent.role === 'superadmin' ? '超级管理员' : agent.role === 'admin' ? '管理员' : '客服',
            assignedCount,
            handledCount,
            pendingCount: assignedCount - handledCount,
            completionRate
        });
    }

    return {
        agentCount: results.length,
        dateRange: startDate && endDate
            ? `${startDate} 至 ${endDate}`
            : `最近 ${period.replace('d', '')} 天`,
        agents: results
    };
}

/**
 * 获取问题类型分布
 */
async function executeGetCategoryDistribution(args) {
    const { startDate, endDate } = args;

    const where = {
        direction: 'incoming',
        folder: { [Op.or]: ['INBOX', '收件箱', '垃圾邮件', 'Junk', 'Spam'] }
    };

    if (startDate) {
        where.receivedAt = { ...where.receivedAt, [Op.gte]: new Date(startDate) };
    }
    if (endDate) {
        where.receivedAt = { ...where.receivedAt, [Op.lte]: new Date(endDate + 'T23:59:59') };
    }

    // 按 category 分组统计
    const distribution = await Email.findAll({
        where,
        attributes: [
            'category',
            [sequelize.fn('COUNT', sequelize.col('id')), 'count']
        ],
        group: ['category'],
        raw: true
    });

    // 获取 category 的中文名称
    const categories = await EmailCategory.findAll({
        attributes: ['name', 'displayName', 'color']
    });
    const categoryMap = {};
    categories.forEach(c => {
        categoryMap[c.name] = { displayName: c.displayName, color: c.color };
    });

    const total = distribution.reduce((sum, d) => sum + parseInt(d.count), 0);

    const result = distribution.map(d => {
        const catInfo = categoryMap[d.category] || {};
        return {
            category: d.category || '未分类',
            displayName: catInfo.displayName || d.category || '未分类',
            count: parseInt(d.count),
            percentage: total > 0 ? ((parseInt(d.count) / total) * 100).toFixed(1) + '%' : '0%'
        };
    });

    // 按数量排序
    result.sort((a, b) => b.count - a.count);

    return {
        total,
        distribution: result
    };
}

/**
 * 获取邮件详情
 */
async function executeGetEmailDetail(args) {
    const { emailId } = args;

    if (!emailId) {
        return { error: '请提供邮件ID' };
    }

    const email = await Email.findByPk(emailId, {
        include: [
            {
                model: MailAccount,
                attributes: ['email']
            },
            {
                model: User,
                as: 'assignee',
                attributes: ['displayName']
            }
        ]
    });

    if (!email) {
        return { error: `未找到ID为 ${emailId} 的邮件` };
    }

    // 截取正文前1000字符
    const bodyPreview = email.body
        ? email.body.replace(/<[^>]+>/g, '').substring(0, 1000)
        : '';

    return {
        id: email.id,
        subject: email.subject || '(无主题)',
        from: email.from,
        to: email.to,
        receivedAt: email.receivedAt,
        folder: email.folder,
        isRead: email.isRead,
        hasAttachment: email.hasAttachment,
        attachments: email.attachments || [],
        category: email.category,
        handlingStatus: email.handlingStatus,
        isReplied: email.isReplied,
        assignee: email.assignee?.displayName || '未指派',
        bodyPreview: bodyPreview + (email.body && email.body.length > 1000 ? '...' : '')
    };
}

/**
 * 获取每日趋势
 */
async function executeGetDailyTrend(args) {
    const { days = 30, startDate, endDate } = args;

    let fromDate, toDate;

    if (startDate && endDate) {
        fromDate = new Date(startDate);
        toDate = new Date(endDate + 'T23:59:59');
    } else {
        toDate = new Date();
        fromDate = new Date();
        fromDate.setDate(fromDate.getDate() - days);
    }

    // In-scope 过滤
    const inScopeFilter = {
        direction: 'incoming',
        folder: { [Op.or]: ['INBOX', '收件箱', '垃圾邮件', 'Junk', 'Spam'] },
        receivedAt: {
            [Op.gte]: fromDate,
            [Op.lte]: toDate
        }
    };

    // 按日期分组统计
    const trend = await Email.findAll({
        where: inScopeFilter,
        attributes: [
            [sequelize.fn('DATE', sequelize.col('receivedAt')), 'date'],
            [sequelize.fn('COUNT', sequelize.col('id')), 'count']
        ],
        group: [sequelize.fn('DATE', sequelize.col('receivedAt'))],
        order: [[sequelize.fn('DATE', sequelize.col('receivedAt')), 'ASC']],
        raw: true
    });

    return {
        dateRange: `${fromDate.toISOString().split('T')[0]} 至 ${toDate.toISOString().split('T')[0]}`,
        dataPoints: trend.length,
        trend: trend.map(t => ({
            date: t.date,
            received: parseInt(t.count)
        }))
    };
}

/**
 * 搜索收件箱
 */
async function executeSearchInbox(args) {
    const { query, subject, from, hasAttachment, isRead, limit = 10 } = args;

    const where = {
        direction: 'incoming',
        folder: { [Op.or]: ['INBOX', '收件箱', '垃圾邮件', 'Junk', 'Spam'] }
    };

    // 综合搜索
    if (query) {
        where[Op.or] = [
            { subject: { [Op.iLike]: `%${query}%` } },
            { from: { [Op.iLike]: `%${query}%` } }
        ];
    }

    // 主题搜索
    if (subject) {
        where.subject = { [Op.iLike]: `%${subject}%` };
    }

    // 发件人搜索
    if (from) {
        where.from = { [Op.iLike]: `%${from}%` };
    }

    // 附件筛选
    if (hasAttachment !== undefined) {
        where.hasAttachment = hasAttachment;
    }

    // 已读筛选
    if (isRead !== undefined) {
        where.isRead = isRead;
    }

    const emails = await Email.findAll({
        where,
        attributes: ['id', 'subject', 'from', 'receivedAt', 'isRead', 'hasAttachment', 'category', 'handlingStatus'],
        order: [['receivedAt', 'DESC']],
        limit: Math.min(limit, 50)
    });

    return {
        count: emails.length,
        emails: emails.map(e => ({
            id: e.id,
            subject: e.subject || '(无主题)',
            from: e.from,
            receivedAt: e.receivedAt,
            isRead: e.isRead,
            hasAttachment: e.hasAttachment,
            category: e.category,
            handlingStatus: e.handlingStatus
        }))
    };
}

/**
 * 获取系统状态
 */
async function executeGetSystemStatus(args) {
    // 数据库连接测试
    let dbStatus = 'unknown';
    try {
        await sequelize.authenticate();
        dbStatus = 'connected';
    } catch (e) {
        dbStatus = 'disconnected';
    }

    // 统计
    const emailCount = await Email.count();
    const ticketCount = await EmailTicket.count();
    const accountCount = await MailAccount.count();
    const userCount = await User.count();

    // 最近收件时间
    const latestEmail = await Email.findOne({
        where: { direction: 'incoming' },
        order: [['receivedAt', 'DESC']],
        attributes: ['receivedAt']
    });

    return {
        database: dbStatus,
        uptime: process.uptime(),
        statistics: {
            totalEmails: emailCount,
            totalTickets: ticketCount,
            mailAccounts: accountCount,
            users: userCount
        },
        lastEmailReceived: latestEmail?.receivedAt || null,
        serverTime: new Date().toISOString()
    };
}

/**
 * 直接查询数据库
 */
async function executeQueryDatabase(args) {
    const { sql, description } = args;

    if (!sql) {
        return { error: '请提供 SQL 查询语句' };
    }

    // 安全检查：只允许 SELECT 查询
    const normalizedSql = sql.trim().toLowerCase();
    if (!normalizedSql.startsWith('select')) {
        return {
            error: '安全限制：只允许 SELECT 查询。禁止 INSERT, UPDATE, DELETE, DROP, CREATE 等操作。',
            suggestion: '请使用 SELECT 语句来查询数据'
        };
    }

    // 检查是否包含危险关键词
    const dangerousKeywords = ['insert', 'update', 'delete', 'drop', 'truncate', 'alter', 'create', 'grant', 'revoke'];
    for (const keyword of dangerousKeywords) {
        // 检查是否作为独立单词存在
        const regex = new RegExp(`\\b${keyword}\\b`, 'i');
        if (regex.test(sql)) {
            return {
                error: `安全限制：检测到危险关键词 "${keyword.toUpperCase()}"`,
                suggestion: '只允许 SELECT 查询'
            };
        }
    }

    console.log(`[ChatTools] Executing SQL query: ${sql}`);

    try {
        // 执行查询，添加 LIMIT 保护
        let finalSql = sql.trim();
        if (!normalizedSql.includes('limit')) {
            finalSql = `${finalSql} LIMIT 100`;
        }

        const [results] = await sequelize.query(finalSql);

        return {
            success: true,
            description: description || '数据库查询结果',
            rowCount: results.length,
            data: results,
            note: results.length >= 100 ? '结果已限制为最多100条记录' : undefined
        };
    } catch (error) {
        console.error(`[ChatTools] SQL query error:`, error);
        return {
            error: `SQL 执行错误: ${error.message}`,
            suggestion: '请检查 SQL 语法。表名需要用双引号包裹（PostgreSQL），例如 "Users" 而不是 Users'
        };
    }
}

// ============================================
// Exports
// ============================================

module.exports = {
    TOOL_DECLARATIONS,
    executeTool
};
