'use strict';

const { failure } = require('./errors');
const IMAGE_PATTERN = /!\[(?:\\.|[^\]\\])*\]\((data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+|resource:\/\/[0-9A-Za-z_-]{22})\)/g;
const TERMINAL_MARKER = /\n?<!-- mail-knowledge-revision:[0-9]+ -->\s*$/;

function stripMarker(markdown) { return markdown.replace(TERMINAL_MARKER, ''); }
function withMarker(markdown, revisionId) { return `${stripMarker(markdown).trimEnd()}\n\n<!-- mail-knowledge-revision:${revisionId} -->\n`; }

function maskImages(markdown) {
    const images = [];
    const text = markdown.replace(IMAGE_PATTERN, (image, uri) => {
        images.push({ markdown: image, uri });
        return `⟦IMG ${images.length}⟧`;
    });
    return { text, images };
}

function restoreImages(text, images) {
    for (let i = 0; i < images.length; i += 1) {
        const token = `⟦IMG ${i + 1}⟧`;
        const count = text.split(token).length - 1;
        if (!count) throw failure('生成内容遗漏了图片，请重新生成', 422, 'IMAGE_TOKEN_MISSING');
        if (count > 1) throw failure('生成内容重复了图片，请重新生成', 422, 'IMAGE_TOKEN_DUPLICATED');
    }
    return text.replace(/⟦IMG (\d+)⟧/g, (token, n) => {
        if (!images[Number(n) - 1]) throw failure('生成内容包含未知图片，请重新生成', 422, 'IMAGE_TOKEN_MISSING');
        return images[Number(n) - 1].markdown;
    });
}

function displayMarkdown(markdown) {
    return maskImages(stripMarker(markdown)).text.replace(/⟦IMG (\d+)⟧/g, '[图片 $1]');
}

module.exports = { maskImages, restoreImages, displayMarkdown, stripMarker, withMarker };
