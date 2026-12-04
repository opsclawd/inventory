'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UserRole } from '@prisma/client';
import { QrScannerInput } from '@/app/components/QrScannerInput';
import {
  type CannabisReleaseProductClass,
  CTLS_REPORTING_CLASSES,
  type CtlsReportingClass,
  formatTenthGramsAsKg,
  mapLotStageToReleaseProductClass,
} from '@/core/domain/cannabis';
import type {
  ComplianceLotOverviewSummary,
  ComplianceLotsOverviewResult,
  MonthlyCompliancePreviewResult,
} from '@/modules/cannabis-compliance/compliance-reporting/compliance-reporting.contracts';
import {
  formatBpsToPercentString,
  formatCadMinorToDollars,
  formatTenthGramsAsGrams,
  getCurrentUtcReportingPeriod,
} from '@/modules/cannabis-compliance/compliance-reporting/compliance-reporting.formatters';

export interface ComplianceClientProps {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly actorUserId: string;
  readonly actorRole: UserRole;
  readonly aal: 'aal1' | 'aal2';
  readonly isSummaryOnly: boolean;
  readonly canExport: boolean;
  readonly canSignOff: boolean;
  readonly initialPreview?: MonthlyCompliancePreviewResult;
  readonly initialLotsOverview?: ComplianceLotsOverviewResult;
}

const TOUCH_INPUT_STYLE: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 14px',
  fontSize: '16px',
  fontWeight: 600,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  boxSizing: 'border-box',
  width: '100%',
};

const TOUCH_COMPACT_INPUT_STYLE: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '96px',
  padding: '8px 10px',
  fontSize: '15px',
  fontWeight: 600,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  boxSizing: 'border-box',
  width: '100%',
};

const TOUCH_BUTTON_PRIMARY: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 20px',
  fontSize: '16px',
  fontWeight: 800,
  backgroundColor: '#14532D',
  color: '#FFFFFF',
  border: '2px solid #052E16',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

const TOUCH_BUTTON_SECONDARY: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 18px',
  fontSize: '15px',
  fontWeight: 700,
  backgroundColor: '#FFFFFF',
  color: '#0F172A',
  border: '2px solid #0F172A',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

const TOUCH_BUTTON_DANGER: React.CSSProperties = {
  minHeight: '56px',
  minWidth: '56px',
  padding: '12px 18px',
  fontSize: '15px',
  fontWeight: 800,
  backgroundColor: '#991B1B',
  color: '#FFFFFF',
  border: '2px solid #450A0A',
  borderRadius: '8px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '8px',
};

function generateClientUuid(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
}

function extractApiErrorMessage(body: unknown, fallback: string): string {
  if (
    body &&
    typeof body === 'object' &&
    'error' in body &&
    body.error &&
    typeof body.error === 'object'
  ) {
    const err = body.error as { code?: unknown; message?: unknown };
    const code = typeof err.code === 'string' ? err.code : '';
    const msg = typeof err.message === 'string' ? err.message : fallback;
    return code ? `${code}: ${msg}` : msg;
  }
  return fallback;
}

function triggerCsvDownload(csvContent: string, fileName: string): void {
  if (typeof window === 'undefined' || typeof Blob === 'undefined') {
    return;
  }
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

const REPORTING_PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const NON_NEGATIVE_INT_REGEX = /^\d+$/;

function getAllowedProductClassesForLot(
  lot: ComplianceLotOverviewSummary,
): readonly CannabisReleaseProductClass[] {
  if (lot.lotStage !== 'PACKAGED_RETAIL_UNIT') {
    const mapped = mapLotStageToReleaseProductClass(lot.lotStage);
    return mapped ? [mapped] : [];
  }
  const hasAnatomical =
    BigInt(lot.flowerMassTenthGrams) > 0n ||
    BigInt(lot.nonFlowerMassTenthGrams) > 0n;
  const hasThc = lot.totalThcMg !== null && BigInt(lot.totalThcMg) > 0n;
  const eventEstablishedCategory = lot.isCtlsCategoryEventEstablished
    ? lot.establishedCtlsCategory
    : null;

  if (
    eventEstablishedCategory === 'PACKAGED_DRIED_AND_FRESH' ||
    hasAnatomical
  ) {
    return ['DRIED_CANNABIS', 'FRESH_CANNABIS'];
  }
  if (
    eventEstablishedCategory === 'PACKAGED_EXTRACTS_AND_OTHER' ||
    hasThc
  ) {
    return ['CANNABIS_EXTRACT', 'CANNABIS_TOPICAL', 'EDIBLE_CANNABIS'];
  }
  return [
    'DRIED_CANNABIS',
    'FRESH_CANNABIS',
    'CANNABIS_EXTRACT',
    'CANNABIS_TOPICAL',
    'EDIBLE_CANNABIS',
  ];
}

type CtlsInputDraft = Record<
  CtlsReportingClass,
  { readonly massTenthGrams: string; readonly discreteUnits: string }
>;

function buildCtlsDraftFromPreview(
  preview: MonthlyCompliancePreviewResult | null,
): CtlsInputDraft {
  const draft = {} as CtlsInputDraft;
  for (const cls of CTLS_REPORTING_CLASSES) {
    const row = preview?.ctls.rows.find((r) => r.ctlsClass === cls);
    draft[cls] = {
      massTenthGrams: row?.reportedClosingMassTenthGrams ?? '',
      discreteUnits:
        row?.reportedClosingDiscreteUnits !== null &&
        row?.reportedClosingDiscreteUnits !== undefined
          ? String(row.reportedClosingDiscreteUnits)
          : '',
    };
  }
  return draft;
}

function buildB300DraftFromPreview(
  preview: MonthlyCompliancePreviewResult | null,
) {
  return {
    floweringMassTenthGrams:
      preview?.b300.schedules.floweringMaterial.reportedClosing ?? '',
    nonFloweringMassTenthGrams:
      preview?.b300.schedules.nonFloweringMaterial.reportedClosing ?? '',
    vegetativePlants:
      preview?.b300.schedules.vegetativePlants.reportedClosing ?? '',
    extractTotalThcMg:
      preview?.b300.schedules.extractTotalThc.reportedClosing ?? '',
  };
}

export function ComplianceClient({
  organizationName,
  actorRole,
  aal,
  isSummaryOnly,
  canExport,
  canSignOff,
  initialPreview,
  initialLotsOverview,
}: ComplianceClientProps): React.ReactElement {
  const [reportingPeriod, setReportingPeriod] = useState<string>(
    initialPreview?.reportingPeriod ?? getCurrentUtcReportingPeriod(),
  );
  const [preview, setPreview] =
    useState<MonthlyCompliancePreviewResult | null>(initialPreview ?? null);
  const [ctlsDraft, setCtlsDraft] = useState<CtlsInputDraft>(() =>
    buildCtlsDraftFromPreview(initialPreview ?? null),
  );
  const [b300Draft, setB300Draft] = useState(() =>
    buildB300DraftFromPreview(initialPreview ?? null),
  );
  const [allowAmendedExport, setAllowAmendedExport] = useState(false);
  const [amendmentReasonNote, setAmendmentReasonNote] = useState('');

  const [lotsOverview, setLotsOverview] =
    useState<ComplianceLotsOverviewResult | null>(initialLotsOverview ?? null);
  const [selectedLotId, setSelectedLotId] = useState<string>(
    initialLotsOverview?.lots[0]?.id ?? '',
  );

  // Regulatory metadata & PCP form state
  const [metaProductClass, setMetaProductClass] = useState<string>('');
  const [metaNncpNoticeId, setMetaNncpNoticeId] = useState<string>('');
  const [metaNncpSubmittedAt, setMetaNncpSubmittedAt] = useState<string>('');
  const [metaPcpStorageKey, setMetaPcpStorageKey] = useState<string>('');
  const [metaPcpSha256, setMetaPcpSha256] = useState<string>('');

  // Lab CoA form state
  const [coaStorageKey, setCoaStorageKey] = useState<string>('');
  const [coaSha256, setCoaSha256] = useState<string>('');
  const [coaCertNumber, setCoaCertNumber] = useState<string>('');
  const [coaLabName, setCoaLabName] = useState<string>('');
  const [coaTestedAt, setCoaTestedAt] = useState<string>('');
  const [coaThcBps, setCoaThcBps] = useState<string>('');
  const [coaTerpeneBps, setCoaTerpeneBps] = useState<string>('');
  const [coaMoistureBps, setCoaMoistureBps] = useState<string>('');
  const [coaMicrobialPass, setCoaMicrobialPass] = useState<
    'true' | 'false' | 'null'
  >('null');
  const [coaHeavyMetalsPass, setCoaHeavyMetalsPass] = useState<
    'true' | 'false' | 'null'
  >('null');
  const [coaPesticidesPass, setCoaPesticidesPass] = useState<
    'true' | 'false' | 'null'
  >('null');

  // QAP hold & release controls
  const [holdReasonNote, setHoldReasonNote] = useState<string>('');
  const [releaseContainerThcMg, setReleaseContainerThcMg] =
    useState<string>('');
  const [releaseNote, setReleaseNote] = useState<string>('');

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: 'SUCCESS' | 'ERROR' | 'WARNING';
    readonly message: string;
  } | null>(null);

  const selectedLot = useMemo(
    () => lotsOverview?.lots.find((l) => l.id === selectedLotId) ?? null,
    [lotsOverview, selectedLotId],
  );

  useEffect(() => {
    if (!selectedLot) {
      return;
    }
    setMetaProductClass(selectedLot.releaseProductClass ?? '');
    setMetaNncpNoticeId(selectedLot.nncpNoticeId ?? '');
    setMetaNncpSubmittedAt(
      selectedLot.nncpSubmittedAt
        ? selectedLot.nncpSubmittedAt.slice(0, 10)
        : '',
    );
    setMetaPcpStorageKey(selectedLot.pcpDocumentStorageKey ?? '');
    setMetaPcpSha256(selectedLot.pcpSha256Hash ?? '');
    setReleaseContainerThcMg('');
  }, [selectedLot]);

  const previewRequestSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const initialReportingPeriodRef = useRef(reportingPeriod);

  const loadPreview = useCallback(async (period: string) => {
    const trimmedPeriod = period.trim();
    if (!REPORTING_PERIOD_REGEX.test(trimmedPeriod)) {
      setFeedback({
        tone: 'ERROR',
        message: 'INVALID_COMPLIANCE_INPUT: Period must be formatted as YYYY-MM.',
      });
      return;
    }

    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const requestSeq = ++previewRequestSeqRef.current;

    setBusy(true);
    try {
      const response = await fetch(
        `/api/cannabis/compliance/ctls?period=${encodeURIComponent(trimmedPeriod)}`,
        { method: 'GET', cache: 'no-store', signal: controller.signal },
      );
      const json = (await response.json()) as MonthlyCompliancePreviewResult;
      if (requestSeq !== previewRequestSeqRef.current) {
        return;
      }
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to load monthly CTLS & B300 compliance preview.',
          ),
        });
        return;
      }
      setPreview(json);
      setCtlsDraft(buildCtlsDraftFromPreview(json));
      setB300Draft(buildB300DraftFromPreview(json));
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        requestSeq !== previewRequestSeqRef.current
      ) {
        return;
      }
      setFeedback({
        tone: 'ERROR',
        message: 'Network error loading monthly compliance preview.',
      });
    } finally {
      if (requestSeq === previewRequestSeqRef.current) {
        setBusy(false);
      }
    }
  }, []);

  const loadLotsOverview = useCallback(async () => {
    if (isSummaryOnly) {
      return;
    }
    try {
      const response = await fetch(
        '/api/cannabis/compliance/coa?view=overview',
        { method: 'GET', cache: 'no-store' },
      );
      const json = (await response.json()) as ComplianceLotsOverviewResult;
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to load Lab CoA & QAP release overview.',
          ),
        });
        return;
      }
      setLotsOverview(json);
      setSelectedLotId((prev) => prev || json.lots[0]?.id || '');
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error loading cannabis lots overview.',
      });
    }
  }, [isSummaryOnly]);

  useEffect(() => {
    if (!initialPreview) {
      void loadPreview(initialReportingPeriodRef.current);
    }
    if (!initialLotsOverview && !isSummaryOnly) {
      void loadLotsOverview();
    }
    return () => {
      previewAbortRef.current?.abort();
    };
  }, [
    initialPreview,
    initialLotsOverview,
    isSummaryOnly,
    loadPreview,
    loadLotsOverview,
  ]);

  const handlePopulateFromLiveLots = useCallback(() => {
    if (!preview?.liveLotBalances) {
      return;
    }
    const nextCtls = {} as CtlsInputDraft;
    for (const cls of CTLS_REPORTING_CLASSES) {
      const b = preview.liveLotBalances.ctlsByClass[cls];
      nextCtls[cls] = {
        massTenthGrams: b.massTenthGrams,
        discreteUnits: String(b.discreteUnits),
      };
    }
    setCtlsDraft(nextCtls);
    setB300Draft({
      floweringMassTenthGrams:
        preview.liveLotBalances.b300.floweringMassTenthGrams,
      nonFloweringMassTenthGrams:
        preview.liveLotBalances.b300.nonFloweringMassTenthGrams,
      vegetativePlants: String(preview.liveLotBalances.b300.vegetativePlants),
      extractTotalThcMg: preview.liveLotBalances.b300.extractTotalThcMg,
    });
    setFeedback({
      tone: 'WARNING',
      message:
        'Populated physical closing inputs from current CannabisLot balances. Verify physical counts before exporting.',
    });
  }, [preview]);

  const handleExportCtls = useCallback(async () => {
    const reportedClosingByClass: Record<
      string,
      { massTenthGrams: string; discreteUnits: number }
    > = {};
    for (const cls of CTLS_REPORTING_CLASSES) {
      const entry = ctlsDraft[cls];
      const massTrimmed = entry.massTenthGrams.trim();
      const unitsTrimmed = entry.discreteUnits.trim();
      if (massTrimmed === '' && unitsTrimmed === '') {
        continue;
      }
      if (massTrimmed === '' || unitsTrimmed === '') {
        setFeedback({
          tone: 'ERROR',
          message: `CTLS observed closing for ${cls} requires both tenth-grams and discrete units (leave both blank to omit).`,
        });
        return;
      }
      if (
        !NON_NEGATIVE_INT_REGEX.test(massTrimmed) ||
        !NON_NEGATIVE_INT_REGEX.test(unitsTrimmed)
      ) {
        setFeedback({
          tone: 'ERROR',
          message: `CTLS observed closing for ${cls} must use non-negative whole integers (got mass="${massTrimmed}", units="${unitsTrimmed}").`,
        });
        return;
      }
      const parsedUnits = Number(unitsTrimmed);
      if (!Number.isSafeInteger(parsedUnits) || parsedUnits < 0) {
        setFeedback({
          tone: 'ERROR',
          message: `CTLS observed closing discrete units for ${cls} exceeds safe integer bounds.`,
        });
        return;
      }
      reportedClosingByClass[cls] = {
        massTenthGrams: massTrimmed,
        discreteUnits: parsedUnits,
      };
    }

    setBusy(true);
    setFeedback(null);
    try {
      const idempotencyKey = generateClientUuid();

      const response = await fetch('/api/cannabis/compliance/ctls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          action: 'export-ctls',
          idempotencyKey,
          reportingPeriod,
          format: 'json',
          reportedClosingByClass,
          ...(allowAmendedExport
            ? {
                allowAmendedExport: true,
                amendmentReasonNote: amendmentReasonNote.trim(),
              }
            : {}),
        }),
      });
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(json, 'CTLS export blocked.'),
        });
        return;
      }

      triggerCsvDownload(json.csvContent, json.fileName);
      setFeedback({
        tone: 'SUCCESS',
        message: `Exported CTLS CSV (${json.fileName}) · Amendment v${json.filingReceipt.amendmentSequence} · SHA-256 ${json.filingReceipt.csvSha256Hash.slice(0, 12)}…`,
      });
      await loadPreview(reportingPeriod);
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error exporting Health Canada CTLS CSV.',
      });
    } finally {
      setBusy(false);
    }
  }, [
    allowAmendedExport,
    amendmentReasonNote,
    ctlsDraft,
    loadPreview,
    reportingPeriod,
  ]);

  const handleExportB300 = useCallback(async () => {
    const floweringTrimmed = b300Draft.floweringMassTenthGrams.trim();
    const nonFloweringTrimmed = b300Draft.nonFloweringMassTenthGrams.trim();
    const vegTrimmed = b300Draft.vegetativePlants.trim();
    const thcTrimmed = b300Draft.extractTotalThcMg.trim();

    const b300Fields = [
      { label: 'Flowering Material', val: floweringTrimmed },
      { label: 'Non-Flowering Material', val: nonFloweringTrimmed },
      { label: 'Vegetative Plants', val: vegTrimmed },
      { label: 'Extract Total THC', val: thcTrimmed },
    ];
    for (const field of b300Fields) {
      if (field.val !== '' && !NON_NEGATIVE_INT_REGEX.test(field.val)) {
        setFeedback({
          tone: 'ERROR',
          message: `CRA Form B300 observed closing for ${field.label} must be a non-negative whole integer (got "${field.val}").`,
        });
        return;
      }
    }

    const allB300Present =
      floweringTrimmed !== '' &&
      nonFloweringTrimmed !== '' &&
      vegTrimmed !== '' &&
      thcTrimmed !== '';

    let reportedClosingBalances: {
      floweringMassTenthGrams: string;
      nonFloweringMassTenthGrams: string;
      vegetativePlants: number;
      extractTotalThcMg: string;
    } | null = null;

    if (allB300Present) {
      const parsedVeg = Number(vegTrimmed);
      if (!Number.isSafeInteger(parsedVeg) || parsedVeg < 0) {
        setFeedback({
          tone: 'ERROR',
          message:
            'CRA Form B300 vegetative plants count exceeds safe integer bounds.',
        });
        return;
      }
      reportedClosingBalances = {
        floweringMassTenthGrams: floweringTrimmed,
        nonFloweringMassTenthGrams: nonFloweringTrimmed,
        vegetativePlants: parsedVeg,
        extractTotalThcMg: thcTrimmed,
      };
    }

    setBusy(true);
    setFeedback(null);
    try {
      const idempotencyKey = generateClientUuid();
      const response = await fetch('/api/cannabis/compliance/ctls', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          action: 'export-b300',
          idempotencyKey,
          reportingPeriod,
          format: 'json',
          reportedClosingBalances,
          ...(allowAmendedExport
            ? {
                allowAmendedExport: true,
                amendmentReasonNote: amendmentReasonNote.trim(),
              }
            : {}),
        }),
      });
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(json, 'CRA B300 export blocked.'),
        });
        return;
      }

      triggerCsvDownload(json.csvContent, json.fileName);
      setFeedback({
        tone: 'SUCCESS',
        message: `Exported CRA Form B300 CSV (${json.fileName}) · Total Excise Duty $${formatCadMinorToDollars(BigInt(json.b300.dutyBreakdownCadMinor.totalFederalExciseDutyCadMinor))}`,
      });
      await loadPreview(reportingPeriod);
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error exporting CRA Form B300 CSV.',
      });
    } finally {
      setBusy(false);
    }
  }, [
    allowAmendedExport,
    amendmentReasonNote,
    b300Draft,
    loadPreview,
    reportingPeriod,
  ]);

  const handleUploadEvidenceFile = useCallback(
    async (documentType: 'coa' | 'pcp', file: File | null) => {
      if (!file) {
        return;
      }
      setBusy(true);
      setFeedback(null);
      try {
        const idempotencyKey = generateClientUuid();
        const formData = new FormData();
        formData.append('documentType', documentType);
        formData.append(
          'metadata',
          JSON.stringify({
            action: 'upload-document',
            documentType,
            idempotencyKey,
          }),
        );
        formData.append('file', file);

        const response = await fetch('/api/cannabis/compliance/coa', {
          method: 'POST',
          headers: {
            'Idempotency-Key': idempotencyKey,
          },
          body: formData,
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(
              json,
              `Failed to upload ${documentType.toUpperCase()} document.`,
            ),
          });
          return;
        }
        if (documentType === 'coa') {
          setCoaStorageKey(json.storageKey);
          setCoaSha256(json.sha256Hash);
        } else {
          setMetaPcpStorageKey(json.storageKey);
          setMetaPcpSha256(json.sha256Hash);
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Uploaded ${documentType.toUpperCase()} to private R2 (${json.storageKey}).`,
        });
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: `Network error uploading ${documentType.toUpperCase()} document.`,
        });
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const handlePresignOpen = useCallback(
    async (
      lotId: string,
      documentType: 'coa' | 'pcp',
      coaRecordId?: string,
    ) => {
      setBusy(true);
      try {
        const params = new URLSearchParams({
          view: 'presign',
          lotId,
          documentType,
          ttlSeconds: '900',
        });
        if (coaRecordId) {
          params.set('coaRecordId', coaRecordId);
        }
        const response = await fetch(
          `/api/cannabis/compliance/coa?${params.toString()}`,
          { method: 'GET', cache: 'no-store' },
        );
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(
              json,
              'Failed to generate presigned R2 URL.',
            ),
          });
          return;
        }
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(json.presignedUrl, '_blank', 'noopener,noreferrer');
        }
        setFeedback({
          tone: 'SUCCESS',
          message: `Issued audited ${json.expiresInSeconds}s presigned URL for ${documentType.toUpperCase()}.`,
        });
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error generating presigned URL.',
        });
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const handleRecordCoa = useCallback(async () => {
    if (!selectedLot) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const idempotencyKey = generateClientUuid();
      const toNullableBool = (v: 'true' | 'false' | 'null') =>
        v === 'null' ? null : v === 'true';

      const response = await fetch('/api/cannabis/compliance/coa', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          action: 'record-coa',
          idempotencyKey,
          lotId: selectedLot.id,
          coaStorageKey: coaStorageKey.trim(),
          coaSha256Hash: coaSha256.trim() || null,
          coaCertificateNumber: coaCertNumber.trim(),
          labName: coaLabName.trim(),
          testedAt: coaTestedAt.trim(),
          thcPctBps: coaThcBps.trim() ? Number.parseInt(coaThcBps, 10) : null,
          terpenePctBps: coaTerpeneBps.trim()
            ? Number.parseInt(coaTerpeneBps, 10)
            : null,
          moisturePctBps: coaMoistureBps.trim()
            ? Number.parseInt(coaMoistureBps, 10)
            : null,
          microbialPass: toNullableBool(coaMicrobialPass),
          heavyMetalsPass: toNullableBool(coaHeavyMetalsPass),
          pesticidesPass: toNullableBool(coaPesticidesPass),
        }),
      });
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(json, 'Failed to record Lab CoA.'),
        });
        return;
      }
      setFeedback({
        tone: json.holdTriggeredByFailedPanel ? 'WARNING' : 'SUCCESS',
        message: json.qapReleaseRevoked
          ? `Recorded failing CoA on ${selectedLot.lotBarcode}: QAP release REVOKED and complianceHold set.`
          : `Recorded Lab CoA ${json.coaRecord.coaCertificateNumber} on ${selectedLot.lotBarcode}.`,
      });
      await loadLotsOverview();
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error recording Lab CoA.',
      });
    } finally {
      setBusy(false);
    }
  }, [
    coaCertNumber,
    coaHeavyMetalsPass,
    coaLabName,
    coaMicrobialPass,
    coaMoistureBps,
    coaPesticidesPass,
    coaSha256,
    coaStorageKey,
    coaTerpeneBps,
    coaTestedAt,
    coaThcBps,
    loadLotsOverview,
    selectedLot,
  ]);

  const handleSaveRegulatoryMetadata = useCallback(async () => {
    if (!selectedLot) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const idempotencyKey = generateClientUuid();
      const initialNncpDate = selectedLot.nncpSubmittedAt
        ? selectedLot.nncpSubmittedAt.slice(0, 10)
        : '';
      const trimmedNncpDate = metaNncpSubmittedAt.trim();
      const nncpDateChanged = trimmedNncpDate !== initialNncpDate;
      const submittedIso = trimmedNncpDate
        ? trimmedNncpDate.includes('T')
          ? trimmedNncpDate
          : `${trimmedNncpDate}T00:00:00.000Z`
        : null;

      const response = await fetch('/api/cannabis/compliance/coa', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          action: 'update-regulatory-metadata',
          idempotencyKey,
          lotId: selectedLot.id,
          expectedVersion: selectedLot.version,
          releaseProductClass: metaProductClass || null,
          nncpNoticeId: metaNncpNoticeId.trim() || null,
          ...(nncpDateChanged ? { nncpSubmittedAt: submittedIso } : {}),
          pcpDocumentStorageKey: metaPcpStorageKey.trim() || null,
          pcpSha256Hash: metaPcpSha256.trim() || null,
        }),
      });
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'Failed to update regulatory metadata.',
          ),
        });
        return;
      }
      setFeedback({
        tone: 'SUCCESS',
        message: `Updated NNCP/PCP/Product Class metadata on ${selectedLot.lotBarcode}.`,
      });
      await loadLotsOverview();
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error updating regulatory metadata.',
      });
    } finally {
      setBusy(false);
    }
  }, [
    loadLotsOverview,
    metaNncpNoticeId,
    metaNncpSubmittedAt,
    metaPcpSha256,
    metaPcpStorageKey,
    metaProductClass,
    selectedLot,
  ]);

  const handleSetComplianceHold = useCallback(
    async (complianceHold: boolean) => {
      if (!selectedLot) {
        return;
      }
      setBusy(true);
      setFeedback(null);
      try {
        const idempotencyKey = generateClientUuid();
        const response = await fetch('/api/cannabis/compliance/coa', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify({
            action: 'set-compliance-hold',
            idempotencyKey,
            lotId: selectedLot.id,
            expectedVersion: selectedLot.version,
            complianceHold,
            reasonNote:
              holdReasonNote.trim() ||
              (complianceHold
                ? 'QAP regulatory hold / recall placed'
                : 'QAP compliance hold cleared after verification'),
          }),
        });
        const json = await response.json();
        if (!response.ok) {
          setFeedback({
            tone: 'ERROR',
            message: extractApiErrorMessage(
              json,
              'Failed to update compliance hold.',
            ),
          });
          return;
        }
        setFeedback({
          tone: complianceHold ? 'WARNING' : 'SUCCESS',
          message: json.wasPostReleaseRecall
            ? `QAP Recall executed on ${selectedLot.lotBarcode}: complianceHold=true and release revoked.`
            : `Updated complianceHold=${String(complianceHold)} on ${selectedLot.lotBarcode}.`,
        });
        await loadLotsOverview();
      } catch {
        setFeedback({
          tone: 'ERROR',
          message: 'Network error updating compliance hold.',
        });
      } finally {
        setBusy(false);
      }
    },
    [holdReasonNote, loadLotsOverview, selectedLot],
  );

  const handleReleaseLot = useCallback(async () => {
    if (!selectedLot) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const idempotencyKey = generateClientUuid();
      const response = await fetch('/api/cannabis/compliance/coa', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          action: 'release-lot',
          idempotencyKey,
          lotId: selectedLot.id,
          expectedVersion: selectedLot.version,
          productClass: metaProductClass || undefined,
          containerTotalThcMg: releaseContainerThcMg.trim() || undefined,
          releaseNote: releaseNote.trim() || undefined,
        }),
      });
      const json = await response.json();
      if (!response.ok) {
        setFeedback({
          tone: 'ERROR',
          message: extractApiErrorMessage(
            json,
            'QAP release gate blocked lot release.',
          ),
        });
        return;
      }
      setFeedback({
        tone: 'SUCCESS',
        message: `QAP Released lot ${selectedLot.lotBarcode} (${json.lot.releaseProductClass}).`,
      });
      await loadLotsOverview();
    } catch {
      setFeedback({
        tone: 'ERROR',
        message: 'Network error executing QAP lot release.',
      });
    } finally {
      setBusy(false);
    }
  }, [
    loadLotsOverview,
    metaProductClass,
    releaseContainerThcMg,
    releaseNote,
    selectedLot,
  ]);

  const handleBarcodeScan = useCallback(
    async ({ code }: { readonly code: string }) => {
      const match = lotsOverview?.lots.find(
        (l) => l.lotBarcode.toUpperCase() === code.trim().toUpperCase(),
      );
      if (match) {
        setSelectedLotId(match.id);
        setFeedback({
          tone: 'SUCCESS',
          message: `Selected lot ${match.lotBarcode} via scanner.`,
        });
      } else {
        setFeedback({
          tone: 'ERROR',
          message: `Lot barcode "${code}" not found in active cannabis inventory.`,
        });
      }
    },
    [lotsOverview],
  );

  const allowedProductClasses = useMemo(
    () => (selectedLot ? getAllowedProductClassesForLot(selectedLot) : []),
    [selectedLot],
  );

  return (
    <main
      data-testid="cannabis-compliance-page"
      style={{
        maxWidth: '1200px',
        margin: '0 auto',
        padding: '16px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        color: '#0F172A',
        backgroundColor: '#F8FAFC',
      }}
    >
      <header
        style={{
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '10px',
          padding: '16px',
          marginBottom: '16px',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <div>
            <h1 style={{ fontSize: '22px', fontWeight: 800, margin: 0 }}>
              FR-CAN-04 Statutory Compliance — Health Canada CTLS, CRA B300 &amp;
              QAP Release
            </h1>
            <p style={{ margin: '4px 0 0', fontWeight: 600, color: '#334155' }}>
              {organizationName} · Role: {actorRole} · MFA: {aal.toUpperCase()}
              {isSummaryOnly ? ' · SUMMARY ONLY' : ''}
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <span
              data-testid="cultivation-waste-exclusion-badge"
              style={{
                padding: '8px 12px',
                borderRadius: '8px',
                backgroundColor: '#ECFDF5',
                border: '2px solid #047857',
                color: '#065F46',
                fontWeight: 700,
                fontSize: '14px',
              }}
            >
              SOR/2025-45 CULTIVATION_WASTE Excluded:{' '}
              {preview?.ctls.excludedCultivationWasteEventCount ?? 0} event(s)
            </span>
          </div>
        </div>
      </header>

      {feedback && (
        <div
          role="status"
          data-testid="compliance-feedback"
          style={{
            marginBottom: '16px',
            padding: '14px 16px',
            borderRadius: '10px',
            border: `2px solid ${
              feedback.tone === 'ERROR'
                ? '#991B1B'
                : feedback.tone === 'WARNING'
                  ? '#92400E'
                  : '#14532D'
            }`,
            backgroundColor:
              feedback.tone === 'ERROR'
                ? '#FEF2F2'
                : feedback.tone === 'WARNING'
                  ? '#FFFBEB'
                  : '#F0FDF4',
            color:
              feedback.tone === 'ERROR'
                ? '#991B1B'
                : feedback.tone === 'WARNING'
                  ? '#92400E'
                  : '#14532D',
            fontWeight: 700,
          }}
        >
          {feedback.message}
        </div>
      )}

      {/* =================================================================== */}
      {/* PANEL 1: Health Canada 14-Class CTLS & CRA Form B300                */}
      {/* =================================================================== */}
      <section
        aria-label="Health Canada CTLS and CRA Form B300"
        style={{
          backgroundColor: '#FFFFFF',
          border: '2px solid #0F172A',
          borderRadius: '10px',
          padding: '16px',
          marginBottom: '20px',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'flex-end',
            gap: '12px',
            marginBottom: '14px',
          }}
        >
          <div>
            <h2 style={{ fontSize: '19px', fontWeight: 800, margin: 0 }}>
              14-Class CTLS Monthly Continuity (±5.0%) &amp; CRA Form B300
              Excise Summary
            </h2>
            {preview?.currentCtlsFilingReceipt && (
              <p
                data-testid="ctls-filing-receipt-banner"
                style={{ margin: '4px 0 0', fontSize: '14px', fontWeight: 700 }}
              >
                Filed CTLS v{preview.currentCtlsFilingReceipt.amendmentSequence}{' '}
                · SHA-256:{' '}
                {preview.currentCtlsFilingReceipt.csvSha256Hash.slice(0, 12)}…
              </p>
            )}
          </div>

          <div
            style={{
              display: 'flex',
              gap: '10px',
              alignItems: 'flex-end',
              flexWrap: 'wrap',
            }}
          >
            <label style={{ fontWeight: 700, fontSize: '14px' }}>
              Period (YYYY-MM)
              <input
                data-testid="reporting-period-input"
                type="text"
                value={reportingPeriod}
                onChange={(e) => setReportingPeriod(e.target.value)}
                style={{ ...TOUCH_COMPACT_INPUT_STYLE, width: '150px', marginTop: '4px' }}
              />
            </label>
            <button
              type="button"
              data-testid="load-period-btn"
              onClick={() => void loadPreview(reportingPeriod)}
              style={TOUCH_BUTTON_SECONDARY}
            >
              Load Period
            </button>
            {!isSummaryOnly && preview?.liveLotBalances && (
              <button
                type="button"
                data-testid="populate-live-balances-btn"
                onClick={handlePopulateFromLiveLots}
                disabled={busy}
                style={TOUCH_BUTTON_SECONDARY}
              >
                Populate from Current Lot Balances
              </button>
            )}
          </div>
        </div>

        {preview?.priorPeriodGapDetected && (
          <div
            data-testid="prior-period-gap-warning"
            style={{
              padding: '12px',
              marginBottom: '12px',
              borderRadius: '8px',
              border: '2px solid #991B1B',
              backgroundColor: '#FEF2F2',
              color: '#991B1B',
              fontWeight: 700,
            }}
          >
            PRIOR_REPORTING_PERIOD_UNFILED: Previous month{' '}
            {preview.previousReportingPeriod} must be exported before{' '}
            {preview.reportingPeriod}.
          </div>
        )}

        {preview && !preview.priorLedgerIntegrity.verified && (
          <div
            data-testid="prior-ledger-tamper-warning"
            style={{
              padding: '12px',
              marginBottom: '12px',
              borderRadius: '8px',
              border: '2px solid #991B1B',
              backgroundColor: '#FEF2F2',
              color: '#991B1B',
              fontWeight: 700,
            }}
          >
            CTLS_PRIOR_PERIOD_LEDGER_TAMPERED: Historical ledger &lt;{' '}
            {preview.reportingPeriod} diverges from prior filed snapshot (
            {preview.priorLedgerIntegrity.discrepancies
              .map((d) => d.ctlsClass)
              .join(', ')}
            ).
          </div>
        )}

        <div style={{ overflowX: 'auto', marginBottom: '16px' }}>
          <table
            data-testid="ctls-14-class-table"
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: '14px',
            }}
          >
            <thead>
              <tr style={{ backgroundColor: '#E2E8F0', textAlign: 'left' }}>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  CTLS Class
                </th>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Statutory Opening (kg / u)
                </th>
                {!isSummaryOnly && (
                  <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                    Book Opening (kg / u)
                  </th>
                )}
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Additions / Reductions
                </th>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Expected Closing (0.0001 kg)
                </th>
                {!isSummaryOnly && (
                  <>
                    <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                      Observed Closing (0.1g)
                    </th>
                    <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                      Observed Units
                    </th>
                  </>
                )}
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Status / Variance
                </th>
              </tr>
            </thead>
            <tbody>
              {preview?.ctls.rows.map((row) => {
                const bookOpening =
                  preview.bookLedgerOpeningByClass?.[row.ctlsClass];
                const draft = ctlsDraft[row.ctlsClass];
                return (
                  <tr key={row.ctlsClass}>
                    <td
                      style={{
                        padding: '8px',
                        border: '1px solid #CBD5E1',
                        fontWeight: 700,
                      }}
                    >
                      {row.ctlsClass}
                    </td>
                    <td style={{ padding: '8px', border: '1px solid #CBD5E1' }}>
                      {formatTenthGramsAsKg(BigInt(row.openingMassTenthGrams))}{' '}
                      kg / {row.openingDiscreteUnits} u
                    </td>
                    {!isSummaryOnly && (
                      <td
                        style={{ padding: '8px', border: '1px solid #CBD5E1' }}
                      >
                        {bookOpening
                          ? `${formatTenthGramsAsKg(BigInt(bookOpening.massTenthGrams))} kg / ${bookOpening.discreteUnits} u`
                          : '—'}
                      </td>
                    )}
                    <td style={{ padding: '8px', border: '1px solid #CBD5E1' }}>
                      +
                      {formatTenthGramsAsKg(BigInt(row.additionsMassTenthGrams))}{' '}
                      / -
                      {formatTenthGramsAsKg(
                        BigInt(row.reductionsMassTenthGrams),
                      )}{' '}
                      kg
                    </td>
                    <td
                      style={{
                        padding: '8px',
                        border: '1px solid #CBD5E1',
                        fontWeight: 700,
                      }}
                    >
                      {row.expectedClosingKg} kg ({row.expectedClosingDiscreteUnits}{' '}
                      u)
                    </td>
                    {!isSummaryOnly && (
                      <>
                        <td
                          style={{
                            padding: '6px',
                            border: '1px solid #CBD5E1',
                          }}
                        >
                          <input
                            aria-label={`${row.ctlsClass} observed closing tenth-grams`}
                            data-testid={`ctls-reported-mass-${row.ctlsClass}`}
                            type="text"
                            value={draft.massTenthGrams}
                            onChange={(e) =>
                              setCtlsDraft((prev) => ({
                                ...prev,
                                [row.ctlsClass]: {
                                  ...prev[row.ctlsClass],
                                  massTenthGrams: e.target.value,
                                },
                              }))
                            }
                            style={TOUCH_COMPACT_INPUT_STYLE}
                          />
                        </td>
                        <td
                          style={{
                            padding: '6px',
                            border: '1px solid #CBD5E1',
                          }}
                        >
                          <input
                            aria-label={`${row.ctlsClass} observed closing units`}
                            data-testid={`ctls-reported-units-${row.ctlsClass}`}
                            type="number"
                            min={0}
                            value={draft.discreteUnits}
                            onChange={(e) =>
                              setCtlsDraft((prev) => ({
                                ...prev,
                                [row.ctlsClass]: {
                                  ...prev[row.ctlsClass],
                                  discreteUnits: e.target.value,
                                },
                              }))
                            }
                            style={TOUCH_COMPACT_INPUT_STYLE}
                          />
                        </td>
                      </>
                    )}
                    <td style={{ padding: '8px', border: '1px solid #CBD5E1' }}>
                      {row.closingVerificationStatus}
                      {row.varianceBps !== null
                        ? ` (${formatBpsToPercentString(row.varianceBps)})`
                        : ''}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <h3 style={{ fontSize: '17px', fontWeight: 800, marginBottom: '8px' }}>
          CRA Form B300 Monthly Excise Schedules
        </h3>
        <div style={{ overflowX: 'auto', marginBottom: '14px' }}>
          <table
            data-testid="cra-b300-table"
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: '14px',
            }}
          >
            <thead>
              <tr style={{ backgroundColor: '#E2E8F0', textAlign: 'left' }}>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Schedule
                </th>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Opening
                </th>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Dutiable Removals
                </th>
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Expected Closing
                </th>
                {!isSummaryOnly && (
                  <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                    Observed Closing (Raw Unit)
                  </th>
                )}
                <th style={{ padding: '8px', border: '1px solid #94A3B8' }}>
                  Federal Excise Duty (CAD)
                </th>
              </tr>
            </thead>
            <tbody>
              {preview &&
                (
                  [
                    {
                      key: 'floweringMaterial' as const,
                      draftKey: 'floweringMassTenthGrams' as const,
                      label: 'Flowering Material ($1.00/g)',
                      format: (v: string) =>
                        `${formatTenthGramsAsGrams(BigInt(v))} g`,
                    },
                    {
                      key: 'nonFloweringMaterial' as const,
                      draftKey: 'nonFloweringMassTenthGrams' as const,
                      label: 'Non-Flowering Material ($0.30/g)',
                      format: (v: string) =>
                        `${formatTenthGramsAsGrams(BigInt(v))} g`,
                    },
                    {
                      key: 'vegetativePlants' as const,
                      draftKey: 'vegetativePlants' as const,
                      label: 'Vegetative Plants ($0.00)',
                      format: (v: string) => `${v} plants`,
                    },
                    {
                      key: 'extractTotalThc' as const,
                      draftKey: 'extractTotalThcMg' as const,
                      label: 'Extract Total THC ($0.01/mg)',
                      format: (v: string) => `${v} mg`,
                    },
                  ] as const
                ).map((item) => {
                  const line = preview.b300.schedules[item.key];
                  return (
                    <tr key={item.key}>
                      <td
                        style={{
                          padding: '8px',
                          border: '1px solid #CBD5E1',
                          fontWeight: 700,
                        }}
                      >
                        {item.label}
                      </td>
                      <td style={{ padding: '8px', border: '1px solid #CBD5E1' }}>
                        {item.format(line.opening)}
                      </td>
                      <td style={{ padding: '8px', border: '1px solid #CBD5E1' }}>
                        {item.format(line.dutiableRemovals)}
                      </td>
                      <td
                        style={{
                          padding: '8px',
                          border: '1px solid #CBD5E1',
                          fontWeight: 700,
                        }}
                      >
                        {item.format(line.expectedClosing)}
                      </td>
                      {!isSummaryOnly && (
                        <td
                          style={{
                            padding: '6px',
                            border: '1px solid #CBD5E1',
                          }}
                        >
                          <input
                            aria-label={`${item.label} observed closing`}
                            data-testid={`b300-reported-${item.draftKey}`}
                            type="text"
                            value={b300Draft[item.draftKey]}
                            onChange={(e) =>
                              setB300Draft((prev) => ({
                                ...prev,
                                [item.draftKey]: e.target.value,
                              }))
                            }
                            style={TOUCH_COMPACT_INPUT_STYLE}
                          />
                        </td>
                      )}
                      <td
                        style={{
                          padding: '8px',
                          border: '1px solid #CBD5E1',
                          fontWeight: 700,
                        }}
                      >
                        $
                        {formatCadMinorToDollars(
                          BigInt(line.federalExciseDutyCadMinor),
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
          {preview && (
            <p
              data-testid="b300-total-duty"
              style={{ marginTop: '8px', fontWeight: 800, fontSize: '15px' }}
            >
              Total CRA Form B300 Excise Duty: $
              {formatCadMinorToDollars(
                BigInt(
                  preview.b300.dutyBreakdownCadMinor
                    .totalFederalExciseDutyCadMinor,
                ),
              )}{' '}
              CAD
            </p>
          )}
        </div>

        {!isSummaryOnly && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '12px',
              alignItems: 'center',
            }}
          >
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                minHeight: '56px',
                fontWeight: 700,
              }}
            >
              <input
                type="checkbox"
                checked={allowAmendedExport}
                onChange={(e) => setAllowAmendedExport(e.target.checked)}
                style={{ width: '24px', height: '24px' }}
              />
              Amended Re-Export
            </label>
            {allowAmendedExport && (
              <input
                type="text"
                aria-label="Amendment Reason Note"
                placeholder="Amendment reason note (>= 5 chars)"
                value={amendmentReasonNote}
                onChange={(e) => setAmendmentReasonNote(e.target.value)}
                style={{ ...TOUCH_INPUT_STYLE, maxWidth: '340px' }}
              />
            )}
            <button
              type="button"
              data-testid="export-ctls-csv-btn"
              onClick={() => void handleExportCtls()}
              disabled={busy || !canExport || aal !== 'aal2'}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Export CTLS CSV
            </button>
            <button
              type="button"
              data-testid="export-b300-csv-btn"
              onClick={() => void handleExportB300()}
              disabled={busy || !canExport || aal !== 'aal2'}
              style={TOUCH_BUTTON_PRIMARY}
            >
              Export B300 CSV
            </button>
          </div>
        )}
      </section>

      {/* =================================================================== */}
      {/* PANEL 2: Private R2 Lab CoA, PCP/NNCP & QAP Lot Release             */}
      {/* =================================================================== */}
      {isSummaryOnly ? (
        <section
          data-testid="summary-only-coa-redacted"
          style={{
            backgroundColor: '#FFFBEB',
            border: '2px solid #92400E',
            borderRadius: '10px',
            padding: '16px',
            fontWeight: 700,
            color: '#92400E',
          }}
        >
          SUMMARY_ONLY access: Lab CoA uploads, PCP/NNCP documents, and QAP
          lot release controls are restricted to CANNABIS_QAP_COMPLIANCE and
          ARCHITECT_CFO.
        </section>
      ) : (
        <section
          aria-label="Lab CoA, PCP, NNCP, and QAP Lot Release"
          style={{
            backgroundColor: '#FFFFFF',
            border: '2px solid #0F172A',
            borderRadius: '10px',
            padding: '16px',
          }}
        >
          <h2 style={{ fontSize: '19px', fontWeight: 800, marginTop: 0 }}>
            Lab CoA, PCP/NNCP Evidence &amp; QAP Product Release Gates (ss.
            88.94, 101.3, 244)
          </h2>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
              gap: '12px',
              marginBottom: '16px',
            }}
          >
            <div>
              <label
                htmlFor="compliance-lot-select"
                style={{ fontWeight: 700, display: 'block', marginBottom: '4px' }}
              >
                Select Cannabis Lot
              </label>
              <select
                id="compliance-lot-select"
                data-testid="compliance-lot-select"
                value={selectedLotId}
                onChange={(e) => setSelectedLotId(e.target.value)}
                style={TOUCH_INPUT_STYLE}
              >
                {lotsOverview?.lots.map((lot) => (
                  <option key={lot.id} value={lot.id}>
                    {lot.lotBarcode} — {lot.strainName} ({lot.lotStage})
                    {lot.qapReleasedAt ? ' [RELEASED]' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <QrScannerInput
                label="Scan Lot Barcode"
                placeholder="LOT-2026-0001"
                onScan={handleBarcodeScan}
                busy={busy}
              />
            </div>
          </div>

          {selectedLot && (
            <div data-testid="selected-lot-compliance-panel">
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '8px',
                  marginBottom: '12px',
                }}
              >
                <span
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    backgroundColor: '#E2E8F0',
                    fontWeight: 700,
                  }}
                >
                  Stage: {selectedLot.lotStage} (
                  {selectedLot.isCtlsCategoryEventEstablished
                    ? selectedLot.establishedCtlsCategory
                    : 'UNESTABLISHED_ZERO_EVENTS'}
                  )
                </span>
                <span
                  style={{
                    padding: '6px 12px',
                    borderRadius: '6px',
                    backgroundColor: selectedLot.complianceHold
                      ? '#FEF2F2'
                      : '#ECFDF5',
                    border: `2px solid ${selectedLot.complianceHold ? '#991B1B' : '#047857'}`,
                    color: selectedLot.complianceHold ? '#991B1B' : '#065F46',
                    fontWeight: 700,
                  }}
                >
                  {selectedLot.complianceHold
                    ? 'COMPLIANCE HOLD ACTIVE'
                    : 'No Compliance Hold'}
                </span>
                {selectedLot.pathogenStatus === 'QUARANTINED_POSITIVE' && (
                  <span
                    data-testid="pathogen-quarantine-badge"
                    style={{
                      padding: '6px 12px',
                      borderRadius: '6px',
                      backgroundColor: '#FEF2F2',
                      border: '2px solid #991B1B',
                      color: '#991B1B',
                      fontWeight: 800,
                    }}
                  >
                    QUARANTINED_POSITIVE (HLVd) — Clear via FR-CAN-01 before
                    hold removal or release
                  </span>
                )}
                {selectedLot.releaseChecklist.productClassRequired && (
                  <span
                    data-testid="product-class-required-badge"
                    style={{
                      padding: '6px 12px',
                      borderRadius: '6px',
                      backgroundColor: '#FFFBEB',
                      border: '2px solid #92400E',
                      color: '#92400E',
                      fontWeight: 800,
                    }}
                  >
                    PRODUCT_CLASS_REQUIRED — Select finished product class
                    below
                  </span>
                )}
                {selectedLot.qapReleasedAt && (
                  <span
                    data-testid="post-release-lock-notice"
                    style={{
                      padding: '6px 12px',
                      borderRadius: '6px',
                      backgroundColor: '#ECFDF5',
                      border: '2px solid #14532D',
                      color: '#14532D',
                      fontWeight: 800,
                    }}
                  >
                    LOT_ALREADY_RELEASED ({selectedLot.qapReleasedAt}) —
                    Metadata locked; CoA replacement requires QAP recall first
                  </span>
                )}
              </div>

              {/* Release Checklist */}
              <div
                data-testid="release-checklist"
                style={{
                  padding: '12px',
                  borderRadius: '8px',
                  border: '2px solid #334155',
                  backgroundColor: '#F8FAFC',
                  marginBottom: '16px',
                }}
              >
                <p style={{ margin: '0 0 6px', fontWeight: 800 }}>
                  QAP Release Checklist —{' '}
                  {selectedLot.releaseChecklist.allowed
                    ? 'ELIGIBLE FOR QAP SIGN-OFF'
                    : `BLOCKED (${selectedLot.releaseChecklist.blockingCodes.join(', ')})`}
                </p>
                <p style={{ margin: 0, fontSize: '14px', fontWeight: 600 }}>
                  Product Class:{' '}
                  {selectedLot.releaseChecklist.productClass ?? 'UNDECLARED'} ·
                  60-Day NNCP:{' '}
                  {selectedLot.releaseChecklist.nncpExemptUnderS244
                    ? 'Exempt (s. 244)'
                    : selectedLot.releaseChecklist.nncpWaitSatisfied
                      ? `Satisfied (${selectedLot.releaseChecklist.nncpElapsedDays}d)`
                      : 'Required / Waiting'}{' '}
                  · PCP (s. 88.94):{' '}
                  {selectedLot.releaseChecklist.pcpRequired
                    ? selectedLot.releaseChecklist.pcpSatisfied
                      ? 'Attached'
                      : 'Required'
                    : 'Not required'}{' '}
                  · Lab CoA:{' '}
                  {selectedLot.releaseChecklist.coaAssessment.passed
                    ? 'Passed'
                    : 'Incomplete / Failed'}
                </p>
                {selectedLot.releaseChecklist.warnings.length > 0 && (
                  <p
                    style={{
                      margin: '6px 0 0',
                      fontSize: '13px',
                      fontWeight: 700,
                      color: '#92400E',
                    }}
                  >
                    {selectedLot.releaseChecklist.warnings.join(' ')}
                  </p>
                )}
              </div>

              {/* Regulatory Metadata & PCP Section */}
              <div
                style={{
                  border: '1px solid #94A3B8',
                  borderRadius: '8px',
                  padding: '12px',
                  marginBottom: '16px',
                }}
              >
                <h3 style={{ margin: '0 0 10px', fontSize: '16px', fontWeight: 800 }}>
                  Regulatory Metadata, 60-Day NNCP &amp; Private R2 PCP
                </h3>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: '10px',
                    marginBottom: '10px',
                  }}
                >
                  <label style={{ fontWeight: 700 }}>
                    Release Product Class
                    <select
                      data-testid="regulatory-product-class-select"
                      value={metaProductClass}
                      disabled={busy || selectedLot.qapReleasedAt !== null}
                      onChange={(e) => setMetaProductClass(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    >
                      <option value="">-- Select Product Class --</option>
                      {allowedProductClasses.map((cls) => (
                        <option key={cls} value={cls}>
                          {cls}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    NNCP Notice ID
                    <input
                      data-testid="regulatory-nncp-id-input"
                      type="text"
                      value={metaNncpNoticeId}
                      disabled={busy || selectedLot.qapReleasedAt !== null}
                      onChange={(e) => setMetaNncpNoticeId(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    NNCP Submitted Date (UTC)
                    <input
                      data-testid="regulatory-nncp-date-input"
                      type="date"
                      value={metaNncpSubmittedAt}
                      disabled={busy || selectedLot.qapReleasedAt !== null}
                      onChange={(e) => setMetaNncpSubmittedAt(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Upload PCP Document (Private R2)
                    <input
                      data-testid="pcp-file-input"
                      type="file"
                      accept="application/pdf,image/jpeg,image/png,image/webp"
                      disabled={busy || selectedLot.qapReleasedAt !== null}
                      onChange={(e) =>
                        void handleUploadEvidenceFile(
                          'pcp',
                          e.target.files?.[0] ?? null,
                        )
                      }
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                </div>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    data-testid="save-regulatory-metadata-btn"
                    onClick={() => void handleSaveRegulatoryMetadata()}
                    disabled={busy || selectedLot.qapReleasedAt !== null}
                    style={TOUCH_BUTTON_PRIMARY}
                  >
                    Save Regulatory Metadata
                  </button>
                  {selectedLot.pcpDocumentStorageKey && (
                    <button
                      type="button"
                      data-testid="presign-pcp-btn"
                      onClick={() =>
                        void handlePresignOpen(selectedLot.id, 'pcp')
                      }
                      disabled={busy}
                      style={TOUCH_BUTTON_SECONDARY}
                    >
                      View PCP (900s Presigned)
                    </button>
                  )}
                </div>
              </div>

              {/* Lab CoA Upload & Recording Section */}
              <div
                style={{
                  border: '1px solid #94A3B8',
                  borderRadius: '8px',
                  padding: '12px',
                  marginBottom: '16px',
                }}
              >
                <h3 style={{ margin: '0 0 10px', fontSize: '16px', fontWeight: 800 }}>
                  Record Private R2 Lab Certificate of Analysis (CoA)
                </h3>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                    gap: '10px',
                    marginBottom: '10px',
                  }}
                >
                  <label style={{ fontWeight: 700 }}>
                    Upload CoA PDF (Private R2)
                    <input
                      data-testid="coa-file-input"
                      type="file"
                      accept="application/pdf,image/jpeg,image/png,image/webp"
                      disabled={busy}
                      onChange={(e) =>
                        void handleUploadEvidenceFile(
                          'coa',
                          e.target.files?.[0] ?? null,
                        )
                      }
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    CoA R2 Storage Key
                    <input
                      data-testid="coa-storage-key-input"
                      type="text"
                      value={coaStorageKey}
                      onChange={(e) => setCoaStorageKey(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Certificate #
                    <input
                      data-testid="coa-cert-number-input"
                      type="text"
                      value={coaCertNumber}
                      onChange={(e) => setCoaCertNumber(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Lab Name
                    <input
                      data-testid="coa-lab-name-input"
                      type="text"
                      value={coaLabName}
                      onChange={(e) => setCoaLabName(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Tested At (ISO UTC)
                    <input
                      data-testid="coa-tested-at-input"
                      type="text"
                      placeholder="2026-10-15T12:00:00.000Z"
                      value={coaTestedAt}
                      onChange={(e) => setCoaTestedAt(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    THC (bps, 2650 = 26.50%)
                    <input
                      data-testid="coa-thc-bps-input"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="e.g. 2650"
                      value={coaThcBps}
                      onChange={(e) => setCoaThcBps(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Terpenes (bps)
                    <input
                      data-testid="coa-terpene-bps-input"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="e.g. 240"
                      value={coaTerpeneBps}
                      onChange={(e) => setCoaTerpeneBps(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Moisture (bps)
                    <input
                      data-testid="coa-moisture-bps-input"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="e.g. 1120"
                      value={coaMoistureBps}
                      onChange={(e) => setCoaMoistureBps(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Microbial Panel
                    <select
                      data-testid="coa-microbial-select"
                      value={coaMicrobialPass}
                      onChange={(e) =>
                        setCoaMicrobialPass(
                          e.target.value as 'true' | 'false' | 'null',
                        )
                      }
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    >
                      <option value="true">PASS</option>
                      <option value="false">FAIL</option>
                      <option value="null">PENDING / UNSET</option>
                    </select>
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Heavy Metals Panel
                    <select
                      value={coaHeavyMetalsPass}
                      onChange={(e) =>
                        setCoaHeavyMetalsPass(
                          e.target.value as 'true' | 'false' | 'null',
                        )
                      }
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    >
                      <option value="true">PASS</option>
                      <option value="false">FAIL</option>
                      <option value="null">PENDING / UNSET</option>
                    </select>
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Pesticides Panel
                    <select
                      value={coaPesticidesPass}
                      onChange={(e) =>
                        setCoaPesticidesPass(
                          e.target.value as 'true' | 'false' | 'null',
                        )
                      }
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    >
                      <option value="true">PASS</option>
                      <option value="false">FAIL</option>
                      <option value="null">PENDING / UNSET</option>
                    </select>
                  </label>
                </div>
                <button
                  type="button"
                  data-testid="record-coa-btn"
                  onClick={() => void handleRecordCoa()}
                  disabled={busy}
                  style={TOUCH_BUTTON_PRIMARY}
                >
                  Record Lab CoA
                </button>

                {selectedLot.coaHistory.length > 0 && (
                  <div style={{ marginTop: '12px' }}>
                    <h4 style={{ margin: '0 0 6px', fontWeight: 800 }}>
                      CoA Audit History ({selectedLot.coaHistory.length})
                    </h4>
                    {selectedLot.coaHistory.map((coa) => (
                      <div
                        key={coa.id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '8px',
                          borderBottom: '1px solid #CBD5E1',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>
                          {coa.coaCertificateNumber} ({coa.labName}) · Tested{' '}
                          {coa.testedAt.slice(0, 10)} · THC{' '}
                          {coa.thcPctBps !== null
                            ? `${(coa.thcPctBps / 100).toFixed(2)}%`
                            : '—'}{' '}
                          · Microbial:{' '}
                          {coa.microbialPass === null
                            ? 'UNSET'
                            : coa.microbialPass
                              ? 'PASS'
                              : 'FAIL'}
                        </span>
                        <button
                          type="button"
                          data-testid={`presign-coa-${coa.id}`}
                          onClick={() =>
                            void handlePresignOpen(
                              selectedLot.id,
                              'coa',
                              coa.id,
                            )
                          }
                          disabled={busy}
                          style={TOUCH_BUTTON_SECONDARY}
                        >
                          View CoA PDF (900s)
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* QAP Hold / Recall & Final Sign-Off */}
              <div
                style={{
                  border: '2px solid #0F172A',
                  borderRadius: '8px',
                  padding: '12px',
                }}
              >
                <h3 style={{ margin: '0 0 10px', fontSize: '16px', fontWeight: 800 }}>
                  QAP Hold / Recall &amp; Final Lot Release (CANNABIS_QAP_COMPLIANCE
                  + aal2)
                </h3>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: '10px',
                    marginBottom: '10px',
                  }}
                >
                  <label style={{ fontWeight: 700 }}>
                    Hold / Recall Reason Note
                    <input
                      data-testid="hold-reason-input"
                      type="text"
                      value={holdReasonNote}
                      onChange={(e) => setHoldReasonNote(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    Extract Container Total THC (mg, optional)
                    <input
                      data-testid="release-container-thc-input"
                      type="text"
                      value={releaseContainerThcMg}
                      onChange={(e) => setReleaseContainerThcMg(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                  <label style={{ fontWeight: 700 }}>
                    QAP Release Note (optional)
                    <input
                      type="text"
                      value={releaseNote}
                      onChange={(e) => setReleaseNote(e.target.value)}
                      style={{ ...TOUCH_INPUT_STYLE, marginTop: '4px' }}
                    />
                  </label>
                </div>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    data-testid="qap-place-hold-btn"
                    onClick={() => void handleSetComplianceHold(true)}
                    disabled={busy || !canSignOff || aal !== 'aal2'}
                    style={TOUCH_BUTTON_DANGER}
                  >
                    {selectedLot.qapReleasedAt
                      ? 'Recall Lot (Set Compliance Hold)'
                      : 'Place Compliance Hold'}
                  </button>
                  {selectedLot.complianceHold && (
                    <button
                      type="button"
                      data-testid="qap-clear-hold-btn"
                      onClick={() => void handleSetComplianceHold(false)}
                      disabled={busy || !canSignOff || aal !== 'aal2'}
                      style={TOUCH_BUTTON_SECONDARY}
                    >
                      Clear Compliance Hold
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="qap-release-lot-btn"
                    onClick={() => void handleReleaseLot()}
                    disabled={
                      busy ||
                      !canSignOff ||
                      aal !== 'aal2' ||
                      selectedLot.qapReleasedAt !== null
                    }
                    style={TOUCH_BUTTON_PRIMARY}
                  >
                    Sign Off &amp; Release Lot
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
