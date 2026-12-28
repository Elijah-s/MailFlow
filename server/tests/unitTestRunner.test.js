const test = require('node:test');
const assert = require('node:assert/strict');
const { discoverUnitTestFiles } = require('./helpers/unitTestDiscovery');
const { createFixture } = require('./helpers/testIsolation');
test('precise tests reject empty and unrelated selections', () => {
    const all = ['a.test.js','b.test.js','helpers'];
    assert.deepEqual(discoverUnitTestFiles(all, ['a.test.js','tests/a.test.js']), ['a.test.js']);
    assert.throws(() => discoverUnitTestFiles(all, ['../a.test.js']));
    assert.throws(() => discoverUnitTestFiles([]));
});
test('isolated environment discards caller configuration and blocks external destinations', () => {
    const fixture = createFixture();
    try {
        assert.match(fixture.env.NODE_OPTIONS, /testIsolation[.]js/);
        assert.equal(fixture.env.DB_PORT, '1');
        assert.deepEqual(require('dotenv').config().parsed, {});
        assert.ok(require('../services/runtimeConfigRepository').CONFIG_FILES.ai.startsWith(process.env.MAIL_TEST_ROOT + '/'));
        assert.throws(() => require('node:net').connect(9, '192.0.2.1'), /restricted/);
        assert.throws(() => require('node:dns').lookup('fixture.invalid', () => {}), /restricted/);
    } finally { fixture.cleanup(); }
});
