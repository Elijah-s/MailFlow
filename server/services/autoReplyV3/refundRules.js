const REFUND_TEMPLATE_KEYS = Object.freeze({
    refund_request: 'refund_request.initial',
    downgrade_refund: 'downgrade_refund.initial',
    effect_unsatisfied_refund: 'effect_unsatisfied_refund.initial',
    technical_refund: 'technical_refund.initial',
    dispute_rejected_refund: 'dispute_rejected_refund.initial',
    billing_cancel_refund: 'refund_request.initial',
});

function normalizeText(value) {
    return String(value || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function collectEmailText(email = {}) {
    return [
        email.subject,
        email.translatedSubject,
        email.text,
        email.textContent,
        email.body,
        email.content,
        email.html,
        email.translatedText,
        email.translation,
    ].filter(Boolean).join(' ');
}

function normalizeScenario(value) {
    return String(value || '').trim().toLowerCase();
}

function detectRefundScenario(text, classification = {}) {
    const scenario = normalizeScenario(classification.scenario);
    if (Object.prototype.hasOwnProperty.call(REFUND_TEMPLATE_KEYS, scenario)) {
        return scenario;
    }

    const normalized = normalizeText(text);
    if (!normalized) return 'none';

    if (/(dispute|chargeback).{0,30}(rejected|denied|declined|lost)|争议.{0,12}(驳回|拒绝|失败)/i.test(normalized)) {
        return 'dispute_rejected_refund';
    }

    if (/(downgrade|change).{0,40}(annual|yearly|year|subscription).{0,40}(monthly|month)|(annual|yearly|year).{0,60}(downgrade|change).{0,40}(monthly|month)|年.{0,12}(订阅|套餐).{0,24}(降级|改成|调整).{0,12}月/.test(normalized)) {
        return 'downgrade_refund';
    }

    if (/(cancel|cancellation).{0,40}(refund|money back)|取消续订.{0,24}退款|取消.{0,12}订阅.{0,24}退款/.test(normalized)) {
        return 'billing_cancel_refund';
    }

    if (/(not satisfied|unsatisfied|bad result|poor result|quality|does not work well|didn't work well).{0,60}(refund|money back)|效果.{0,20}(不满意|不好|很差).{0,24}退款|不满意.{0,24}退款/.test(normalized)) {
        return 'effect_unsatisfied_refund';
    }

    if (/(bug|error|technical|problem|issue|failed|not working|can't use|cannot use).{0,80}(refund|money back)|退款.{0,40}(技术|功能|问题|异常|无法使用|失败)/.test(normalized)) {
        return 'technical_refund';
    }

    if (/\brefund\b|\bmoney back\b|退款|退费|退钱/.test(normalized)) {
        return 'refund_request';
    }

    return 'none';
}

function detectBankDisputeThreat(text) {
    const normalized = normalizeText(text);
    if (!normalized) return false;

    if (/(dispute|chargeback).{0,30}(rejected|denied|declined|lost)/i.test(normalized)) {
        return false;
    }

    return [
        /\bchargeback\b/i,
        /\bfile (a )?dispute\b/i,
        /\bopen (a )?dispute\b/i,
        /\braise (a )?dispute\b/i,
        /\bcontact (my )?bank\b/i,
        /\bbank refund\b/i,
        /\breport (you|this|it) to (my )?bank\b/i,
        /拒付/,
        /联系银行/,
        /银行退款/,
        /发起争议/,
        /争议退款/,
        /投诉银行/,
    ].some(pattern => pattern.test(normalized));
}

async function countPriorRefundContacts(email = {}, deps = {}) {
    if (typeof deps.countPriorRefundContacts === 'function') {
        return Number(await deps.countPriorRefundContacts(email)) || 0;
    }

    if (Array.isArray(deps.priorEmails)) {
        const currentId = email.id == null ? null : Number(email.id);
        return deps.priorEmails.filter(item => {
            if (currentId !== null && Number(item?.id) === currentId) return false;
            return detectRefundScenario(collectEmailText(item), item?.autoReplyClassification || {}) !== 'none';
        }).length;
    }

    return 0;
}

function notApplicable(scenario) {
    return {
        applicable: false,
        scenario,
        decision: 'not_applicable',
        action: 'continue_rule_engine',
        requiredApprovals: [],
        templateKey: null,
        reasonCodes: ['refund_workflow_not_applicable'],
    };
}

function evaluateRefundWorkflow(input = {}) {
    const scenario = input.scenario || detectRefundScenario(input.text, input.classification);
    if (scenario === 'none') return notApplicable(scenario);

    const disputeStatus = input.disputeState?.status || input.disputeState || 'pending';
    const threatDetected = input.threatDetected === true || detectBankDisputeThreat(input.text);
    const priorRefundContacts = Number(input.priorRefundContacts) || 0;
    const baseReasonCodes = [
        `refund_scenario_${scenario}`,
        `dispute_state_${disputeStatus}`,
    ];

    if (disputeStatus === 'pending') {
        return {
            applicable: true,
            scenario,
            decision: 'wait_for_dispute_query',
            action: 'wait_for_dispute_query',
            requiredApprovals: [],
            templateKey: null,
            reasonCodes: [...baseReasonCodes, 'dispute_query_not_finished'],
        };
    }

    if (disputeStatus === 'error' || disputeStatus === 'missing') {
        return {
            applicable: true,
            scenario,
            decision: 'manual_required',
            action: 'manual_required',
            requiredApprovals: ['support_review'],
            templateKey: null,
            reasonCodes: [...baseReasonCodes, 'dispute_query_not_reliable'],
        };
    }

    if (disputeStatus === 'has_dispute') {
        return {
            applicable: true,
            scenario,
            decision: 'operations_review_required',
            action: 'operations_review_required',
            requiredApprovals: ['operations_review'],
            templateKey: null,
            reasonCodes: [...baseReasonCodes, 'existing_dispute_requires_operations_review'],
        };
    }

    if (threatDetected) {
        return {
            applicable: true,
            scenario,
            decision: 'operations_review_required',
            action: 'operations_review_required',
            requiredApprovals: ['operations_review'],
            templateKey: null,
            reasonCodes: [...baseReasonCodes, 'bank_dispute_threat_detected'],
        };
    }

    if (priorRefundContacts > 0) {
        return {
            applicable: true,
            scenario,
            decision: 'support_review_required',
            action: 'support_review_required',
            requiredApprovals: ['support_review'],
            templateKey: null,
            reasonCodes: [...baseReasonCodes, 'repeated_refund_contact_requires_support_review'],
        };
    }

    if (disputeStatus === 'no_dispute') {
        return {
            applicable: true,
            scenario,
            decision: 'draft',
            action: 'draft',
            requiredApprovals: [],
            templateKey: REFUND_TEMPLATE_KEYS[scenario] || REFUND_TEMPLATE_KEYS.refund_request,
            reasonCodes: [...baseReasonCodes, 'initial_no_dispute_refund_template_allowed'],
        };
    }

    return {
        applicable: true,
        scenario,
        decision: 'manual_required',
        action: 'manual_required',
        requiredApprovals: ['support_review'],
        templateKey: null,
        reasonCodes: [...baseReasonCodes, 'unknown_dispute_state'],
    };
}

module.exports = {
    REFUND_TEMPLATE_KEYS,
    collectEmailText,
    countPriorRefundContacts,
    detectBankDisputeThreat,
    detectRefundScenario,
    evaluateRefundWorkflow,
    _internal: {
        normalizeText,
    },
};
