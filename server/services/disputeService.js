/**
 * 争议退款用户查询服务
 * 调用可选外部争议 API 查询用户争议订单记录
 *
 * 优化功能：
 * - 并发控制队列（最多 5 个并发请求）
 * - 指数退避重试机制（最多 3 次）
 * - 延迟触发（避免与翻译服务资源竞争）
 */

if (!process.env.MAIL_TEST_ROOT) require('dotenv').config();

const {
    getLegacyExternalCodeByAccountId,
    normalizeExternalCode,
} = require('../utils/externalAccounts');
const {
    assertMailAccountOperational,
    isMailAccountRemoved,
} = require('./mailAccountLifecycleService');

// ============================================
// 并发控制配置
// ============================================
const DISPUTE_MAX_CONCURRENCY = parseInt(process.env.DISPUTE_MAX_CONCURRENCY || '5', 10);
const DISPUTE_MAX_QUEUE_SIZE = parseInt(process.env.DISPUTE_MAX_QUEUE_SIZE || '200', 10);
const DISPUTE_MAX_RETRIES = parseInt(process.env.DISPUTE_MAX_RETRIES || '3', 10);
const DISPUTE_BASE_DELAY_MS = parseInt(process.env.DISPUTE_BASE_DELAY_MS || '2000', 10);
const DISPUTE_MAX_DELAY_MS = parseInt(process.env.DISPUTE_MAX_DELAY_MS || '30000', 10);
const DISPUTE_TRIGGER_DELAY_MS = parseInt(process.env.DISPUTE_TRIGGER_DELAY_MS || '500', 10);

// ============================================
// 队列状态
// ============================================
const _disputeQueue = [];  // 待处理任务队列
let _activeCount = 0;      // 当前并发数
let _processingTimer = null;

/**
 * 计算指数退避延迟时间
 * @param {number} attempt - 当前重试次数（从 1 开始）
 * @returns {number} 延迟时间（毫秒）
 */
function _computeBackoff(attempt) {
    const jitter = Math.floor(Math.random() * 1000);
    const backoff = DISPUTE_BASE_DELAY_MS * Math.pow(2, attempt - 1);
    return Math.min(DISPUTE_MAX_DELAY_MS, backoff + jitter);
}

/**
 * 判断错误是否可重试
 * @param {string} error - 错误类型
 * @returns {boolean}
 */
function _isRetryableError(error) {
    return ['FETCH_ERROR', 'TIMEOUT'].includes(error);
}

/**
 * 调度队列处理器
 * @param {number} delayMs - 延迟时间
 */
function _scheduleProcessor(delayMs = 0) {
    if (_processingTimer) {
        clearTimeout(_processingTimer);
    }
    _processingTimer = setTimeout(() => {
        _processingTimer = null;
        _processQueue().catch(err => {
            console.error('[Dispute] 队列处理器错误:', err.message);
        });
    }, Math.max(0, delayMs));
}

/**
 * 处理队列中的任务
 */
async function _processQueue() {
    // 启动尽可能多的并发任务
    while (_activeCount < DISPUTE_MAX_CONCURRENCY && _disputeQueue.length > 0) {
        const now = Date.now();

        // 找到第一个可执行的任务（nextAt <= now）
        const idx = _disputeQueue.findIndex(job => job.nextAt <= now);
        if (idx === -1) {
            // 所有任务都在等待中，调度下一次检查
            const minNextAt = Math.min(..._disputeQueue.map(j => j.nextAt));
            _scheduleProcessor(minNextAt - now);
            return;
        }

        // 取出任务并执行
        const job = _disputeQueue.splice(idx, 1)[0];
        _activeCount++;

        _executeJob(job).finally(() => {
            _activeCount--;
            // 继续处理队列
            if (_disputeQueue.length > 0) {
                _scheduleProcessor(0);
            }
        });
    }
}

/**
 * 执行单个争议查询任务
 * @param {Object} job - 任务对象
 */
function _toPlainAccount(account) {
    if (!account) return null;
    const plain = account.toJSON ? account.toJSON() : account;
    const accountId = plain.id != null ? Number(plain.id) : null;
    const accountExternalCode = normalizeExternalCode(
        plain.externalCode || getLegacyExternalCodeByAccountId(accountId)
    ) || null;

    return {
        id: accountId,
        externalCode: accountExternalCode,
        removedAt: plain.removedAt || null,
    };
}

function _getPublicConfigMetadata(config, account = null) {
    const plainAccount = _toPlainAccount(account);
    return {
        accountId: plainAccount?.id || null,
        accountExternalCode: plainAccount?.externalCode || null,
        configScope: config.scope,
        configured: Boolean(config.apiUrl && config.apiKey),
    };
}

function resolveDisputeApiConfig(account = null, env = process.env) {
    const plainAccount = _toPlainAccount(account);
    const suffixes = [];

    if (plainAccount?.externalCode) {
        suffixes.push(plainAccount.externalCode);
    }

    for (const suffix of suffixes) {
        const apiUrl = env[`DISPUTE_API_URL_${suffix}`];
        const apiKey = env[`DISPUTE_API_KEY_${suffix}`];
        if (apiUrl && apiKey) {
            return {
                apiUrl,
                apiKey,
                scope: 'account',
                account: plainAccount,
            };
        }
    }

    if (env.DISPUTE_API_URL && env.DISPUTE_API_KEY) {
        return {
            apiUrl: env.DISPUTE_API_URL,
            apiKey: env.DISPUTE_API_KEY,
            scope: 'default',
            account: plainAccount,
        };
    }

    return {
        apiUrl: null,
        apiKey: null,
        scope: 'missing',
        account: plainAccount,
    };
}

function getDisputeConfigStatus(account = null) {
    const config = resolveDisputeApiConfig(account);
    return _getPublicConfigMetadata(config, account);
}

async function _loadEmailAccount(emailId) {
    if (!emailId) return null;
    const { Email, MailAccount } = require('../models');
    const email = await Email.findByPk(emailId, {
        attributes: ['id', 'accountId'],
        include: [{
            model: MailAccount,
            attributes: ['id', 'email', 'externalCode', 'removedAt'],
        }],
    });
    return email?.MailAccount || null;
}

async function _executeJob(job) {
    const { emailId, fromEmail, attempts } = job;

    try {
        const account = await _loadEmailAccount(emailId);
        assertMailAccountOperational(account);
        if (!resolveDisputeApiConfig(account).apiUrl) {
            return;
        }
        const disputeInfo = await checkDispute(fromEmail, { account });

        // 记录查询日志
        const { Email, DisputeQueryLog } = require('../models');

        try {
            await DisputeQueryLog.create({
                emailId,
                senderEmail: fromEmail,
                hasDispute: disputeInfo.hasDispute,
                orderCount: disputeInfo.orderCount || 0,
                totalAmount: disputeInfo.totalAmount || null,
                apiResponse: disputeInfo.orders || null,
                error: disputeInfo.error || null,
                queriedAt: new Date(),
            });
        } catch {
            console.error('[Dispute] Audit log write failed');
        }

        // 如果查询成功但有错误标记，判断是否需要重试
        if (disputeInfo.error && _isRetryableError(disputeInfo.error)) {
            if (attempts < DISPUTE_MAX_RETRIES) {
                const delay = _computeBackoff(attempts + 1);
                console.warn(`[Dispute] Retry scheduled emailId=${emailId} attempt=${attempts + 1}/${DISPUTE_MAX_RETRIES} delay=${delay}ms`);
                _disputeQueue.push({
                    emailId,
                    fromEmail,
                    attempts: attempts + 1,
                    nextAt: Date.now() + delay,
                    createdAt: job.createdAt,
                });
                _scheduleProcessor(delay);
                return;
            }
            console.warn(`[Dispute] Retry exhausted emailId=${emailId} attempts=${DISPUTE_MAX_RETRIES}`);
        }

        // 如果有争议，更新邮件的 disputeInfo
        if (disputeInfo.hasDispute) {
            await Email.update(
                { disputeInfo },
                { where: { id: emailId } }
            );
            console.log(`[Dispute] Marked dispute emailId=${emailId} orderCount=${disputeInfo.orderCount}`);
        } else {
            console.log(`[Dispute] Query completed emailId=${emailId} status=${disputeInfo.error ? 'error' : 'clear'}`);
        }
    } catch (err) {
        if (err?.code === 'ACCOUNT_REMOVED' || isMailAccountRemoved(err?.account)) {
            console.warn(`[Dispute] Skipped removed-account job emailId=${emailId}`);
            return;
        }
        console.error(`[Dispute] Job failed emailId=${emailId}`);

        // 异常情况下的重试
        if (attempts < DISPUTE_MAX_RETRIES) {
            const delay = _computeBackoff(attempts + 1);
            console.warn(`[Dispute] Failure retry scheduled emailId=${emailId} attempt=${attempts + 1}/${DISPUTE_MAX_RETRIES} delay=${delay}ms`);
            _disputeQueue.push({
                emailId,
                fromEmail,
                attempts: attempts + 1,
                nextAt: Date.now() + delay,
                createdAt: job.createdAt,
            });
            _scheduleProcessor(delay);
        }
    }
}

/**
 * 查询用户争议记录（底层 API 调用）
 * @param {string} email - 用户邮箱
 * @returns {Promise<Object>} 争议信息
 */
async function checkDispute(email, options = {}) {
    if (options.account) {
        assertMailAccountOperational(options.account);
    }
    const config = resolveDisputeApiConfig(options.account || null);
    const disputeConfig = _getPublicConfigMetadata(config, options.account || null);

    if (!config.apiUrl || !config.apiKey) {
        console.warn('[Dispute] API 配置缺失，跳过争议查询');
        return { hasDispute: false, error: 'API_NOT_CONFIGURED', disputeConfig };
    }

    if (!email || typeof email !== 'string') {
        return { hasDispute: false, error: 'INVALID_EMAIL', disputeConfig };
    }

    try {
        const url = `${config.apiUrl}?email=${encodeURIComponent(email)}`;
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': config.apiKey,
                'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(10000), // 10秒超时
        });

        if (!response.ok) {
            await response.text().catch(() => '');
            console.warn(`[Dispute] API returned error status=${response.status}`);
            return { hasDispute: false, error: `API_ERROR_${response.status}`, disputeConfig };
        }

        const data = await response.json();

        if (data.status !== 'success' || !Array.isArray(data.orders) || data.orders.length === 0) {
            return { hasDispute: false, disputeConfig };
        }

        // 汇总争议信息
        const orders = data.orders;
        const orderCount = orders.length;

        // 计算总金额（解析 "$XX.XX USD" 格式）
        let totalAmountUSD = 0;
        for (const order of orders) {
            const match = String(order.amount || '').match(/\$([\d.]+)/);
            if (match) {
                totalAmountUSD += parseFloat(match[1]) || 0;
            }
        }
        const totalAmount = `$${totalAmountUSD.toFixed(2)} USD`;

        // 获取最新争议时间
        const latestDisputeAt = orders
            .map(o => o.created_at)
            .filter(Boolean)
            .sort()
            .pop() || null;

        return {
            hasDispute: true,
            totalAmount,
            orderCount,
            latestDisputeAt,
            orders,
            checkedAt: new Date().toISOString(),
            disputeConfig,
        };
    } catch (err) {
        const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
        console.warn(`[Dispute] Query failed status=${isTimeout ? 'timeout' : 'fetch_error'}`);
        return { hasDispute: false, error: isTimeout ? 'TIMEOUT' : 'FETCH_ERROR', disputeConfig };
    }
}

/**
 * 将争议查询任务加入队列（推荐使用）
 * @param {number} emailId - 邮件ID
 * @param {string} fromEmail - 发件人邮箱
 * @returns {boolean} 是否成功入队
 */
function queueDisputeCheck(emailId, fromEmail, options = {}) {
    if (!emailId || !fromEmail) {
        console.warn('[Dispute] 入队失败：缺少 emailId 或 fromEmail');
        return false;
    }
    if (options.account) {
        assertMailAccountOperational(options.account);
        if (!resolveDisputeApiConfig(options.account).apiUrl) {
            return false;
        }
    }

    // 检查队列是否已满
    if (_disputeQueue.length >= DISPUTE_MAX_QUEUE_SIZE) {
        console.warn(`[Dispute] Queue full size=${DISPUTE_MAX_QUEUE_SIZE} emailId=${emailId}`);
        return false;
    }

    // 检查是否已在队列中（避免重复）
    const exists = _disputeQueue.some(job => job.emailId === emailId);
    if (exists) {
        return false;
    }

    // 延迟触发，避免与翻译服务资源竞争
    const triggerAt = Date.now() + DISPUTE_TRIGGER_DELAY_MS;

    _disputeQueue.push({
        emailId,
        fromEmail,
        attempts: 0,
        nextAt: triggerAt,
        createdAt: Date.now(),
    });

    // 调度处理器
    _scheduleProcessor(DISPUTE_TRIGGER_DELAY_MS);

    return true;
}

/**
 * 查询并更新邮件的争议信息（兼容旧接口，同步执行）
 * @param {number} emailId - 邮件ID
 * @param {string} fromEmail - 发件人邮箱
 * @deprecated 推荐使用 queueDisputeCheck 替代
 */
async function checkAndUpdateDispute(emailId, fromEmail) {
    const { Email, DisputeQueryLog } = require('../models');

    const account = await _loadEmailAccount(emailId);
    assertMailAccountOperational(account);
    const disputeInfo = await checkDispute(fromEmail, { account });

    // 记录查询日志（无论是否有争议）
    try {
        await DisputeQueryLog.create({
            emailId,
            senderEmail: fromEmail,
            hasDispute: disputeInfo.hasDispute,
            orderCount: disputeInfo.orderCount || 0,
            totalAmount: disputeInfo.totalAmount || null,
            apiResponse: disputeInfo.orders || null,
            error: disputeInfo.error || null,
            queriedAt: new Date(),
        });
    } catch {
        console.error('[Dispute] Audit log write failed');
    }

    // 如果有争议，更新邮件的 disputeInfo
    if (disputeInfo.hasDispute) {
        await Email.update(
            { disputeInfo },
            { where: { id: emailId } }
        );
        console.log(`[Dispute] Marked dispute emailId=${emailId} orderCount=${disputeInfo.orderCount}`);
    } else {
        console.log(`[Dispute] Query completed emailId=${emailId} status=${disputeInfo.error ? 'error' : 'clear'}`);
    }
}

/**
 * 获取队列状态（用于调试）
 * @returns {Object} 队列状态信息
 */
function getQueueStatus() {
    return {
        queueLength: _disputeQueue.length,
        activeCount: _activeCount,
        maxConcurrency: DISPUTE_MAX_CONCURRENCY,
        maxQueueSize: DISPUTE_MAX_QUEUE_SIZE,
    };
}

module.exports = {
    checkDispute,
    checkAndUpdateDispute,
    queueDisputeCheck,
    getQueueStatus,
    getDisputeConfigStatus,
    _internal: {
        resolveDisputeApiConfig,
        getDisputeConfigStatus,
    },
};
