const express = require('express');
const router = express.Router();
const imapSyncService = require('../services/imapSync');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');

// Manual sync trigger (需要系统配置权限)
router.post('/sync', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { accountId, fullSync, folders } = req.body;

        if (accountId) {
            // Sync specific account
            const { MailAccount } = require('../models');
            const account = await MailAccount.findByPk(accountId);

            if (!account) {
                return res.status(404).json({ error: 'Account not found' });
            }

            // Trigger sync in background
            imapSyncService.syncAccount(account, { fullSync: Boolean(fullSync), folders }).catch(err => {
                console.error('[Sync API] Background sync error:', err);
            });

            res.json({ success: true, message: 'Sync started for account' });
        } else {
            // Sync all accounts
            imapSyncService.syncAllAccounts({ fullSync: Boolean(fullSync), folders }).catch(err => {
                console.error('[Sync API] Background sync error:', err);
            });

            res.json({ success: true, message: 'Sync started for all accounts' });
        }
    } catch (error) {
        console.error('[Sync API] Error:', error);
        res.status(500).json({ error: 'Failed to start sync' });
    }
});

// Run sync and wait for completion (需要系统配置权限)
router.post('/sync/run', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), async (req, res) => {
    try {
        const { accountId, fullSync, folders } = req.body;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const { MailAccount } = require('../models');
        const account = await MailAccount.findByPk(accountId);
        if (!account) {
            return res.status(404).json({ error: 'Account not found' });
        }

        const result = await imapSyncService.syncAccount(account, { fullSync: Boolean(fullSync), folders });
        res.json({ success: true, result });
    } catch (error) {
        console.error('[Sync API] Error:', error);
        res.status(500).json({ error: 'Failed to run sync' });
    }
});

// Get sync status (需要系统配置权限)
router.get('/sync/status', authMiddleware, requirePermission(PERMISSIONS.SYSTEM_CONFIG), (req, res) => {
    const status = imapSyncService.getSyncStatus();
    res.json(status);
});

module.exports = router;
