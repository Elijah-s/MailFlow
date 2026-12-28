'use strict';

function compareStableIdentifiers(left, right) {
    const leftValue = String(left || '');
    const rightValue = String(right || '');
    if (/^\d+$/.test(leftValue) && /^\d+$/.test(rightValue)) {
        const difference = BigInt(leftValue) - BigInt(rightValue);
        return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    }
    return leftValue.localeCompare(rightValue);
}

function assignOpaqueIds(records) {
    return [...records].sort((left, right) => {
        const difference = (left.occurredAt ?? Infinity) - (right.occurredAt ?? Infinity);
        if (difference !== 0) return difference;
        return compareStableIdentifiers(left.eventId || left.emailId, right.eventId || right.emailId)
            || left.emailId - right.emailId;
    }).map((record, index) => ({ ...record, opaqueId: `m${String(index + 1).padStart(4, '0')}` }));
}

module.exports = { assignOpaqueIds,  };
