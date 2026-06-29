const DEFAULT_OPTIONS = {
    maxImages: 5,
    minImageSize: 50 * 1024,      // 50KB
    maxImageSize: 5 * 1024 * 1024, // 5MB
    maxAudios: 2,
    maxAudioSize: 10 * 1024 * 1024, // 10MB
    allowedAudioFormats: ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg', 'audio/x-m4a'],
};

function extractFromEmail(email, options = {}) {
    const opts = { ...DEFAULT_OPTIONS, ...options };
    const images = [];
    const audios = [];

    const attachments = email.attachments || [];
    const parsed = Array.isArray(attachments) ? attachments : safeParse(attachments);

    for (const att of parsed) {
        const size = att.size || (att.content ? Buffer.byteLength(att.content) : 0);
        const mime = (att.contentType || att.mimeType || '').toLowerCase();

        if (mime.startsWith('image/')) {
            if (images.length >= opts.maxImages) continue;
            if (size < opts.minImageSize || size > opts.maxImageSize) continue;
            if (att.cid || att.contentId) continue; // 跳过内联图片

            images.push({
                mime,
                base64: ensureBase64(att),
                size,
                filename: att.filename || att.name,
            });
        } else if (mime.startsWith('audio/') || opts.allowedAudioFormats.includes(mime)) {
            if (audios.length >= opts.maxAudios) continue;
            if (size > opts.maxAudioSize) continue;

            audios.push({
                mime,
                base64: ensureBase64(att),
                size,
                filename: att.filename || att.name,
            });
        }
    }

    return { images, audios };
}

function ensureBase64(att) {
    if (att.content) {
        if (typeof att.content === 'string') {
            return Buffer.isEncoding(att.content) ? att.content : Buffer.from(att.content).toString('base64');
        }
        if (Buffer.isBuffer(att.content)) {
            return att.content.toString('base64');
        }
    }
    if (att.base64) return att.base64;
    return '';
}

function safeParse(data) {
    if (typeof data === 'string') {
        try { return JSON.parse(data); } catch { return []; }
    }
    return [];
}

module.exports = { extractFromEmail, DEFAULT_OPTIONS };
