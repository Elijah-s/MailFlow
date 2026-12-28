const MAX_STRING_LENGTH = 4000;

const QUOTED_EMAIL_PATTERN = /"[^"\r\n]{1,64}"@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const ENCODED_EMAIL_PATTERN = /(?:[A-Z0-9._+-]|%[0-9A-F]{2})+%40(?:[A-Z0-9.-]|%[0-9A-F]{2})+/gi;
const DISPLAY_EMAIL_PATTERN = /[^<>,\n]{0,80}<\s*(?:"[^"\r\n]{1,64}"|[A-Z0-9._%+-]+)@[A-Z0-9.-]+\.[A-Z]{2,}\s*>/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const URL_QUERY_PATTERN = /((?:https?:\/\/|\/)[^\s?#"'<>]+)\?[^\s"'<>]*/gi;
const QUERY_FRAGMENT_PATTERN = /\?(?=[A-Z0-9_%.-]+(?:=|%3D))[^\s"'<>)]*/gi;
const COOKIE_PATTERN = /((?:set-cookie|cookie)\s*[:=]\s*)[^\n]+/gi;
const AUTHORIZATION_PATTERN = /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,}\]]+/gi;
const LABELED_SECRET_PATTERN = /((?:x-api-key|api[_-]?key|password|secret|token|access[_-]?token|refresh[_-]?token|sso[_-]?code|sign)\s*[:=]\s*)[^&\s,}\]]+/gi;
const API_KEY_ERROR_PATTERN = /(api[_ -]?key(?:\s+(?:provided|is|was|value))?\s*[:=]\s*)[^\s,}\]]+/gi;
const PROVIDER_KEY_PATTERN = /\b(?:sk|key)-[A-Z0-9_-]{6,}\b/gi;
const LABELED_PRINCIPAL_PATTERN = /((?:username|user|displayName|login(?:name)?|principal)\s*[:=]\s*)[^,}\]\n]+/gi;
const LABELED_TEXT_PATTERN = /((?:subject|主题|accountEmail|originalEmail)\s*[:=]\s*)[^,}\]\n]+/gi;
const JSON_SENSITIVE_FIELD_PATTERN = /(["'](?:email|accountEmail|senderEmail|fromEmail|from|to|cc|bcc|address|subject|username|displayName|password|secret|sign|token|accessToken|refreshToken|ssoCode|cookie|set-cookie|authorization|apiKey|x-api-key)["']\s*:\s*["'])[^"'\n]*(["'])/gi;
const SQL_SENSITIVE_FIELD_PATTERN = /((["']?)(?:subject|displayName|email|username)\2\s*=\s*)(?:"[^"]*"|'[^']*'|[^,;\n]+)/gi;
const SUBJECT_LOG_PATTERN = /(\[(?:Spam Filter|TranslationPreloader|IMAP Sync|IMAP)\][^\n]*?(?:Analyzing|Skipping duplicate|Marking as inbox|Auto-closing spam|Auto-correcting unsubscribe email|Closed|Preserved AI inbox move for|Marked as (?:read|unread) on server|Moved email[^:]*):\s*).+$/gi;
const TRANSLATION_SUBJECT_PATTERN = /(\[TranslationPreloader\][^\n]*job#[^:\n]+:\s*).+$/gi;
const IMAP_NEW_MAIL_PATTERN = /(\[IMAP Sync\]\s*[^\n]*\[[^\]]+\]\s*).+$/gi;
const MESSAGE_ID_LOG_PATTERN = /(\[(?:API|Email Sender)\][^\n]*(?:sent successfully|forwarded successfully)\s*:\s*).+$/gi;
const ERROR_DETAIL_PATTERN = /((?:(?:error|failed|failure|exception)|(?:错误|失败|异常))[^:\n：]{0,80}[:：]\s*)[\s\S]+$/gi;

const CONSOLE_METHODS = [
    'log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table', 'assert',
    'group', 'groupCollapsed', 'groupEnd', 'count', 'countReset', 'time', 'timeLog', 'timeEnd',
    'profile', 'profileEnd', 'dirxml',
];
const installedTargets = new WeakSet();

function sanitizeString(value) {
    if (value.length > MAX_STRING_LENGTH) {
        return `[string omitted length=${value.length}]`;
    }
    return value
        .replace(DISPLAY_EMAIL_PATTERN, '[redacted-email-identity]')
        .replace(QUOTED_EMAIL_PATTERN, '[redacted-email]')
        .replace(EMAIL_PATTERN, '[redacted-email]')
        .replace(ENCODED_EMAIL_PATTERN, '[redacted-encoded-email]')
        .replace(URL_QUERY_PATTERN, '$1?[redacted-query]')
        .replace(QUERY_FRAGMENT_PATTERN, '?[redacted-query]')
        .replace(JWT_PATTERN, '[redacted-token]')
        .replace(COOKIE_PATTERN, '$1[redacted]')
        .replace(AUTHORIZATION_PATTERN, '$1[redacted]')
        .replace(LABELED_SECRET_PATTERN, '$1[redacted]')
        .replace(API_KEY_ERROR_PATTERN, '$1[redacted]')
        .replace(PROVIDER_KEY_PATTERN, '[redacted-api-key]')
        .replace(LABELED_PRINCIPAL_PATTERN, '$1[redacted]')
        .replace(LABELED_TEXT_PATTERN, '$1[redacted]')
        .replace(JSON_SENSITIVE_FIELD_PATTERN, '$1[redacted]$2')
        .replace(SQL_SENSITIVE_FIELD_PATTERN, '$1[redacted]')
        .replace(SUBJECT_LOG_PATTERN, '$1[redacted]')
        .replace(TRANSLATION_SUBJECT_PATTERN, '$1[redacted]')
        .replace(IMAP_NEW_MAIL_PATTERN, '$1[redacted]')
        .replace(MESSAGE_ID_LOG_PATTERN, '$1[redacted]')
        .replace(ERROR_DETAIL_PATTERN, '$1[redacted]');
}

function sanitizeLogValue(value) {
    try {
        if (typeof value === 'string') return sanitizeString(value);
        if (value === null || value === undefined) return value;
        if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
        if (typeof value === 'symbol') return sanitizeString(String(value));
        if (typeof value === 'function') return '[function omitted]';
        return '[object omitted]';
    } catch {
        return '[sanitization failed]';
    }
}

function callWithoutThrow(original, args) {
    try {
        original(...args);
    } catch {
        // Logging must never become an application failure path.
    }
}

function sanitizeConsoleArgs(args) {
    return args.map((arg, index) => {
        if (index > 0 && typeof arg === 'string') return '[string detail omitted]';
        return sanitizeLogValue(arg);
    });
}

function installSafeConsole({ force = false, target = console } = {}) {
    if (!force && process.env.NODE_ENV !== 'production') return false;
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return false;
    if (installedTargets.has(target)) return false;

    for (const method of CONSOLE_METHODS) {
        let candidate;
        try {
            candidate = target[method];
        } catch {
            continue;
        }
        if (typeof candidate !== 'function') continue;
        const original = candidate.bind(target);
        try {
            target[method] = (...args) => {
                const sanitizedArgs = sanitizeConsoleArgs(args);
                callWithoutThrow(original, sanitizedArgs);
            };
        } catch {
            // A non-writable optional method does not block wrapping the rest.
        }
    }
    installedTargets.add(target);
    return true;
}

module.exports = {
    MAX_STRING_LENGTH,
    installSafeConsole,
    sanitizeLogValue,
    sanitizeString,
};
