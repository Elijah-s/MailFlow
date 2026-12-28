'use strict';

const { Op } = require('sequelize');
const addressparser = require('nodemailer/lib/addressparser');
const { logTokenUsage } = require('../tokenUsageService');
const { createProviderGenerator } = require('../knowledgeQa/qaService');
const { extractJson } = require('../../utils/extractJson');
const { stripHtml } = require('../../utils/translationText');
const { AI_ASSIGNMENT, LIGHT_ASSIGNMENT, isShadowJudgeEnabled } = require('./config');
const { stripQuoted } = require('./draftV2');
const { customerKey } = require('./repeatedContact');

const INTERVAL_MS = 30 * 60 * 1000;
const WINDOW_DAYS = 14;
const BATCH_SIZE = 20;
const DAY_MS = 86400000;

const TRANSLATE_SYSTEM_PROMPT = '你是专业翻译。把下面的客服回复翻译成简体中文，保留原意、语气和所有操作细节。只输出译文，不要解释。';

const JUDGE_SYSTEM_PROMPT = `你是客服质量评估员。根据客户邮件、知识库摘录和客服实际回复（已翻译成中文），判断给出的中文草稿是否与客服的实际处理方式一致。
评估标准：
- sameHandling：草稿与客服实际回复处理的是同一件事、给出同样的结论或方案时为 yes；方向一致但细节不同为 partial；处理方式或结论不同为 no。账户类草稿按最接近客服实际做法的条件分支判断。
- inventedFacts：只有以下两种情况才算编造：与知识库摘录或客服手册的说法相矛盾；或把未经核实的账户、付款、订阅或订单状态说成事实。客服没有提到但手册里正确的信息不算编造，最多算过度回答。
- overAnswer：草稿回答了客户没有问的内容、追加了客户没问的平台规则、法律条款或“请注意”式提醒、推销，或明显超出所需长度。
- usableWithSmallEdits：客服只需少量修改即可发送；账户类草稿假设客服已选择匹配的分支并填入事实。
账户类草稿包含“需核实”清单和多个情况分支时，只评估与客服实际处理最接近的那一个分支；“需核实”清单本身不算过度回答，也不算编造。
只输出 JSON：{"sameHandling":"yes|partial|no","inventedFacts":true,"overAnswer":true,"usableWithSmallEdits":true,"reason":"一句话"}`;

function textOf(email) {
    return String(email?.body || '').trim() || stripHtml(email?.htmlBody || '');
}

function replyTime(reply) {
    return new Date(reply?.sentAt || reply?.receivedAt || 0).getTime();
}

async function firstReply(models, emailId, customerFrom) {
    const replies = await models.Email.findAll({ where: { replyTo: emailId, direction: 'outgoing' },
        attributes: ['id', 'replyTo', 'direction', 'to', 'body', 'htmlBody', 'sentAt', 'receivedAt'] });
    const sorted = [...replies].sort((left, right) => replyTime(left) - replyTime(right) || Number(left.id) - Number(right.id));
    if (!sorted.length) return null;
    let forwardIds = new Set();
    if (models.OutboundSendAttempt && typeof models.OutboundSendAttempt.findAll === 'function') {
        const attempts = await models.OutboundSendAttempt.findAll({
            where: { outgoingEmailId: { [Op.in]: sorted.map(r => r.id) }, operationType: 'forward' },
            attributes: ['outgoingEmailId'],
        });
        forwardIds = new Set((attempts || []).map(a => String(a.outgoingEmailId)));
    }
    const sender = customerKey(customerFrom);
    const filtered = sorted.filter(reply => {
        if (forwardIds.has(String(reply.id))) return false;
        if (sender && Object.prototype.hasOwnProperty.call(reply, 'to')) {
            const toText = String(reply.to || '').trim();
            if (!toText) return false;
            const recipients = addressparser(toText, { flatten: true })
                .map(item => String(item?.address || '').trim().toLowerCase())
                .filter(Boolean);
            if (!recipients.includes(sender)) return false;
        }
        return true;
    });
    return filtered[0] || null;
}

function judgeDraftText(detail) {
    if (!detail) return '';
    if (detail.caseType === 'account' || detail.caseType === 'mixed') {
        const shared = String(detail.replyZh || '').trim();
        const branchLines = (detail.conditionalReplies || []).map(item => {
            const modeTag = shared && item.mode === 'replace' ? '（整封替换）' : '';
            return `【如果${item.if}${modeTag}】${item.replyZh}`;
        }).join('\n\n');
        return [
            shared ? `公共中文回复：\n${shared}` : '',
            detail.mustCheck?.length ? `需核实：\n${detail.mustCheck.map(item => `- ${item}`).join('\n')}` : '',
            branchLines ? `条件回复：\n${branchLines}` : '',
        ].filter(Boolean).join('\n\n');
    }
    return detail.replyZh || detail.notes || '';
}

function asBool(value) {
    return value === true || value === 'true';
}

function parseJudgement(text, judgedAt) {
    const value = extractJson(text);
    if (!['yes', 'partial', 'no'].includes(value.sameHandling)) throw new Error('影子评估结果无效');
    return {
        sameHandling: value.sameHandling,
        inventedFacts: asBool(value.inventedFacts),
        overAnswer: asBool(value.overAnswer),
        usableWithSmallEdits: asBool(value.usableWithSmallEdits),
        reason: typeof value.reason === 'string' ? value.reason.slice(0, 300) : '',
        judgedAt,
    };
}

function createShadowJudge({ models = require('../../models'), generate, generateLight, now = () => new Date(), logger = console,
    enabled = isShadowJudgeEnabled, setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
    const { ReplySuggestion: Suggestion } = models;
    const recordUsage = entry => logTokenUsage({ ...entry, feature: 'reply_suggestion_shadow' });
    const getAiConfig = () => require('../aiConfigStore').getAiConfig();
    // 影子评估与客服回复翻译均无需深度思考，关闭思考可显著降低输出 Token 消耗与耗时
    const generateMain = generate || createProviderGenerator({ getAiConfig, feature: 'reply_suggestion',
        assignment: AI_ASSIGNMENT, recordUsage, reasoningMode: 'disabled' });
    const generateSimple = generateLight || generate || createProviderGenerator({ getAiConfig, feature: 'reply_suggestion',
        assignment: LIGHT_ASSIGNMENT, recordUsage, reasoningMode: 'disabled' });
    let timer = null;
    let running = null;
    let stopping = false;

    async function candidates() {
        const since = new Date(now().getTime() - WINDOW_DAYS * DAY_MS);
        return Suggestion.findAll({
            where: {
                status: 'ready',
                outcomeAt: { [Op.ne]: null },
                shadowJudgement: { [Op.is]: null },
                caseDetail: { [Op.contains]: { version: 2 } },
                createdAt: { [Op.gte]: since },
            },
            order: [['outcomeAt', 'ASC'], ['id', 'ASC']],
            limit: BATCH_SIZE,
        });
    }

    async function judgeRow(row) {
        const email = await models.Email.findByPk(row.emailId);
        if (!email) return false;
        const reply = await firstReply(models, row.emailId, email.from);
        const agentReply = reply && stripQuoted(textOf(reply));
        if (!agentReply) return false;
        const customerMessage = [email.subject ? `主题：${email.subject}` : '', stripQuoted(textOf(email))].filter(Boolean).join('\n').slice(0, 6000);
        const translated = await generateSimple({ stage: 'shadow_translation', emailId: row.emailId, messages: [
            { role: 'system', content: TRANSLATE_SYSTEM_PROMPT },
            { role: 'user', content: agentReply },
        ] });
        const agentReplyZh = String(translated.text || '').trim();
        if (!agentReplyZh) throw new Error('客服回复翻译为空');
        const references = (Array.isArray(row.references) ? row.references : [])
            .map(item => `[${item.n}] ${item.title || ''}\n${item.excerpt || ''}`).join('\n\n') || '（无）';
        const judged = await generateMain({ stage: 'shadow_judge', emailId: row.emailId, messages: [
            { role: 'system', content: JUDGE_SYSTEM_PROMPT },
            { role: 'user', content: [
                `客户邮件：\n${customerMessage || '（空）'}`,
                `客服实际回复（中文）：\n${agentReplyZh}`,
                `待评估草稿（${row.caseDetail.caseType === 'mixed' ? '混合类' : row.caseDetail.caseType === 'account' ? '账户类' : '知识类'}）：\n${judgeDraftText(row.caseDetail) || '（空）'}`,
                `知识库摘录：\n${references}`,
            ].join('\n\n') },
        ] });
        const judgement = parseJudgement(judged.text, now());
        await Suggestion.update({ shadowJudgement: judgement }, { where: { id: row.id, shadowJudgement: { [Op.is]: null } } });
        return true;
    }

    async function tick() {
        if (!enabled()) return;
        const rows = await candidates();
        for (const row of rows) {
            if (stopping) break;
            try {
                await judgeRow(row);
            } catch (error) {
                logger.error('[Reply Shadow Judge] Row failed:', error.code || error.name);
            }
        }
    }

    function runOnce() {
        if (!running) running = tick().finally(() => { running = null; });
        return running;
    }

    function start() {
        if (timer) return;
        stopping = false;
        const run = () => { runOnce().catch(error => logger.error('[Reply Shadow Judge] Worker failed:', error.code || error.name)); };
        timer = setIntervalFn(run, INTERVAL_MS);
        timer.unref?.();
        run();
    }

    async function stop() {
        stopping = true;
        if (timer) clearIntervalFn(timer);
        timer = null;
        await running;
    }

    return { start, stop, runOnce, candidates, judgeRow };
}

let instance;
module.exports = { createShadowJudge, INTERVAL_MS, WINDOW_DAYS, BATCH_SIZE, JUDGE_SYSTEM_PROMPT, TRANSLATE_SYSTEM_PROMPT,
    start: () => { instance ||= createShadowJudge(); instance.start(); }, stop: () => instance?.stop() };
