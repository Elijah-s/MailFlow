export type AnnouncementPopupRule = 'daily' | 'session' | 'always' | 'once';

export const ANNOUNCEMENT_STORAGE_KEYS = {
  dailyDate: 'announcement_dismissed_date',
  once: 'announcement_dismissed_once',
  session: 'announcement_dismissed_session',
} as const;

function getTodayISODate() {
  return new Date().toISOString().split('T')[0];
}

export function normalizePopupRule(value: unknown): AnnouncementPopupRule {
  if (value === 'daily' || value === 'session' || value === 'always' || value === 'once') return value;
  return 'daily';
}

export function resetAnnouncementSessionDismissal() {
  sessionStorage.removeItem(ANNOUNCEMENT_STORAGE_KEYS.session);
}

export function dismissAnnouncement(rule: AnnouncementPopupRule) {
  const today = getTodayISODate();
  switch (rule) {
    case 'daily':
      localStorage.setItem(ANNOUNCEMENT_STORAGE_KEYS.dailyDate, today);
      break;
    case 'session':
      sessionStorage.setItem(ANNOUNCEMENT_STORAGE_KEYS.session, 'true');
      break;
    case 'once':
      localStorage.setItem(ANNOUNCEMENT_STORAGE_KEYS.once, 'true');
      break;
    case 'always':
      break;
  }
}

export function isAnnouncementDismissed(rule: AnnouncementPopupRule): boolean {
  const today = getTodayISODate();
  switch (rule) {
    case 'always':
      return false;
    case 'session':
      return Boolean(sessionStorage.getItem(ANNOUNCEMENT_STORAGE_KEYS.session));
    case 'once':
      return Boolean(localStorage.getItem(ANNOUNCEMENT_STORAGE_KEYS.once));
    case 'daily':
    default:
      return localStorage.getItem(ANNOUNCEMENT_STORAGE_KEYS.dailyDate) === today;
  }
}

