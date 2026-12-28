const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { discoverUnitTestFiles } = require('../tests/helpers/unitTestDiscovery');
const isolation = require.resolve('../tests/helpers/testIsolation');
const { createFixture } = require(isolation);
const directory = path.resolve(__dirname, '../tests');
const args = process.argv.slice(2);
const flags = args.filter(arg => /^--test-(?:name-pattern|concurrency|reporter|skip-pattern)=/.test(arg));
const files = discoverUnitTestFiles(fs.readdirSync(directory), args.filter(arg => !flags.includes(arg)));
const fixture = createFixture();
try {
    const result = spawnSync(process.execPath, ['--require', isolation, '--test', ...flags,
        ...files.map(file => path.join(directory, file))], { cwd: fixture.root, env: fixture.env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal) console.error('Unit test process terminated by', result.signal);
    process.exitCode = result.status ?? 1;
} finally { fixture.cleanup(); }
