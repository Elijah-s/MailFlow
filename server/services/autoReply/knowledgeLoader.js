const fs = require('fs');
const path = require('path');

let _vault = { text: '', files: [], loadedAt: null, totalChars: 0, missing: false };

function walkMd(dir) {
    const results = [];
    const walk = (currentDir) => {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === '_templates' || entry.name === '.obsidian') continue;
                walk(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.md')) {
                if (entry.name === 'README.md') continue;
                results.push(fullPath);
            }
        }
    };
    walk(dir);
    return results;
}

function loadAll(vaultPath) {
    if (!fs.existsSync(vaultPath)) {
        _vault = { text: '', files: [], loadedAt: new Date(), totalChars: 0, missing: true };
        console.warn(`[KnowledgeLoader] Vault path not found: ${vaultPath}. Loaded empty vault.`);
        return;
    }

    const files = walkMd(vaultPath);
    const next = files
        .map(f => ({ path: f, content: fs.readFileSync(f, 'utf-8') }))
        .map(({ path: p, content }) => `\n\n---\n# FILE: ${path.relative(vaultPath, p)}\n\n${content}`)
        .join('');
    _vault = {
        text: next,
        files: files.map(f => path.relative(vaultPath, f)),
        loadedAt: new Date(),
        totalChars: next.length,
        missing: false,
    };
    console.log(`[KnowledgeLoader] Loaded ${files.length} files, ${next.length} chars`);
}

function init(vaultPath = 'knowledge', { hotReload = true } = {}) {
    loadAll(vaultPath);
    if (hotReload) {
        try {
            const chokidar = require('chokidar');
            chokidar.watch(vaultPath, { ignored: /(^|[\/\\])\../, ignoreInitial: true })
                .on('all', () => {
                    try { loadAll(vaultPath); } catch (e) { console.error('[KnowledgeLoader] reload failed', e); }
                });
        } catch (e) {
            console.log('[KnowledgeLoader] chokidar not available, hot-reload disabled');
        }
    }
}

function getVault() { return _vault; }

module.exports = { init, getVault };
