import * as crypto from 'crypto';

export interface S3CallRecord {
  name: string;
  dialer: string;
  recipient: string;
  time: string;      // 24-hour HH:mm (IST / configured timezone)
  duration: string;  // HH:MM:SS
  date: string;      // DD-MM-YYYY
  filename: string | null;
}

/**
 * Formats a Date into { date: "DD-MM-YYYY", time: "HH:mm" } (24-hour format) in the given timezone.
 */
export function formatCallDateTime(
  at: Date,
  timezone = 'Asia/Kolkata',
): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).formatToParts(at);

  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00';
  return {
    date: `${get('day')}-${get('month')}-${get('year')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/**
 * Formats seconds as "HH:MM:SS" (e.g., 159 -> "00:02:39").
 */
export function formatDurationHms(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  return [hrs, mins, secs].map(v => String(v).padStart(2, '0')).join(':');
}

/**
 * Generates a unique random recording filename ending with `.mp3` (e.g. `a8f3...c91d.mp3`).
 */
export function generateRecordingFilename(ext = 'mp3'): string {
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
  return `${crypto.randomBytes(12).toString('hex')}.${cleanExt}`;
}

/**
 * Builds the exact call record JSON format saved to Amazon S3:
 * {
 *   "name": "manohar",
 *   "dialer": "+91698741235",
 *   "recipient": "+917894561230",
 *   "time": "19:59",
 *   "duration": "00:02:39",
 *   "date": "27-12-2026",
 *   "filename": "abc123.mp3"
 * }
 */
export function buildS3CallRecord(input: {
  name: string;
  dialer: string;
  recipient: string;
  startedAt: Date;
  durationSeconds: number;
  filename?: string | null;
  timezone?: string;
}): S3CallRecord {
  const { date, time } = formatCallDateTime(input.startedAt, input.timezone || 'Asia/Kolkata');
  return {
    name: input.name.trim() || 'Unknown',
    dialer: input.dialer,
    recipient: input.recipient,
    time,
    duration: formatDurationHms(input.durationSeconds),
    date,
    filename: input.filename ?? null,
  };
}
