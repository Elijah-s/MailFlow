'use strict';

const mammoth = require('mammoth');
const { failure } = require('./errors');

async function convertDocx(buffer) {
    try {
        const result = await mammoth.convertToMarkdown({ buffer }, {
            convertImage: mammoth.images.imgElement(async image => ({ src: `data:${image.contentType};base64,${await image.read('base64')}` })),
        });
        return { markdown: result.value, warnings: result.messages.length
            ? [{ code: 'DOCX_CONVERSION_WARNING', message: '部分文件内容转换可能不完整，请对照原文复核' }] : [] };
    } catch { throw failure('Word 文件转换失败，请确认文件完整且为 docx 格式'); }
}

module.exports = { convertDocx };
