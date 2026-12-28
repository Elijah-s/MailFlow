'use strict';

const { failure } = require('./errors');
const { compressImages } = require('./images');

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const DATA_URI = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i;
const token = n => `⟦NEW ${n}⟧`;

// Pasted screenshots: validated, compressed, and represented to the AI only by placeholder tokens.
async function prepareAttachments(images, compress = compressImages) {
    if (images === undefined || images === null) return [];
    if (!Array.isArray(images) || images.length > MAX_IMAGES) throw failure(`每次最多附带 ${MAX_IMAGES} 张截图`, 400);
    const prepared = [];
    for (const [index, uri] of images.entries()) {
        const match = typeof uri === 'string' ? uri.match(DATA_URI) : null;
        if (!match) throw failure('截图格式不支持，请使用 PNG、JPEG、WebP 或 GIF', 400);
        if (Buffer.from(match[2], 'base64').length > MAX_IMAGE_BYTES) throw failure('单张截图不能超过 5 MB', 413);
        const markdown = await compress(`![截图 ${index + 1}](${uri})`);
        prepared.push({ token: token(index + 1), markdown, uri: markdown.slice(markdown.indexOf('(') + 1, -1) });
    }
    return prepared;
}

function attachmentPrompt(attachments) {
    if (!attachments.length) return '';
    return `\n\n管理员附带了 ${attachments.length} 张新截图，按顺序附在本消息中，分别用 ${attachments.map(item => item.token).join('、')} 表示。`
        + '请结合管理员要求和截图内容，把每个标记单独放在一行、放到文档中最相关的位置，每个标记只出现一次，不要改写标记。'
        + '可以在标记的上一行用一句话说明截图展示的内容（只写截图里能看到的信息，不推测政策）。';
}

// Replace placeholder tokens with the compressed images; a token the AI dropped is appended with a warning.
function placeAttachments(markdown, attachments) {
    const warnings = [];
    let text = markdown;
    for (const item of attachments) {
        const parts = text.split(item.token);
        if (parts.length === 1) {
            text = `${text.trimEnd()}\n\n${item.token}\n`;
            warnings.push({ code: 'NEW_IMAGE_APPENDED', message: '有截图没有找到合适位置，已放在文档末尾，请确认位置' });
        } else if (parts.length > 2) {
            text = parts[0] + item.token + parts.slice(1).join('');
        }
        text = text.replace(item.token, item.markdown);
    }
    return { markdown: text, warnings: warnings.slice(0, 1) };
}

module.exports = { prepareAttachments, attachmentPrompt, placeAttachments,  };
