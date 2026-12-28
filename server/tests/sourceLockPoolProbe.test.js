const test = require('node:test');
const assert = require('node:assert/strict');

const {
    closeDatabasePools,
    combineErrors,
    runProbe,
} = require('../scripts/probe-source-lock-pool');

function makeProbeDependencies({
    observedConnections = 1,
    releaseError = null,
} = {}) {
    let queryCount = 0;
    const logs = [];
    return {
        logs,
        dependencies: {
            businessSequelize: {
                async query() {
                    queryCount += 1;
                    return queryCount === 1
                        ? [{ value: 1 }]
                        : [{ count: observedConnections }];
                },
            },
            lockSequelize: {
                options: { pool: { max: 10 } },
            },
            acquireLock: async () => ({
                release: async () => {
                    if (releaseError) throw releaseError;
                },
            }),
            log: message => logs.push(message),
        },
    };
}

test('source lock pool probe reports success only after every lock releases', async () => {
    const fixture = makeProbeDependencies({ observedConnections: 2 });

    await runProbe(2, fixture.dependencies);

    assert.equal(fixture.logs.length, 1);
    assert.match(fixture.logs[0], /PASSED locks=2 .*observedConnections=2/);
});

test('source lock pool probe fails without a success log when release fails', async () => {
    const fixture = makeProbeDependencies({
        observedConnections: 1,
        releaseError: new Error('unlock failed'),
    });

    await assert.rejects(runProbe(1, fixture.dependencies), /unlock failed/);
    assert.deepEqual(fixture.logs, []);
});

test('source lock pool probe releases fulfilled locks when another acquisition fails', async () => {
    const acquisitionError = new Error('lock acquisition failed');
    const released = [];
    const fixture = makeProbeDependencies();
    fixture.dependencies.acquireLock = async (_sequelize, lockName) => {
        if (lockName.endsWith(':1')) throw acquisitionError;
        return {
            release: async () => {
                released.push(lockName);
            },
        };
    };

    await assert.rejects(runProbe(3, fixture.dependencies), acquisitionError);
    assert.equal(released.length, 2);
    assert.ok(released.some(lockName => lockName.endsWith(':0')));
    assert.ok(released.some(lockName => lockName.endsWith(':2')));
    assert.deepEqual(fixture.logs, []);
});

test('source lock pool probe rejects non-1:1 connection counts', async () => {
    const fixture = makeProbeDependencies({ observedConnections: 2 });

    await assert.rejects(
        runProbe(1, fixture.dependencies),
        /expected exactly 1 source-lock connections, observed 2/,
    );
    assert.deepEqual(fixture.logs, []);
});

test('probe pool shutdown surfaces one or multiple close failures', async () => {
    const first = new Error('business close failed');
    const second = new Error('lock close failed');
    await assert.rejects(
        closeDatabasePools({
            businessSequelize: { close: async () => { throw first; } },
            lockSequelize: { close: async () => { throw second; } },
        }),
        error => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [first, second]);
            return true;
        },
    );
});

test('combineErrors preserves a single original error', () => {
    const original = new Error('original');
    assert.equal(combineErrors('combined', [null, original]), original);
});
