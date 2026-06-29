const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Op } = require('sequelize');
const { KnowledgeArticle, KnowledgeChunk, sequelize } = require('../../models');
const { loadConfig, saveConfig } = require('./config');

const REQUIRED_FRONTMATTER = [
    'id',
    'title',
    'product',
    'category',
    'intent',
    'riskLevel',
    'autoReplyAllowed',
    'owner',
    'reviewedBy',
    'reviewedAt',
    'expiresAt',
    'keywords',
    'requiredEvidence',
    'forbiddenClaims',
];

function sha256(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function parseScalar(value) {
    const trimmed = String(value || '').trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return trimmed.slice(1, -1)
            .split(',')
            .map(item => item.trim().replace(/^['"]|['"]$/g, ''))
            .filter(Boolean);
    }
    return trimmed.replace(/^['"]|['"]$/g, '');
}

function parseMarkdown(source) {
    const match = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/m.exec(source);
    if (!match) return { frontmatter: {}, body: source };

    const frontmatter = {};
    for (const line of match[1].split(/\r?\n/)) {
        const separator = line.indexOf(':');
        if (separator === -1) continue;
        const key = line.slice(0, separator).trim();
        const value = line.slice(separator + 1).trim();
        frontmatter[key] = parseScalar(value);
    }

    return { frontmatter, body: match[2].trim() };
}

function walkMarkdownFiles(rootDir) {
    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
            if (entry.isDirectory()) {
                if (entry.name === '.obsidian' || entry.name === 'attachments' || entry.name === 'drafts') continue;
                walk(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.md')) {
                files.push({ fullPath, rel });
            }
        }
    };
    walk(rootDir);
    return files;
}

function validateArticle(file, parsed, { requirePublishedStatus = true } = {}) {
    const errors = [];
    const { frontmatter, body } = parsed;

    for (const key of REQUIRED_FRONTMATTER) {
        if (frontmatter[key] === undefined || frontmatter[key] === null || frontmatter[key] === '') {
            errors.push(`缺少 frontmatter: ${key}`);
        }
    }

    if (requirePublishedStatus && frontmatter.status !== 'published') {
        errors.push('status 必须为 published');
    }
    if (!body.trim()) errors.push('正文为空');
    if (frontmatter.expiresAt && new Date(frontmatter.expiresAt) < new Date()) {
        errors.push('知识条目已过期');
    }
    if (!Array.isArray(frontmatter.keywords)) errors.push('keywords 必须是数组');
    if (!Array.isArray(frontmatter.requiredEvidence)) errors.push('requiredEvidence 必须是数组');
    if (!Array.isArray(frontmatter.forbiddenClaims)) errors.push('forbiddenClaims 必须是数组');

    return { file: file.rel, id: frontmatter.id || null, title: frontmatter.title || null, errors };
}

function splitChunks(body) {
    const sections = body.split(/\n(?=##\s+)/).map(section => section.trim()).filter(Boolean);
    const chunks = [];
    for (const section of sections.length ? sections : [body]) {
        const heading = /^##\s+(.+)$/m.exec(section)?.[1]?.trim() || null;
        if (section.length <= 1800) {
            chunks.push({ heading, content: section });
            continue;
        }
        for (let i = 0; i < section.length; i += 1600) {
            chunks.push({ heading, content: section.slice(i, i + 1800).trim() });
        }
    }
    return chunks;
}

async function validateKnowledgeSource() {
    const config = loadConfig();
    const vaultPath = config.knowledge?.vaultPath;
    if (!vaultPath || !fs.existsSync(vaultPath)) {
        return { ok: false, vaultPath, articles: [], errors: ['Obsidian Vault 路径不存在或未配置'] };
    }

    const articles = walkMarkdownFiles(vaultPath).map(file => {
        const parsed = parseMarkdown(fs.readFileSync(file.fullPath, 'utf8'));
        return validateArticle(file, parsed, config.knowledge);
    });
    const errors = articles.flatMap(article => article.errors.map(error => `${article.file}: ${error}`));

    return { ok: errors.length === 0, vaultPath, articles, errors };
}

async function publishKnowledge({ actor = null } = {}) {
    const validation = await validateKnowledgeSource();
    if (!validation.ok) {
        const error = new Error('知识库校验未通过');
        error.status = 400;
        error.details = validation;
        throw error;
    }

    const config = loadConfig();
    const vaultPath = config.knowledge.vaultPath;
    const files = walkMarkdownFiles(vaultPath);
    const knowledgeVersion = `kb-${Date.now()}`;

    const result = await sequelize.transaction(async (transaction) => {
        let articleCount = 0;
        let chunkCount = 0;

        for (const file of files) {
            const source = fs.readFileSync(file.fullPath, 'utf8');
            const parsed = parseMarkdown(source);
            const fm = parsed.frontmatter;
            const contentHash = sha256(source);

            await KnowledgeArticle.upsert({
                id: fm.id,
                title: fm.title,
                product: fm.product,
                category: fm.category,
                status: fm.status || 'published',
                riskLevel: fm.riskLevel,
                autoReplyAllowed: fm.autoReplyAllowed === true,
                keywords: fm.keywords || [],
                requiredEvidence: fm.requiredEvidence || [],
                forbiddenClaims: fm.forbiddenClaims || [],
                owner: fm.owner || null,
                reviewedBy: fm.reviewedBy || null,
                reviewedAt: fm.reviewedAt ? new Date(fm.reviewedAt) : null,
                expiresAt: fm.expiresAt ? new Date(fm.expiresAt) : null,
                sourcePath: file.rel,
                sourceCommit: fm.sourceCommit || null,
                contentHash,
                knowledgeVersion,
                content: parsed.body,
                contentZh: fm.contentZh || null,
                replyTemplateEn: fm.replyTemplateEn || null,
                replyTemplates: fm.replyTemplates || {},
            }, { transaction });

            await KnowledgeChunk.destroy({ where: { articleId: fm.id }, transaction });
            const chunks = splitChunks(parsed.body);
            for (let index = 0; index < chunks.length; index += 1) {
                await KnowledgeChunk.create({
                    articleId: fm.id,
                    chunkIndex: index,
                    heading: chunks[index].heading,
                    content: chunks[index].content,
                    contentZh: fm.contentZh || null,
                    contentOriginal: chunks[index].content,
                    tokenCount: Math.ceil(chunks[index].content.length / 4),
                    contentHash: sha256(`${contentHash}:${index}:${chunks[index].content}`),
                    metadata: { actor },
                }, { transaction });
            }

            articleCount += 1;
            chunkCount += chunks.length;
        }

        return { knowledgeVersion, articleCount, chunkCount };
    });

    await rebuildFullTextIndex();
    saveConfig({ knowledgeVersion: result.knowledgeVersion });
    return result;
}

async function rebuildFullTextIndex() {
    try {
        await sequelize.query(`
            UPDATE "KnowledgeChunks"
            SET "searchVec" = to_tsvector('simple', coalesce("contentOriginal", '') || ' ' || coalesce("contentZh", '') || ' ' || coalesce("content", ''))
        `);
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error.message };
    }
}

async function listArticles({ product, status, limit = 100 } = {}) {
    const where = {};
    if (product) where.product = product;
    if (status) where.status = status;
    return KnowledgeArticle.findAll({
        where,
        limit: Math.min(Number(limit) || 100, 500),
        order: [['updatedAt', 'DESC']],
    });
}

async function keywordSearch(query, { product, limit = 8 } = {}) {
    const normalized = String(query || '').trim();
    if (!normalized) return [];

    const where = {
        status: 'published',
        autoReplyAllowed: true,
        [Op.or]: [
            { title: { [Op.iLike]: `%${normalized}%` } },
            { content: { [Op.iLike]: `%${normalized}%` } },
        ],
    };
    if (product) where.product = product;

    return KnowledgeArticle.findAll({
        where,
        limit,
        include: [{ model: KnowledgeChunk, as: 'chunks' }],
    });
}

module.exports = {
    REQUIRED_FRONTMATTER,
    sha256,
    parseMarkdown,
    validateKnowledgeSource,
    publishKnowledge,
    rebuildFullTextIndex,
    listArticles,
    keywordSearch,
};
