const {
    PROCESSING_EVENT_TYPES,
    isAssignmentEventType,
    isHandlingEventType,
    isResetEventType,
} = require('./processingEvents');
const { isTerminalReplyProcessStatus } = require('./replyProcessing');
const { GROUP_KINDS } = require('../authorization/permissionCatalog');

const BEIJING_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

function toDateKey(value) {
    const date = normalizeDate(value);
    if (!date) return null;
    const parts = BEIJING_DATE_FORMATTER.formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function normalizeDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function isWithinRange(value, start, end) {
    const date = normalizeDate(value);
    if (!date) return false;
    if (start && date < start) return false;
    if (end && date > end) return false;
    return true;
}

function parsePositiveUserId(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
        return null;
    }
    const numeric = Number(value);
    return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function sortEvents(a, b) {
    const left = normalizeDate(a.eventAt)?.getTime() || 0;
    const right = normalizeDate(b.eventAt)?.getTime() || 0;
    if (left !== right) return left - right;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
}

function ensureSet(target, key) {
    if (!target[key]) target[key] = new Set();
    return target[key];
}

function setMapToArrays(setMap) {
    const result = {};
    for (const [key, valueSet] of Object.entries(setMap)) {
        result[key] = [...valueSet];
    }
    return result;
}

function setMapToCounts(setMap) {
    const result = {};
    for (const [key, valueSet] of Object.entries(setMap)) {
        result[key] = valueSet.size;
    }
    return result;
}

function rowLooksCurrentlyHandled(row = {}) {
    return row.isReplied === true
        || row.isReplied === 'true'
        || row.isForwarded === true
        || row.isForwarded === 'true'
        || isTerminalReplyProcessStatus(row.handlingStatus)
        || row.emailStatus === 'resolved';
}

function normalizeGroupKindMap(userGroupKindByUserId) {
    const map = new Map();
    if (!userGroupKindByUserId) return map;
    if (userGroupKindByUserId instanceof Map) {
        for (const [userId, kind] of userGroupKindByUserId.entries()) {
            const parsed = parsePositiveUserId(userId);
            if (parsed !== null && kind) map.set(parsed, String(kind));
        }
        return map;
    }
    for (const [userId, kind] of Object.entries(userGroupKindByUserId)) {
        const parsed = parsePositiveUserId(userId);
        if (parsed !== null && kind) map.set(parsed, String(kind));
    }
    return map;
}

function normalizeGroupHistoryMap(userGroupHistoryByUserId) {
    const map = new Map();
    if (!userGroupHistoryByUserId) return map;
    const entries = userGroupHistoryByUserId instanceof Map
        ? userGroupHistoryByUserId.entries()
        : Object.entries(userGroupHistoryByUserId);
    for (const [userId, rawList] of entries) {
        const parsed = parsePositiveUserId(userId);
        if (parsed === null || !Array.isArray(rawList) || rawList.length === 0) continue;
        const normalized = rawList
            .map(item => {
                const changedAt = normalizeDate(item?.changedAt);
                if (!changedAt) return null;
                return {
                    changedAtMs: changedAt.getTime(),
                    beforeGroupKind: item?.beforeGroupKind ? String(item.beforeGroupKind) : 'unknown',
                    afterGroupKind: item?.afterGroupKind ? String(item.afterGroupKind) : 'unknown',
                };
            })
            .filter(Boolean)
            .sort((left, right) => left.changedAtMs - right.changedAtMs);
        if (normalized.length > 0) {
            map.set(parsed, normalized);
        }
    }
    return map;
}

function isValidResponsibilitySegment(segment) {
    if (!segment || segment.assigneeUserId === null) return false;
    if (segment.groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
        return ['manual', 'auto_close', 'legacy', 'identity_merge'].includes(segment.assignmentKind);
    }
    if (segment.groupKind === GROUP_KINDS.SUPPORT) {
        return segment.assignmentKind === 'manual';
    }
    return false;
}

function isSupportDisplayGroupKind(groupKind) {
    return groupKind === GROUP_KINDS.SUPPORT || groupKind === 'superadmin';
}

function buildAgentProcessingStats({
    ticketRows = [],
    eventRows = [],
    periodStart,
    periodEnd,
    assignableUserIds = [],
    userGroupKindByUserId = null,
    userGroupHistoryByUserId = null,
} = {}) {
    const legacyCustomerServiceSet = new Set(
        (assignableUserIds || []).map(parsePositiveUserId).filter(id => id !== null)
    );
    const groupKindMap = normalizeGroupKindMap(userGroupKindByUserId);
    const groupHistoryMap = normalizeGroupHistoryMap(userGroupHistoryByUserId);

    const resolveUserGroupKind = (userId) => {
        const parsed = parsePositiveUserId(userId);
        if (parsed === null) return null;
        if (groupKindMap.has(parsed)) return groupKindMap.get(parsed);
        if (legacyCustomerServiceSet.has(parsed)) return GROUP_KINDS.CUSTOMER_SERVICE;
        return GROUP_KINDS.SUPPORT;
    };

    const resolveUserGroupKindAt = (userId, atTime) => {
        const parsed = parsePositiveUserId(userId);
        if (parsed === null) return null;
        const history = groupHistoryMap.get(parsed);
        const targetDate = normalizeDate(atTime);
        if (history && history.length > 0 && targetDate) {
            const targetMs = targetDate.getTime();
            for (let index = 0; index < history.length; index += 1) {
                const entry = history[index];
                if (targetMs < entry.changedAtMs) {
                    if (index === 0) {
                        return entry.beforeGroupKind || 'unknown';
                    }
                    return history[index - 1].afterGroupKind || entry.beforeGroupKind || 'unknown';
                }
            }
            return history[history.length - 1].afterGroupKind || 'unknown';
        }
        return resolveUserGroupKind(parsed);
    };

    const resolveHistoricalGroupKind = (userId, atTime, explicitGroupKind = null) => {
        if (explicitGroupKind) return String(explicitGroupKind);
        return resolveUserGroupKindAt(userId, atTime);
    };

    const start = normalizeDate(periodStart);
    const end = normalizeDate(periodEnd);

    const processingStateByTicketId = new Map();
    const eventsByTicketId = new Map();

    const assignedSetByUser = {};
    const completedAssignedSetByUser = {};
    const pendingAssignedSetByUser = {};
    const actualHandledSetByUser = {};

    const csAssignedSetByUser = {};
    const csCompletedAssignedSetByUser = {};
    const csPendingAssignedSetByUser = {};

    const csAssignedTicketIds = new Set();
    const csCompletedAssignedTicketIds = new Set();
    const supportAssignedTicketIds = new Set();
    const supportCompletedAssignedTicketIds = new Set();
    const supportActualHandledTicketIds = new Set();
    const uniqueHandledTicketIds = new Set();

    const latestAssignedAtByTicketId = new Map();
    const effectiveSegmentByTicketId = new Map();
    const handledEventByTicketId = new Map();

    const dailyAssignedTicketSets = new Map();
    const dailyCompletedAssignedTicketSets = new Map();
    const dailyHandledTicketSets = new Map();

    const recordDailyTicket = (map, dateKey, ticketId) => {
        if (!dateKey) return;
        if (!map.has(dateKey)) map.set(dateKey, new Set());
        map.get(dateKey).add(ticketId);
    };

    for (const row of ticketRows || []) {
        const ticketId = parsePositiveUserId(row.ticketId ?? row.id);
        if (ticketId === null) continue;

        processingStateByTicketId.set(ticketId, {
            ticketId,
            emailId: parsePositiveUserId(row.emailId),
            rowAssignee: parsePositiveUserId(row.assignedTo),
            rowAssignedAt: row.assignedAt || null,
            emailStatus: row.emailStatus || null,
            handlingStatus: row.handlingStatus || null,
            isReplied: row.isReplied,
            isForwarded: row.isForwarded,
            currentSegment: null,
            finalHandled: null,
        });
    }

    for (const event of eventRows || []) {
        const ticketId = parsePositiveUserId(event.ticketId);
        if (ticketId === null || !processingStateByTicketId.has(ticketId)) continue;
        if (!eventsByTicketId.has(ticketId)) {
            eventsByTicketId.set(ticketId, []);
        }
        eventsByTicketId.get(ticketId).push(event);
    }

    for (const [ticketId, state] of processingStateByTicketId.entries()) {
        const events = [...(eventsByTicketId.get(ticketId) || [])].sort(sortEvents);
        const firstAssignEvent = events.find(event => isAssignmentEventType(event.eventType)) || null;

        let currentSegment = null;
        if (!firstAssignEvent) {
            if (state.rowAssignee !== null) {
                currentSegment = {
                    assigneeUserId: state.rowAssignee,
                    assignedAt: state.rowAssignedAt,
                    assignmentKind: 'legacy',
                    groupKind: resolveHistoricalGroupKind(state.rowAssignee, state.rowAssignedAt),
                    isMerged: false,
                };
            }
        } else {
            const initialPrevAssignee = parsePositiveUserId(firstAssignEvent.metadata?.previousAssigneeId);
            if (initialPrevAssignee !== null) {
                const preservesRowAssignedAt = (
                    firstAssignEvent.eventType === PROCESSING_EVENT_TYPES.UNASSIGNED
                    || firstAssignEvent.metadata?.assignmentKind === 'identity_merge'
                    || firstAssignEvent.metadata?.source === 'user_merge'
                );
                currentSegment = {
                    assigneeUserId: initialPrevAssignee,
                    assignedAt: preservesRowAssignedAt ? state.rowAssignedAt : null,
                    assignmentKind: 'legacy',
                    groupKind: resolveHistoricalGroupKind(
                        initialPrevAssignee,
                        preservesRowAssignedAt ? (state.rowAssignedAt || firstAssignEvent.eventAt) : firstAssignEvent.eventAt,
                        firstAssignEvent.metadata?.previousAssigneeGroupKind
                    ),
                    isMerged: false,
                };
            }
        }

        let finalHandled = null;

        for (const event of events) {
            const eventAt = normalizeDate(event.eventAt);
            if (!eventAt) continue;

            if (isAssignmentEventType(event.eventType)) {
                if (event.eventType === PROCESSING_EVENT_TYPES.UNASSIGNED) {
                    currentSegment = null;
                } else if (
                    event.metadata?.assignmentKind === 'identity_merge'
                    || event.metadata?.source === 'user_merge'
                ) {
                    const nextAssignee = parsePositiveUserId(event.metadata?.assigneeId);
                    if (nextAssignee !== null) {
                        const prevAssignee = parsePositiveUserId(event.metadata?.previousAssigneeId);
                        const originAssignedAt = currentSegment?.assignedAt ?? state.rowAssignedAt ?? null;
                        const originGroupKind = currentSegment?.groupKind
                            || event.metadata?.previousAssigneeGroupKind
                            || (prevAssignee !== null ? resolveUserGroupKindAt(prevAssignee, originAssignedAt || event.eventAt) : null)
                            || event.metadata?.assigneeGroupKind
                            || resolveUserGroupKindAt(nextAssignee, event.eventAt);
                        const originAssignmentKind = currentSegment?.assignmentKind || 'legacy';
                        currentSegment = {
                            assigneeUserId: nextAssignee,
                            assignedAt: originAssignedAt,
                            assignmentKind: originAssignmentKind,
                            groupKind: originGroupKind,
                            isMerged: true,
                        };
                    } else {
                        currentSegment = null;
                    }
                } else {
                    const nextAssignee = parsePositiveUserId(event.metadata?.assigneeId);
                    if (nextAssignee !== null) {
                        const isAutoClose = (
                            event.metadata?.assignmentKind === 'auto_close'
                            || event.metadata?.source === 'close_auto_assign'
                        );
                        const nextAssignmentKind = isAutoClose
                            ? 'auto_close'
                            : (event.metadata?.assignmentKind
                                || (event.metadata?.assigneeGroupKind ? 'manual' : 'legacy'));
                        const nextGroupKind = resolveHistoricalGroupKind(
                            nextAssignee,
                            event.eventAt,
                            event.metadata?.assigneeGroupKind || event.metadata?.actorGroupKind
                        );
                        currentSegment = {
                            assigneeUserId: nextAssignee,
                            assignedAt: event.eventAt,
                            assignmentKind: nextAssignmentKind,
                            groupKind: nextGroupKind,
                            isMerged: false,
                        };
                    } else {
                        currentSegment = null;
                    }
                }
                continue;
            }

            if (isResetEventType(event.eventType)) {
                if (
                    event.eventType === PROCESSING_EVENT_TYPES.RESTORED_FROM_SPAM
                    && finalHandled
                    && rowLooksCurrentlyHandled(state)
                ) {
                    continue;
                }
                finalHandled = null;
                if (currentSegment !== null) {
                    currentSegment = {
                        ...currentSegment,
                        assignedAt: event.eventAt,
                        isMerged: false,
                    };
                }
                continue;
            }

            if (isHandlingEventType(event.eventType)) {
                const actorUserId = parsePositiveUserId(event.actorUserId);
                const actorGroupKind = resolveHistoricalGroupKind(
                    actorUserId,
                    event.eventAt,
                    event.metadata?.actorGroupKind
                );
                const frozenSegment = isValidResponsibilitySegment(currentSegment)
                    ? {
                        ...currentSegment,
                        assignedAt: currentSegment.assignedAt
                            || (currentSegment.isMerged ? null : event.eventAt),
                    }
                    : null;

                finalHandled = {
                    actorUserId,
                    actorGroupKind,
                    // A second handling event can change the handler, but only a reset releases ownership.
                    segment: finalHandled ? finalHandled.segment : frozenSegment,
                    eventType: event.eventType,
                    handledAt: event.eventAt,
                };
            }
        }

        processingStateByTicketId.set(ticketId, {
            ...state,
            currentSegment,
            finalHandled,
        });
    }

    for (const [ticketId, state] of processingStateByTicketId.entries()) {
        const finalHandled = state.finalHandled;

        if (finalHandled) {
            const segment = finalHandled.segment;
            const ownerUserId = segment?.assigneeUserId ?? null;
            const ownerGroupKind = segment?.groupKind ?? null;
            const frozenAssignedAt = segment?.assignedAt ?? null;

            handledEventByTicketId.set(ticketId, {
                actorUserId: finalHandled.actorUserId,
                actorGroupKind: finalHandled.actorGroupKind,
                ownerUserId,
                ownerGroupKind,
                assignedAt: frozenAssignedAt,
                eventAt: finalHandled.handledAt,
                eventType: finalHandled.eventType,
            });

            if (segment) {
                effectiveSegmentByTicketId.set(ticketId, segment);
                if (frozenAssignedAt) {
                    latestAssignedAtByTicketId.set(ticketId, frozenAssignedAt);
                }
            }

            if (segment && isWithinRange(frozenAssignedAt, start, end)) {
                const ownerUserKey = String(ownerUserId);
                ensureSet(assignedSetByUser, ownerUserKey).add(ticketId);
                ensureSet(completedAssignedSetByUser, ownerUserKey).add(ticketId);

                if (ownerGroupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
                    csAssignedTicketIds.add(ticketId);
                    csCompletedAssignedTicketIds.add(ticketId);
                    ensureSet(csAssignedSetByUser, ownerUserKey).add(ticketId);
                    ensureSet(csCompletedAssignedSetByUser, ownerUserKey).add(ticketId);
                } else if (ownerGroupKind === GROUP_KINDS.SUPPORT) {
                    supportAssignedTicketIds.add(ticketId);
                    supportCompletedAssignedTicketIds.add(ticketId);
                }

                const assignedDateKey = toDateKey(frozenAssignedAt);
                recordDailyTicket(dailyAssignedTicketSets, assignedDateKey, ticketId);
                recordDailyTicket(dailyCompletedAssignedTicketSets, assignedDateKey, ticketId);
            }

            if (isWithinRange(finalHandled.handledAt, start, end)) {
                uniqueHandledTicketIds.add(ticketId);
                const handledDateKey = toDateKey(finalHandled.handledAt);
                recordDailyTicket(dailyHandledTicketSets, handledDateKey, ticketId);

                if (finalHandled.actorUserId !== null) {
                    const actorUserKey = String(finalHandled.actorUserId);
                    ensureSet(actualHandledSetByUser, actorUserKey).add(ticketId);
                    if (isSupportDisplayGroupKind(finalHandled.actorGroupKind)) {
                        supportActualHandledTicketIds.add(ticketId);
                    }
                }
            }
            continue;
        }

        const pendingSegment = state.currentSegment;
        if (pendingSegment?.assignedAt) {
            latestAssignedAtByTicketId.set(ticketId, pendingSegment.assignedAt);
        }
        if (isValidResponsibilitySegment(pendingSegment)) {
            effectiveSegmentByTicketId.set(ticketId, pendingSegment);
            if (!isWithinRange(pendingSegment.assignedAt, start, end)) continue;

            const ownerUserKey = String(pendingSegment.assigneeUserId);
            ensureSet(assignedSetByUser, ownerUserKey).add(ticketId);
            ensureSet(pendingAssignedSetByUser, ownerUserKey).add(ticketId);

            if (pendingSegment.groupKind === GROUP_KINDS.CUSTOMER_SERVICE) {
                csAssignedTicketIds.add(ticketId);
                ensureSet(csAssignedSetByUser, ownerUserKey).add(ticketId);
                ensureSet(csPendingAssignedSetByUser, ownerUserKey).add(ticketId);
            } else if (pendingSegment.groupKind === GROUP_KINDS.SUPPORT) {
                supportAssignedTicketIds.add(ticketId);
            }

            const assignedDateKey = toDateKey(pendingSegment.assignedAt);
            recordDailyTicket(dailyAssignedTicketSets, assignedDateKey, ticketId);
        }
    }

    const assignedTicketIdsByUserId = setMapToArrays(assignedSetByUser);
    const completedAssignedTicketIdsByUserId = setMapToArrays(completedAssignedSetByUser);
    const pendingAssignedTicketIdsByUserId = setMapToArrays(pendingAssignedSetByUser);
    const actualHandledTicketIdsByUserId = setMapToArrays(actualHandledSetByUser);

    const assignedTicketCountByUserId = setMapToCounts(assignedSetByUser);
    const completedAssignedTicketCountByUserId = setMapToCounts(completedAssignedSetByUser);
    const pendingAssignedTicketCountByUserId = setMapToCounts(pendingAssignedSetByUser);
    const actualHandledTicketCountByUserId = setMapToCounts(actualHandledSetByUser);

    const customerServiceAssignedTicketCountByUserId = setMapToCounts(csAssignedSetByUser);
    const customerServiceCompletedAssignedTicketCountByUserId = setMapToCounts(csCompletedAssignedSetByUser);
    const customerServicePendingAssignedTicketCountByUserId = setMapToCounts(csPendingAssignedSetByUser);

    // Backwards-compatible handledTicketIdsByUserId / handledTicketCountByUserId:
    // customer-service users keep completedAssigned (|C|), non-CS users keep actualHandled (|H|).
    const allUserKeys = new Set([
        ...Object.keys(assignedSetByUser),
        ...Object.keys(completedAssignedSetByUser),
        ...Object.keys(pendingAssignedSetByUser),
        ...Object.keys(actualHandledSetByUser),
    ]);
    const handledTicketIdsByUserId = {};
    const handledTicketCountByUserId = {};
    for (const userKey of allUserKeys) {
        const kind = resolveUserGroupKind(userKey);
        const ids = kind === GROUP_KINDS.CUSTOMER_SERVICE
            ? (completedAssignedTicketIdsByUserId[userKey] || [])
            : (actualHandledTicketIdsByUserId[userKey] || []);
        if (ids.length > 0) {
            handledTicketIdsByUserId[userKey] = ids;
            handledTicketCountByUserId[userKey] = ids.length;
        }
    }

    const sortDaily = (map, valueField) => Array.from(map.entries())
        .map(([date, ticketSet]) => ({ date, [valueField]: ticketSet.size }))
        .sort((a, b) => a.date.localeCompare(b.date));

    const dailyAssigned = sortDaily(dailyAssignedTicketSets, 'assigned');
    const dailyCompletedAssigned = sortDaily(dailyCompletedAssignedTicketSets, 'completedAssigned');
    const dailyHandled = sortDaily(dailyHandledTicketSets, 'handled');

    const totals = {
        assigned: csAssignedTicketIds.size + supportAssignedTicketIds.size,
        completedAssigned: csCompletedAssignedTicketIds.size + supportCompletedAssignedTicketIds.size,
        pendingAssigned: (csAssignedTicketIds.size - csCompletedAssignedTicketIds.size)
            + (supportAssignedTicketIds.size - supportCompletedAssignedTicketIds.size),
        customerServiceAssigned: csAssignedTicketIds.size,
        customerServiceCompletedAssigned: csCompletedAssignedTicketIds.size,
        supportAssigned: supportAssignedTicketIds.size,
        supportCompletedAssigned: supportCompletedAssignedTicketIds.size,
        supportActualHandled: supportActualHandledTicketIds.size,
        uniqueHandled: uniqueHandledTicketIds.size,
    };

    return {
        assignedTicketIdsByUserId,
        completedAssignedTicketIdsByUserId,
        pendingAssignedTicketIdsByUserId,
        actualHandledTicketIdsByUserId,
        handledTicketIdsByUserId,
        assignedTicketCountByUserId,
        completedAssignedTicketCountByUserId,
        pendingAssignedTicketCountByUserId,
        actualHandledTicketCountByUserId,
        handledTicketCountByUserId,
        customerServiceAssignedTicketCountByUserId,
        customerServiceCompletedAssignedTicketCountByUserId,
        customerServicePendingAssignedTicketCountByUserId,
        effectiveSegmentByTicketId,
        handledEventByTicketId,
        latestAssignedAtByTicketId,
        dailyAssigned,
        dailyCompletedAssigned,
        dailyHandled,
        totals,
    };
}

module.exports = {
    buildAgentProcessingStats,
};
