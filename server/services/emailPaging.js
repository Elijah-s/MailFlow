const { createHash } = require('node:crypto');
const { Op, literal } = require('sequelize');

class InvalidCursorError extends Error {}

const unread = { [Op.or]: [{ isRead: false }, { isRead: null }] };

function emailPaging(query, scope, unreadFirst = false) {
    const fingerprint = createHash('sha256').update(JSON.stringify(scope)).digest('base64url');
    const order = [['receivedAt', 'DESC'], ['id', 'DESC']];
    if (unreadFirst) order.unshift([literal('COALESCE("Email"."isRead", FALSE)'), 'ASC']);
    let after;
    if (query.cursor !== undefined) {
        const token = query.cursor;
        try {
            if (typeof token !== 'string' || token.length > 256) throw new InvalidCursorError();
            const bytes = Buffer.from(token, 'base64url');
            const cursor = JSON.parse(bytes.toString());
            const time = new Date(cursor.time);
            if (bytes.toString('base64url') !== token || cursor.scope !== fingerprint
                || !Number.isSafeInteger(cursor.id) || cursor.id <= 0 || time.toISOString() !== cursor.time
                || (unreadFirst && typeof cursor.read !== 'boolean')) throw new InvalidCursorError();
            const older = { [Op.or]: [
                { receivedAt: { [Op.lt]: time } },
                { receivedAt: time, id: { [Op.lt]: cursor.id } },
            ] };
            // Once the unread block ends, every read row follows, regardless of its timestamp.
            after = older;
            if (unreadFirst) {
                after = cursor.read
                    ? { [Op.and]: [{ isRead: true }, older] }
                    : { [Op.or]: [{ isRead: true }, { [Op.and]: [unread, older] }] };
            }
        } catch {
            throw new InvalidCursorError('Invalid cursor');
        }
    }
    const requested = Number.parseInt(query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(1000, Math.max(1, requested)) : 100;
    const offset = after ? 0 : Math.max(0, Number.parseInt(query.offset, 10) || 0);
    const skipCounts = Boolean(after) && query.includeCounts === '0';
    function page(rows, count) {
        const results = rows.slice(0, limit);
        const last = results.at(-1);
        const nextCursor = rows.length > limit ? Buffer.from(JSON.stringify({
            scope: fingerprint, id: last.id, time: new Date(last.receivedAt).toISOString(),
            read: unreadFirst ? Boolean(last.isRead) : undefined,
        })).toString('base64url') : null;
        return { results, ...(skipCounts ? {} : { count }), limit, offset, nextCursor };
    }
    return { order, limit, offset, after, page, skipCounts };
}

module.exports = { emailPaging, InvalidCursorError, unread };
