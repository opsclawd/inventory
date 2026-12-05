import QRCode from 'qrcode';
import sharp from 'sharp';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import type { PricingAndCompliancePolicy } from '@/core/ports';
import {
  assertCapability,
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import { isValidUuid } from '@/modules/shared-ops/auth/auth.contracts';
import { validatePublicMediaOrigin } from '@/modules/shared-ops/storage';
import {
  assertScoreboardReadCapability,
  CommercialScoreboardError,
  type GeneratedLotSpecSheet,
  type LotSpecSheetBlockingReason,
  type LotSpecSheetInput,
  type LotSpecSheetReleaseStatus,
  resolveCommercialScoreboardPolicy,
  type ScoreboardLabCoaRecord,
  type ScoreboardLotRecord,
  type ScoreboardRepository,
} from './scoreboard.contracts';
import {
  formatBpsPct,
  formatTenthGramsAsGrams,
  formatTenthGramsAsKg,
  normalizeRoomCode,
  sanitizeSpecSheetFilenameSegment,
} from './scoreboard.formatters';

export const SPEC_SHEET_PAGE_WIDTH_PT = 612 as const;
export const SPEC_SHEET_PAGE_HEIGHT_PT = 792 as const;

const LOWERCASE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANONICAL_PUBLIC_MEDIA_PATH_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?:media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp|lot-photos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

const HELVETICA_CHAR_WIDTHS: Readonly<Record<number, number>> = {
  32: 278, 33: 278, 34: 355, 35: 556, 36: 556, 37: 889, 38: 667, 39: 191,
  40: 333, 41: 333, 42: 389, 43: 584, 44: 278, 45: 333, 46: 278, 47: 278,
  48: 556, 49: 556, 50: 556, 51: 556, 52: 556, 53: 556, 54: 556, 55: 556,
  56: 556, 57: 556, 58: 278, 59: 278, 60: 584, 61: 584, 62: 584, 63: 556,
  64: 1015, 65: 667, 66: 667, 67: 722, 68: 722, 69: 667, 70: 611, 71: 778,
  72: 722, 73: 278, 74: 500, 75: 667, 76: 556, 77: 833, 78: 722, 79: 778,
  80: 667, 81: 778, 82: 722, 83: 667, 84: 611, 85: 722, 86: 667, 87: 944,
  88: 667, 89: 667, 90: 611, 91: 278, 92: 278, 93: 278, 94: 469, 95: 556,
  96: 333, 97: 556, 98: 556, 99: 500, 100: 556, 101: 556, 102: 278, 103: 556,
  104: 556, 105: 222, 106: 222, 107: 500, 108: 222, 109: 833, 110: 556, 111: 556,
  112: 556, 113: 556, 114: 333, 115: 500, 116: 278, 117: 556, 118: 500, 119: 722,
  120: 500, 121: 500, 122: 500, 123: 334, 124: 260, 125: 334, 126: 584,
};

function fmtPt(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(3).replace(/\.?0+$/, '');
}

function toPrintableAscii(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 32 && code <= 126) {
      out += text[i]!;
    } else if (code === 8804) {
      out += '<=';
    } else if (code === 8805) {
      out += '>=';
    } else if (code === 8211 || code === 8212) {
      out += '-';
    } else if (code === 177) {
      out += '+/-';
    } else {
      out += ' ';
    }
  }
  return out;
}

function escapePdfLiteral(text: string): string {
  return toPrintableAscii(text)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function measureHelveticaWidthPt(
  text: string,
  fontSizePt: number,
  bold = false,
): number {
  const ascii = toPrintableAscii(text);
  let units = 0;
  for (let i = 0; i < ascii.length; i += 1) {
    units += HELVETICA_CHAR_WIDTHS[ascii.charCodeAt(i)] ?? 556;
  }
  return (units / 1000) * fontSizePt * (bold ? 1.06 : 1.0);
}

function wrapTextLines(
  text: string,
  maxWidthPt: number,
  fontSizePt: number,
  bold = false,
): string[] {
  const clean = toPrintableAscii(text).trim();
  if (clean.length === 0) {
    return [''];
  }
  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (measureHelveticaWidthPt(candidate, fontSizePt, bold) <= maxWidthPt) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      lines.push(current);
      current = '';
    }
    if (measureHelveticaWidthPt(word, fontSizePt, bold) <= maxWidthPt) {
      current = word;
    } else {
      let chunk = '';
      for (const ch of word) {
        if (measureHelveticaWidthPt(chunk + ch, fontSizePt, bold) <= maxWidthPt) {
          chunk += ch;
        } else {
          if (chunk.length > 0) {
            lines.push(chunk);
          }
          chunk = ch;
        }
      }
      current = chunk;
    }
  }
  if (current.length > 0) {
    lines.push(current);
  }
  return lines;
}

function formatUtcIsoDate(date: Date | null): string {
  if (!date) {
    return 'Pending';
  }
  return date.toISOString().slice(0, 10);
}

function formatCoaPanelStatus(val: boolean | null): 'PASS' | 'FAIL' | 'PENDING' {
  if (val === true) return 'PASS';
  if (val === false) return 'FAIL';
  return 'PENDING';
}

/**
 * Evaluates exhaustive compliance release gating for wholesale lot spec sheets.
 * Conditional invariant: `releaseStatus === 'DRAFT_NOT_RELEASED' <=> blockingReasons.length > 0`.
 */
export function evaluateLotSpecSheetReleaseStatus(
  lot: Pick<
    ScoreboardLotRecord,
    'complianceHold' | 'pathogenStatus' | 'qapReleasedAt'
  >,
  latestCoa: Pick<
    ScoreboardLabCoaRecord,
    'coaStorageKey' | 'microbialPass' | 'heavyMetalsPass' | 'pesticidesPass'
  > | null,
): {
  readonly releaseStatus: LotSpecSheetReleaseStatus;
  readonly blockingReasons: readonly LotSpecSheetBlockingReason[];
} {
  const blockingReasons: LotSpecSheetBlockingReason[] = [];

  if (lot.complianceHold) {
    blockingReasons.push('LOT_COMPLIANCE_HOLD_ACTIVE');
  }
  if (lot.pathogenStatus === 'QUARANTINED_POSITIVE') {
    blockingReasons.push('MOTHER_PATHOGEN_QUARANTINED');
  }
  if (
    !latestCoa ||
    typeof latestCoa.coaStorageKey !== 'string' ||
    latestCoa.coaStorageKey.trim().length === 0
  ) {
    blockingReasons.push('LAB_COA_MISSING');
  } else {
    if (
      latestCoa.microbialPass === false ||
      latestCoa.heavyMetalsPass === false ||
      latestCoa.pesticidesPass === false
    ) {
      blockingReasons.push('LAB_COA_PANEL_FAILED');
    }
    if (latestCoa.microbialPass === null) {
      blockingReasons.push('LAB_COA_MICROBIAL_PENDING');
    }
  }
  if (lot.qapReleasedAt === null) {
    blockingReasons.push('QAP_RELEASE_PENDING');
  }

  return {
    releaseStatus:
      blockingReasons.length === 0 ? 'RELEASED' : 'DRAFT_NOT_RELEASED',
    blockingReasons,
  };
}

/**
 * Strictly validates public R2 macro flower photo URLs (`https://<origin>/{organizationId}/media/{uuid}.webp`).
 * Rejects private `evidence/` keys, cross-tenant UUIDs, non-HTTPS protocols, query/fragment parameters,
 * traversal tokens, and untrusted origins with fail-closed `422 INVALID_PUBLIC_MEDIA_URL`.
 */
export function validatePublicMacroPhotoUrls(
  urls: readonly string[],
  organizationId: string,
  options?: { readonly publicMediaOrigin?: string },
): readonly string[] {
  const normalizedOrgId = organizationId.trim().toLowerCase();
  if (!LOWERCASE_UUID_RE.test(normalizedOrgId)) {
    throw new CommercialScoreboardError(
      'INVALID_PUBLIC_MEDIA_URL',
      'organizationId must be a valid UUID when validating public macro photo URLs.',
    );
  }

  let requiredOrigin: string | null = null;
  const rawOrigin =
    options?.publicMediaOrigin ??
    (typeof process !== 'undefined' &&
    typeof process.env?.R2_PUBLIC_MEDIA_BASE_URL === 'string' &&
    process.env.R2_PUBLIC_MEDIA_BASE_URL.trim().length > 0
      ? process.env.R2_PUBLIC_MEDIA_BASE_URL
      : undefined);

  if (rawOrigin !== undefined) {
    try {
      requiredOrigin = validatePublicMediaOrigin(rawOrigin);
    } catch (err) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        err instanceof Error
          ? err.message
          : 'Configured public media origin is invalid.',
      );
    }
  }

  const seen = new Set<string>();
  const validated: string[] = [];

  for (const rawUrl of urls) {
    if (
      typeof rawUrl !== 'string' ||
      rawUrl.length === 0 ||
      rawUrl.trim() !== rawUrl ||
      CONTROL_CHARS_RE.test(rawUrl)
    ) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        'Macro photo URL must be a non-empty trimmed HTTPS URL without control characters.',
      );
    }
    if (
      rawUrl.includes('..') ||
      rawUrl.includes('/./') ||
      rawUrl.endsWith('/.') ||
      rawUrl.includes('\\') ||
      rawUrl.includes('%') ||
      rawUrl.includes('?') ||
      rawUrl.includes('#')
    ) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Unsafe characters or traversal tokens detected in macro photo URL: "${rawUrl}".`,
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Malformed macro photo URL: "${rawUrl}".`,
      );
    }

    if (parsed.protocol !== 'https:') {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Macro photo URL must use https:// protocol: "${rawUrl}".`,
      );
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Macro photo URL must not contain credentials, query strings, or fragments: "${rawUrl}".`,
      );
    }
    if (requiredOrigin !== null && parsed.origin !== requiredOrigin) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Macro photo URL origin "${parsed.origin}" does not match configured public media origin "${requiredOrigin}".`,
      );
    }

    if (parsed.pathname.includes('//')) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Non-canonical path segments in macro photo URL: "${rawUrl}".`,
      );
    }

    const relativePath = parsed.pathname.startsWith('/')
      ? parsed.pathname.slice(1)
      : parsed.pathname;

    if (
      relativePath.includes('evidence/') ||
      relativePath.startsWith('evidence') ||
      /^[0-9a-f-]{36}\/(?:coa|pcp|destruction|expenses)\//.test(relativePath)
    ) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Private evidence storage path cannot be exposed on wholesale spec sheets: "${rawUrl}".`,
      );
    }

    const match = CANONICAL_PUBLIC_MEDIA_PATH_RE.exec(relativePath);
    if (!match) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Macro photo URL must follow canonical https://<origin>/{organizationId}/(media/{uuid}.webp|lot-photos/{lotId}/{uuid}) format: "${rawUrl}".`,
      );
    }
    const urlOrgId = match[1]!;
    if (urlOrgId !== normalizedOrgId) {
      throw new CommercialScoreboardError(
        'INVALID_PUBLIC_MEDIA_URL',
        `Cross-tenant macro photo URL rejected for organization "${normalizedOrgId}".`,
      );
    }

    const canonicalUrl = `${parsed.origin}/${relativePath}`;
    if (!seen.has(canonicalUrl)) {
      seen.add(canonicalUrl);
      validated.push(canonicalUrl);
    }
  }

  return validated;
}

interface HorizontalRun {
  readonly row: number;
  readonly startCol: number;
  readonly length: number;
}

interface EncodedQrMatrix {
  readonly size: number;
  readonly runs: readonly HorizontalRun[];
}

function encodeQrMatrix(payload: string): EncodedQrMatrix {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const size = qr.modules.size;
  const runs: HorizontalRun[] = [];
  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      if (qr.modules.get(row, col) === 1) {
        const startCol = col;
        while (col < size && qr.modules.get(row, col) === 1) {
          col += 1;
        }
        runs.push({ row, startCol, length: col - startCol });
      } else {
        col += 1;
      }
    }
  }
  return { size, runs };
}

interface JpegDimensions {
  readonly width: number;
  readonly height: number;
}

function parseJpegDimensions(bytes: Uint8Array): JpegDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segLen = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (segLen < 2 || offset + 2 + segLen > bytes.length) {
      break;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 9 <= bytes.length) {
        const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      break;
    }
    offset += 2 + segLen;
  }
  return null;
}

export interface GenerateLotSpecSheetOptions {
  readonly allowDraftWatermark?: boolean;
  readonly publicMediaOrigin?: string;
  readonly jpegImages?: ReadonlyArray<{
    readonly url: string;
    readonly bytes: Uint8Array;
  }>;
}

interface LinkAnnotationRect {
  readonly url: string;
  readonly x1: number;
  readonly y1Pdf: number;
  readonly x2: number;
  readonly y2Pdf: number;
}

function pdfY(svgY: number): number {
  return SPEC_SHEET_PAGE_HEIGHT_PT - svgY;
}

function buildLotSpecSheetRenderData(
  input: LotSpecSheetInput,
  validatedPhotos: readonly string[],
  releaseStatus: LotSpecSheetReleaseStatus,
  blockingReasons: readonly LotSpecSheetBlockingReason[],
  isDraftWatermark: boolean,
) {
  const targetMoistureBps = input.targetCureMoisturePctBps ?? 1150;
  const availableKg = formatTenthGramsAsKg(input.netMassTenthGrams);
  const availableGrams = formatTenthGramsAsGrams(input.netMassTenthGrams);
  const roomDisplay = normalizeRoomCode(input.roomCode) ?? 'UNASSIGNED';
  const chopDate = formatUtcIsoDate(input.harvestChopAt);
  const cureDate = formatUtcIsoDate(input.cureCompletedAt);
  const qapDate = formatUtcIsoDate(input.qapReleasedAt);
  const coa = input.latestCoa;

  const thcDisplay = coa ? formatBpsPct(coa.thcPctBps) : 'N/A';
  const terpDisplay = coa ? formatBpsPct(coa.terpenePctBps) : 'N/A';
  const moistureDisplay = coa
    ? `${formatBpsPct(coa.moisturePctBps)} (Target ${formatBpsPct(targetMoistureBps)})`
    : `N/A (Target ${formatBpsPct(targetMoistureBps)})`;
  const microbialBadge: 'PASS' | 'FAIL' | 'PENDING' | 'MISSING' = coa
    ? formatCoaPanelStatus(coa.microbialPass)
    : 'MISSING';
  const heavyMetalsBadge: 'PASS' | 'FAIL' | 'PENDING' | 'MISSING' = coa
    ? formatCoaPanelStatus(coa.heavyMetalsPass)
    : 'MISSING';
  const pesticidesBadge: 'PASS' | 'FAIL' | 'PENDING' | 'MISSING' = coa
    ? formatCoaPanelStatus(coa.pesticidesPass)
    : 'MISSING';

  return {
    availableKg,
    availableGrams,
    roomDisplay,
    chopDate,
    cureDate,
    qapDate,
    thcDisplay,
    terpDisplay,
    moistureDisplay,
    microbialBadge,
    heavyMetalsBadge,
    pesticidesBadge,
    coaLabName: coa?.labName ?? 'Pending CoA',
    coaCertNumber: coa?.coaCertificateNumber ?? 'N/A',
    coaTestedAt: coa ? formatUtcIsoDate(coa.testedAt) : 'Pending',
    licenceDisplay: input.healthCanadaLicenseNumber ?? 'Pending Licence #',
    statusBadgeLabel:
      releaseStatus === 'RELEASED'
        ? 'RELEASED FOR B2B WHOLESALE'
        : 'DRAFT / NOT RELEASED',
    blockingSummary:
      blockingReasons.length > 0 ? blockingReasons.join(', ') : 'NONE',
    validatedPhotos,
    isDraftWatermark,
    qr: encodeQrMatrix(input.lotBarcode),
  };
}

function buildLotSpecSheetPdfBytes(
  input: LotSpecSheetInput,
  renderData: ReturnType<typeof buildLotSpecSheetRenderData>,
  jpegImages?: ReadonlyArray<{ readonly url: string; readonly bytes: Uint8Array }>,
): Uint8Array {
  const cmds: string[] = [];
  const linkAnnotations: LinkAnnotationRect[] = [];
  const marginX = 36;
  const contentWidth = SPEC_SHEET_PAGE_WIDTH_PT - marginX * 2;

  // White page background
  cmds.push(
    `1 1 1 rg 0 0 ${SPEC_SHEET_PAGE_WIDTH_PT} ${SPEC_SHEET_PAGE_HEIGHT_PT} re f`,
  );

  // Header Banner (top 84pt)
  const headerTopSvgY = 28;
  const headerHeight = 82;
  const headerFill = renderData.isDraftWatermark
    ? '0.52 0.09 0.09'
    : '0.08 0.32 0.18';
  cmds.push(
    `${headerFill} rg ${marginX} ${fmtPt(pdfY(headerTopSvgY + headerHeight))} ${contentWidth} ${headerHeight} re f`,
  );
  cmds.push(
    `BT /F2 17 Tf 1 1 1 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(headerTopSvgY + 28))} Tm (${escapePdfLiteral('WHOLESALE FLOWER LOT SPEC SHEET')}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10 Tf 0.92 0.97 0.93 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(headerTopSvgY + 46))} Tm (${escapePdfLiteral(`${input.organizationName} | Health Canada Licence: ${renderData.licenceDisplay}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F2 10 Tf 1 1 1 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(headerTopSvgY + 66))} Tm (${escapePdfLiteral(`STATUS: ${renderData.statusBadgeLabel}`)}) Tj ET`,
  );

  // QR Box on top-right
  const qrBoxSize = 72;
  const qrBoxX = SPEC_SHEET_PAGE_WIDTH_PT - marginX - qrBoxSize - 6;
  const qrBoxTopSvgY = headerTopSvgY + 5;
  cmds.push(
    `1 1 1 rg ${fmtPt(qrBoxX)} ${fmtPt(pdfY(qrBoxTopSvgY + qrBoxSize))} ${qrBoxSize} ${qrBoxSize} re f`,
  );
  const qrPad = 6;
  const qrCoreSize = qrBoxSize - qrPad * 2;
  const modSize = qrCoreSize / renderData.qr.size;
  cmds.push('0 0 0 rg');
  for (const run of renderData.qr.runs) {
    const rx = qrBoxX + qrPad + run.startCol * modSize;
    const rySvg = qrBoxTopSvgY + qrPad + run.row * modSize;
    cmds.push(
      `${fmtPt(rx)} ${fmtPt(pdfY(rySvg + modSize))} ${fmtPt(run.length * modSize)} ${fmtPt(modSize)} re f`,
    );
  }

  // Section 1: Lot Identity & Availability Box
  let cursorSvgY = 128;
  const sec1Height = 136;
  cmds.push(
    `0.97 0.98 0.99 rg ${marginX} ${fmtPt(pdfY(cursorSvgY + sec1Height))} ${contentWidth} ${sec1Height} re f`,
  );
  cmds.push(
    `0.75 w 0.12 0.16 0.23 RG ${marginX} ${fmtPt(pdfY(cursorSvgY + sec1Height))} ${contentWidth} ${sec1Height} re S`,
  );

  cmds.push(
    `BT /F2 15 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 24))} Tm (${escapePdfLiteral(`Cultivar / Strain: ${input.strainName}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10 Tf 0.2 0.25 0.33 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 42))} Tm (${escapePdfLiteral(`Lineage: ${input.strainLineage ?? 'Proprietary House Genetics'} | Room: ${renderData.roomDisplay} | Stage: ${input.lotStage}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F2 12 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 66))} Tm (${escapePdfLiteral(`Lot Barcode: ${input.lotBarcode}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F2 12 Tf 0.08 0.32 0.18 rg 1 0 0 1 ${marginX + 270} ${fmtPt(pdfY(cursorSvgY + 66))} Tm (${escapePdfLiteral(`Available Net Mass: ${renderData.availableKg} kg (${renderData.availableGrams} g)`)}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10 Tf 0.12 0.16 0.23 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 90))} Tm (${escapePdfLiteral(`Harvest / Chop Date: ${renderData.chopDate}   |   Cure Completed: ${renderData.cureDate}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10 Tf 0.12 0.16 0.23 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 110))} Tm (${escapePdfLiteral(`QAP Release Date: ${renderData.qapDate}   |   Pathogen Status: ${input.pathogenStatus}`)}) Tj ET`,
  );

  // Section 2: Lab Certificate of Analysis (CoA)
  cursorSvgY = 282;
  const sec2Height = 166;
  cmds.push(
    `1 1 1 rg ${marginX} ${fmtPt(pdfY(cursorSvgY + sec2Height))} ${contentWidth} ${sec2Height} re f`,
  );
  cmds.push(
    `0.75 w 0.12 0.16 0.23 RG ${marginX} ${fmtPt(pdfY(cursorSvgY + sec2Height))} ${contentWidth} ${sec2Height} re S`,
  );
  cmds.push(
    `BT /F2 12 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 22))} Tm (${escapePdfLiteral('LABORATORY CERTIFICATE OF ANALYSIS (CoA)')}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10 Tf 0.2 0.25 0.33 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 42))} Tm (${escapePdfLiteral(`Accredited Lab: ${renderData.coaLabName}   |   CoA Cert #: ${renderData.coaCertNumber}   |   Tested: ${renderData.coaTestedAt}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F2 12 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 70))} Tm (${escapePdfLiteral(`Total THC: ${renderData.thcDisplay}     Total Terpenes: ${renderData.terpDisplay}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F1 10.5 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 92))} Tm (${escapePdfLiteral(`Cure Moisture: ${renderData.moistureDisplay}`)}) Tj ET`,
  );

  // Panel pass badges
  const badges: Array<{ label: string; status: 'PASS' | 'FAIL' | 'PENDING' }> = [
    { label: 'Microbials', status: renderData.microbialBadge === 'MISSING' ? 'PENDING' : renderData.microbialBadge },
    { label: 'Heavy Metals', status: renderData.heavyMetalsBadge === 'MISSING' ? 'PENDING' : renderData.heavyMetalsBadge },
    { label: 'Pesticides', status: renderData.pesticidesBadge === 'MISSING' ? 'PENDING' : renderData.pesticidesBadge },
  ];
  const badgeW = 162;
  const badgeH = 34;
  const badgeSvgY = cursorSvgY + 114;
  for (let i = 0; i < badges.length; i += 1) {
    const b = badges[i]!;
    const bx = marginX + 14 + i * (badgeW + 14);
    const bg =
      b.status === 'PASS'
        ? '0.86 0.99 0.90'
        : b.status === 'FAIL'
          ? '0.99 0.89 0.89'
          : '0.99 0.95 0.78';
    const fg =
      b.status === 'PASS'
        ? '0.08 0.32 0.18'
        : b.status === 'FAIL'
          ? '0.60 0.11 0.11'
          : '0.57 0.25 0.05';
    cmds.push(`${bg} rg ${bx} ${fmtPt(pdfY(badgeSvgY + badgeH))} ${badgeW} ${badgeH} re f`);
    cmds.push(`0.75 w ${fg} RG ${bx} ${fmtPt(pdfY(badgeSvgY + badgeH))} ${badgeW} ${badgeH} re S`);
    cmds.push(
      `BT /F2 9.5 Tf ${fg} rg 1 0 0 1 ${bx + 10} ${fmtPt(pdfY(badgeSvgY + 21))} Tm (${escapePdfLiteral(`${b.label}: ${b.status}`)}) Tj ET`,
    );
  }

  // Section 3: Macro Flower Photos (Verified Public R2 Media)
  cursorSvgY = 466;
  const sec3Height = 196;
  cmds.push(
    `0.97 0.98 0.99 rg ${marginX} ${fmtPt(pdfY(cursorSvgY + sec3Height))} ${contentWidth} ${sec3Height} re f`,
  );
  cmds.push(
    `0.75 w 0.12 0.16 0.23 RG ${marginX} ${fmtPt(pdfY(cursorSvgY + sec3Height))} ${contentWidth} ${sec3Height} re S`,
  );
  cmds.push(
    `BT /F2 11 Tf 0.06 0.09 0.16 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 22))} Tm (${escapePdfLiteral(`MACRO FLOWER MEDIA (PUBLIC VERIFIED R2 ASSETS: ${renderData.validatedPhotos.length})`)}) Tj ET`,
  );

  // Optional embedded JPEG XObjects
  const embeddedJpegs: Array<{
    readonly alias: string;
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
  }> = [];

  if (renderData.validatedPhotos.length === 0) {
    cmds.push(
      `BT /F1 10 Tf 0.28 0.33 0.41 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(cursorSvgY + 48))} Tm (${escapePdfLiteral('No macro flower photographs attached to this lot record.')}) Tj ET`,
    );
  } else {
    let lineY = cursorSvgY + 46;
    const maxListed = Math.min(renderData.validatedPhotos.length, 4);
    for (let i = 0; i < maxListed; i += 1) {
      const photoUrl = renderData.validatedPhotos[i]!;
      const label = `Photo ${i + 1}: ${photoUrl}`;
      const wrapped = wrapTextLines(label, contentWidth - 28, 8.5, false);
      const startLineY = lineY;
      for (const ln of wrapped) {
        cmds.push(
          `BT /F1 8.5 Tf 0.08 0.30 0.62 rg 1 0 0 1 ${marginX + 14} ${fmtPt(pdfY(lineY))} Tm (${escapePdfLiteral(ln)}) Tj ET`,
        );
        lineY += 12;
      }
      linkAnnotations.push({
        url: photoUrl,
        x1: marginX + 14,
        y1Pdf: pdfY(lineY - 2),
        x2: marginX + contentWidth - 14,
        y2Pdf: pdfY(startLineY - 10),
      });
      lineY += 4;

      const matchingJpeg = jpegImages?.find((img) => img.url === photoUrl);
      if (matchingJpeg && embeddedJpegs.length < 2) {
        const dims = parseJpegDimensions(matchingJpeg.bytes);
        if (dims) {
          const alias = `Im${embeddedJpegs.length + 1}`;
          embeddedJpegs.push({
            alias,
            bytes: matchingJpeg.bytes,
            width: dims.width,
            height: dims.height,
          });
        }
      }
    }

    if (embeddedJpegs.length > 0) {
      const thumbW = 90;
      const thumbH = 56;
      const thumbSvgY = cursorSvgY + 130;
      for (let i = 0; i < embeddedJpegs.length; i += 1) {
        const img = embeddedJpegs[i]!;
        const tx = marginX + 14 + i * (thumbW + 14);
        cmds.push(
          `q ${thumbW} 0 0 ${thumbH} ${tx} ${fmtPt(pdfY(thumbSvgY + thumbH))} cm /${img.alias} Do Q`,
        );
      }
    }
  }

  // Footer
  const footerSvgY = 684;
  cmds.push(
    `BT /F1 8.5 Tf 0.28 0.33 0.41 rg 1 0 0 1 ${marginX} ${fmtPt(pdfY(footerSvgY))} Tm (${escapePdfLiteral(`Compliance Release Status: ${renderData.statusBadgeLabel} | Blocking Reasons: ${renderData.blockingSummary}`)}) Tj ET`,
  );
  cmds.push(
    `BT /F1 8.5 Tf 0.28 0.33 0.41 rg 1 0 0 1 ${marginX} ${fmtPt(pdfY(footerSvgY + 14))} Tm (${escapePdfLiteral('B2B Wholesale Distribution Spec Sheet - SOR/2025-43 & SOR/2025-45 Compliant Record (Private R2 CoA Keys Redacted)')}) Tj ET`,
  );

  // Diagonal red watermark when draft
  if (renderData.isDraftWatermark) {
    cmds.push('q 0.82 0.12 0.12 rg');
    const cos = 0.7071;
    const sin = 0.7071;
    cmds.push(
      `BT /F2 42 Tf ${fmtPt(cos)} ${fmtPt(sin)} ${fmtPt(-sin)} ${fmtPt(cos)} 145 250 Tm (DRAFT / NOT RELEASED) Tj ET`,
    );
    cmds.push('Q');
  }

  const contentStream = `${cmds.join('\n')}\n`;
  const contentByteLen = Buffer.byteLength(contentStream, 'latin1');

  // Object allocation:
  // 1: Catalog
  // 2: Pages
  // 3: F1 Helvetica
  // 4: F2 Helvetica-Bold
  // 5: Page 1
  // 6: Content stream
  // 7..: Link annotations + Image XObjects
  const bodies: Buffer[] = [];
  let nextObjId = 7;

  const annotIds: number[] = [];
  for (const link of linkAnnotations) {
    const id = nextObjId++;
    annotIds.push(id);
    const objStr = `<< /Type /Annot /Subtype /Link /Rect [${fmtPt(link.x1)} ${fmtPt(link.y1Pdf)} ${fmtPt(link.x2)} ${fmtPt(link.y2Pdf)}] /Border [0 0 0] /A << /S /URI /URI (${escapePdfLiteral(link.url)}) >> >>`;
    bodies[id] = Buffer.from(objStr, 'latin1');
  }

  const xObjectEntries: string[] = [];
  for (const img of embeddedJpegs) {
    const id = nextObjId++;
    xObjectEntries.push(`/${img.alias} ${id} 0 R`);
    const header = Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.bytes.byteLength} >>\nstream\n`,
      'latin1',
    );
    const footer = Buffer.from('\nendstream', 'latin1');
    bodies[id] = Buffer.concat([header, Buffer.from(img.bytes), footer]);
  }

  const totalObjects = nextObjId - 1;
  const xObjDict =
    xObjectEntries.length > 0
      ? ` /XObject << ${xObjectEntries.join(' ')} >>`
      : '';
  const annotsArray =
    annotIds.length > 0
      ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]`
      : '';

  bodies[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  bodies[2] = Buffer.from(
    '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
    'latin1',
  );
  bodies[3] = Buffer.from(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    'latin1',
  );
  bodies[4] = Buffer.from(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    'latin1',
  );
  bodies[5] = Buffer.from(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${SPEC_SHEET_PAGE_WIDTH_PT} ${SPEC_SHEET_PAGE_HEIGHT_PT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xObjDict} >>${annotsArray} /Contents 6 0 R >>`,
    'latin1',
  );
  bodies[6] = Buffer.from(
    `<< /Length ${contentByteLen} >>\nstream\n${contentStream}endstream`,
    'latin1',
  );

  const chunks: Buffer[] = [];
  const offsets: number[] = [0];
  let byteCursor = 0;

  const pushBuf = (buf: Buffer): void => {
    chunks.push(buf);
    byteCursor += buf.byteLength;
  };

  pushBuf(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1'));

  for (let objId = 1; objId <= totalObjects; objId += 1) {
    offsets[objId] = byteCursor;
    pushBuf(Buffer.from(`${objId} 0 obj\n`, 'latin1'));
    pushBuf(bodies[objId]!);
    pushBuf(Buffer.from('\nendobj\n', 'latin1'));
  }

  const xrefStart = byteCursor;
  pushBuf(Buffer.from(`xref\n0 ${totalObjects + 1}\n`, 'latin1'));
  pushBuf(Buffer.from('0000000000 65535 f \n', 'latin1'));
  for (let objId = 1; objId <= totalObjects; objId += 1) {
    const off = String(offsets[objId]!).padStart(10, '0');
    pushBuf(Buffer.from(`${off} 00000 n \n`, 'latin1'));
  }
  pushBuf(
    Buffer.from(
      `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
      'latin1',
    ),
  );

  return new Uint8Array(Buffer.concat(chunks));
}

function buildLotSpecSheetSvg(
  input: LotSpecSheetInput,
  renderData: ReturnType<typeof buildLotSpecSheetRenderData>,
): string {
  const headerColor = renderData.isDraftWatermark ? '#851717' : '#14532D';
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="8.5in" height="11in" viewBox="0 0 ${SPEC_SHEET_PAGE_WIDTH_PT} ${SPEC_SHEET_PAGE_HEIGHT_PT}" data-lot-barcode="${escapeXml(input.lotBarcode)}" data-release-status="${renderData.isDraftWatermark ? 'DRAFT_NOT_RELEASED' : 'RELEASED'}">`,
    `  <rect x="0" y="0" width="${SPEC_SHEET_PAGE_WIDTH_PT}" height="${SPEC_SHEET_PAGE_HEIGHT_PT}" fill="#FFFFFF" />`,
    `  <rect x="36" y="28" width="540" height="82" fill="${headerColor}" />`,
    `  <text x="50" y="56" font-family="Helvetica, Arial, sans-serif" font-size="17" font-weight="bold" fill="#FFFFFF">WHOLESALE FLOWER LOT SPEC SHEET</text>`,
    `  <text x="50" y="74" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#EBF7EE">${escapeXml(input.organizationName)} | Health Canada Licence: ${escapeXml(renderData.licenceDisplay)}</text>`,
    `  <text x="50" y="94" font-family="Helvetica, Arial, sans-serif" font-size="10" font-weight="bold" fill="#FFFFFF">STATUS: ${escapeXml(renderData.statusBadgeLabel)}</text>`,
    `  <rect x="498" y="33" width="72" height="72" fill="#FFFFFF" />`,
    '  <g fill="#000000" shape-rendering="crispEdges">',
  ];

  const modSize = 60 / renderData.qr.size;
  for (const run of renderData.qr.runs) {
    const rx = 504 + run.startCol * modSize;
    const ry = 39 + run.row * modSize;
    lines.push(
      `    <rect x="${fmtPt(rx)}" y="${fmtPt(ry)}" width="${fmtPt(run.length * modSize)}" height="${fmtPt(modSize)}" />`,
    );
  }
  lines.push('  </g>');

  lines.push(
    `  <rect x="36" y="128" width="540" height="136" fill="#F8FAFC" stroke="#1E293B" stroke-width="1" />`,
    `  <text x="50" y="152" font-family="Helvetica, Arial, sans-serif" font-size="15" font-weight="bold" fill="#0F172A">Cultivar / Strain: ${escapeXml(input.strainName)}</text>`,
    `  <text x="50" y="170" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#334155">Lineage: ${escapeXml(input.strainLineage ?? 'Proprietary House Genetics')} | Room: ${escapeXml(renderData.roomDisplay)} | Stage: ${escapeXml(input.lotStage)}</text>`,
    `  <text x="50" y="194" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="bold" fill="#0F172A">Lot Barcode: ${escapeXml(input.lotBarcode)}</text>`,
    `  <text x="306" y="194" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="bold" fill="#14532D">Available Net Mass: ${escapeXml(renderData.availableKg)} kg (${escapeXml(renderData.availableGrams)} g)</text>`,
    `  <text x="50" y="218" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#1E293B">Harvest / Chop Date: ${escapeXml(renderData.chopDate)} | Cure Completed: ${escapeXml(renderData.cureDate)}</text>`,
    `  <text x="50" y="238" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#1E293B">QAP Release Date: ${escapeXml(renderData.qapDate)} | Pathogen Status: ${escapeXml(input.pathogenStatus)}</text>`,
    `  <rect x="36" y="282" width="540" height="166" fill="#FFFFFF" stroke="#1E293B" stroke-width="1" />`,
    `  <text x="50" y="304" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="bold" fill="#0F172A">LABORATORY CERTIFICATE OF ANALYSIS (CoA)</text>`,
    `  <text x="50" y="324" font-family="Helvetica, Arial, sans-serif" font-size="10" fill="#334155">Accredited Lab: ${escapeXml(renderData.coaLabName)} | CoA Cert #: ${escapeXml(renderData.coaCertNumber)} | Tested: ${escapeXml(renderData.coaTestedAt)}</text>`,
    `  <text x="50" y="352" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="bold" fill="#0F172A">Total THC: ${escapeXml(renderData.thcDisplay)} | Total Terpenes: ${escapeXml(renderData.terpDisplay)}</text>`,
    `  <text x="50" y="374" font-family="Helvetica, Arial, sans-serif" font-size="10.5" fill="#0F172A">Cure Moisture: ${escapeXml(renderData.moistureDisplay)}</text>`,
    `  <text x="50" y="416" font-family="Helvetica, Arial, sans-serif" font-size="10" font-weight="bold" fill="#0F172A">Microbials: ${escapeXml(renderData.microbialBadge)} | Heavy Metals: ${escapeXml(renderData.heavyMetalsBadge)} | Pesticides: ${escapeXml(renderData.pesticidesBadge)}</text>`,
    `  <text x="36" y="684" font-family="Helvetica, Arial, sans-serif" font-size="8.5" fill="#475569">Compliance Release Status: ${escapeXml(renderData.statusBadgeLabel)} | Blocking Reasons: ${escapeXml(renderData.blockingSummary)}</text>`,
  );

  if (renderData.isDraftWatermark) {
    lines.push(
      `  <text x="306" y="420" text-anchor="middle" transform="rotate(-35 306 420)" font-family="Helvetica, Arial, sans-serif" font-size="42" font-weight="bold" fill="#D11E1E" fill-opacity="0.35">DRAFT / NOT RELEASED</text>`,
    );
  }

  lines.push('</svg>');
  return lines.join('\n');
}

function buildLotSpecSheetHtml(
  input: LotSpecSheetInput,
  renderData: ReturnType<typeof buildLotSpecSheetRenderData>,
): string {
  const photoCardsHtml =
    renderData.validatedPhotos.length === 0
      ? '<p style="color:#475569;">No macro flower photographs attached to this lot record.</p>'
      : `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">${renderData.validatedPhotos
          .map(
            (url, idx) =>
              `<figure style="margin:0;border:1px solid #CBD5E1;border-radius:8px;padding:8px;background:#FFFFFF;"><img src="${escapeHtml(url)}" alt="Macro flower photo ${idx + 1} for ${escapeHtml(input.lotBarcode)}" style="width:100%;height:180px;object-fit:cover;border-radius:4px;" /><figcaption style="font-size:12px;color:#334155;margin-top:6px;">Macro Photo ${idx + 1}</figcaption></figure>`,
          )
          .join('')}</div>`;

  const watermarkHtml = renderData.isDraftWatermark
    ? `<div data-watermark="DRAFT_NOT_RELEASED" style="position:fixed;top:45%;left:50%;transform:translate(-50%,-50%) rotate(-32deg);font-size:48px;font-weight:900;color:rgba(185,28,28,0.28);border:6px solid rgba(185,28,28,0.28);padding:12px 24px;pointer-events:none;z-index:999;">DRAFT / NOT RELEASED</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Wholesale Lot Spec Sheet — ${escapeHtml(input.lotBarcode)}</title>
  <style>
    @media print { body { margin: 0; } .no-print { display: none; } }
    body { font-family: system-ui, -apple-system, sans-serif; color: #0F172A; background: #F8FAFC; margin: 0; padding: 24px; }
    .sheet { max-width: 820px; margin: 0 auto; background: #FFFFFF; border: 2px solid #0F172A; border-radius: 10px; overflow: hidden; }
    .hdr { background: ${renderData.isDraftWatermark ? '#851717' : '#14532D'}; color: #FFFFFF; padding: 20px 24px; }
    .sec { padding: 18px 24px; border-top: 1px solid #E2E8F0; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 6px; font-weight: 800; font-size: 13px; border: 1px solid #0F172A; }
  </style>
</head>
<body>
  ${watermarkHtml}
  <main class="sheet">
    <header class="hdr">
      <h1 style="margin:0 0 6px;font-size:22px;">WHOLESALE FLOWER LOT SPEC SHEET</h1>
      <div style="font-size:14px;">${escapeHtml(input.organizationName)} | Health Canada Licence: ${escapeHtml(renderData.licenceDisplay)}</div>
      <div style="margin-top:8px;font-weight:800;">STATUS: ${escapeXml(renderData.statusBadgeLabel)}</div>
    </header>
    <section class="sec">
      <h2 style="margin:0 0 10px;font-size:18px;">Cultivar / Strain: ${escapeHtml(input.strainName)}</h2>
      <div class="grid">
        <div><strong>Lot Barcode:</strong> ${escapeHtml(input.lotBarcode)}</div>
        <div><strong>Available Net Mass:</strong> ${escapeHtml(renderData.availableKg)} kg (${escapeHtml(renderData.availableGrams)} g)</div>
        <div><strong>Lineage:</strong> ${escapeHtml(input.strainLineage ?? 'Proprietary House Genetics')}</div>
        <div><strong>Room / Stage:</strong> ${escapeHtml(renderData.roomDisplay)} / ${escapeHtml(input.lotStage)}</div>
        <div><strong>Harvest / Chop Date:</strong> ${escapeHtml(renderData.chopDate)}</div>
        <div><strong>Cure Completed:</strong> ${escapeHtml(renderData.cureDate)}</div>
        <div><strong>QAP Release Date:</strong> ${escapeHtml(renderData.qapDate)}</div>
        <div><strong>Pathogen Status:</strong> ${escapeHtml(input.pathogenStatus)}</div>
      </div>
    </section>
    <section class="sec">
      <h2 style="margin:0 0 10px;font-size:16px;">Laboratory Certificate of Analysis (CoA)</h2>
      <div class="grid">
        <div><strong>Accredited Lab:</strong> ${escapeHtml(renderData.coaLabName)}</div>
        <div><strong>CoA Cert #:</strong> ${escapeHtml(renderData.coaCertNumber)}</div>
        <div><strong>Tested Date:</strong> ${escapeHtml(renderData.coaTestedAt)}</div>
        <div><strong>Total THC:</strong> ${escapeHtml(renderData.thcDisplay)}</div>
        <div><strong>Total Terpenes:</strong> ${escapeHtml(renderData.terpDisplay)}</div>
        <div><strong>Cure Moisture:</strong> ${escapeHtml(renderData.moistureDisplay)}</div>
      </div>
      <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;">
        <span class="badge">Microbials: ${escapeHtml(renderData.microbialBadge)}</span>
        <span class="badge">Heavy Metals: ${escapeHtml(renderData.heavyMetalsBadge)}</span>
        <span class="badge">Pesticides: ${escapeHtml(renderData.pesticidesBadge)}</span>
      </div>
    </section>
    <section class="sec">
      <h2 style="margin:0 0 10px;font-size:16px;">Macro Flower Photos</h2>
      ${photoCardsHtml}
    </section>
    <footer class="sec" style="font-size:12px;color:#475569;">
      Compliance Release Status: ${escapeHtml(renderData.statusBadgeLabel)} | Blocking Reasons: ${escapeHtml(renderData.blockingSummary)}
    </footer>
  </main>
</body>
</html>`;
}

/**
 * Pure deterministic generator producing US Letter `%PDF-1.4` bytes, printable HTML,
 * and vector SVG for B2B wholesale cannabis flower lot distribution.
 */
export function generateWholesaleLotSpecSheet(
  input: LotSpecSheetInput,
  options: GenerateLotSpecSheetOptions = {},
): GeneratedLotSpecSheet {
  const validatedMacroPhotoUrls = validatePublicMacroPhotoUrls(
    input.macroPhotoUrls,
    input.organizationId,
    { publicMediaOrigin: options.publicMediaOrigin },
  );

  const { releaseStatus, blockingReasons } = evaluateLotSpecSheetReleaseStatus(
    {
      complianceHold: input.complianceHold,
      pathogenStatus: input.pathogenStatus,
      qapReleasedAt: input.qapReleasedAt,
    },
    input.latestCoa,
  );

  if (releaseStatus !== 'RELEASED' && options.allowDraftWatermark !== true) {
    throw new CommercialScoreboardError(
      'LOT_SPEC_SHEET_NOT_RELEASED',
      `Lot "${input.lotBarcode}" is not released for wholesale B2B distribution (${blockingReasons.join(', ')}).`,
      {
        lotId: input.lotId,
        lotBarcode: input.lotBarcode,
        releaseStatus,
        blockingReasons,
      },
    );
  }

  const isDraftWatermark = releaseStatus !== 'RELEASED';
  const renderData = buildLotSpecSheetRenderData(
    input,
    validatedMacroPhotoUrls,
    releaseStatus,
    blockingReasons,
    isDraftWatermark,
  );

  const pdfBytes = buildLotSpecSheetPdfBytes(
    input,
    renderData,
    options.jpegImages,
  );
  const htmlContent = buildLotSpecSheetHtml(input, renderData);
  const svgContent = buildLotSpecSheetSvg(input, renderData);

  const safeBarcode = sanitizeSpecSheetFilenameSegment(input.lotBarcode);
  const draftSuffix = isDraftWatermark ? '-DRAFT' : '';
  const suggestedFilename = `${safeBarcode}${draftSuffix}-spec-sheet.pdf`;

  return {
    lotId: input.lotId,
    lotBarcode: input.lotBarcode,
    releaseStatus,
    blockingReasons,
    isDraftWatermark,
    validatedMacroPhotoUrls,
    pdfBytes,
    htmlContent,
    svgContent,
    suggestedFilename,
  };
}

export type LotSpecSheetPhotoLoader = (params: {
  readonly session: AuthSessionContext;
  readonly organizationId: string;
  readonly url: string;
  readonly storageKey: string;
}) => Promise<Uint8Array | null>;

/**
 * Normalizes any supported image bytes (JPEG/PNG/WebP) into a baseline RGB JPEG
 * thumbnail suitable for PDF `/Filter /DCTDecode` XObject embedding, stripping EXIF.
 */
export async function convertPhotoBytesToBaselineJpeg(
  rawBytes: Uint8Array,
): Promise<Uint8Array | null> {
  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
    return null;
  }
  try {
    const jpegBuffer = await sharp(rawBytes)
      .rotate()
      .resize({
        width: 600,
        height: 375,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 82, progressive: false })
      .toBuffer();
    return new Uint8Array(jpegBuffer);
  } catch {
    return null;
  }
}

export interface LotSpecSheetServiceDeps {
  readonly repository: ScoreboardRepository;
  readonly getPolicyForOrg?: (
    organizationId: string,
    orgPolicyJson: unknown,
  ) => Promise<PricingAndCompliancePolicy>;
  readonly publicMediaOrigin?: string;
  readonly photoLoader?: LotSpecSheetPhotoLoader;
}

export class LotSpecSheetService {
  private readonly repository: ScoreboardRepository;
  private readonly customGetPolicyForOrg?: (
    organizationId: string,
    orgPolicyJson: unknown,
  ) => Promise<PricingAndCompliancePolicy>;
  private readonly publicMediaOrigin?: string;
  private readonly photoLoader?: LotSpecSheetPhotoLoader;

  public constructor(deps: LotSpecSheetServiceDeps) {
    this.repository = deps.repository;
    this.customGetPolicyForOrg = deps.getPolicyForOrg;
    this.publicMediaOrigin = deps.publicMediaOrigin;
    this.photoLoader = deps.photoLoader;
  }

  public async generateForLot(
    session: AuthSessionContext,
    params: {
      readonly lotId: string;
      readonly allowDraft?: boolean;
    },
  ): Promise<GeneratedLotSpecSheet> {
    const accessMode = assertScoreboardReadCapability(session);
    if (params.allowDraft === true) {
      if (accessMode !== 'FULL') {
        assertCapability(session, 'FR-CAN-04:read');
      }
    }

    if (!isValidUuid(params.lotId)) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        'lotId must be a valid UUID.',
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const source = await this.repository.withTenantTransaction(
      tenantCtx,
      async (tx) =>
        tx.loadLotSpecSheetSource(
          tenantCtx.organizationId,
          params.lotId.toLowerCase(),
        ),
    );

    if (!source) {
      throw new CommercialScoreboardError(
        'LOT_NOT_FOUND',
        `CannabisLot "${params.lotId}" not found in organization "${tenantCtx.organizationId}".`,
      );
    }

    const policy = this.customGetPolicyForOrg
      ? await this.customGetPolicyForOrg(
          tenantCtx.organizationId,
          source.organization.policyConfigJson,
        )
      : await new JsonPolicyConfigAdapter({
          readOrganizationPolicy: async (orgId) => ({
            organizationId: orgId,
            policyConfigJson: source.organization.policyConfigJson,
          }),
        }).getPolicyForOrg(tenantCtx.organizationId);

    const scoreboardPolicy = resolveCommercialScoreboardPolicy(policy);

    let jpegImages:
      | { readonly url: string; readonly bytes: Uint8Array }[]
      | undefined;
    if (this.photoLoader && source.lot.macroPhotoUrls.length > 0) {
      const validatedUrls = validatePublicMacroPhotoUrls(
        source.lot.macroPhotoUrls,
        source.organization.id,
        { publicMediaOrigin: this.publicMediaOrigin },
      );
      const loadedJpegs: { readonly url: string; readonly bytes: Uint8Array }[] = [];
      for (const url of validatedUrls.slice(0, 2)) {
        const storageKey = new URL(url).pathname.slice(1);
        const rawBytes = await this.photoLoader({
          session,
          organizationId: source.organization.id,
          url,
          storageKey,
        });
        if (rawBytes) {
          const jpegBytes = await convertPhotoBytesToBaselineJpeg(rawBytes);
          if (jpegBytes) {
            loadedJpegs.push({ url, bytes: jpegBytes });
          }
        }
      }
      if (loadedJpegs.length > 0) {
        jpegImages = loadedJpegs;
      }
    }

    return generateWholesaleLotSpecSheet(
      {
        organizationId: source.organization.id,
        organizationName: source.organization.name,
        healthCanadaLicenseNumber: source.organization.healthCanadaLicenseNumber,
        lotId: source.lot.id,
        lotBarcode: source.lot.lotBarcode,
        strainName: source.lot.strainName,
        strainLineage: source.lot.strainLineage,
        roomCode: source.lot.roomCode,
        lotStage: source.lot.lotStage,
        netMassTenthGrams: source.lot.netMassTenthGrams,
        pathogenStatus: source.lot.pathogenStatus,
        complianceHold: source.lot.complianceHold,
        qapReleasedAt: source.lot.qapReleasedAt,
        harvestChopAt: source.harvestChopAt,
        cureCompletedAt: source.cureCompletedAt,
        macroPhotoUrls: source.lot.macroPhotoUrls,
        latestCoa: source.latestCoa
          ? {
              coaStorageKey: source.latestCoa.coaStorageKey,
              coaCertificateNumber: source.latestCoa.coaCertificateNumber,
              labName: source.latestCoa.labName,
              thcPctBps: source.latestCoa.thcPctBps,
              terpenePctBps: source.latestCoa.terpenePctBps,
              moisturePctBps: source.latestCoa.moisturePctBps,
              microbialPass: source.latestCoa.microbialPass,
              heavyMetalsPass: source.latestCoa.heavyMetalsPass,
              pesticidesPass: source.latestCoa.pesticidesPass,
              testedAt: source.latestCoa.testedAt,
            }
          : null,
        targetCureMoisturePctBps: scoreboardPolicy.targetCureMoisturePctBps,
      },
      {
        allowDraftWatermark: params.allowDraft === true,
        publicMediaOrigin: this.publicMediaOrigin,
        ...(jpegImages ? { jpegImages } : {}),
      },
    );
  }
}
