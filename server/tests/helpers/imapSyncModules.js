const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const SERVER_DIR = path.join(__dirname, '../..');

function loadSource(relativePath, dependencies, { logger, env, clock }) {
    const filename = path.join(SERVER_DIR, relativePath);
    const module = { exports: {} };
    const requireStub = name => {
        if (!Object.hasOwn(dependencies, name)) {
            throw new Error(`Unexpected IMAP test dependency: ${relativePath} -> ${name}`);
        }
        return dependencies[name];
    };
    // Compile the real implementation while preventing transitive models/dotenv/config imports.
    vm.compileFunction(fs.readFileSync(filename, 'utf8'), [
        'require', 'module', 'exports', '__dirname', '__filename', 'console', 'process', 'Date',
    ], { filename })(requireStub, module, module.exports, path.dirname(filename), filename, logger, { env }, clock);
    return module.exports;
}

function createImapFixture(options = {}) {
    const logs = [];
    const context = {
        env: { NODE_ENV: 'test', ...options.env },
        clock: options.now === undefined ? Date : class extends Date {
            constructor(...args) { super(...(args.length ? args : [options.now])); }
            static now() { return options.now; }
        },
        logger: Object.fromEntries(['log', 'warn', 'error'].map(level => [
            level, (...args) => logs.push({ level, args }),
        ])),
    };
    const denyIO = () => { throw new Error('Unexpected filesystem access in IMAP unit test'); };
    const fileSystem = new Proxy(options.fileSystem || {}, {
        get: (target, key) => target[key] || denyIO,
    });
    const models = options.models || {};
    const lifecycle = options.lifecycle || {};
    const dbLocks = {
        acquireAdvisorySharedLock: async () => ({ release: async () => {} }),
        ...options.dbLocks,
    };
    const Op = Object.fromEntries(['and', 'or', 'ne', 'lt', 'gt', 'in', 'notIn', 'is'].map(key => [key, Symbol(key)]));
    const connection = {
        withTimeout: promise => promise,
        closeSafeImapConnection: () => {},
        createSafeImapConnection: async () => { throw new Error('Unexpected IMAP connection'); },
        ...options.connection,
    };
    const load = (name, deps = {}) => loadSource(name, deps, context);
    const shared = load('services/imapSync/shared.js', {
        '../mailAccountLifecycleService': lifecycle,
        '../../utils/htmlText': require('../../utils/htmlText'),
        path,
        fs: { existsSync: () => true },
        '../runtimeConfigRepository': { migrateLegacyConfig() {} },
    });
    const constants = load('services/botNotification/constants.js', { crypto });
    const inScope = load('utils/inScope.js', { sequelize: { Op } });
    const folderState = load('services/imapSync/folderState.js', {
        '../../utils/inScope': inScope,
        '../botNotification/constants': constants,
        './shared.js': shared,
        crypto,
    });
    const bodyBackfillSkipStore = load('services/imapSync/bodyBackfillSkipStore.js', {
        './shared.js': shared,
    });
    const dependencies = {
        './shared.js': shared,
        './folderState.js': folderState,
        './bodyBackfillSkipStore.js': bodyBackfillSkipStore,
        './connection.js': connection,
        '../../models': models,
        '../mailAccountLifecycleService': lifecycle,
        '../dbLocks': dbLocks,
        sequelize: { Op },
        path,
        fs: fileSystem,
        crypto,
        mailparser: { simpleParser: options.simpleParser || (async () => { throw new Error('Unexpected parser call'); }) },
        '../../utils/recipientFields': load('utils/recipientFields.js'),
        '../../utils/sentFolders': load('utils/sentFolders.js'),
        '../mailInlineImageStore': options.mailInlineImageStore || require('../../services/mailInlineImageStore'),
        '../mailInlineImageHtml': options.mailInlineImageHtml || require('../../services/mailInlineImageHtml'),
    };
    dependencies['./attachmentIO'] = {
        ...require('../../services/imapSync/attachmentIO'),
        writeNew: async (file,bytes) => fileSystem.writeFileSync(file,bytes),
    };
    dependencies['./attachmentMethods']=load('services/imapSync/attachmentMethods.js',dependencies);
    dependencies['./messageMatching']=load('services/imapSync/messageMatching.js',dependencies);
    const defaultFixtureSkipStore = options.bodyBackfillSkipStore
        || bodyBackfillSkipStore.createInMemoryBodyBackfillSkipStore({
            getLatestClaim: options.getLatestClaim,
        });
    const service = Object.assign({
        _bodyFetchQueue: new Map(),
        _bodyFetchActive: 0,
        _realtimeQueue: new Map(),
        _syncQueue: new Map(),
        _maintenanceRealtimeYieldCounts: new Map(),
        _folderLocks: new Set(),
        _accountFetchCounts: new Map(),
        _processingRealtimeQueue: false,
        _processingQueue: false,
        syncInProgress: false,
        bodyBackfillSkipStore: defaultFixtureSkipStore,
    }, ...['folderStateMethods', 'backfillMethods', 'historyMethods', 'realtimeMethods', 'parsingMethods', 'connectionMethods']
        .map(name => load(`services/imapSync/${name}.js`, dependencies)));
    const bodyDelays = [];
    const realtimeDelays = [];
    service._scheduleBodyFetchWorker = delay => bodyDelays.push(delay);
    service._scheduleRealtimeWorker = delay => realtimeDelays.push(delay);
    return {
        service, shared, folderState, bodyBackfillSkipStore, skipStore: defaultFixtureSkipStore, logs, bodyDelays, realtimeDelays,
        automations: load('services/imapSync/automations.js'),
    };
}

module.exports = { createImapFixture };
