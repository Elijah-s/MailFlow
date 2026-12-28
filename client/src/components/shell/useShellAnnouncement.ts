import { isAnnouncementDismissed, normalizePopupRule } from '../../utils/announcementDismissal';
import { useCallback, useEffect, useState } from 'react';
import { getAuthHeaders } from '../../api/shared';
import type { Announcement } from '../AnnouncementModal';
import { isAbortError } from './folderHelpers';

export function useShellAnnouncement() {
    const [showAnnouncement, setShowAnnouncement] = useState(false);
    const [forceShowAnnouncement, setForceShowAnnouncement] = useState(false); // For manual open
    const [hasUnreadAnnouncement, setHasUnreadAnnouncement] = useState(false);
    const [announcementData, setAnnouncementData] = useState<Announcement | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        let showTimer: number | null = null;

        // Check for unread announcement once and reuse payload in AnnouncementModal
        const checkAnnouncement = async () => {
            try {
                const res = await fetch('/api/announcement', {
                    headers: getAuthHeaders(),
                    signal: controller.signal,
                });
                if (!res.ok || controller.signal.aborted) return;

                const raw = (await res.json()) as Announcement;
                if (controller.signal.aborted) return;

                if (controller.signal.aborted) return;

                const popupRule = normalizePopupRule(raw.popupRule);
                const normalized: Announcement = { ...raw, popupRule };
                setAnnouncementData(normalized);

                const today = new Date().toISOString().split('T')[0];
                const withinDateRange = (!normalized.startDate || today >= normalized.startDate)
                    && (!normalized.endDate || today <= normalized.endDate);

                if (normalized.enabled && normalized.sections?.length > 0 && withinDateRange && !isAnnouncementDismissed(popupRule)) {
                    setHasUnreadAnnouncement(true);
                    // Delay showing modal to allow app to settle
                    showTimer = window.setTimeout(() => {
                        if (!controller.signal.aborted) {
                            setShowAnnouncement(true);
                        }
                    }, 1000);
                }
            } catch (error) {
                if (controller.signal.aborted || isAbortError(error)) return;
                console.error('Failed to check announcement:', error);
            }
        };

        void checkAnnouncement();
        return () => {
            controller.abort();
            if (showTimer !== null) {
                window.clearTimeout(showTimer);
            }
        };
    }, []);

    const openAnnouncement = useCallback(() => {
        setForceShowAnnouncement(true);
        setShowAnnouncement(true);
    }, []);

    const closeAnnouncement = useCallback(() => {
        setShowAnnouncement(false);
        setForceShowAnnouncement(false);
        setHasUnreadAnnouncement(false);
    }, []);

    return {
        showAnnouncement,
        forceShowAnnouncement,
        hasUnreadAnnouncement,
        announcementData,
        openAnnouncement,
        closeAnnouncement,
    };
}
