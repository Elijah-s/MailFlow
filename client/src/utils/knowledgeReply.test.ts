import { describe, expect, it } from 'vitest';
import { knowledgeBusinessLine, parseKnowledgeAnswer, replyPartOf, stripMarkdown } from './knowledgeReply';

describe('knowledgeBusinessLine', () => {
    const accounts = [
        { id: 1, email: 'a@x.com', externalCode: 'ALPHA' },
        { id: 2, email: 'b@x.com', externalCode: '' },
    ];
    it('prefers the external code, then the email, then the account id', () => {
        expect(knowledgeBusinessLine(accounts, 1)).toBe('ALPHA');
        expect(knowledgeBusinessLine(accounts, 2)).toBe('b@x.com');
        expect(knowledgeBusinessLine(accounts, 9)).toBe('账号 #9');
    });
});

describe('stripMarkdown', () => {
    it('drops bold and heading markers and normalizes CRLF line endings', () => {
        expect(stripMarkdown('**处理建议：**\r\n## 参考话术\r\n您好 **用户**')).toBe('处理建议：\n参考话术\n您好 用户');
        expect(replyPartOf('**处理建议：**\n1. 核实\n\n**参考话术：**\n您好[1]')).toBe('您好');
    });
});

describe('parseKnowledgeAnswer & replyPartOf', () => {
    it('extracts standard and variant reply headings and strips citation markers cleanly', () => {
        const variants = [
            '参考话术',
            '首次回复话术 [1]',
            '回复话术：',
            '参考回复',
            '挽留话术',
            '婉拒话术',
            '【参考话术】（简体中文）[1]：',
            '2. 「建议回复话术」（可直接发送）[2]：',
        ];
        for (const heading of variants) {
            const answer = `处理建议\n1. 核对订单[1]\n\n${heading}\n您好，我们已收到您的反馈。[1]\n请提供订单号以便核实。[2]`;
            const parsed = parseKnowledgeAnswer(answer);
            expect(parsed.unavailableReason, heading).toBeNull();
            expect(parsed.insertableReply, heading).toBe('您好，我们已收到您的反馈。\n请提供订单号以便核实。');
            expect(replyPartOf(answer), heading).toBe('您好，我们已收到您的反馈。\n请提供订单号以便核实。');
            expect(parsed.blocks.filter(block => block.type === 'reply'), heading).toHaveLength(1);
        }
    });

    it('rejects non-whitelisted parenthetical annotations on reply headings', () => {
        for (const heading of [
            '参考话术（仅供内部讨论）',
            '参考话术（内部参考）',
            '参考话术（待审核）',
            '参考话术（不可直接发送）',
            '【参考话术（仅供内部讨论）】[1]：',
        ]) {
            const answer = `处理建议\n1. 先核实\n\n${heading}\n您好，这是一段待讨论的内容。`;
            const parsed = parseKnowledgeAnswer(answer);
            expect(parsed.insertableReply, heading).toBe('');
            expect(parsed.unavailableReason, heading).toBe('none');
            expect(parsed.blocks.some(block => block.type === 'reply'), heading).toBe(false);
        }
    });

    it('does not treat prose lines mentioning reply terms as reply headings or fall back to full text', () => {
        const answer = '处理建议\n1. 先用挽留话术安抚客户[1]\n2. 如手册无参考话术则转人工处理';
        const parsed = parseKnowledgeAnswer(answer);
        expect(parsed.insertableReply).toBe('');
        expect(parsed.unavailableReason).toBe('none');
        expect(parsed.blocks.some(block => block.type === 'reply')).toBe(false);
        expect(replyPartOf('先核对[1]\n再退款')).toBe('');
    });

    it('stops the reply section before trailing internal headings or inline notes without hurting customer tips', () => {
        const withInternalHeading = [
            '处理建议',
            '1. 核对订单',
            '参考话术',
            '您好，感谢联系我们。[1]',
            '注意事项',
            '发送前先在后台确认是否已取消自动续费。',
        ].join('\n');
        const parsedHeading = parseKnowledgeAnswer(withInternalHeading);
        expect(parsedHeading.insertableReply).toBe('您好，感谢联系我们。');
        expect(parsedHeading.blocks.filter(block => block.type === 'reply')).toEqual([
            { type: 'reply', lines: ['您好，感谢联系我们。[1]'] },
        ]);
        expect(parsedHeading.blocks.some(block => block.type === 'heading' && block.text === '注意事项')).toBe(true);

        for (const noteLine of [
            '内部备注：先核实后台订单状态',
            '处理建议：如客户拒绝再提供退款方案',
            '内部处理建议：优先走挽留流程',
            '客服注意：不要承诺具体到账时间',
            '风险提示：避免提及内部规则',
            '注意事项：仅限 7 天内订单',
            '补充说明：年付订单需人工审批',
            '备注：核对支付渠道',
            '注：核实后再发',
        ]) {
            const answer = `参考话术\n您好，已收到您的申请。[1]\n${noteLine}`;
            const parsed = parseKnowledgeAnswer(answer);
            expect(parsed.insertableReply, noteLine).toBe('您好，已收到您的申请。');
            expect(parsed.blocks.some(block => block.type === 'line' && block.text === noteLine), noteLine).toBe(true);
        }

        const withCustomerTips = [
            '参考话术',
            '您好，请按以下步骤找回订单：',
            '注意：请用购买时的邮箱登录账号。',
            '温馨提示：如仍有问题欢迎随时回复我们。',
        ].join('\n');
        expect(replyPartOf(withCustomerTips)).toBe(
            '您好，请按以下步骤找回订单：\n注意：请用购买时的邮箱登录账号。\n温馨提示：如仍有问题欢迎随时回复我们。',
        );
    });

    it('invalidates the reply section when its very first line is an internal note or handling prefix', () => {
        for (const firstLine of ['内部备注：先查后台', '处理建议：先核对订单状态']) {
            const answer = `参考话术\n${firstLine}\n请确认后再回复客户`;
            const parsed = parseKnowledgeAnswer(answer);
            expect(parsed.insertableReply, firstLine).toBe('');
            expect(parsed.unavailableReason, firstLine).toBe('none');
            expect(parsed.blocks.some(block => block.type === 'reply'), firstLine).toBe(false);
        }
    });

    it('marks multiple reply sections or inline second reply prefixes as ambiguous and returns empty string', () => {
        const twoHeadings = [
            '处理建议',
            '1. 根据客户意愿选择话术',
            '挽留话术',
            '您好，我们可以为您赠送 500 积分。',
            '婉拒话术',
            '很抱歉，您的订单已超过退款期限。',
        ].join('\n');
        const parsedTwo = parseKnowledgeAnswer(twoHeadings);
        expect(parsedTwo.insertableReply).toBe('');
        expect(parsedTwo.unavailableReason).toBe('multiple');

        const inlineSecond = [
            '参考话术',
            '您好，我们可以为您提供 5 折续费优惠。',
            '婉拒话术：很抱歉，根据政策无法为您办理退款。',
        ].join('\n');
        const parsedInline = parseKnowledgeAnswer(inlineSecond);
        expect(parsedInline.insertableReply).toBe('');
        expect(parsedInline.unavailableReason).toBe('multiple');
        expect(parsedInline.blocks.some(block => block.type === 'line' && block.text.startsWith('婉拒话术：'))).toBe(true);

        const inlineOnFirstLine = '参考话术\n挽留话术：您好，可送积分。\n婉拒话术：很抱歉，无法退款。';
        const parsedInlineFirst = parseKnowledgeAnswer(inlineOnFirstLine);
        expect(parsedInlineFirst.insertableReply).toBe('');
        expect(parsedInlineFirst.unavailableReason).toBe('multiple');
        expect(parsedInlineFirst.blocks.some(block => block.type === 'reply')).toBe(false);
    });

    it('rejects placeholder or insufficient-evidence reply bodies and empty streaming headings', () => {
        for (const body of ['无', '（无）', '暂无', '暂无参考话术', '无对外话术', '不适用', '无需回复', '手册中没有相关说明', '手册中没有相关话术', '知识库中没有相关说明', '需人工核实后再回复']) {
            const answer = `处理建议\n1. 手册中没有相关说明\n参考话术\n${body}`;
            const parsed = parseKnowledgeAnswer(answer);
            expect(parsed.insertableReply, body).toBe('');
            expect(parsed.unavailableReason, body).toBe('none');
            expect(parsed.blocks.some(block => block.type === 'reply'), body).toBe(false);
        }

        const streamingHeadingOnly = '处理建议\n1. 核对订单\n参考话术';
        const parsedStreaming = parseKnowledgeAnswer(streamingHeadingOnly);
        expect(parsedStreaming.insertableReply).toBe('');
        expect(parsedStreaming.blocks.some(block => block.type === 'reply')).toBe(false);
    });

    it('truncates parenthetical internal headings, standalone note lines, and bracketed internal prefixes while keeping customer 操作步骤', () => {
        expect(replyPartOf('参考话术\n您好。\n内部备注（仅客服可见）\n请先核实后台。')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n注意事项（客服用）\n核对后再发。')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n注：\n先核实后台')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n注:\n先核实后台')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n【内部备注】请核实。')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n「内部备注」先查后台')).toBe('您好。');

        const withCustomerSteps = '参考话术\n您好，请按以下步骤操作。\n操作步骤：\n1. 点击设置。\n2. 取消订阅。';
        expect(replyPartOf(withCustomerSteps)).toBe('您好，请按以下步骤操作。\n操作步骤：\n1. 点击设置。\n2. 取消订阅。');

        const withTroubleshootSteps = '参考话术\n您好，请按以下排查步骤检查。\n排查步骤：\n1. 清除缓存\n2. 重新登录';
        expect(replyPartOf(withTroubleshootSteps)).toBe('您好，请按以下排查步骤检查。\n排查步骤：\n1. 清除缓存\n2. 重新登录');

        const withCustomerReferenceSteps = '参考话术\n您好。\n操作步骤（仅供客户参考）\n1. 点击设置\n2. 取消订阅';
        expect(replyPartOf(withCustomerReferenceSteps)).toBe('您好。\n操作步骤（仅供客户参考）\n1. 点击设置\n2. 取消订阅');

        const withTechEscalationNotice = '参考话术\n您好，我们已将您的问题转交技术团队处理，有进展会第一时间通知您。';
        expect(replyPartOf(withTechEscalationNotice)).toBe('您好，我们已将您的问题转交技术团队处理，有进展会第一时间通知您。');

        expect(replyPartOf('参考话术\n您好。\n操作步骤（仅客服可见）\n1. 打开后台审批')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n排查步骤（内部）\n1. 查后台日志')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n【排查步骤】（内部）查日志。')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n操作步骤（仅客服可见）：先走后台审批')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n【操作步骤】（仅客服可见）：先走后台审批')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n操作步骤：先走后台审批')).toBe('您好。');
        expect(replyPartOf('参考话术\n您好。\n排查步骤：转交技术团队查日志。')).toBe('您好。');
    });

    it('rejects mixed inline + standalone reply sections, bracketed second replies, and unwhitelisted second reply headings', () => {
        for (const sample of [
            '挽留话术：可以送积分。\n婉拒话术\n抱歉，不能退款。',
            '挽留话术\n可以送积分。\n处理建议\n核对\n婉拒话术：抱歉，不能退。',
            '参考话术\n您好。\n婉拒话术（待审核）\n很抱歉。',
            '参考话术\n您好。\n【婉拒话术】很抱歉，无法退款。',
        ]) {
            const parsed = parseKnowledgeAnswer(sample);
            expect(parsed.insertableReply, sample).toBe('');
            expect(parsed.unavailableReason, sample).toBe('multiple');
        }
    });

    it('rejects parenthesized, multi-line, list-prefixed, or mixed-in insufficient-evidence / manual-verification lines', () => {
        for (const sample of [
            '参考话术\n您好。\n需人工核实后再回复。',
            '参考话术\n手册中没有相关说明\n需人工核实后再回复\n暂无对外话术',
            '参考话术\n（手册中没有相关说明）',
            '参考话术\n1. 手册中没有相关说明',
            '参考话术\n- 需人工核实后再回复',
            '参考话术\n您好。\n- 需人工核实后再回复',
            '参考话术\n操作步骤：先走后台审批',
            '参考话术\n您好。\n操作步骤\n1. 先走后台审批',
            '参考话术\n您好。\n操作步骤\n1. 先在后台查看退款记录\n2. 提交主管审批',
            '参考话术\n您好，我们会尽快跟进。\n排查步骤：\n1. 转交技术团队查日志。\n2. 等技术反馈后再回复客户。',
        ]) {
            const parsed = parseKnowledgeAnswer(sample);
            expect(parsed.insertableReply, sample).toBe('');
            expect(parsed.unavailableReason, sample).toBe('none');
            expect(parsed.blocks.some(block => block.type === 'reply'), sample).toBe(false);
        }
    });
});
