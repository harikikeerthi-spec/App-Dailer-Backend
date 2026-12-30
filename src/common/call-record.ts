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
 * Generates a unique random recording filename base (without extension).
 */
export function generateRecordingId(): string {
  return crypto.randomBytes(12).toString('hex');
}

/**
 * Generates a unique random recording filename ending with the given extension (e.g. `a8f3...c91d.wav`).
 */
export function generateRecordingFilename(ext = 'mp3'): string {
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
  return `${generateRecordingId()}.${cleanExt}`;
}

const MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/amr': 'amr',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'audio/3gpp': '3gp',
};

const KNOWN_AUDIO_EXTS = new Set(Object.values(MIME_TO_EXT));

/**
 * Detects the audio file extension from either the filename/URL or HTTP Content-Type header.
 * Prefers a recognized extension from the filename/URL so Android's sometimes-wrong MIME
 * (e.g. reporting `.m4a` as `audio/mpeg`) never mislabels the stored recording.
 */
export function detectAudioExtension(sourceUrl?: string | null, contentType?: string | null): string {
  if (sourceUrl) {
    let candidate = sourceUrl;
    try {
      candidate = new URL(sourceUrl).pathname;
    } catch {
      candidate = sourceUrl.split('?')[0];
    }
    const match = candidate.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      if (KNOWN_AUDIO_EXTS.has(ext)) return ext;
    }
  }
  if (contentType) {
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (MIME_TO_EXT[mime]) return MIME_TO_EXT[mime];
  }
  if (sourceUrl) {
    const match = sourceUrl.split('?')[0].match(/\.([a-z0-9]{2,5})$/i);
    if (match) return match[1].toLowerCase();
  }
  return 'mp3';
}

const EXT_TO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  amr: 'audio/amr',
  flac: 'audio/flac',
  webm: 'audio/webm',
  '3gp': 'audio/3gpp',
};

export function contentTypeForExtension(ext: string, fallback?: string | null): string {
  const clean = ext.replace(/^\./, '').toLowerCase();
  if (EXT_TO_MIME[clean]) return EXT_TO_MIME[clean];
  if (fallback && fallback.trim()) return fallback.split(';')[0].trim();
  return 'application/octet-stream';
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

export interface S3RecordValidationResult {
  valid: boolean;
  issues: string[];
}

/**
 * Strictly validates that an S3 call record matches the required schema:
 * name, dialer, recipient, 24h time (HH:mm), duration (HH:MM:SS), date (DD-MM-YYYY), filename (string|null).
 */
export function validateS3CallRecord(record: Partial<S3CallRecord>): S3RecordValidationResult {
  const issues: string[] = [];

  if (!record.name || typeof record.name !== 'string' || !record.name.trim()) {
    issues.push('name is missing or empty');
  }
  if (!record.dialer || typeof record.dialer !== 'string' || !/^\+?\d{7,15}$/.test(record.dialer.trim())) {
    issues.push(`dialer phone format is invalid (${String(record.dialer ?? '')})`);
  }
  if (
    !record.recipient ||
    typeof record.recipient !== 'string' ||
    !/^\+?\d{7,15}$/.test(record.recipient.trim())
  ) {
    issues.push(`recipient phone format is invalid (${String(record.recipient ?? '')})`);
  }
  if (!record.time || typeof record.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(record.time)) {
    issues.push(`time must be 24-hour HH:mm (${String(record.time ?? '')})`);
  }
  if (!record.duration || typeof record.duration !== 'string' || !/^\d{2,}:[0-5]\d:[0-5]\d$/.test(record.duration)) {
    issues.push(`duration must be HH:MM:SS (${String(record.duration ?? '')})`);
  }
  if (
    !record.date ||
    typeof record.date !== 'string' ||
    !/^(0[1-9]|[12]\d|3[01])-(0[1-9]|1[0-2])-\d{4}$/.test(record.date)
  ) {
    issues.push(`date must be DD-MM-YYYY (${String(record.date ?? '')})`);
  }
  if (
    record.filename !== null &&
    record.filename !== undefined &&
    (typeof record.filename !== 'string' || !/^[a-zA-Z0-9._-]+\.[a-z0-9]{2,5}$/i.test(record.filename))
  ) {
    issues.push(`filename must include a valid file extension (${String(record.filename)})`);
  }

  return { valid: issues.length === 0, issues };
}
