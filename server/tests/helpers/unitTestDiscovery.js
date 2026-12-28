const path = require('node:path');
function discoverUnitTestFiles(files, requested = []) {
    const all = files.filter(file => file.endsWith('.test.js')).sort();
    if (!all.length) throw new Error('UNIT_TEST_SUITE_EMPTY');
    if (!requested.length) return all;
    return [...new Set(requested.map(name => {
        const file = path.basename(name);
        if (!all.includes(file) || ![file, 'tests/' + file, 'server/tests/' + file].includes(name)) {
            throw new Error('Unknown test file: ' + name);
        }
        return file;
    }))];
}
module.exports = { discoverUnitTestFiles };
