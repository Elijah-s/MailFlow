'use strict';

const sharp = require('sharp');
const { maskImages, restoreImages } = require('./markdownImages');
const { failure } = require('./errors');

async function compressImages(markdown, { knowledgeBaseId, fetchImage, signal } = {}) {
    const masked = maskImages(markdown);
    const images = [];
    for (const image of masked.images) {
        let uri = image.uri;
        if (uri.startsWith('resource://')) {
            if (!fetchImage) throw failure('无法读取文档图片，请检查知识库图片权限');
            const fetched = await fetchImage({ knowledgeBaseId, ref: uri, signal });
            uri = `data:${fetched.contentType};base64,${fetched.body.toString('base64')}`;
        }
        const match = uri.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([\s\S]+)$/i);
        if (!match) throw failure('文档图片格式不支持，请使用 PNG、JPEG、WebP 或 GIF');
        const original = Buffer.from(match[2], 'base64');
        let compressed;
        try {
            // Already-compressed images are kept as is; re-encoding WebP on every publish would degrade them each time.
            const meta = await sharp(original).metadata();
            if (meta.format === 'webp' && (meta.width || 0) <= 1600) { images.push({ markdown: image.markdown.replace(image.uri, uri) }); continue; }
            compressed = await sharp(original, { animated: true }).resize({ width: 1600, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
        } catch { throw failure('图片读取或压缩失败，请检查上传文件'); }
        const nextUri = compressed.length < original.length ? `data:image/webp;base64,${compressed.toString('base64')}` : uri;
        images.push({ markdown: image.markdown.replace(image.uri, nextUri) });
    }
    return restoreImages(masked.text, images);
}

module.exports = { compressImages };
