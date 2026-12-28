const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { Op } = require('sequelize');

const { User } = require('../models');
const service = require('../services/agentWorkloadExportService');

const {
    buildExportRows,
    buildWorkbook,
    loadCurrentCustomerServiceAgents,
    parseExcludedUsernames,
    resolveExportPeriod,
    sanitizeFilenamePart,
} = service._internal;

function stubMethod(t, object, key, replacement) {
    const original = object[key];
    object[key] = replacement;
    t.after(() => {
        object[key] = original;
    });
}

test('resolveExportPeriod builds exact Beijing boundaries in a UTC process', () => {
    const period = resolveExportPeriod({
        startDate: '2026-07-01',
        endDate: '2026-07-31',
    });

    assert.equal(period.periodStart.toISOString(), '2026-06-30T16:00:00.000Z');
    assert.equal(period.periodEnd.toISOString(), '2026-07-31T15:59:59.999Z');
    assert.equal(period.naturalDays, 31);
});

test('resolveExportPeriod validates paired dates, calendar dates, order, and 31-day limit', () => {
    assert.throws(
        () => resolveExportPeriod({ startDate: '2026-07-01' }),
        /必须同时提供/
    );
    assert.throws(
        () => resolveExportPeriod({ startDate: '2026-02-30', endDate: '2026-03-01' }),
        /不是有效日期/
    );
    assert.throws(
        () => resolveExportPeriod({ startDate: '2026-07-02', endDate: '2026-07-01' }),
        /不能早于/
    );
    assert.throws(
        () => resolveExportPeriod({ startDate: '2026-07-01', endDate: '2026-08-01' }),
        /最多导出 31 个自然日/
    );
    assert.throws(
        () => resolveExportPeriod({ period: '90d' }),
        /仅支持 30d/
    );
});

test('resolveExportPeriod anchors the default 30-day window to the supplied time', () => {
    const now = new Date('2026-08-04T04:30:00.000Z');
    const period = resolveExportPeriod({ now });

    assert.equal(period.periodStart.toISOString(), '2026-07-05T04:30:00.000Z');
    assert.equal(period.periodEnd.toISOString(), now.toISOString());
    assert.equal(period.startDate, '2026-07-05');
    assert.equal(period.endDate, '2026-08-04');
});

test('loadCurrentCustomerServiceAgents enforces active users, active customer-service groups, and exclusions', async (t) => {
    let query;
    stubMethod(t, User, 'findAll', async options => {
        query = options;
        return [{
            get: () => ({
                id: 7,
                username: 'agent-seven',
                displayName: '客服七',
                personnelGroupMembership: {
                    position: 'member',
                    group: { id: '12', name: '客服一组', kind: 'customer_service' },
                },
            }),
        }];
    });

    const agents = await loadCurrentCustomerServiceAgents({ excludedUsernames: ['system-user'] });

    assert.deepEqual(agents, [{
        id: 7,
        username: 'agent-seven',
        displayName: '客服七',
        groupId: '12',
        groupName: '客服一组',
    }]);
    assert.equal(query.where.isActive, true);
    assert.deepEqual(query.where.username[Op.notIn], ['system-user']);
    assert.equal(query.attributes.includes('password'), false);
    assert.equal(query.include[0].required, true);
    assert.equal(query.include[0].where, undefined);
    assert.deepEqual(query.include[0].include[0].where, {
        kind: 'customer_service',
        isActive: true,
    });
});

test('buildExportRows merges workload and quality by user id and preserves full quality reconciliation', () => {
    const result = buildExportRows({
        agents: [
            { id: 1, displayName: '甲', username: 'a', groupName: '客服一组' },
            { id: 2, displayName: '乙', username: 'b', groupName: '客服二组' },
        ],
        processingStats: {
            assignedTicketCountByUserId: { 1: 4 },
            handledTicketCountByUserId: { 1: 3 },
            pendingAssignedTicketCountByUserId: { 1: 1 },
        },
        agentQuality: {
            handlerQuality: [
                { handlerId: 1, reviewedCount: 3, passedCount: 2, failedCount: 1 },
                { handlerId: 99, reviewedCount: 2, passedCount: 1, failedCount: 1 },
                { handlerId: null, reviewedCount: 1, passedCount: 0, failedCount: 1 },
            ],
        },
        allQuality: {
            handlerQuality: [
                { handlerId: 1, reviewedCount: 3 },
                { handlerId: 99, reviewedCount: 2 },
                { handlerId: null, reviewedCount: 1 },
                { handlerId: 40, reviewedCount: 2 },
            ],
        },
    });

    assert.deepEqual(result.rows[0], {
        userId: 1,
        displayName: '甲',
        groupName: '客服一组',
        assignedCount: 4,
        handledCount: 3,
        pendingCount: 1,
        completionRate: 0.75,
        reviewedCount: 3,
        passedCount: 2,
        failedCount: 1,
        qualityPassRate: 2 / 3,
    });
    assert.equal(result.rows[1].completionRate, null);
    assert.equal(result.rows[1].qualityPassRate, null);
    assert.deepEqual(result.reconciliation, {
        allValidSamples: 8,
        agentSnapshotSamples: 6,
        matchedCurrentAgents: 3,
        unmatchedAgentSnapshot: 3,
        otherOrUnknown: 2,
    });
    assert.deepEqual(result.totals, {
        assignedCount: 4,
        handledCount: 3,
        pendingCount: 1,
        reviewedCount: 3,
        passedCount: 2,
        failedCount: 1,
        completionRate: 0.75,
        qualityPassRate: 2 / 3,
    });
});

test('buildExportRows rejects inconsistent quality snapshots instead of hiding them', () => {
    assert.throws(() => buildExportRows({
        agents: [],
        agentQuality: { handlerQuality: [{ handlerId: 3, reviewedCount: 2 }] },
        allQuality: { handlerQuality: [{ handlerId: 3, reviewedCount: 1 }] },
    }), /质检样本对账失败/);
});

test('buildWorkbook emits two readable sheets with stable headers, rates, totals, and notes', async () => {
    const exportRows = buildExportRows({
        agents: [
            { id: 1, displayName: '甲', username: 'a', groupName: '客服一组' },
            { id: 2, displayName: '乙', username: 'b', groupName: '客服二组' },
        ],
        processingStats: {
            assignedTicketCountByUserId: { 1: 4 },
            handledTicketCountByUserId: { 1: 3 },
            pendingAssignedTicketCountByUserId: { 1: 1 },
        },
        agentQuality: {
            handlerQuality: [{ handlerId: 1, reviewedCount: 3, passedCount: 2, failedCount: 1 }],
        },
        allQuality: {
            handlerQuality: [{ handlerId: 1, reviewedCount: 3, passedCount: 2, failedCount: 1 }],
        },
    });
    const workbook = buildWorkbook({
        account: { id: 1, externalCode: 'ALPHA', email: 'contact@example.com' },
        period: {
            periodStart: new Date('2026-06-30T16:00:00.000Z'),
            periodEnd: new Date('2026-07-31T15:59:59.999Z'),
        },
        generatedAt: new Date('2026-08-04T04:00:00.000Z'),
        ...exportRows,
    });
    const buffer = await workbook.xlsx.writeBuffer();
    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(buffer);

    assert.deepEqual(loaded.worksheets.map(sheet => sheet.name), ['客服工作量', '口径说明']);
    const workload = loaded.getWorksheet('客服工作量');
    assert.deepEqual(workload.getRow(1).values.slice(1), [
        '客服姓名',
        '客服组',
        '周期内指派量',
        '已处理量',
        '当前待处理量',
        '完成率',
        '质检样本数',
        '质检通过数',
        '质检不通过数',
        '质检通过率',
    ]);
    assert.equal(workload.getCell('F2').value, 0.75);
    assert.equal(workload.getCell('F2').numFmt, '0.00%');
    assert.equal(workload.getCell('J2').value, 2 / 3);
    assert.equal(workload.getCell('F3').value, '无指派');
    assert.equal(workload.getCell('J3').value, '无样本');
    assert.equal(workload.getCell('A4').value, '合计');
    assert.equal(workload.getCell('F4').value, 0.75);
    assert.equal(workload.getCell('J4').value, 2 / 3);
    assert.equal(workload.views[0].ySplit, 1);

    const notes = loaded.getWorksheet('口径说明');
    const noteMap = new Map();
    notes.eachRow((row, index) => {
        if (index > 1) noteMap.set(row.getCell(1).value, row.getCell(2).value);
    });
    assert.equal(noteMap.get('业务线'), 'ALPHA');
    assert.match(noteMap.get('当前待处理量'), /不是历史月末快照/);
    assert.equal(noteMap.get('业务线全部有效质检样本'), 3);
});

test('createAgentWorkloadExport sends one shared period to workload and both quality queries', async () => {
    const calls = { workload: null, quality: [], processing: null, workbook: null };
    const result = await service.createAgentWorkloadExport({
        accountId: '1',
        startDate: '2026-07-01',
        endDate: '2026-07-31',
    }, {
        now: new Date('2026-08-04T04:00:00.000Z'),
        dependencies: {
            findAccount: async () => ({ id: 1, email: 'contact@example.com', externalCode: 'ALPHA', removedAt: null }),
            loadAgents: async () => [],
            loadAgentStatsRows: async params => {
                calls.workload = params;
                return { baseTicketRows: [], processingEvents: [] };
            },
            getQualityStats: async params => {
                calls.quality.push(params);
                return { handlerQuality: [] };
            },
            buildAgentProcessingStats: params => {
                calls.processing = params;
                return {};
            },
            buildWorkbook: params => {
                calls.workbook = params;
                return { xlsx: { writeBuffer: async () => Uint8Array.from([1, 2, 3]) } };
            },
        },
    });

    assert.equal(calls.workload.periodStart, calls.processing.periodStart);
    assert.equal(calls.workload.periodEnd, calls.processing.periodEnd);
    assert.deepEqual(calls.quality.map(item => item.from), [
        calls.workload.periodStart.toISOString(),
        calls.workload.periodStart.toISOString(),
    ]);
    assert.deepEqual(calls.quality.map(item => item.to), [
        calls.workload.periodEnd.toISOString(),
        calls.workload.periodEnd.toISOString(),
    ]);
    assert.deepEqual(calls.quality.map(item => item.handlerGroup).sort(), ['agent', 'all']);
    assert.equal(calls.workbook.period.periodStart, calls.workload.periodStart);
    assert.equal(result.filename, '客服工作量_ALPHA_2026-07-01_2026-07-31.xlsx');
    assert.deepEqual([...result.buffer], [1, 2, 3]);
});

test('filename helpers trim unsafe values and exclusions are whitespace-safe', () => {
    assert.equal(sanitizeFilenamePart(' ALPHA / Test '), 'ALPHA-Test');
    assert.equal(sanitizeFilenamePart('', 'account-1'), 'account-1');
    assert.deepEqual(parseExcludedUsernames(' one, two ,,three '), ['one', 'two', 'three']);
});

test('createAgentWorkloadExport excludes legacy support close_auto_assign after user transfers from support to customer service', async () => {
    let capturedExportData = null;
    await service.createAgentWorkloadExport({
        accountId: '1',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
    }, {
        now: new Date('2026-12-17T04:00:00.000Z'),
        dependencies: {
            findAccount: async () => ({ id: 1, email: 'contact@example.com', externalCode: 'ALPHA', removedAt: null }),
            loadAgents: async () => [{
                id: 27,
                username: 'moved-user',
                displayName: '调组同事',
                groupName: '客服默认组',
                position: 'member',
                positionLabel: '组员',
            }],
            loadAgentStatsRows: async () => ({
                baseTicketRows: [{
                    id: 7001,
                    emailId: 8001,
                    assignedTo: 27,
                    assignedAt: '2026-12-10T04:00:00.000Z',
                    emailStatus: 'resolved',
                    handlingStatus: 'replied_closed',
                    isReplied: true,
                    isForwarded: false,
                }],
                processingEvents: [
                    // Legacy pre-upgrade close_auto_assign without assigneeGroupKind
                    {
                        id: 1,
                        ticketId: 7001,
                        emailId: 8001,
                        actorUserId: 27,
                        eventType: 'assigned',
                        eventAt: '2026-12-10T04:00:00.000Z',
                        metadata: { assigneeId: 27, previousAssigneeId: null, source: 'close_auto_assign' },
                    },
                    {
                        id: 2,
                        ticketId: 7001,
                        emailId: 8001,
                        actorUserId: 27,
                        eventType: 'closed_no_reply',
                        eventAt: '2026-12-10T04:00:00.000Z',
                        metadata: { source: 'close_api' },
                    },
                ],
            }),
            loadUserGroupHistory: async () => ({
                27: [{
                    changedAt: '2026-12-12T00:00:00.000Z',
                    beforeGroupKind: 'support',
                    afterGroupKind: 'customer_service',
                }],
            }),
            getQualityStats: async () => ({ handlerQuality: [] }),
            buildWorkbook: params => {
                capturedExportData = params;
                return { xlsx: { writeBuffer: async () => Uint8Array.from([1, 2, 3]) } };
            },
        },
    });

    assert.equal(capturedExportData.rows.length, 1);
    assert.equal(capturedExportData.rows[0].assignedCount, 0);
    assert.equal(capturedExportData.rows[0].handledCount, 0);
    assert.equal(capturedExportData.totals.assignedCount, 0);
    assert.equal(capturedExportData.totals.handledCount, 0);
});
