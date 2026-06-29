#!/usr/bin/env node
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const {
    AutoReplyKnowledgeVersion,
    ReplyTemplate,
    ReplyTemplateVersion,
    sequelize,
} = require('../models');

function parseArgs(argv) {
    const args = { apply: false, ackDraftOnly: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--input') {
            args.input = argv[i + 1];
            i += 1;
        } else if (arg === '--apply') {
            args.apply = true;
        } else if (arg === '--ack-draft-only') {
            args.ackDraftOnly = true;
        } else if (arg === '--actor-id') {
            args.actorId = Number(argv[i + 1]);
            i += 1;
        }
    }
    return args;
}

function loadPackage(inputPath) {
    if (!inputPath) throw new Error('Missing --input <package.json>');
    const resolved = path.resolve(inputPath);
    const payload = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (payload.mode !== 'draft_only') throw new Error('Only draft_only import packages are supported');
    if (!Array.isArray(payload.knowledgeVersions)) throw new Error('Invalid package: knowledgeVersions must be an array');
    if (!Array.isArray(payload.templates)) throw new Error('Invalid package: templates must be an array');
    validatePackage(payload);
    return payload;
}

function assertRequired(value, label) {
    if (value === undefined || value === null || value === '') {
        throw new Error(`Invalid package: ${label} is required`);
    }
}

function assertUnique(values, label) {
    const seen = new Set();
    for (const value of values) {
        if (seen.has(value)) throw new Error(`Invalid package: duplicate ${label} "${value}"`);
        seen.add(value);
    }
}

function validatePackage(payload) {
    assertRequired(payload.importId, 'importId');
    assertUnique(payload.knowledgeVersions.map(item => item.version), 'knowledge version');
    assertUnique(payload.templates.map(item => `${item.accountId || 'global'}:${item.key}`), 'template key');

    payload.knowledgeVersions.forEach((item, index) => {
        assertRequired(item.version, `knowledgeVersions[${index}].version`);
        assertRequired(item.title, `knowledgeVersions[${index}].title`);
        assertRequired(item.content, `knowledgeVersions[${index}].content`);
        if (item.status && item.status !== 'draft') {
            throw new Error(`Invalid package: knowledgeVersions[${index}].status must be draft when present`);
        }
    });

    payload.templates.forEach((item, index) => {
        assertRequired(item.key, `templates[${index}].key`);
        assertRequired(item.name, `templates[${index}].name`);
        assertRequired(item.version?.body, `templates[${index}].version.body`);
        if (item.status && item.status !== 'draft') {
            throw new Error(`Invalid package: templates[${index}].status must be draft when present`);
        }
        if (item.version?.status && item.version.status !== 'draft') {
            throw new Error(`Invalid package: templates[${index}].version.status must be draft when present`);
        }
    });
}

async function importKnowledge(item, options) {
    const existing = await AutoReplyKnowledgeVersion.findOne({ where: { version: item.version }, transaction: options.transaction });
    if (existing) return { action: 'skipped_existing', type: 'knowledge', version: item.version, id: existing.id };
    const record = await AutoReplyKnowledgeVersion.create({
        version: item.version,
        product: item.product || null,
        sourceType: item.sourceType || 'manual',
        title: item.title,
        content: item.content,
        contentZh: item.contentZh || null,
        categoryCondition: item.categoryCondition || null,
        scenario: item.scenario || null,
        riskLevel: item.riskLevel || 'medium',
        status: 'draft',
        effectiveFrom: item.effectiveFrom || null,
        expiresAt: item.expiresAt || null,
        sourceRefs: Array.isArray(item.sourceRefs) ? item.sourceRefs : [],
        metadata: item.metadata || {},
    }, { transaction: options.transaction });
    return { action: 'created', type: 'knowledge', version: item.version, id: record.id };
}

async function nextTemplateVersion(templateId, transaction) {
    const latest = await ReplyTemplateVersion.findOne({
        where: { templateId },
        order: [['version', 'DESC']],
        transaction,
    });
    return latest ? Number(latest.version) + 1 : 1;
}

async function importTemplate(item, options) {
    const [template, created] = await ReplyTemplate.findOrCreate({
        where: { accountId: item.accountId || null, key: item.key },
        defaults: {
            accountId: item.accountId || null,
            key: item.key,
            name: item.name,
            product: item.product || null,
            scenario: item.scenario || null,
            riskLevel: item.riskLevel || 'medium',
            status: 'draft',
            createdBy: options.actorId || null,
            metadata: item.metadata || {},
        },
        transaction: options.transaction,
    });
    const versions = await ReplyTemplateVersion.findAll({
        where: { templateId: template.id },
        transaction: options.transaction,
    });
    const existingImportedVersion = versions.find(version => version.metadata?.importId === item.version?.metadata?.importId);
    if (existingImportedVersion) {
        return {
            action: 'skipped_existing',
            type: 'template',
            key: item.key,
            templateId: template.id,
            versionId: existingImportedVersion.id,
        };
    }
    const versionNumber = await nextTemplateVersion(template.id, options.transaction);
    const version = await ReplyTemplateVersion.create({
        templateId: template.id,
        version: versionNumber,
        language: item.version?.language || 'en',
        subject: item.version?.subject || null,
        body: item.version?.body,
        bodyZh: item.version?.bodyZh || null,
        variables: Array.isArray(item.version?.variables) ? item.version.variables : [],
        status: 'draft',
        metadata: item.version?.metadata || {},
    }, { transaction: options.transaction });
    return {
        action: created ? 'created_parent_and_version' : 'created_version',
        type: 'template',
        key: item.key,
        templateId: template.id,
        versionId: version.id,
    };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const payload = loadPackage(args.input);
    const planned = {
        mode: args.apply ? 'apply' : 'dry_run',
        importId: payload.importId,
        knowledgeVersions: payload.knowledgeVersions.length,
        templates: payload.templates.length,
        rules: Array.isArray(payload.rules) ? payload.rules.length : 0,
    };

    if (!args.apply) {
        console.log(JSON.stringify({
            ...planned,
            validation: 'passed',
            message: 'Dry run only; no database writes performed.',
        }, null, 2));
        return;
    }

    if (!args.ackDraftOnly) {
        throw new Error('Refusing to write without --ack-draft-only. Import creates draft records only and does not approve/publish.');
    }

    const results = await sequelize.transaction(async transaction => {
        const knowledgeResults = [];
        for (const item of payload.knowledgeVersions) {
            knowledgeResults.push(await importKnowledge(item, { transaction }));
        }
        const templateResults = [];
        for (const item of payload.templates) {
            templateResults.push(await importTemplate(item, { transaction, actorId: args.actorId }));
        }
        return { knowledgeResults, templateResults };
    });

    console.log(JSON.stringify({ ...planned, ...results }, null, 2));
}

main()
    .catch(error => {
        console.error(error?.stack || error?.message || String(error));
        process.exitCode = 1;
    })
    .finally(async () => {
        await sequelize.close().catch(() => {});
    });
