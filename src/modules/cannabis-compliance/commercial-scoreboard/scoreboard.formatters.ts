/**
 * Pure client-safe formatting, date-cutoff, and room-normalization helpers
 * for Issue #26 (Brockville 3-Room 11-Month Takeover & Buyout Scoreboard +
 * 1-Click Wholesale Lot Spec Sheet).
 *
 * Intentionally avoids Node built-ins and server-only imports so `'use client'`
 * bundles never pull in server-only dependencies (`node:crypto`, `next/headers`).
 */

export const CANONICAL_SCOREBOARD_ROOMS = [
  'ROOM_124',
  'ROOM_115',
  'ROOM_C',
] as const;

export type CanonicalScoreboardRoomCode =
  (typeof CANONICAL_SCOREBOARD_ROOMS)[number];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeRoomCode(
  code: string | null | undefined,
): string | null {
  if (typeof code !== 'string') {
    return null;
  }
  const trimmed = code.trim();
  return trimmed.length > 0 ? trimmed.toUpperCase() : null;
}

export function isValidUtcDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number.parseInt(yearStr ?? '', 10);
  const month = Number.parseInt(monthStr ?? '', 10);
  const day = Number.parseInt(dayStr ?? '', 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Returns the exclusive UTC epoch millisecond boundary for the end of `dateStr`
 * (`YYYY-MM-DD`): `Date.UTC(year, month - 1, day + 1)`.
 * Any timestamp strictly `< cutoffEndExclusiveUtc` falls on or before `dateStr` (UTC).
 */
export function parseUtcDateCutoffEndExclusive(dateStr: string): number {
  if (!isValidUtcDateString(dateStr)) {
    throw new Error(`Invalid UTC calendar date: "${String(dateStr)}".`);
  }
  const [yearStr, monthStr, dayStr] = dateStr.split('-');
  const year = Number.parseInt(yearStr ?? '', 10);
  const month = Number.parseInt(monthStr ?? '', 10);
  const day = Number.parseInt(dayStr ?? '', 10);
  return Date.UTC(year, month - 1, day + 1);
}

function parseDisplayBigInt(value: bigint | string | number): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    return BigInt(Math.trunc(value));
  }
  const trimmed = value.trim();
  return /^-?\d+$/.test(trimmed) ? BigInt(trimmed) : 0n;
}

/**
 * Formats integer tenth-grams (0.1g = 0.0001 kg) as exact `0.0001 kg` string.
 */
export function formatTenthGramsAsKg(
  massTenthGrams: bigint | string | number,
): string {
  const value = parseDisplayBigInt(massTenthGrams);
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  const wholeKg = abs / 10_000n;
  const fracTenThousandths = abs % 10_000n;
  return `${sign}${wholeKg.toString()}.${fracTenThousandths.toString().padStart(4, '0')}`;
}

export function formatTenthGramsAsGrams(
  massTenthGrams: bigint | string | number,
): string {
  const value = parseDisplayBigInt(massTenthGrams);
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  const wholeGrams = abs / 10n;
  const tenths = abs % 10n;
  return `${sign}${wholeGrams.toString()}.${tenths.toString()}`;
}

export function formatCadMinor(amountCadMinor: number): string {
  const sign = amountCadMinor < 0 ? '-' : '';
  const abs = Math.abs(Math.round(amountCadMinor));
  const dollars = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${sign}$${dollars.toLocaleString('en-CA')}.${String(cents).padStart(2, '0')}`;
}

export function formatCostPerGramCad(
  costPerGramCadMinor: number | null,
): string {
  if (costPerGramCadMinor === null) {
    return 'N/A';
  }
  return `${formatCadMinor(costPerGramCadMinor)}/g`;
}

export function formatBpsPct(bps: number | null): string {
  if (bps === null) {
    return 'N/A';
  }
  const sign = bps < 0 ? '-' : '';
  const abs = Math.abs(Math.round(bps));
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${whole}.${String(frac).padStart(2, '0')}%`;
}

export function sanitizeSpecSheetFilenameSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'LOT';
}
