/**
 * 批量预翻译脚本
 * 对近 N 天的邮件执行预翻译（正文 + 主题）
 * 
 * 用法: node server/scripts/batch-translate.js [days]
 * 默认: 3 天
 */

const { Email, MailAccount } = require('../models');
const { Op } = require('sequelize');

// 配置
const DAYS_TO_PROCESS = parseInt(process.argv[2], 10) || 3;
const DELAY_BETWEEN_EMAILS_MS = 1000;
const INTERNAL_API_PORT = process.env.PORT || 3001;

/**
 * 去除 HTML 标签
 */
function stripHtml(html) {
    if (!html || typeof html !== 'string') return '';
    let text = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
    text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n');
    text = text.replace(/<[^>]+>/g, '');
    text = text.replace(/&nbsp;/gi, ' ');
    text = text.replace(/&lt;/g, '<');
    text = text.replace(/&gt;/g, '>');
    text = text.replace(/&amp;/g, '&');
    text = text.replace(/&quot;/g, '"');
    text = text.replace(/&#39;/g, "'");
    text = text.replace(/\r\n/g, '\n');
    text = text.replace(/[ \t]+/g, ' ');
    text = text.replace(/\n{3,}/g, '\n\n');
    return text.trim();
}

/**
 * 检测是否主要是中文
 */
function isMainlyChinese(text) {
    if (!text || typeof text !== 'string') return false;
    const chineseRegex = /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/g;
    const chineseMatches = text.match(chineseRegex) || [];
    const allCharsRegex = /\S/g;
    const allMatches = text.match(allCharsRegex) || [];
    if (allMatches.length === 0) return false;
    return chineseMatches.length / allMatches.length > 0.5;
}

/**
 * 调用翻译 API (正文)
 */
async function callTranslateAPI(emailId) {
    const url = `http://localhost:${INTERNAL_API_PORT}/api/translate`;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ emailId }),
            signal: AbortSignal.timeout(120000)
        });
        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`API error ${response.status}: ${errBody.substring(0, 200)}`);
        }
        const data = await response.json();
        return { success: true, cached: data.cached || false };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * 调用翻译 API (主题)
 */
async function callTranslateSubjectAPI(emailId, subject) {
    if (!subject || !subject.trim()) return { success: true, skipped: true };
    const url = `http://localhost:${INTERNAL_API_PORT}/api/translate`;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ emailId, text: subject, simple: true }),
            signal: AbortSignal.timeout(30000)
        });
        if (!response.ok) {
            const errBody = await response.text();
            throw new Error(`API error ${response.status}: ${errBody.substring(0, 200)}`);
        }
        const data = await response.json();
        return { success: true, cached: data.cached || false };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

async function main() {
    console.log(`\n🔄 批量预翻译脚本启动`);
    console.log(`📅 处理范围: 近 ${DAYS_TO_PROCESS} 天的邮件\n`);

    const sinceDate = new Date(Date.now() - DAYS_TO_PROCESS * 24 * 60 * 60 * 1000);

    // 获取所有活跃账户
    const accounts = await MailAccount.findAll({ where: { isActive: true } });
    console.log(`📬 找到 ${accounts.length} 个活跃账户\n`);

    let totalTranslated = 0;
    let totalCached = 0;
    let totalSkipped = 0;

    for (const account of accounts) {
        console.log(`\n📧 处理账户: ${account.email}`);

        // 查询需要翻译的邮件
        const emails = await Email.findAll({
            where: {
                accountId: account.id,
                direction: 'incoming',
                receivedAt: { [Op.gte]: sinceDate },
                folder: {
                    [Op.or]: [
                        { [Op.iLike]: '%inbox%' },
                        { [Op.iLike]: '%收件箱%' },
                        { [Op.iLike]: '%spam%' },
                        { [Op.iLike]: '%junk%' },
                        { [Op.iLike]: '%垃圾%' },
                    ]
                }
            },
            attributes: ['id', 'subject', 'body', 'htmlBody', 'folder', 'receivedAt'],
            order: [['receivedAt', 'DESC']]
        });

        // 过滤中文邮件
        const toTranslate = emails.filter(email => {
            const rawBody = email.htmlBody || email.body || '';
            const text = stripHtml(rawBody).trim();
            if (!text) return false;
            if (isMainlyChinese(text)) return false;
            return true;
        });

        console.log(`   找到 ${emails.length} 封邮件，${toTranslate.length} 封需要翻译`);

        for (let i = 0; i < toTranslate.length; i++) {
            const email = toTranslate[i];
            const progress = `[${i + 1}/${toTranslate.length}]`;

            // 1. 翻译正文
            const bodyResult = await callTranslateAPI(email.id);

            if (bodyResult.success) {
                if (bodyResult.cached) {
                    totalCached++;
                    process.stdout.write(`   ${progress} ⏭️ 已缓存: ${(email.subject || '(No Subject)').substring(0, 40)}...\r`);
                } else {
                    totalTranslated++;
                    console.log(`   ${progress} ✅ 正文: ${(email.subject || '(No Subject)').substring(0, 40)}...`);
                }

                // 2. 翻译主题
                if (email.subject && !isMainlyChinese(email.subject)) {
                    await new Promise(resolve => setTimeout(resolve, 300));
                    const subjectResult = await callTranslateSubjectAPI(email.id, email.subject);
                    if (subjectResult.success && !subjectResult.cached && !subjectResult.skipped) {
                        console.log(`   ${progress} ✅ 主题已翻译`);
                    }
                }
            } else {
                totalSkipped++;
                console.log(`   ${progress} ❌ 失败: ${bodyResult.error}`);
            }

            // 延迟
            await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_EMAILS_MS));
        }
    }

    console.log(`\n\n✅ 批量预翻译完成!`);
    console.log(`   📊 新翻译: ${totalTranslated}`);
    console.log(`   ⏭️ 已缓存: ${totalCached}`);
    console.log(`   ❌ 跳过: ${totalSkipped}\n`);

    process.exit(0);
}

main().catch(err => {
    console.error('❌ 脚本执行失败:', err);
    process.exit(1);
});
