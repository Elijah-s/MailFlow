const express = require('express');

const router = express.Router();

router.use('/auto-reply', (req, res) => {
    res.status(410).json({
        error: '旧版 AutoReply Obsidian/RAG 接口已下线，请使用 AutoReply v3',
        code: 'LEGACY_AUTO_REPLY_DISABLED',
    });
});

module.exports = router;
