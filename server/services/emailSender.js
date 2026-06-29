const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// TLS Configuration: Set to 'false' in production for strict certificate validation
// Default: true (allow self-signed) for backwards compatibility
const ALLOW_SELF_SIGNED_CERTS = process.env.ALLOW_SELF_SIGNED_CERTS !== 'false';

// SMTP Connection Pool - Supports concurrent agents using same email account
// Keyed by "host:username" to share connections per account
const transporterPool = new Map();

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

/**
 * Get or create a pooled SMTP transporter for an account
 * @param {Object} account - Mail account with SMTP settings
 * @returns {Object} Nodemailer transporter with connection pooling
 */
function getPooledTransporter(account) {
    const poolKey = `${account.smtpHost}:${account.username}`;

    if (transporterPool.has(poolKey)) {
        return transporterPool.get(poolKey);
    }

    console.log(`[Email Sender] Creating SMTP pool for ${account.email}`);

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
        console.log(`[Email Sender] Pool idle for ${account.email}`);
    });

    transporterPool.set(poolKey, transporter);
    return transporter;
}

class EmailSenderService {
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
    async sendReply({ account, originalEmail, content, isHtml = false, attachments = [], bcc = [], subject }) {
        try {
            // Get pooled transporter (reuses connections for same account)
            const transporter = getPooledTransporter(account);

            // Note: With pooling, we don't call verify() on each send - pool manages connections
            console.log('[Email Sender] Using pooled SMTP connection');


            // Prepare email subject - use custom subject if provided
            const emailSubject = subject || (originalEmail.subject.startsWith('Re:')
                ? originalEmail.subject
                : `Re: ${originalEmail.subject}`);

            // Prepare quoted original email (HTML format for HTML replies, plain text otherwise)
            const quotedOriginal = this.formatQuotedEmail(originalEmail, isHtml);

            // Process inline images for HTML content
            let finalHtml = content;
            let inlineAttachments = [];

            if (isHtml) {
                const result = this.processInlineImages(content);
                finalHtml = result.html;
                inlineAttachments = result.attachments;
            }

            // Combine reply content with quoted original
            const fullContent = isHtml
                ? `${finalHtml}<br><br>${quotedOriginal}`
                : `${content}\n\n${quotedOriginal}`;
            const references = buildReplyReferences(originalEmail);

            // Prepare regular attachments for nodemailer
            const mailAttachments = attachments.map(att => ({
                filename: att.filename,
                path: path.join(__dirname, '..', att.path), // Convert relative path to absolute
            }));

            // Combine regular attachments and inline attachments
            const allAttachments = [...mailAttachments, ...inlineAttachments];

            // Email options
            const mailOptions = {
                from: {
                    name: account.email.split('@')[0],
                    address: account.email,
                },
                to: originalEmail.from,
                bcc: bcc.length > 0 ? bcc : undefined,
                subject: emailSubject,
                text: isHtml ? undefined : fullContent,
                html: isHtml ? fullContent : undefined,
                inReplyTo: originalEmail.messageId,
                references: references.length > 0 ? references : originalEmail.messageId,
                attachments: allAttachments.length > 0 ? allAttachments : undefined,
            };

            // Send email
            console.log('[Email Sender] Sending reply to:', originalEmail.from);
            console.log('[Email Sender] Attachments:', allAttachments.length);
            const info = await transporter.sendMail(mailOptions);

            console.log('[Email Sender] ✅ Email sent successfully:', info.messageId);

            return {
                success: true,
                messageId: info.messageId,
                response: info.response,
            };
        } catch (error) {
            console.error('[Email Sender] ❌ Send error:', error);
            throw new Error(`Failed to send email: ${error.message}`);
        }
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
    async sendForward({ account, originalEmail, to, message = '' }) {
        try {
            // Get pooled transporter (reuses connections for same account)
            const transporter = getPooledTransporter(account);
            console.log('[Email Sender] Using pooled SMTP connection for forward');


            // Prepare email subject
            const subject = originalEmail.subject.startsWith('Fwd:')
                ? originalEmail.subject
                : `Fwd: ${originalEmail.subject}`;

            // Format forwarded email content
            const forwardedContent = this.formatForwardedEmail(originalEmail, message);

            // Email options
            const mailOptions = {
                from: {
                    name: account.email.split('@')[0],
                    address: account.email,
                },
                to: to,
                subject: subject,
                html: forwardedContent,
            };

            // Send email
            console.log('[Email Sender] Forwarding email to:', to);
            const info = await transporter.sendMail(mailOptions);

            console.log('[Email Sender] ✅ Email forwarded successfully:', info.messageId);

            return {
                success: true,
                messageId: info.messageId,
                response: info.response,
            };
        } catch (error) {
            console.error('[Email Sender] ❌ Forward error:', error);
            throw new Error(`Failed to forward email: ${error.message}`);
        }
    }

    /**
     * Format forwarded email with message and original content
     * @param {Object} email - Original email
     * @param {string} message - Forward message
     * @returns {string} Formatted forwarded email
     */
    formatForwardedEmail(email, message) {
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
            content += message;
            content += '<br><br>';
        }

        // Add forward header
        content += '<p>---------- 转发邮件 ----------</p>';
        content += `<p><strong>发件人:</strong> ${email.fromName || email.from} &lt;${email.from}&gt;</p>`;
        content += `<p><strong>时间:</strong> ${date}</p>`;
        content += `<p><strong>主题:</strong> ${email.subject}</p>`;
        if (email.to) {
            content += `<p><strong>收件人:</strong> ${email.to}</p>`;
        }
        content += '<br>';

        // Add original email body
        if (email.htmlBody) {
            content += email.htmlBody;
        } else if (email.body) {
            content += `<pre style="white-space: pre-wrap; font-family: inherit;">${email.body}</pre>`;
        } else {
            content += '<p>无内容</p>';
        }

        return content;
    }

    /**
     * Format quoted email for replies
     * @param {Object} email - Original email being replied to
     * @param {boolean} asHtml - Whether to return HTML format (default: false for plain text)
     * @returns {string} Formatted quoted email
     */
    formatQuotedEmail(email, asHtml = false) {
        const date = new Date(email.receivedAt).toLocaleString('zh-CN', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });

        const senderName = email.fromName || email.from;

        if (asHtml) {
            // HTML format with proper styling for email clients
            const header = `<div style="border-left: 2px solid #ccc; padding-left: 12px; margin-left: 0; color: #666;">
                <p style="margin: 0 0 10px 0; font-size: 12px; color: #888;">--- On ${date}, ${senderName} wrote: ---</p>`;

            // Use original HTML body if available, otherwise convert plain text to HTML
            let quotedContent = '';
            if (email.htmlBody) {
                // Wrap existing HTML to apply quote styling
                quotedContent = `<div style="color: #555;">${email.htmlBody}</div>`;
            } else if (email.body) {
                // Convert plain text to HTML, preserving line breaks
                const escapedBody = email.body
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;')
                    .replace(/\n/g, '<br>');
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

    /**
     * Process inline images in HTML content
     * Converts local image URLs to CID attachments
     * @param {string} htmlContent - Original HTML content
     * @returns {Object} { html: processedHtml, attachments: inlineAttachments }
     */
    processInlineImages(htmlContent) {
        if (!htmlContent) return { html: htmlContent, attachments: [] };

        const attachments = [];
        // Regex to match img src, handling both absolute URLs and relative /uploads or /api/uploads paths.
        const processedHtml = htmlContent.replace(/<img[^>]+src="([^">]+)"[^>]*>/g, (match, src) => {
            try {
                // Check if the URL points to our uploads directory
                // It might look like:
                // http://localhost:3001/uploads/image-123.png
                // /uploads/image-123.png
                // /api/uploads/image-123.png

                let filename = null;
                const uploadMatch = String(src).match(/\/(?:api\/)?uploads\/([^?#]+)/);
                if (uploadMatch?.[1]) {
                    filename = decodeURIComponent(uploadMatch[1]);
                }

                if (filename) {
                    const filepath = path.join(__dirname, '../uploads', path.basename(filename));

                    // Verify file exists
                    if (fs.existsSync(filepath)) {
                        const cid = crypto.randomBytes(8).toString('hex');

                        attachments.push({
                            filename: filename,
                            path: filepath,
                            cid: cid
                        });

                        // Replace src with cid
                        return match.replace(src, `cid:${cid}`);
                    }
                }
            } catch (err) {
                console.error('[Email Sender] Error processing inline image:', err);
            }

            return match;
        });

        return { html: processedHtml, attachments };
    }
}

module.exports = new EmailSenderService();
