const crypto = require('crypto');
const nodemailer = require('nodemailer');
const {
    AttachmentValidationError,
    closeTrustedReplyAttachments,
    resolveInlineReplyImages,
} = require('./replyAttachmentService');
const {
    MailAccountLifecycleError,
    withOperationalSourceMutation,
} = require('./mailAccountLifecycleService');
const { assertSafeHost, getSafeAllowLoopback } = require('../utils/ssrfGuard');
const {
    InlineImageOutboundError,
    externalizeInlineImagesInHtml,
} = require('./mailInlineImageHtml');
const { isInlineImageWriteEnabled } = require('./mailInlineImageStore');
const {
    resolveHtmlFragmentForOutbound,
    enforceOutboundMimeBudgetAndFirewall,
} = require('./outboundInlineImageService');

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// TLS Configuration: Strict certificate verification is enabled by default in production.
// Only allow self-signed certificates when explicitly opted in outside production.
const ALLOW_SELF_SIGNED_CERTS = process.env.NODE_ENV !== 'production' && process.env.ALLOW_SELF_SIGNED_CERTS === 'true';

// SMTP Connection Pool - Supports concurrent agents using same email account.
// Entries are replaced whenever connection credentials change.
const transporterPool = new Map();

function getTransporterFingerprint(account) {
    return crypto.createHash('sha256').update(JSON.stringify([
        account.id,
        account.smtpHost,
        account.smtpPort,
        account.username,
        account.password,
    ])).digest('hex');
}

function evictPooledTransporter(accountId) {
    const poolKey = String(accountId);
    const entry = transporterPool.get(poolKey);
    if (!entry) return false;

    transporterPool.delete(poolKey);
    if (typeof entry.transporter?.close === 'function') {
        try {
            entry.transporter.close();
        } catch (error) {
            console.warn(`[Email Sender] Failed to close stale SMTP pool accountId=${accountId}:`, error.message);
        }
    }
    return true;
}

function normalizeReferenceHeader(value) {
    if (!value) return [];
    const raw = Array.isArray(value) ? value.join(' ') : String(value);
    return raw
        .split(/[\s,]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

function buildReplyReferences(originalEmail) {
    return Array.from(new Set([
        ...normalizeReferenceHeader(originalEmail?.rfcReferences),
        ...normalizeReferenceHeader(originalEmail?.messageId),
    ]));
}

function buildSenderAddress(account) {
    const senderEmail = String(account.email || '').trim();
    return {
        name: senderEmail.split('@')[0],
        address: senderEmail,
    };
}

function safeSmtpErrorCode(error) {
    const code = String(error?.code || '').toUpperCase();
    return /^[A-Z0-9_-]{1,64}$/.test(code) ? code : 'SMTP_SEND_FAILED';
}

function inferSmtpOutcome(error) {
    if (error?.smtpOutcome) return error.smtpOutcome;

    const code = String(error?.code || '').toUpperCase();
    const command = String(error?.command || '').toUpperCase();
    const responseCode = Number(error?.responseCode);
    if (['ECONNREFUSED', 'ENOTFOUND'].includes(code)
        || (code === 'ECONNECTION' && command === 'CONN')) {
        return 'rejected_before_acceptance';
    }
    if (code === 'EAUTH' || command === 'AUTH') {
        return 'rejected_before_acceptance';
    }
    if (responseCode >= 500 && ['MAIL', 'RCPT'].includes(command)) {
        return 'rejected_before_acceptance';
    }
    return 'unknown';
}

function createSafeSmtpError(error, operation) {
    if (error?.name === 'SmtpSendError') return error;
    const wrapped = new Error('邮件发送结果无法确认');
    wrapped.name = 'SmtpSendError';
    wrapped.code = 'SMTP_SEND_FAILED';
    wrapped.smtpErrorCode = safeSmtpErrorCode(error);
    wrapped.smtpOutcome = inferSmtpOutcome(error);
    wrapped.operation = operation;
    return wrapped;
}

function logSmtpFailure(operation, accountId, error) {
    console.error('[Email Sender] Send failed', {
        operation,
        accountId: Number(accountId),
        errorCode: safeSmtpErrorCode(error),
        outcome: inferSmtpOutcome(error),
    });
}

/**
 * Get or create a pooled SMTP transporter for an account
 * @param {Object} account - Mail account with SMTP settings
 * @returns {Object} Nodemailer transporter with connection pooling
 */
function getPooledTransporter(account) {
    const poolKey = String(account.id);
    const fingerprint = getTransporterFingerprint(account);
    const existing = transporterPool.get(poolKey);

    if (existing?.fingerprint === fingerprint) {
        return existing.transporter;
    }
    if (existing) {
        evictPooledTransporter(account.id);
    }

    console.log(`[Email Sender] Creating SMTP pool accountId=${account.id}`);

    const transporter = nodemailer.createTransport({
        host: account.smtpHost,
        port: account.smtpPort,
        secure: account.smtpPort === 465,
        pool: true,                  // Enable connection pooling
        maxConnections: 10,          // Max 10 concurrent connections (for 10-15 agents)
        maxMessages: 100,            // Rebuild connection after 100 messages
        rateDelta: 1000,             // Rate limit window: 1 second
        rateLimit: 2,                // Lark limit: 2 emails per second
        connectionTimeout: 30000,    // Connection timeout: 30s
        greetingTimeout: 30000,      // Greeting timeout: 30s
        socketTimeout: 60000,        // Socket timeout: 60s
        auth: {
            user: account.username,
            pass: account.password,
        },
        tls: {
            rejectUnauthorized: !ALLOW_SELF_SIGNED_CERTS,
        },
    });

    // Log pool events for debugging
    transporter.on('idle', () => {
        console.log(`[Email Sender] Pool idle accountId=${account.id}`);
    });

    transporterPool.set(poolKey, { fingerprint, transporter });
    return transporter;
}

class EmailSenderService {
    validateReplyContent({ content, isHtml = false } = {}) {
        if (!isHtml) return;

        let inlineAttachments = [];
        try {
            ({ attachments: inlineAttachments } = resolveInlineReplyImages(content));
        } finally {
            closeTrustedReplyAttachments(inlineAttachments);
        }
    }

    prepareReplyMessage({ account, originalEmail, content, isHtml = false, attachments = [], bcc = [], subject, messageId }) {
        const emailSubject = subject || (originalEmail.subject.startsWith('Re:')
            ? originalEmail.subject
            : `Re: ${originalEmail.subject}`);
        const quotedOriginal = this.formatQuotedEmail(originalEmail, isHtml);

        let finalHtml = content;
        let inlineAttachments = [];
        if (isHtml) {
            const result = resolveInlineReplyImages(content);
            finalHtml = result.html;
            inlineAttachments = result.attachments;
        }

        const fullContent = isHtml
            ? `${finalHtml}<br><br>${quotedOriginal}`
            : `${content}\n\n${quotedOriginal}`;
        const references = buildReplyReferences(originalEmail);
        const mailAttachments = attachments.map(att => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
        }));
        const allAttachments = [...mailAttachments, ...inlineAttachments];

        const mailOptions = {
            from: buildSenderAddress(account),
            to: originalEmail.from,
            bcc: bcc.length > 0 ? bcc : undefined,
            subject: emailSubject,
            text: isHtml ? undefined : fullContent,
            html: isHtml ? fullContent : undefined,
            inReplyTo: originalEmail.messageId,
            references: references.length > 0 ? references : originalEmail.messageId,
            attachments: allAttachments.length > 0 ? allAttachments : undefined,
        };
        if (messageId) mailOptions.messageId = messageId;
        return {
            mailOptions,
            sanitizedReplyContent: isHtml ? finalHtml : content,
        };
    }

    buildReplyMailOptions(options) {
        return this.prepareReplyMessage(options).mailOptions;
    }

    /**
     * Send a reply email
     * @param {Object} options - Email options
     * @param {Object} options.account - Mail account with SMTP settings
     * @param {Object} options.originalEmail - Original email being replied to
     * @param {string} options.content - Reply content
     * @param {boolean} options.isHtml - Whether content is HTML
     * @param {Array} options.attachments - Array of attachment file paths
     * @returns {Promise<Object>} Send result
     */
    async prepareReplyMessageAsync({
        account,
        originalEmail,
        content,
        isHtml = false,
        attachments = [],
        bcc = [],
        subject,
        messageId,
        actorUserId = null,
    }) {
        const emailSubject = subject || (originalEmail.subject.startsWith('Re:')
            ? originalEmail.subject
            : `Re: ${originalEmail.subject}`);
        const sharedState = {
            cidBySha: new Map(),
            persistedRefBySha: new Map(),
            wireAttachments: [],
        };

        let wireReplyHtml = content;
        let persistedReplyHtml = content;
        let persistedInlineImageRefs = [];

        if (isHtml) {
            const strippedReply = this.stripInternalScopedTokens(content);
            const resolvedReply = await resolveHtmlFragmentForOutbound(strippedReply, {
                mode: 'user_composed',
                actorUserId,
                originalEmail,
                allowSourceMailInlineRefs: false,
                sharedState,
            });
            wireReplyHtml = resolvedReply.wireHtml;
            persistedReplyHtml = resolvedReply.persistedHtml;
            persistedInlineImageRefs = resolvedReply.persistedRefs;

            if (isInlineImageWriteEnabled() && persistedReplyHtml) {
                const existingRefsBySha256 = new Map(persistedInlineImageRefs.map((ref) => [ref.sha256, ref]));
                try {
                    const ext = await externalizeInlineImagesInHtml(persistedReplyHtml, { existingRefsBySha256 });
                    if (ext.status === 'rewritten') {
                        persistedReplyHtml = ext.htmlBody;
                        for (const ref of ext.refs) {
                            existingRefsBySha256.set(ref.sha256, ref);
                        }
                        persistedInlineImageRefs = Array.from(existingRefsBySha256.values());
                    }
                } catch (err) {
                    console.warn('[Email Sender] Reply persisted inline externalization failed open:', err.message);
                }
            }
        }

        let quotedOriginalHtmlOverride = null;
        if (isHtml && originalEmail?.htmlBody) {
            const strippedOriginal = this.stripInternalScopedTokens(originalEmail.htmlBody);
            const resolvedQuoted = await resolveHtmlFragmentForOutbound(strippedOriginal, {
                mode: 'quoted_original',
                actorUserId,
                originalEmail,
                writeEnabled: false,
                sharedState: {
                    cidBySha: sharedState.cidBySha,
                    persistedRefBySha: new Map(),
                    wireAttachments: sharedState.wireAttachments,
                },
            });
            quotedOriginalHtmlOverride = resolvedQuoted.wireHtml;
        }

        const quotedOriginal = this.formatQuotedEmail(originalEmail, isHtml, {
            htmlBodyOverride: quotedOriginalHtmlOverride,
        });
        const fullContent = isHtml
            ? `${wireReplyHtml}<br><br>${quotedOriginal}`
            : `${content}\n\n${quotedOriginal}`;
        const references = buildReplyReferences(originalEmail);
        const mailAttachments = attachments.map(att => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
            sizeBytes: att.size,
        }));
        const allAttachments = [...mailAttachments, ...sharedState.wireAttachments];

        enforceOutboundMimeBudgetAndFirewall({
            htmlBody: isHtml ? fullContent : '',
            textBody: isHtml ? '' : fullContent,
            attachments: allAttachments,
        });

        const mailOptions = {
            from: buildSenderAddress(account),
            to: originalEmail.from,
            bcc: bcc.length > 0 ? bcc : undefined,
            subject: emailSubject,
            text: isHtml ? undefined : fullContent,
            html: isHtml ? fullContent : undefined,
            inReplyTo: originalEmail.messageId,
            references: references.length > 0 ? references : originalEmail.messageId,
            attachments: allAttachments.length > 0 ? allAttachments : undefined,
        };
        if (messageId) mailOptions.messageId = messageId;
        return {
            mailOptions,
            sanitizedReplyContent: isHtml ? persistedReplyHtml : content,
            persistedInlineImageRefs,
        };
    }

    async sendReply({ account, originalEmail, content, isHtml = false, attachments = [], bcc = [], subject, messageId, actorUserId = null }) {
        let mailOptions;
        let sanitizedReplyContent;
        let persistedInlineImageRefs = [];
        try {
            const prepared = await this.prepareReplyMessageAsync({
                account,
                originalEmail,
                content,
                isHtml,
                attachments,
                bcc,
                subject,
                messageId,
                actorUserId,
            });
            mailOptions = prepared.mailOptions;
            sanitizedReplyContent = prepared.sanitizedReplyContent;
            persistedInlineImageRefs = prepared.persistedInlineImageRefs || [];

            const sendOutcome = await withOperationalSourceMutation(account.id, async operationalAccount => {
                // Validate SMTP host against SSRF before acquiring transporter
                if (operationalAccount?.smtpHost) {
                    await assertSafeHost(operationalAccount.smtpHost, { allowLoopback: getSafeAllowLoopback() });
                }
                // Get pooled transporter only after the lifecycle lock and fresh account check.
                const transporter = getPooledTransporter(operationalAccount);
                const senderAddress = buildSenderAddress(operationalAccount);
                const senderEmail = senderAddress.address;
                mailOptions.from = senderAddress;
                console.log('[Email Sender] Using pooled SMTP connection');
                console.log('[Email Sender] Sending reply');
                console.log('[Email Sender] Attachments:', mailOptions.attachments?.length || 0);
                const startedAt = Date.now();
                try {
                    const info = await transporter.sendMail(mailOptions);
                    return { info, senderEmail };
                } finally {
                    console.log(`[Email Sender] SMTP reply completed accountId=${operationalAccount.id} durationMs=${Date.now() - startedAt}`);
                }
            });
            const { info, senderEmail } = sendOutcome;

            console.log('[Email Sender] Email sent successfully');

            return {
                success: true,
                messageId: messageId || info.messageId,
                response: info.response,
                persistedContent: sanitizedReplyContent,
                persistedInlineImageRefs,
                senderEmail,
                accepted: info.accepted,
                rejected: info.rejected,
                pending: info.pending,
            };
        } catch (error) {
            logSmtpFailure('reply', account?.id, error);
            if (error instanceof InlineImageOutboundError || error?.outboundOutcome === 'rejected_before_acceptance') {
                throw error;
            }
            if (error instanceof AttachmentValidationError) {
                // prepareReplyMessage runs before the source lock and SMTP call.
                error.smtpOutcome = 'rejected_before_acceptance';
                error.outboundOutcome = 'rejected_before_acceptance';
                throw error;
            }
            if (error instanceof MailAccountLifecycleError) {
                throw error;
            }
            throw createSafeSmtpError(error, 'reply');
        } finally {
            closeTrustedReplyAttachments(mailOptions?.attachments || attachments || []);
        }
    }

    stripInternalScopedTokens(html) {
        return String(html || '')
            .replace(/(?:https?:\/\/[^"'\s<>?#]+)?\/api\/emails\/\d+\/remote-image\?[^"'\s<>]*/gi, (matched) => {
                try {
                    const decoded = matched.replace(/&amp;/gi, '&');
                    const parsed = new URL(decoded, 'http://localhost');
                    const original = parsed.searchParams.get('u');
                    if (original && /^https?:\/\//i.test(original)) {
                        return original.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
                    }
                } catch {
                    // fall through to strip
                }
                return '';
            })
            .replace(/(?:https?:\/\/[^"'\s<>?#]+)?\/(?:api\/)?uploads\/[^"'\s<>?#]+\?[^"'\s<>#]*/gi, (matched) => {
                const isRelative = matched.startsWith('/');
                const decoded = matched.replace(/&amp;/gi, '&');
                try {
                    const parsed = new URL(decoded, 'http://localhost');
                    const hadAccessToken = parsed.searchParams.has('access_token');
                    if (isRelative) {
                        parsed.searchParams.delete('access_token');
                        parsed.searchParams.delete('token');
                        parsed.searchParams.delete('disposition');
                    } else if (hadAccessToken) {
                        parsed.searchParams.delete('access_token');
                        parsed.searchParams.delete('disposition');
                    } else {
                        // Preserve legitimate external URLs that happen to contain `/uploads/`
                        return matched;
                    }
                    const nextQuery = parsed.searchParams.toString();
                    const base = isRelative
                        ? parsed.pathname
                        : `${parsed.origin}${parsed.pathname}`;
                    const rebuilt = nextQuery ? `${base}?${nextQuery}` : base;
                    return matched.includes('&amp;') ? rebuilt.replace(/&/g, '&amp;') : rebuilt;
                } catch {
                    return isRelative ? matched.split('?')[0] : matched;
                }
            });
    }

    prepareComposeMessage({ account, to = [], cc = [], bcc = [], subject, content, isHtml = false, attachments = [], messageId }) {
        let finalHtml = content;
        let inlineAttachments = [];
        if (isHtml) {
            const result = resolveInlineReplyImages(content);
            finalHtml = this.stripInternalScopedTokens(result.html);
            inlineAttachments = result.attachments;
        }
        const mailAttachments = attachments.map(att => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
        }));
        const allAttachments = [...mailAttachments, ...inlineAttachments];
        const mailOptions = {
            from: buildSenderAddress(account),
            to,
            cc: cc.length > 0 ? cc : undefined,
            bcc: bcc.length > 0 ? bcc : undefined,
            subject,
            text: isHtml ? undefined : content,
            html: isHtml ? finalHtml : undefined,
            attachments: allAttachments.length > 0 ? allAttachments : undefined,
        };
        if (messageId) mailOptions.messageId = messageId;
        return {
            mailOptions,
            sanitizedContent: isHtml ? this.stripInternalScopedTokens(content) : content,
        };
    }

    async prepareComposeMessageAsync({
        account,
        to = [],
        cc = [],
        bcc = [],
        subject,
        content,
        isHtml = false,
        attachments = [],
        messageId,
        actorUserId = null,
    }) {
        let finalHtml = content;
        let persistedHtml = content;
        let inlineAttachments = [];
        let persistedInlineImageRefs = [];

        if (isHtml) {
            const stripped = this.stripInternalScopedTokens(content);
            const resolved = await resolveHtmlFragmentForOutbound(stripped, {
                mode: 'user_composed',
                actorUserId,
                originalEmail: null,
                allowSourceMailInlineRefs: false,
            });
            finalHtml = resolved.wireHtml;
            persistedHtml = resolved.persistedHtml;
            inlineAttachments = resolved.wireAttachments;
            persistedInlineImageRefs = resolved.persistedRefs;

            if (isInlineImageWriteEnabled() && persistedHtml) {
                const existingRefsBySha256 = new Map(persistedInlineImageRefs.map((ref) => [ref.sha256, ref]));
                try {
                    const ext = await externalizeInlineImagesInHtml(persistedHtml, { existingRefsBySha256 });
                    if (ext.status === 'rewritten') {
                        persistedHtml = ext.htmlBody;
                        for (const ref of ext.refs) {
                            existingRefsBySha256.set(ref.sha256, ref);
                        }
                        persistedInlineImageRefs = Array.from(existingRefsBySha256.values());
                    }
                } catch (err) {
                    console.warn('[Email Sender] Compose persisted inline externalization failed open:', err.message);
                }
            }
        }

        const mailAttachments = attachments.map(att => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
            sizeBytes: att.size,
        }));
        const allAttachments = [...mailAttachments, ...inlineAttachments];

        enforceOutboundMimeBudgetAndFirewall({
            htmlBody: isHtml ? finalHtml : '',
            textBody: isHtml ? '' : content,
            attachments: allAttachments,
        });

        const mailOptions = {
            from: buildSenderAddress(account),
            to,
            cc: cc.length > 0 ? cc : undefined,
            bcc: bcc.length > 0 ? bcc : undefined,
            subject,
            text: isHtml ? undefined : content,
            html: isHtml ? finalHtml : undefined,
            attachments: allAttachments.length > 0 ? allAttachments : undefined,
        };
        if (messageId) mailOptions.messageId = messageId;
        return {
            mailOptions,
            sanitizedContent: isHtml ? persistedHtml : content,
            persistedInlineImageRefs,
        };
    }

    async sendCompose({ account, to = [], cc = [], bcc = [], subject, content, isHtml = false, attachments = [], messageId, actorUserId = null }) {
        let mailOptions;
        let sanitizedContent;
        let persistedInlineImageRefs = [];
        try {
            const prepared = await this.prepareComposeMessageAsync({
                account,
                to,
                cc,
                bcc,
                subject,
                content,
                isHtml,
                attachments,
                messageId,
                actorUserId,
            });
            mailOptions = prepared.mailOptions;
            sanitizedContent = prepared.sanitizedContent;
            persistedInlineImageRefs = prepared.persistedInlineImageRefs || [];

            const sendOutcome = await withOperationalSourceMutation(account.id, async operationalAccount => {
                if (operationalAccount?.isActive === false) {
                    const inactiveError = new Error('该发件邮箱已停用，无法发送邮件');
                    inactiveError.status = 400;
                    inactiveError.code = 'MAIL_ACCOUNT_INACTIVE';
                    inactiveError.smtpOutcome = 'rejected_before_acceptance';
                    inactiveError.outboundOutcome = 'rejected_before_acceptance';
                    throw inactiveError;
                }
                if (!operationalAccount?.smtpHost) {
                    const missingSmtpError = new Error('该发件邮箱未配置发信服务器（SMTP）');
                    missingSmtpError.status = 400;
                    missingSmtpError.code = 'SMTP_NOT_CONFIGURED';
                    missingSmtpError.smtpOutcome = 'rejected_before_acceptance';
                    missingSmtpError.outboundOutcome = 'rejected_before_acceptance';
                    throw missingSmtpError;
                }
                await assertSafeHost(operationalAccount.smtpHost, { allowLoopback: getSafeAllowLoopback() });
                const transporter = getPooledTransporter(operationalAccount);
                const senderAddress = buildSenderAddress(operationalAccount);
                const senderEmail = senderAddress.address;
                mailOptions.from = senderAddress;
                console.log('[Email Sender] Sending composed email', {
                    accountId: operationalAccount.id,
                    attachments: mailOptions.attachments?.length || 0,
                });
                const startedAt = Date.now();
                try {
                    const info = await transporter.sendMail(mailOptions);
                    return { info, senderEmail };
                } finally {
                    console.log(`[Email Sender] SMTP compose completed accountId=${operationalAccount.id} durationMs=${Date.now() - startedAt}`);
                }
            });
            const { info, senderEmail } = sendOutcome;

            return {
                success: true,
                messageId: messageId || info.messageId,
                response: info.response,
                persistedContent: sanitizedContent,
                persistedInlineImageRefs,
                senderEmail,
                accepted: info.accepted,
                rejected: info.rejected,
                pending: info.pending,
            };
        } catch (error) {
            logSmtpFailure('compose', account?.id, error);
            if (error instanceof InlineImageOutboundError || error?.outboundOutcome === 'rejected_before_acceptance') {
                throw error;
            }
            if (error instanceof AttachmentValidationError) {
                error.smtpOutcome = 'rejected_before_acceptance';
                error.outboundOutcome = 'rejected_before_acceptance';
                throw error;
            }
            if (error instanceof MailAccountLifecycleError) {
                throw error;
            }
            throw createSafeSmtpError(error, 'compose');
        } finally {
            closeTrustedReplyAttachments(mailOptions?.attachments || attachments || []);
        }
    }

    async prepareForwardMessageAsync({
        account,
        originalEmail,
        to,
        message = '',
        messageId,
        actorUserId = null,
        forwardVersion = 1,
    }) {
        const subject = String(originalEmail.subject || '').startsWith('Fwd:')
            ? originalEmail.subject
            : `Fwd: ${originalEmail.subject}`;

        const sharedState = {
            cidBySha: new Map(),
            persistedRefBySha: new Map(),
            wireAttachments: [],
        };

        const strippedMessage = this.stripInternalScopedTokens(message);
        const resolvedUserMessage = await resolveHtmlFragmentForOutbound(strippedMessage, {
            mode: 'user_composed',
            actorUserId,
            originalEmail,
            allowSourceMailInlineRefs: Number(forwardVersion) !== 2,
            sharedState,
        });

        let resolvedOriginalWireHtml = null;
        let resolvedOriginalPersistedHtml = null;
        if (originalEmail?.htmlBody) {
            const strippedOriginal = this.stripInternalScopedTokens(originalEmail.htmlBody);
            const resolvedOriginal = await resolveHtmlFragmentForOutbound(strippedOriginal, {
                mode: 'quoted_original',
                actorUserId,
                originalEmail,
                sharedState,
            });
            resolvedOriginalWireHtml = resolvedOriginal.wireHtml;
            resolvedOriginalPersistedHtml = resolvedOriginal.persistedHtml;
        }

        const wireForwardedHtml = this.formatForwardedEmail(
            originalEmail,
            resolvedUserMessage.wireHtml,
            { htmlBodyOverride: resolvedOriginalWireHtml }
        );

        let persistedContent;
        if (Number(forwardVersion) === 2) {
            persistedContent = this.formatForwardedEmail(
                originalEmail,
                resolvedUserMessage.persistedHtml,
                { htmlBodyOverride: resolvedOriginalPersistedHtml }
            );
        } else {
            persistedContent = resolvedUserMessage.persistedHtml;
        }

        let persistedInlineImageRefs = Array.from(sharedState.persistedRefBySha.values());
        if (isInlineImageWriteEnabled() && persistedContent) {
            const existingRefsBySha256 = new Map(persistedInlineImageRefs.map((ref) => [ref.sha256, ref]));
            try {
                const ext = await externalizeInlineImagesInHtml(persistedContent, { existingRefsBySha256 });
                if (ext.status === 'rewritten') {
                    persistedContent = ext.htmlBody;
                    for (const ref of ext.refs) {
                        existingRefsBySha256.set(ref.sha256, ref);
                    }
                    persistedInlineImageRefs = Array.from(existingRefsBySha256.values());
                }
            } catch (err) {
                console.warn('[Email Sender] Forward persisted inline externalization failed open:', err.message);
            }
        }

        // Only keep persistedInlineImageRefs that are actually referenced in persistedContent
        const { extractReferencedMailInlineRefIds } = require('./mailInlineImageHtml');
        const usedPersistedRefIds = extractReferencedMailInlineRefIds(persistedContent);
        persistedInlineImageRefs = persistedInlineImageRefs.filter((ref) => usedPersistedRefIds.has(ref.refId));

        enforceOutboundMimeBudgetAndFirewall({
            htmlBody: wireForwardedHtml,
            textBody: '',
            attachments: sharedState.wireAttachments,
        });

        const mailOptions = {
            from: buildSenderAddress(account),
            to,
            subject,
            html: wireForwardedHtml,
            attachments: sharedState.wireAttachments.length > 0 ? sharedState.wireAttachments : undefined,
        };
        if (messageId) mailOptions.messageId = messageId;

        return {
            mailOptions,
            subject,
            persistedContent,
            persistedInlineImageRefs,
        };
    }

    async validateOutboundPayload({
        operationType,
        account = { email: 'noreply@mailflow.local' },
        originalEmail = null,
        to = '',
        content = '',
        isHtml = false,
        attachments = [],
        actorUserId = null,
        forwardVersion = 1,
    } = {}) {
        if (operationType === 'forward') {
            await this.prepareForwardMessageAsync({
                account,
                originalEmail,
                to,
                message: content,
                actorUserId,
                forwardVersion,
            });
            return;
        }
        if (operationType === 'compose') {
            await this.prepareComposeMessageAsync({
                account,
                to: Array.isArray(to) ? to : [to],
                subject: 'validation',
                content,
                isHtml,
                attachments,
                actorUserId,
            });
            return;
        }
        await this.prepareReplyMessageAsync({
            account,
            originalEmail,
            content,
            isHtml,
            attachments,
            actorUserId,
        });
    }

    /**
     * Send a forward email
     * @param {Object} options - Email options
     * @param {Object} options.account - Mail account with SMTP settings
     * @param {Object} options.originalEmail - Original email being forwarded
     * @param {string} options.to - Recipient email address
     * @param {string} options.message - Forward message (optional)
     * @returns {Promise<Object>} Send result
     */
    async sendForward({ account, originalEmail, to, message = '', messageId, actorUserId = null, forwardVersion = 1 }) {
        try {
            const prepared = await this.prepareForwardMessageAsync({
                account,
                originalEmail,
                to,
                message,
                messageId,
                actorUserId,
                forwardVersion,
            });
            const { mailOptions, subject, persistedContent, persistedInlineImageRefs } = prepared;

            const sendOutcome = await withOperationalSourceMutation(account.id, async operationalAccount => {
                if (operationalAccount?.smtpHost) {
                    await assertSafeHost(operationalAccount.smtpHost, { allowLoopback: getSafeAllowLoopback() });
                }
                const transporter = getPooledTransporter(operationalAccount);
                const senderAddress = buildSenderAddress(operationalAccount);
                const senderEmail = senderAddress.address;
                mailOptions.from = senderAddress;
                console.log('[Email Sender] Using pooled SMTP connection for forward');
                console.log('[Email Sender] Forwarding email');
                const startedAt = Date.now();
                try {
                    const info = await transporter.sendMail(mailOptions);
                    return { info, senderEmail };
                } finally {
                    console.log(`[Email Sender] SMTP forward completed accountId=${operationalAccount.id} durationMs=${Date.now() - startedAt}`);
                }
            });
            const { info, senderEmail } = sendOutcome;

            console.log('[Email Sender] Email forwarded successfully');

            return {
                success: true,
                messageId: messageId || info.messageId,
                response: info.response,
                senderEmail,
                persistedContent,
                persistedInlineImageRefs,
                subject,
                accepted: info.accepted,
                rejected: info.rejected,
                pending: info.pending,
            };
        } catch (error) {
            logSmtpFailure('forward', account?.id, error);
            if (error instanceof InlineImageOutboundError || error?.outboundOutcome === 'rejected_before_acceptance') {
                throw error;
            }
            if (error instanceof AttachmentValidationError) {
                error.smtpOutcome = 'rejected_before_acceptance';
                error.outboundOutcome = 'rejected_before_acceptance';
                throw error;
            }
            if (error instanceof MailAccountLifecycleError) throw error;
            throw createSafeSmtpError(error, 'forward');
        }
    }

    /**
     * Format forwarded email with message and original content
     * @param {Object} email - Original email
     * @param {string} message - Forward message
     * @returns {string} Formatted forwarded email
     */
    formatForwardedEmail(email, message, options = {}) {
        const date = new Date(email.receivedAt).toLocaleString('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });

        // Forward header
        let content = '';

        // Add user's message if provided
        if (message && message.trim()) {
            content += this.stripInternalScopedTokens(message);
            content += '<br><br>';
        }

        const safeFromDisplay = escapeHtml(email.fromName || email.from || '');
        const safeFrom = escapeHtml(email.from || '');
        const safeDate = escapeHtml(date);
        const safeSubject = escapeHtml(email.subject || '');

        // Add forward header (strictly HTML-escaped)
        content += '<p>---------- 转发邮件 ----------</p>';
        content += `<p><strong>发件人:</strong> ${safeFromDisplay} &lt;${safeFrom}&gt;</p>`;
        content += `<p><strong>时间:</strong> ${safeDate}</p>`;
        content += `<p><strong>主题:</strong> ${safeSubject}</p>`;
        if (email.to) {
            content += `<p><strong>收件人:</strong> ${escapeHtml(email.to)}</p>`;
        }
        content += '<br>';

        const effectiveHtmlBody = options.htmlBodyOverride !== undefined && options.htmlBodyOverride !== null
            ? options.htmlBodyOverride
            : email.htmlBody;

        // Add original email body
        if (effectiveHtmlBody) {
            content += effectiveHtmlBody;
        } else if (email.body) {
            content += `<pre style="white-space: pre-wrap; font-family: inherit;">${escapeHtml(email.body)}</pre>`;
        } else {
            content += '<p>无内容</p>';
        }

        // Strip any internal upload or remote-image scoped tokens from the final assembled HTML
        return this.stripInternalScopedTokens(content);
    }

    /**
     * Format quoted email for replies
     * @param {Object} email - Original email being replied to
     * @param {boolean} asHtml - Whether to return HTML format (default: false for plain text)
     * @returns {string} Formatted quoted email
     */
    formatQuotedEmail(email, asHtml = false, options = {}) {
        const date = new Date(email.receivedAt).toLocaleString('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });

        const senderName = email.fromName || email.from;

        if (asHtml) {
            // HTML format with proper styling for email clients (strictly HTML-escaped header)
            const header = `<div style="border-left: 2px solid #ccc; padding-left: 12px; margin-left: 0; color: #666;">
                <p style="margin: 0 0 10px 0; font-size: 12px; color: #888;">--- On ${escapeHtml(date)}, ${escapeHtml(senderName)} wrote: ---</p>`;

            const effectiveHtmlBody = options.htmlBodyOverride !== undefined && options.htmlBodyOverride !== null
                ? options.htmlBodyOverride
                : email.htmlBody;

            // Use original HTML body if available, otherwise convert plain text to HTML
            let quotedContent = '';
            if (effectiveHtmlBody) {
                // Wrap existing HTML to apply quote styling
                quotedContent = `<div style="color: #555;">${effectiveHtmlBody}</div>`;
            } else if (email.body) {
                // Convert plain text to HTML, preserving line breaks
                const escapedBody = escapeHtml(email.body).replace(/\n/g, '<br>');
                quotedContent = `<div style="font-family: inherit; white-space: pre-wrap; color: #555;">${escapedBody}</div>`;
            }

            return `${header}${quotedContent}</div>`;
        } else {
            // Plain text format with > prefix
            const header = `\n---\nOn ${date}, ${senderName} wrote:\n`;
            const quotedBody = (email.body || '')
                .split('\n')
                .map(line => `> ${line}`)
                .join('\n');

            return `${header}${quotedBody}`;
        }
    }

}

const emailSenderService = new EmailSenderService();

emailSenderService.evictPooledTransporter = evictPooledTransporter;
emailSenderService._internal = {
    evictPooledTransporter,
    getPooledTransporter,
    getTransporterFingerprint,
    inferSmtpOutcome,
    createSafeSmtpError,
    transporterPool,
};

module.exports = emailSenderService;
