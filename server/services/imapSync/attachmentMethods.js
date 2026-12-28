'use strict';
const { Email } = require('../../models');
const { Op } = require('sequelize');
const { UPLOADS_DIR } = require('./shared.js');
const path = require('path');
const crypto = require('crypto');
const { digest, writeNew } = require('./attachmentIO');
async function isAttachmentPathReferenced(storedPath) {
        const rows = await Email.findAll({
            attributes: ['id', 'attachments'],
            where: { attachments: { [Op.like]: `%${storedPath}%` } },
        });
        return rows.some(row => Array.isArray(row.attachments) && row.attachments.some(attachment => (
            attachment?.path === storedPath
        )));
    }

async function persistParsedAttachments(payload) {
        if (!payload?.hasAttachment) {
            payload.attachments = [];
            payload._createdAttachmentPaths = [];
            payload._attachmentStagingManifestPath = null;
            payload._attachmentStagingId = null;
            return;
        }
        if (!Array.isArray(payload.attachments) || payload.attachments.length === 0) {
            throw new Error('attachment_payload_missing');
        }

        const planned = await Promise.all(payload.attachments.map(async attachment => {
            if (!Buffer.isBuffer(attachment?._content)) {
                throw new Error('attachment_content_missing');
            }
            const extension = path.extname(String(attachment.filename || ''))
                .replace(/[^a-zA-Z0-9.]/g, '')
                .slice(0, 20);
            const safeFilename = `${Date.now()}-${crypto.randomUUID()}${extension}`;
            return {
                attachment,
                filePath: path.join(UPLOADS_DIR, safeFilename),
                publicPath: `/api/uploads/${safeFilename}`,
                size: attachment._content.length,
                sha256: attachment._preparedHash || await digest(attachment._content),
            };
        }));
        const staging = await this.attachmentStaging.createManifest(planned.map(item => ({
            storedPath: item.publicPath,
            size: item.size,
            sha256: item.sha256,
        })), {
            id: payload._attachmentStagingId,
            manifestDir: this.attachmentManifestDir,
            uploadsDir: UPLOADS_DIR,
        });

        const createdPaths = [];
        payload._attachmentStagingId = staging.manifest.id;
        payload._createdAttachmentPaths = createdPaths;
        payload._attachmentStagingManifestPath = staging.manifestPath;

        const persisted = [];
        for (const item of planned) {
            await writeNew(item.filePath,item.attachment._content,()=>createdPaths.push(item.publicPath));
            persisted.push({
                filename: item.attachment.filename || 'unnamed',
                path: item.publicPath,
                size: item.attachment.size,
                contentType: item.attachment.contentType,
                sha256: item.sha256,
            });
        }
        payload.attachments = persisted;
    }

async function finalizeParsedAttachments(payload) {
        const manifestPath = payload?._attachmentStagingManifestPath;
        if (!manifestPath) return true;
        try {
            await this.attachmentStaging.markManifestState(manifestPath, 'owned', {
                uploadsDir: UPLOADS_DIR,
            });
        } catch (error) {
            console.error('[IMAP Attachment Staging] Failed to mark owned manifest:', error?.message || error);
        }
        try {
            await this.attachmentStaging.removeManifest(manifestPath);
            payload._attachmentStagingId = null;
            payload._attachmentStagingManifestPath = null;
            payload._createdAttachmentPaths = [];
            return true;
        } catch (error) {
            console.error('[IMAP Attachment Staging] Failed to remove owned manifest:', error?.message || error);
            return false;
        }
    }

async function discardParsedAttachments(payload, options = {}) {
        if (!payload) return { removed: 0, failed: 0 };
        const paths = Array.isArray(payload?._createdAttachmentPaths)
            ? payload._createdAttachmentPaths
            : [];
        const manifestPath = payload._attachmentStagingManifestPath;
        if (!manifestPath) {
            payload._attachmentStagingId = null;
            return { removed: 0, failed: paths.length };
        }

        try {
            await this.attachmentStaging.markManifestState(manifestPath, 'unowned', {
                uploadsDir: UPLOADS_DIR,
            });
        } catch (error) {
            console.error('[IMAP Attachment Staging] Failed to mark unowned manifest:', error?.message || error);
            return { removed: 0, failed: paths.length || 1 };
        }

        const cleanup = await this.attachmentStaging.cleanupManifest(manifestPath, {
            uploadsDir: UPLOADS_DIR,
            staleAfterMs: 0,
            createdPaths: new Set(paths),
            isReferenced: options.isReferenced || (storedPath => this.isAttachmentPathReferenced(storedPath)),
            unlinkFile: options.unlinkFile,
            acquireCleanupLock: options.acquireCleanupLock
                || (manifestId => this.acquireAttachmentCleanupLock(manifestId)),
        });
        if (!cleanup.manifestPending) {
            payload._attachmentStagingId = null;
            payload._attachmentStagingManifestPath = null;
            payload._createdAttachmentPaths = [];
        }
        return { removed: cleanup.removed, failed: cleanup.failed };
    }

module.exports = {
    isAttachmentPathReferenced,
    persistParsedAttachments,
    finalizeParsedAttachments,
    discardParsedAttachments,
};
