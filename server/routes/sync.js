const express = require('express');
const router = express.Router();
const {web,submit,status,wait}=require('../services/backgroundCommands');
const imapSyncService = require('../services/imapSync');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission, PERMISSIONS } = require('../middleware/permissions');
const {
    assertMailAccountOperational,
    sendLifecycleError,
} = require('../services/mailAccountLifecycleService');

// Manual sync trigger (需要邮件同步管理权限)
router.post('/sync', authMiddleware, requirePermission(PERMISSIONS.MAIL_SYNC_MANAGE), async (req, res) => {
    try {
        const { accountId, fullSync, folders } = req.body;

        if (accountId) {
            // Sync specific account
            const { MailAccount } = require('../models');
            const account = await MailAccount.findByPk(accountId);
            assertMailAccountOperational(account);

            if (web()) {
                const jobId=await submit('sync',{accountId:account.id,version:+account.updatedAt,fullSync:Boolean(fullSync),folders},req.user.id,req.get('Idempotency-Key'));
                return res.json({success:true,message:'Sync started for account',jobId});
            }
            // Trigger sync in background
            imapSyncService.syncAccount(account, {
                fullSync: Boolean(fullSync),
                folders,
                source: 'manual',
            }).catch(err => {
                console.error('[Sync API] Background sync error:', err);
            });

            res.json({ success: true, message: 'Sync started for account' });
        } else {
            if (web()) {
                const jobId=await submit('sync',{fullSync:Boolean(fullSync),folders},req.user.id,req.get('Idempotency-Key'));
                return res.json({success:true,message:'Sync started for all accounts',jobId});
            }
            // Sync all accounts
            imapSyncService.syncAllAccounts({
                fullSync: Boolean(fullSync),
                folders,
                source: 'manual',
            }).catch(err => {
                console.error('[Sync API] Background sync error:', err);
            });

            res.json({ success: true, message: 'Sync started for all accounts' });
        }
    } catch (error) {
        if (error.status===503 || error.status===504) return res.status(error.status).json({error:error.message,jobId:error.jobId});
        if (sendLifecycleError(res, error)) return;
        console.error('[Sync API] Error:', error);
        res.status(500).json({ error: 'Failed to start sync' });
    }
});

// Run sync and wait for completion (需要邮件同步管理权限)
router.post('/sync/run', authMiddleware, requirePermission(PERMISSIONS.MAIL_SYNC_MANAGE), async (req, res) => {
    try {
        const { accountId, fullSync, folders } = req.body;
        if (!accountId) {
            return res.status(400).json({ error: 'accountId is required' });
        }

        const { MailAccount } = require('../models');
        const account = await MailAccount.findByPk(accountId);
        assertMailAccountOperational(account);

        if (web()) {
            const jobId=await submit('sync',{accountId:account.id,version:+account.updatedAt,fullSync:Boolean(fullSync),folders},req.user.id,req.get('Idempotency-Key'));
            return res.json({success:true,result:await wait(jobId)});
        }
        const result = await imapSyncService.syncAccount(account, {
            fullSync: Boolean(fullSync),
            folders,
            source: 'manual',
        });
        res.json({ success: true, result });
    } catch (error) {
        if (error.status===503 || error.status===504) return res.status(error.status).json({error:error.message,jobId:error.jobId});
        if (sendLifecycleError(res, error)) return;
        console.error('[Sync API] Error:', error);
        res.status(500).json({ error: 'Failed to run sync' });
    }
});

// Get sync status (需要邮件同步管理权限)
router.get('/sync/status', authMiddleware, requirePermission(PERMISSIONS.MAIL_SYNC_MANAGE), async (req, res, next) => {
    try { res.json(web()?await status('sync'):await imapSyncService.getSyncStatus()); } catch (error) { if (error.status===503) return res.status(503).json({error:error.message}); next(error); }
});

module.exports = router;
