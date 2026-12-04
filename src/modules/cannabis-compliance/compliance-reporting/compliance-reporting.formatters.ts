/**
 * Pure client-safe formatting and UTC reporting-period helpers for Issue #25
 * (`FR-CAN-04`) Compliance UI and server contracts.
 *
 * Intentionally avoids Node built-ins and server-only imports so `'use client'`
 * bundles never pull in server-only dependencies (`node:crypto`, `next/headers`).
 */

export function getCurrentUtcReportingPeriod(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

export function formatTenthGramsAsGrams(massTenthGrams: bigint): string {
  const sign = massTenthGrams < 0n ? '-' : '';
  const abs = massTenthGrams < 0n ? -massTenthGrams : massTenthGrams;
  const whole = abs / 10n;
  const tenths = abs % 10n;
  return `${sign}${whole.toString()}.${tenths.toString()}`;
}

export function formatCadMinorToDollars(amountCadMinor: bigint): string {
  const sign = amountCadMinor < 0n ? '-' : '';
  const abs = amountCadMinor < 0n ? -amountCadMinor : amountCadMinor;
  const dollars = abs / 100n;
  const cents = abs % 100n;
  return `${sign}${dollars.toString()}.${cents.toString().padStart(2, '0')}`;
}

export function formatBpsToPercentString(bps: number | null): string {
  if (bps === null) {
    return '';
  }
  const sign = bps < 0 ? '-' : '';
  const abs = Math.abs(bps);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  return `${sign}${whole}.${String(frac).padStart(2, '0')}%`;
}
