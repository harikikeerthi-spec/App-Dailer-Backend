export interface ParsedContactRow {
  phone: string;
  name?: string;
  externalRef?: string;
  consentSource?: string;
  consentRef?: string;
  consentTimestamp?: string;
  idempotencyKey?: string;
  metadata?: Record<string, string>;
}

/**
 * Lightweight RFC-4180 CSV parser (supports quoted fields, escaped quotes, UTF-8 BOM, CRLF/LF).
 */
export function parseCsvMatrix(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some(cell => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some(cell => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some(cell => cell.length > 0)) rows.push(row);
  return rows;
}

const PHONE_HEADERS = new Set(['phone', 'mobile', 'number', 'phone_number', 'contact', 'tel']);
const NAME_HEADERS = new Set(['name', 'customer_name', 'full_name']);
const REF_HEADERS = new Set(['external_ref', 'ref', 'lead_id', 'customer_id', 'id']);
const CONSENT_SOURCE_HEADERS = new Set(['consent_source', 'consent']);
const CONSENT_REF_HEADERS = new Set(['consent_ref', 'consent_id']);
const CONSENT_TS_HEADERS = new Set(['consent_timestamp', 'consent_at']);
const IDEM_HEADERS = new Set(['idempotency_key']);

/**
 * Parses CSV with headers OR falls back to one phone number per line if no header matches.
 */
export function parseContactsCsv(csvText: string): ParsedContactRow[] {
  const matrix = parseCsvMatrix(csvText);
  if (!matrix.length) return [];

  const normalizedHeaders = matrix[0].map(h => h.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
  const phoneIdx = normalizedHeaders.findIndex(h => PHONE_HEADERS.has(h));

  if (phoneIdx === -1) {
    // Plain newline/comma list of numbers
    return matrix
      .flat()
      .map(s => s.trim())
      .filter(Boolean)
      .map(phone => ({ phone }));
  }

  const nameIdx = normalizedHeaders.findIndex(h => NAME_HEADERS.has(h));
  const refIdx = normalizedHeaders.findIndex(h => REF_HEADERS.has(h));
  const consentSourceIdx = normalizedHeaders.findIndex(h => CONSENT_SOURCE_HEADERS.has(h));
  const consentRefIdx = normalizedHeaders.findIndex(h => CONSENT_REF_HEADERS.has(h));
  const consentTsIdx = normalizedHeaders.findIndex(h => CONSENT_TS_HEADERS.has(h));
  const idemIdx = normalizedHeaders.findIndex(h => IDEM_HEADERS.has(h));

  const reserved = new Set(
    [phoneIdx, nameIdx, refIdx, consentSourceIdx, consentRefIdx, consentTsIdx, idemIdx].filter(i => i >= 0),
  );

  const out: ParsedContactRow[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r];
    const phone = (cells[phoneIdx] || '').trim();
    if (!phone) continue;

    const metadata: Record<string, string> = {};
    normalizedHeaders.forEach((header, idx) => {
      if (!reserved.has(idx) && cells[idx]) metadata[header] = cells[idx];
    });

    out.push({
      phone,
      name: nameIdx >= 0 ? cells[nameIdx] || undefined : undefined,
      externalRef: refIdx >= 0 ? cells[refIdx] || undefined : undefined,
      consentSource: consentSourceIdx >= 0 ? cells[consentSourceIdx] || undefined : undefined,
      consentRef: consentRefIdx >= 0 ? cells[consentRefIdx] || undefined : undefined,
      consentTimestamp: consentTsIdx >= 0 ? cells[consentTsIdx] || undefined : undefined,
      idempotencyKey: idemIdx >= 0 ? cells[idemIdx] || undefined : undefined,
      metadata: Object.keys(metadata).length ? metadata : undefined,
    });
  }
  return out;
}

export function escapeCsvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
