const config = require('./config');
const classifier = require('./classifier');
const ruleEngine = require('./ruleEngine');
const audit = require('./audit');
const disputeState = require('./disputeState');
const refundRules = require('./refundRules');
const publishedCatalog = require('./publishedCatalog');
const templateRenderer = require('./templateRenderer');
const aiClassifierClient = require('./aiClassifierClient');

async function onIncomingEmailSaved(email, deps = {}) {
    const currentConfig = deps.config || config;

    if (currentConfig.isV3Killed()) {
        return { skipped: true, reason: 'kill_switch' };
    }

    if (!currentConfig.isV3Enabled()) {
        return { skipped: true, reason: 'disabled' };
    }

    if (!email || email.direction !== 'incoming') {
        return { skipped: true, reason: 'not_incoming' };
    }

    const categories = typeof deps.loadCategories === 'function'
        ? await deps.loadCategories(email)
        : [];
    const classifierClient = Object.prototype.hasOwnProperty.call(deps, 'classifierClient')
        ? deps.classifierClient
        : deps.classifier
            ? undefined
            : aiClassifierClient;
    const classification = await (deps.classifier || classifier).classifyEmail(email, {
        categories,
        classifierClient,
        allowedHandlingStatuses: deps.allowedHandlingStatuses,
    });

    const emailText = refundRules.collectEmailText(email);
    const refundScenario = (deps.refundRules || refundRules).detectRefundScenario(emailText, classification);
    const product = resolveEmailProduct(email, deps);
    const knowledgeLookupClassification = refundScenario !== 'none'
        ? {
            ...classification,
            scenario: refundScenario,
            categorySuggestion: 'account_refund',
        }
        : classification;
    const matchedKnowledgeVersions = classification.decision === 'classified'
        ? await loadPublishedKnowledgeVersions(email, knowledgeLookupClassification, { ...deps, product })
        : [];
    const primaryKnowledge = selectPrimaryKnowledge(matchedKnowledgeVersions);
    const knowledgeRefs = matchedKnowledgeVersions.map(item => ({
        id: item.id,
        title: item.title || null,
        sourceType: item.sourceType || null,
    }));
    if (refundScenario !== 'none') {
        const currentDisputeState = await (deps.disputeStateService || disputeState).loadDisputeStateForEmail(email, {
            loadDisputeLogsForEmail: deps.loadDisputeLogsForEmail,
            models: deps.models,
            DisputeQueryLog: deps.DisputeQueryLog,
            waitMs: deps.disputeWaitMs,
            nowMs: deps.nowMs,
        });
        const priorRefundContacts = typeof deps.countPriorRefundContacts === 'function'
            ? await deps.countPriorRefundContacts(email)
            : await (deps.refundRules || refundRules).countPriorRefundContacts(email, {
                priorEmails: deps.priorEmails,
            });
        const refundWorkflow = (deps.refundRules || refundRules).evaluateRefundWorkflow({
            email,
            text: emailText,
            classification,
            scenario: refundScenario,
            disputeState: currentDisputeState,
            priorRefundContacts,
        });
        const refundTemplateVersions = await loadPublishedTemplateVersions(email, deps);
        const templateResolution = refundWorkflow.templateKey
            ? templateRenderer.findTemplateVersionByKey(refundTemplateVersions, refundWorkflow.templateKey)
            : null;
        const result = {
            skipped: false,
            phase: 'D',
            draftOnly: currentConfig.isV3DraftOnly(),
            classification,
            refundWorkflow,
            disputeState: currentDisputeState,
            decision: refundWorkflow.decision,
            action: refundWorkflow.action,
            requiredApprovals: refundWorkflow.requiredApprovals,
            selectedRuleVersionId: null,
            selectedTemplateVersionId: templateResolution?.id || null,
            selectedKnowledgeVersionId: primaryKnowledge?.id || null,
            knowledgeRefs,
            templateKey: refundWorkflow.templateKey,
            templateResolution,
            reasonCodes: refundWorkflow.reasonCodes,
        };
        await applyKnowledgeReference(result, email, classification, primaryKnowledge, deps);

        return {
            ...result,
            auditPayload: audit.buildDecisionAuditPayload(result),
            approvalTaskPayload: audit.buildApprovalTaskPayload(result),
        };
    }

    const shouldLoadPublishedCatalog = classification.decision === 'classified' && classification.riskLevel !== 'high';
    const publishedRuleVersions = shouldLoadPublishedCatalog
        ? await loadPublishedRuleVersions(email, deps)
        : [];
    const publishedTemplateVersions = shouldLoadPublishedCatalog
        ? await loadPublishedTemplateVersions(email, deps)
        : [];

    const ruleDecision = (deps.ruleEngine || ruleEngine).evaluateRules({
        classification,
        publishedRuleVersions,
        publishedTemplateVersions,
        disputeState: deps.disputeState || null,
    });

    const result = {
        skipped: false,
        phase: 'C',
        draftOnly: currentConfig.isV3DraftOnly(),
        classification,
        decision: ruleDecision.decision,
        action: ruleDecision.action,
        requiredApprovals: ruleDecision.requiredApprovals,
        selectedRuleVersionId: ruleDecision.selectedRuleVersionId,
        selectedTemplateVersionId: ruleDecision.selectedTemplateVersionId,
        selectedKnowledgeVersionId: primaryKnowledge?.id || null,
        knowledgeRefs,
        reasonCodes: ruleDecision.reasonCodes,
    };
    const selectedTemplateVersion = templateRenderer.findTemplateVersionById(
        publishedTemplateVersions,
        ruleDecision.selectedTemplateVersionId,
    );

    if (ruleDecision.decision === 'draft' && selectedTemplateVersion?.body) {
        const variables = typeof deps.buildTemplateVariables === 'function'
            ? await deps.buildTemplateVariables(email, classification, selectedTemplateVersion)
            : buildDefaultTemplateVariables(email, classification);
        result.draftSuggestion = templateRenderer.renderTemplateVersion(selectedTemplateVersion, variables);
    }
    await applyKnowledgeReference(result, email, classification, primaryKnowledge, deps);

    return {
        ...result,
        auditPayload: audit.buildDecisionAuditPayload(result),
        approvalTaskPayload: audit.buildApprovalTaskPayload(result),
    };
}

async function loadPublishedRuleVersions(email, deps = {}) {
    if (typeof deps.loadPublishedRuleVersions === 'function') {
        return deps.loadPublishedRuleVersions(email);
    }

    return publishedCatalog.loadPublishedRuleVersions({
        accountId: email.accountId,
        models: deps.models,
    });
}

async function loadPublishedTemplateVersions(email, deps = {}) {
    if (typeof deps.loadPublishedTemplateVersions === 'function') {
        return deps.loadPublishedTemplateVersions(email);
    }

    return publishedCatalog.loadPublishedTemplateVersions({
        accountId: email.accountId,
        models: deps.models,
    });
}

async function loadPublishedKnowledgeVersions(email, classification = {}, deps = {}) {
    if (typeof deps.loadPublishedKnowledgeVersions === 'function') {
        return deps.loadPublishedKnowledgeVersions(email, classification);
    }

    return publishedCatalog.loadPublishedKnowledgeVersions({
        accountId: email.accountId,
        product: deps.product,
        scenario: classification.scenario,
        riskLevel: classification.riskLevel,
        category: classification.categorySuggestion,
        models: deps.models,
    });
}

function selectPrimaryKnowledge(versions = []) {
    return versions.find(item => item?.content || item?.contentZh) || null;
}

function buildKnowledgeDraftSuggestion(email = {}, knowledge = {}) {
    const subject = String(email.subject || '').trim();
    const body = String(knowledge.contentZh || knowledge.content || '').trim();
    return {
        templateVersionId: null,
        knowledgeVersionId: knowledge.id || null,
        language: 'zh',
        subject: /^re:/i.test(subject) ? subject : `Re: ${subject || '邮件回复'}`,
        body: '请根据下方内部参考资料，人工改写为可直接发送给用户的正式回复。不要保留后台处理步骤、内部群、截图、@人员、争议预警表等说明。',
        bodyZh: '请根据下方内部参考资料，人工改写为可直接发送给用户的正式回复。不要保留后台处理步骤、内部群、截图、@人员、争议预警表等说明。',
        internalReference: body,
        variables: {},
    };
}

async function applyKnowledgeReference(result, email, classification, knowledge, deps = {}) {
    if (!knowledge) return result;

    result.reasonCodes = [...new Set([
        ...(result.reasonCodes || []),
        'published_knowledge_matched',
        'knowledge_requires_manual_edit',
    ])];
    result.requiresEditBeforeSend = true;
    result.requiredApprovals = Array.isArray(result.requiredApprovals) && result.requiredApprovals.length > 0
        ? result.requiredApprovals
        : ['support_review'];
    result.decision = 'approval_required';
    result.action = 'approval_required';

    if (!result.draftSuggestion && result.templateResolution?.body) {
        const variables = typeof deps.buildTemplateVariables === 'function'
            ? await deps.buildTemplateVariables(email, classification, result.templateResolution)
            : buildDefaultTemplateVariables(email, classification);
        result.draftSuggestion = templateRenderer.renderTemplateVersion(result.templateResolution, variables);
    }

    if (result.draftSuggestion?.body) {
        result.draftSuggestion = appendKnowledgeReference(result.draftSuggestion, knowledge);
    } else {
        result.draftSuggestion = buildKnowledgeDraftSuggestion(email, knowledge);
    }

    return result;
}

function appendKnowledgeReference(draftSuggestion = {}, knowledge = {}) {
    const reference = String(knowledge.contentZh || knowledge.content || '').trim();
    if (!reference) return draftSuggestion;
    return {
        ...draftSuggestion,
        knowledgeVersionId: knowledge.id || draftSuggestion.knowledgeVersionId || null,
        internalReference: [
            draftSuggestion.internalReference,
            reference,
        ].filter(Boolean).join('\n\n'),
    };
}

function buildDefaultTemplateVariables(email = {}, classification = {}) {
    return {
        userEmail: email.from || '',
        userName: email.fromName || email.from || '',
        subject: email.subject || '',
        category: classification.categorySuggestion || '',
        scenario: classification.scenario || '',
    };
}

function plainValue(record) {
    if (!record) return null;
    if (typeof record.get === 'function') return record.get({ plain: true });
    if (typeof record.toJSON === 'function') return record.toJSON();
    return record;
}

function resolveEmailProduct(email = {}, deps = {}) {
    if (deps.product !== undefined) return deps.product || null;
    const account = plainValue(email.MailAccount || email.account || email.Account);
    return account?.externalCode || null;
}

module.exports = {
    onIncomingEmailSaved,
    _internal: {
        loadPublishedRuleVersions,
        loadPublishedTemplateVersions,
        loadPublishedKnowledgeVersions,
        selectPrimaryKnowledge,
        buildKnowledgeDraftSuggestion,
        appendKnowledgeReference,
        applyKnowledgeReference,
        buildDefaultTemplateVariables,
        resolveEmailProduct,
    },
};
