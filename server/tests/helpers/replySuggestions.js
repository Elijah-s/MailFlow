'use strict';

const { Op } = require('sequelize');
const { customerKey } = require('../../services/replySuggestions/repeatedContact');
const NOW = new Date('2026-10-14T02:00:00Z');

function matches(row, conditions = {}) {
    if (conditions?.attribute) return customerKey(row.from) === conditions.logic;
    return Reflect.ownKeys(conditions).every(key => {
        const value = conditions[key];
        if (key === Op.and) return value.every(item => matches(row, item));
        if (key === Op.or) return value.some(item => matches(row, item));
        if (value && typeof value === 'object' && !(value instanceof Date)) {
            return Reflect.ownKeys(value).every(operator => {
                const expected = value[operator];
                if (operator === Op.in) return expected.map(String).includes(String(row[key]));
                if (operator === Op.ne) return String(row[key]) !== String(expected);
                if (operator === Op.gte) return row[key] != null && row[key] >= expected;
                if (operator === Op.lte) return row[key] != null && row[key] <= expected;
                if (operator === Op.lt) return row[key] != null && row[key] < expected;
                if (operator === Op.iLike) return String(row[key]).toLowerCase().includes(expected.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1').toLowerCase());
                throw new Error(`Unsupported fixture operator ${String(operator)}`);
            });
        }
        return value === null ? row[key] == null : String(row[key]) === String(value);
    });
}

function table(initial = [], defaults = {}) {
    const rows = [];
    const create = async values => {
        const row = { id: String(rows.length + 1), createdAt: NOW, updatedAt: NOW, ...defaults, ...values };
        row.update = async data => Object.assign(row, data, { updatedAt: NOW });
        rows.push(row);
        return row;
    };
    initial.forEach(values => { create(values); });
    const model = { rows, create,
        findAll: async ({ where, order, limit } = {}) => {
            const result = rows.filter(row => matches(row, where));
            if (order) result.sort((a, b) => {
                for (const [key, direction] of order) {
                    const cmp = a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0;
                    if (cmp) return direction === 'DESC' ? -cmp : cmp;
                }
                return 0;
            });
            return result.slice(0, limit);
        },
        findByPk: async id => rows.find(row => String(row.id) === String(id)) || null,
        findOne: async options => (await model.findAll(options))[0] || null,
        count: async options => (await model.findAll(options)).length,
        update: async (values, options) => { const selected = await model.findAll(options); await Promise.all(selected.map(row => row.update(values))); return [selected.length]; },
        findOrCreate: async ({ where, defaults: values }) => { const found = await model.findOne({ where }); return found ? [found, false] : [await create(values), true]; },
    };
    return model;
}

function fixtures() {
    let tail = Promise.resolve();
    const models = {
        sequelize: { getDialect: () => 'postgres', query: async () => [], transaction: action => {
            const result = tail.then(() => action({ LOCK: { UPDATE: 'UPDATE' } }));
            tail = result.catch(() => {});
            return result;
        } },
        MailAccount: table([{ id: 7, isActive: true, removedAt: null }]),
        ReplySuggestionSettings: table([{ id: 7, accountId: 7, suggestionsEnabled: true, dailyCap: 200 }]),
        ReplySuggestion: table([], { attempts: 0, status: 'pending', references: [], relatedEmailIds: [], startedAt: null }),
        Email: table([], { accountId: 7, direction: 'incoming', folder: 'INBOX', subject: 'Help', from: 'Customer <CUSTOMER@example.test>',
            receivedAt: new Date(NOW.getTime() - 180000), isReplied: false, handlingStatus: null, body: 'How do I sign in?' }),
        KnowledgeMailboxSource: table([{ accountId: 7, enabled: true, knowledgeBaseIds: ['kb-a'] }]),
        KnowledgeQaMessage: table(), KnowledgeGapSignal: table(), EmailCategory: table([{ name: 'account', isActive: true }]),
        DisputeQueryLog: table(),
    };
    return models;
}

module.exports = { NOW, table, fixtures };
