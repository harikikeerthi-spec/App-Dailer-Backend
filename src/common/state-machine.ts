import { AttemptStatus, CampaignStatus } from './types';

const ATTEMPT_RANK: Record<AttemptStatus, number> = {
  initiating: 1,
  ringing: 2,
  answered: 3,
  hangup_pending: 4,
  hangup_failed: 5,
  completed: 6,
  no_answer: 6,
  busy: 6,
  failed: 6,
  interrupted: 6,
};

export const TERMINAL_ATTEMPT_STATUSES: ReadonlySet<AttemptStatus> = new Set([
  'completed',
  'no_answer',
  'busy',
  'failed',
  'interrupted',
]);

/**
 * Ensures provider webhooks arriving twice or out of order never regress a call attempt.
 */
export function canTransitionAttempt(current: AttemptStatus, next: AttemptStatus): boolean {
  if (current === next) return false;
  if (TERMINAL_ATTEMPT_STATUSES.has(current)) return false;
  // Once we are trying to hang up, only hangup_failed or a terminal status may replace it.
  if (current === 'hangup_pending') {
    return next === 'hangup_failed' || TERMINAL_ATTEMPT_STATUSES.has(next);
  }
  return ATTEMPT_RANK[next] >= ATTEMPT_RANK[current];
}

export function canStartCampaign(status: CampaignStatus): boolean {
  return status === 'draft';
}

export function canResumeCampaign(status: CampaignStatus): boolean {
  return status === 'stopped';
}

export function canStopCampaign(status: CampaignStatus): boolean {
  return status === 'running';
}

export function isWithinCallingHours(
  startHour: number,
  endHour: number,
  timezone = 'Asia/Kolkata',
  now: Date = new Date(),
): { allowed: boolean; currentHour: number } {
  const currentHour = Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      hourCycle: 'h23',
      timeZone: timezone,
    }).format(now),
  );
  return {
    allowed: currentHour >= startHour && currentHour < endHour,
    currentHour,
  };
}
