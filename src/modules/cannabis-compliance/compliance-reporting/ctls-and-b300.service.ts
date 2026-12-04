import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { DomainRuleError } from '@/core/domain';
import {
  assertCraB300ZeroDrift,
  assertCtlsContinuityCompliant,
  type CraB300ScheduleBalances,
  CTLS_REPORTING_CLASSES,
  type CtlsClassQuantity,
  type CtlsReportingClass,
  projectCraB300MonthlyReturn,
  projectCtlsMonthlyReconciliation,
} from '@/core/domain/cannabis';
import {
  assertCapability,
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import {
  aggregateLiveLotBalances,
  COMPLIANCE_REPORTING_AUDIT_ACTIONS,
  COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
  ComplianceReportingError,
  type ComplianceReportingRepository,
  type ComplianceReportingTx,
  computeIssue25CommandFingerprint,
  deriveIssue25ReceiptAuditId,
  type ExportCraB300MonthlyCommand,
  ExportCraB300MonthlyCommandSchema,
  type ExportCraB300MonthlyResult,
  type ExportCtlsMonthlyCommand,
  ExportCtlsMonthlyCommandSchema,
  type ExportCtlsMonthlyResult,
  type FilingReceiptJson,
  foldHistoricalLedgerOpeningBalances,
  getPreviousReportingPeriod,
  type MonthlyCompliancePreviewResult,
  parseExactBigInt,
  parseReportingPeriodBounds,
  parseStoredCraB300FilingReceipt,
  parseStoredCtlsFilingReceipt,
  type PriorLedgerDiscrepancyJson,
  resolveAuthoritativeFilingReceipt,
  serializeB300BalancesToJson,
  serializeCraB300MonthlyCsv,
  serializeCraB300Projection,
  serializeCtlsBalancesToJson,
  serializeCtlsMonthlyCsv,
  serializeCtlsProjection,
  type StoredCraB300FilingReceipt,
  type StoredCtlsFilingReceipt,
  type StoredIssue25CommandReceipt,
  toCraB300EventInputs,
  toCtlsEventInputs,
  toFilingReceiptJson,
} from './compliance-reporting.contracts';

export interface CtlsAndB300ServiceDeps {
  readonly repository: ComplianceReportingRepository;
  readonly clock?: { now(): Date };
}

export function assertComplianceReadCapability(
  session: AuthSessionContext,
): 'FULL' | 'SUMMARY_ONLY' {
  if (session.role === 'HUNTER_MECHANIC') {
    assertCapability(session, 'FR-CAN-04:read-summary');
    return 'SUMMARY_ONLY';
  }
  assertCapability(session, 'FR-CAN-04:read');
  return 'FULL';
}

export function assertComplianceExportCapability(
  session: AuthSessionContext,
): void {
  assertCapability(session, 'FR-CAN-04');
}

function parseCtlsExportCommand(raw: unknown): ExportCtlsMonthlyCommand {
  try {
    return ExportCtlsMonthlyCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid CTLS export command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid CTLS export command payload.',
    );
  }
}

function parseCraB300ExportCommand(raw: unknown): ExportCraB300MonthlyCommand {
  try {
    return ExportCraB300MonthlyCommandSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        `Invalid CRA B300 export command: ${err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')}`,
      );
    }
    throw new ComplianceReportingError(
      'INVALID_COMPLIANCE_INPUT',
      'Invalid CRA B300 export command payload.',
    );
  }
}

function resolveReplayReceipt<TResult>(params: {
  readonly existingReceipt: StoredIssue25CommandReceipt | null;
  readonly expectedAction: 'export-ctls' | 'export-b300';
  readonly expectedIdempotencyKey: string;
  readonly expectedFingerprint: string;
}): TResult | null {
  const { existingReceipt } = params;
  if (!existingReceipt) {
    return null;
  }
  if (
    existingReceipt.action !== params.expectedAction ||
    existingReceipt.idempotencyKey !==
      params.expectedIdempotencyKey.toLowerCase() ||
    existingReceipt.commandFingerprint !== params.expectedFingerprint
  ) {
    throw new ComplianceReportingError(
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different compliance export action, actor, or payload.',
    );
  }
  return existingReceipt.result as unknown as TResult;
}

function toPartialCtlsBalancesMap(
  rawMap:
    | Partial<
        Record<
          CtlsReportingClass,
          { readonly massTenthGrams: unknown; readonly discreteUnits: number } | null
        >
      >
    | null
    | undefined,
  fieldName: string,
): Partial<Record<CtlsReportingClass, CtlsClassQuantity | null>> | null {
  if (!rawMap) {
    return null;
  }
  const out: Partial<Record<CtlsReportingClass, CtlsClassQuantity | null>> = {};
  for (const cls of CTLS_REPORTING_CLASSES) {
    const val = rawMap[cls];
    if (val === undefined) {
      continue;
    }
    if (val === null) {
      out[cls] = null;
      continue;
    }
    out[cls] = {
      massTenthGrams: parseExactBigInt(
        val.massTenthGrams,
        `${fieldName}.${cls}.massTenthGrams`,
      ),
      discreteUnits: val.discreteUnits,
    };
  }
  return out;
}

function toB300Balances(
  raw: {
    readonly floweringMassTenthGrams: unknown;
    readonly nonFloweringMassTenthGrams: unknown;
    readonly vegetativePlants: number;
    readonly extractTotalThcMg: unknown;
  } | null | undefined,
  fieldName: string,
): CraB300ScheduleBalances | null {
  if (!raw) {
    return null;
  }
  return {
    floweringMassTenthGrams: parseExactBigInt(
      raw.floweringMassTenthGrams,
      `${fieldName}.floweringMassTenthGrams`,
    ),
    nonFloweringMassTenthGrams: parseExactBigInt(
      raw.nonFloweringMassTenthGrams,
      `${fieldName}.nonFloweringMassTenthGrams`,
    ),
    vegetativePlants: raw.vegetativePlants,
    extractTotalThcMg: parseExactBigInt(
      raw.extractTotalThcMg,
      `${fieldName}.extractTotalThcMg`,
    ),
  };
}

function computePriorCtlsLedgerDiscrepancies(
  actual: Readonly<Record<CtlsReportingClass, CtlsClassQuantity>>,
  expected: Readonly<Record<CtlsReportingClass, CtlsClassQuantity>>,
): PriorLedgerDiscrepancyJson[] {
  const discrepancies: PriorLedgerDiscrepancyJson[] = [];
  for (const cls of CTLS_REPORTING_CLASSES) {
    const a = actual[cls];
    const e = expected[cls];
    if (
      a.massTenthGrams !== e.massTenthGrams ||
      a.discreteUnits !== e.discreteUnits
    ) {
      discrepancies.push({
        ctlsClass: cls,
        expectedMassTenthGrams: e.massTenthGrams.toString(),
        actualMassTenthGrams: a.massTenthGrams.toString(),
        expectedDiscreteUnits: e.discreteUnits,
        actualDiscreteUnits: a.discreteUnits,
      });
    }
  }
  return discrepancies;
}

function b300BalancesEqual(
  a: CraB300ScheduleBalances,
  b: CraB300ScheduleBalances,
): boolean {
  return (
    a.floweringMassTenthGrams === b.floweringMassTenthGrams &&
    a.nonFloweringMassTenthGrams === b.nonFloweringMassTenthGrams &&
    a.vegetativePlants === b.vegetativePlants &&
    a.extractTotalThcMg === b.extractTotalThcMg
  );
}

async function resolveAuthoritativeCtlsReceiptForPeriod(
  tx: ComplianceReportingTx,
  organizationId: string,
  reportingPeriod: string,
): Promise<StoredCtlsFilingReceipt | null> {
  const rows = await tx.listFilingReceiptsForPeriod(
    organizationId,
    COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED,
    reportingPeriod,
  );
  const parsed: StoredCtlsFilingReceipt[] = [];
  for (const row of rows) {
    const rec = parseStoredCtlsFilingReceipt(row.auditLogId, row.nextState);
    if (!rec || rec.reportingPeriod !== reportingPeriod) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Corrupted CTLS filing receipt "${row.auditLogId}" for period "${reportingPeriod}".`,
      );
    }
    parsed.push(rec);
  }
  return resolveAuthoritativeFilingReceipt(parsed);
}

async function resolveAuthoritativeB300ReceiptForPeriod(
  tx: ComplianceReportingTx,
  organizationId: string,
  reportingPeriod: string,
): Promise<StoredCraB300FilingReceipt | null> {
  const rows = await tx.listFilingReceiptsForPeriod(
    organizationId,
    COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
    reportingPeriod,
  );
  const parsed: StoredCraB300FilingReceipt[] = [];
  for (const row of rows) {
    const rec = parseStoredCraB300FilingReceipt(row.auditLogId, row.nextState);
    if (!rec || rec.reportingPeriod !== reportingPeriod) {
      throw new ComplianceReportingError(
        'COMPLIANCE_INTEGRITY_ERROR',
        `Corrupted CRA B300 filing receipt "${row.auditLogId}" for period "${reportingPeriod}".`,
      );
    }
    parsed.push(rec);
  }
  return resolveAuthoritativeFilingReceipt(parsed);
}

/**
 * FR-CAN-04 Monthly Statutory Filing Service:
 * - 14-class Health Canada CTLS Monthly Continuity (`0.0001 kg`, `±5.0%` tolerance,
 *   3-layer provenance separation, monotonic `amendmentSequence`, `CULTIVATION_WASTE` exclusion).
 * - CRA Form B300 Monthly Excise Return (`$1.00/g` flowering, `$0.30/g` non-flowering,
 *   vegetative plants, `$0.01/mg` extract `totalThcMg`, zero-tolerance continuity).
 */
export class CtlsAndB300Service {
  private readonly repository: ComplianceReportingRepository;
  private readonly clock: { now(): Date };

  public constructor(deps: CtlsAndB300ServiceDeps) {
    this.repository = deps.repository;
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  public async getMonthlyPreview(
    session: AuthSessionContext,
    input: { readonly reportingPeriod: string },
  ): Promise<MonthlyCompliancePreviewResult> {
    const accessMode = assertComplianceReadCapability(session);
    const tenantCtx = toTenantExecutionContext(session);
    const { reportingPeriod, periodStartUtc, periodEndExclusiveUtc } =
      parseReportingPeriodBounds(input.reportingPeriod);
    const previousReportingPeriod = getPreviousReportingPeriod(reportingPeriod);

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      const org = await tx.readOrganizationRecord(tenantCtx.organizationId);
      if (!org) {
        throw new ComplianceReportingError(
          'COMPLIANCE_INTEGRITY_ERROR',
          `Active organization "${tenantCtx.organizationId}" not found inside tenant transaction.`,
        );
      }

      const [
        allEvents,
        currentCtlsReceipt,
        latestPriorCtlsPeriod,
        currentB300Receipt,
        latestPriorB300Period,
      ] = await Promise.all([
        tx.listCanonicalEventsBefore(
          tenantCtx.organizationId,
          periodEndExclusiveUtc,
        ),
        resolveAuthoritativeCtlsReceiptForPeriod(
          tx,
          tenantCtx.organizationId,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodBefore(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED,
          reportingPeriod,
        ),
        resolveAuthoritativeB300ReceiptForPeriod(
          tx,
          tenantCtx.organizationId,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodBefore(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
          reportingPeriod,
        ),
      ]);

      const [priorCtlsReceipt, priorB300Receipt] = await Promise.all([
        latestPriorCtlsPeriod
          ? resolveAuthoritativeCtlsReceiptForPeriod(
              tx,
              tenantCtx.organizationId,
              latestPriorCtlsPeriod,
            )
          : Promise.resolve(null),
        latestPriorB300Period
          ? resolveAuthoritativeB300ReceiptForPeriod(
              tx,
              tenantCtx.organizationId,
              latestPriorB300Period,
            )
          : Promise.resolve(null),
      ]);

      const historicalEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() < periodStartUtc.getTime(),
      );
      const inPeriodEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() >= periodStartUtc.getTime(),
      );

      const historicalFold = foldHistoricalLedgerOpeningBalances({
        organizationId: tenantCtx.organizationId,
        events: historicalEvents,
      });

      const ctlsPriorGap =
        latestPriorCtlsPeriod !== null &&
        latestPriorCtlsPeriod !== previousReportingPeriod;
      const b300PriorGap =
        latestPriorB300Period !== null &&
        latestPriorB300Period !== previousReportingPeriod;
      const priorPeriodGapDetected = ctlsPriorGap || b300PriorGap;

      let priorLedgerDiscrepancies: PriorLedgerDiscrepancyJson[] = [];
      if (
        !ctlsPriorGap &&
        priorCtlsReceipt !== null &&
        latestPriorCtlsPeriod === previousReportingPeriod
      ) {
        priorLedgerDiscrepancies = computePriorCtlsLedgerDiscrepancies(
          historicalFold.ctlsByClass,
          priorCtlsReceipt.ledgerCumulativeClosingByClass,
        );
      }

      const ctlsOpeningByClass =
        !ctlsPriorGap && priorCtlsReceipt !== null
          ? priorCtlsReceipt.reportedClosingByClass
          : historicalFold.ctlsByClass;

      const ctlsReconciliation = projectCtlsMonthlyReconciliation({
        organizationId: tenantCtx.organizationId,
        reportingPeriod,
        openingByClass: ctlsOpeningByClass,
        priorPeriodClosingByClass:
          !ctlsPriorGap && priorCtlsReceipt !== null
            ? priorCtlsReceipt.reportedClosingByClass
            : null,
        reportedClosingByClass:
          currentCtlsReceipt?.reportedClosingByClass ?? null,
        events: toCtlsEventInputs(inPeriodEvents),
      });

      const b300Projection = projectCraB300MonthlyReturn({
        organizationId: tenantCtx.organizationId,
        reportingPeriod,
        openingBalances: historicalFold.b300,
        priorPeriodClosingBalances:
          !b300PriorGap && priorB300Receipt !== null
            ? priorB300Receipt.reportedClosingBalances
            : null,
        reportedClosingBalances:
          currentB300Receipt?.reportedClosingBalances ?? null,
        events: toCraB300EventInputs(inPeriodEvents),
      });

      let liveLotBalances: MonthlyCompliancePreviewResult['liveLotBalances'] =
        null;
      if (accessMode === 'FULL') {
        const lots = await tx.listLots(tenantCtx.organizationId);
        const lotEvents = await tx.listCanonicalEventsForLots(
          tenantCtx.organizationId,
          lots.map((l) => l.id),
        );
        const eventsByLotId = new Map<
          string,
          typeof allEvents extends readonly (infer T)[] ? T[] : never
        >();
        for (const ev of lotEvents) {
          const arr = eventsByLotId.get(ev.cannabisLotId) ?? [];
          arr.push(ev);
          eventsByLotId.set(ev.cannabisLotId, arr);
        }
        const aggregated = aggregateLiveLotBalances({ lots, eventsByLotId });
        liveLotBalances = {
          ctlsByClass: serializeCtlsBalancesToJson(aggregated.ctlsByClass),
          b300: serializeB300BalancesToJson(aggregated.b300),
        };
      }

      return {
        accessMode,
        organizationId: tenantCtx.organizationId,
        organizationName: org.name,
        healthCanadaLicenseNumber:
          accessMode === 'FULL' ? org.healthCanadaLicenseNumber : null,
        craBusinessNumberBn15:
          accessMode === 'FULL' ? org.craBusinessNumberBn15 : null,
        reportingPeriod,
        previousReportingPeriod,
        priorPeriodGapDetected,
        latestPriorCtlsPeriod,
        latestPriorB300Period,
        priorLedgerIntegrity: {
          verified: priorLedgerDiscrepancies.length === 0,
          discrepancies: priorLedgerDiscrepancies,
        },
        bookLedgerOpeningByClass:
          accessMode === 'FULL'
            ? serializeCtlsBalancesToJson(historicalFold.ctlsByClass)
            : null,
        ctlsOpeningByClass:
          accessMode === 'FULL'
            ? serializeCtlsBalancesToJson(ctlsOpeningByClass)
            : null,
        priorCtlsFilingReceipt:
          accessMode === 'FULL' && priorCtlsReceipt
            ? toFilingReceiptJson(priorCtlsReceipt)
            : null,
        currentCtlsFilingReceipt:
          accessMode === 'FULL' && currentCtlsReceipt
            ? toFilingReceiptJson(currentCtlsReceipt)
            : null,
        priorB300FilingReceipt:
          accessMode === 'FULL' && priorB300Receipt
            ? toFilingReceiptJson(priorB300Receipt)
            : null,
        currentB300FilingReceipt:
          accessMode === 'FULL' && currentB300Receipt
            ? toFilingReceiptJson(currentB300Receipt)
            : null,
        ctls: serializeCtlsProjection(ctlsReconciliation),
        b300: serializeCraB300Projection(b300Projection),
        liveLotBalances,
      };
    });
  }

  public async exportCtlsMonthlyReport(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<ExportCtlsMonthlyResult> {
    assertComplianceExportCapability(session);
    const command = parseCtlsExportCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const { reportingPeriod, periodStartUtc, periodEndExclusiveUtc } =
      parseReportingPeriodBounds(command.reportingPeriod);
    const previousReportingPeriod = getPreviousReportingPeriod(reportingPeriod);

    if (
      command.allowAmendedExport === true &&
      (!command.amendmentReasonNote ||
        command.amendmentReasonNote.trim().length < 5)
    ) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'amendmentReasonNote (>= 5 characters) is required when allowAmendedExport is true.',
      );
    }

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'export-ctls',
      payload: {
        reportingPeriod,
        format: command.format,
        reportedClosingByClass: command.reportedClosingByClass,
        priorPeriodClosingByClass: command.priorPeriodClosingByClass ?? null,
        allowAmendedExport: command.allowAmendedExport === true,
        amendmentReasonNote: command.amendmentReasonNote?.trim() ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireExportAdvisoryLock(tenantCtx.organizationId, 'CTLS');

      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<ExportCtlsMonthlyResult>({
        existingReceipt,
        expectedAction: 'export-ctls',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const org = await tx.readOrganizationRecord(tenantCtx.organizationId);
      if (!org) {
        throw new ComplianceReportingError(
          'COMPLIANCE_INTEGRITY_ERROR',
          `Active organization "${tenantCtx.organizationId}" not found.`,
        );
      }

      const [
        currentAuthoritative,
        latestPriorPeriod,
        laterPeriod,
        allEvents,
      ] = await Promise.all([
        resolveAuthoritativeCtlsReceiptForPeriod(
          tx,
          tenantCtx.organizationId,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodBefore(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodAfter(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED,
          reportingPeriod,
        ),
        tx.listCanonicalEventsBefore(
          tenantCtx.organizationId,
          periodEndExclusiveUtc,
        ),
      ]);

      if (currentAuthoritative !== null) {
        if (command.allowAmendedExport !== true) {
          throw new ComplianceReportingError(
            'REPORTING_PERIOD_ALREADY_EXPORTED',
            `CTLS monthly report for "${reportingPeriod}" has already been exported (amendmentSequence=${currentAuthoritative.amendmentSequence}). Supply allowAmendedExport=true with amendmentReasonNote to issue an audited amendment.`,
            {
              reportingPeriod,
              existingAuditLogId: currentAuthoritative.auditLogId,
              amendmentSequence: currentAuthoritative.amendmentSequence,
            },
          );
        }
      } else if (command.allowAmendedExport === true) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          `Cannot set allowAmendedExport=true for "${reportingPeriod}" because no prior CTLS filing exists for that period.`,
        );
      }

      if (laterPeriod !== null) {
        throw new ComplianceReportingError(
          'SUBSEQUENT_PERIOD_ALREADY_EXPORTED',
          `Cannot ${currentAuthoritative !== null ? 'amend' : 'retroactively export'} CTLS filing for "${reportingPeriod}" because subsequent period "${laterPeriod}" has already been exported.`,
          { reportingPeriod, laterPeriod },
        );
      }

      if (
        latestPriorPeriod !== null &&
        latestPriorPeriod !== previousReportingPeriod
      ) {
        throw new ComplianceReportingError(
          'PRIOR_REPORTING_PERIOD_UNFILED',
          `Cannot export CTLS report for "${reportingPeriod}": immediate prior period "${previousReportingPeriod}" is unfiled (latest prior filing is "${latestPriorPeriod}").`,
          {
            reportingPeriod,
            expectedPriorPeriod: previousReportingPeriod,
            latestPriorPeriod,
          },
        );
      }

      const priorAuthoritative =
        latestPriorPeriod !== null
          ? await resolveAuthoritativeCtlsReceiptForPeriod(
              tx,
              tenantCtx.organizationId,
              latestPriorPeriod,
            )
          : null;

      const historicalEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() < periodStartUtc.getTime(),
      );
      const inPeriodEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() >= periodStartUtc.getTime(),
      );

      const historicalFold = foldHistoricalLedgerOpeningBalances({
        organizationId: tenantCtx.organizationId,
        events: historicalEvents,
      });
      const cumulativeFold = foldHistoricalLedgerOpeningBalances({
        organizationId: tenantCtx.organizationId,
        events: allEvents,
      });

      if (priorAuthoritative !== null) {
        const discrepancies = computePriorCtlsLedgerDiscrepancies(
          historicalFold.ctlsByClass,
          priorAuthoritative.ledgerCumulativeClosingByClass,
        );
        if (discrepancies.length > 0) {
          throw new ComplianceReportingError(
            'CTLS_PRIOR_PERIOD_LEDGER_TAMPERED',
            `Historical < ${reportingPeriod} book ledger differs from filed prior period "${previousReportingPeriod}" cumulative snapshot across ${discrepancies.length} class(es).`,
            {
              reportingPeriod,
              priorReportingPeriod: previousReportingPeriod,
              discrepancies,
            },
          );
        }
      }

      const openingByClass = priorAuthoritative
        ? priorAuthoritative.reportedClosingByClass
        : historicalFold.ctlsByClass;

      const callerPriorClosing = toPartialCtlsBalancesMap(
        command.priorPeriodClosingByClass,
        'priorPeriodClosingByClass',
      );
      const effectivePriorClosing =
        callerPriorClosing ??
        (priorAuthoritative ? priorAuthoritative.reportedClosingByClass : null);

      const reportedClosingByClass =
        toPartialCtlsBalancesMap(
          command.reportedClosingByClass,
          'reportedClosingByClass',
        ) ?? {};

      const reconciliation = assertCtlsContinuityCompliant({
        organizationId: tenantCtx.organizationId,
        reportingPeriod,
        openingByClass,
        priorPeriodClosingByClass: effectivePriorClosing,
        reportedClosingByClass,
        events: toCtlsEventInputs(inPeriodEvents),
      });

      const amendmentSequence = currentAuthoritative
        ? currentAuthoritative.amendmentSequence + 1
        : 0;
      const amendsAuditLogId = currentAuthoritative
        ? currentAuthoritative.auditLogId
        : null;
      const amendmentReasonNote =
        command.allowAmendedExport === true
          ? command.amendmentReasonNote!.trim()
          : null;

      const expectedClosingByClass = {} as Record<
        CtlsReportingClass,
        CtlsClassQuantity
      >;
      const verifiedReportedClosingByClass = {} as Record<
        CtlsReportingClass,
        CtlsClassQuantity
      >;
      for (const row of reconciliation.rows) {
        expectedClosingByClass[row.ctlsClass] = {
          massTenthGrams: row.expectedClosingMassTenthGrams,
          discreteUnits: row.expectedClosingDiscreteUnits,
        };
        verifiedReportedClosingByClass[row.ctlsClass] = {
          massTenthGrams: row.reportedClosingMassTenthGrams!,
          discreteUnits: row.reportedClosingDiscreteUnits!,
        };
      }

      const csvContent = serializeCtlsMonthlyCsv({
        organizationName: org.name,
        healthCanadaLicenseNumber: org.healthCanadaLicenseNumber,
        amendmentSequence,
        reconciliation,
      });
      const csvSha256Hash = createHash('sha256')
        .update(csvContent, 'utf8')
        .digest('hex');
      const exportedAt = this.clock.now();

      const filingReceipt: FilingReceiptJson = {
        auditLogId: receiptAuditId,
        reportKind: 'CTLS',
        reportingPeriod,
        amendmentSequence,
        amendsAuditLogId,
        amendmentReasonNote,
        csvSha256Hash,
        exportedAt: exportedAt.toISOString(),
        exportedByUserId: tenantCtx.userId,
      };

      const result: ExportCtlsMonthlyResult = {
        replayed: false,
        format: command.format,
        filingReceipt,
        ctls: serializeCtlsProjection(reconciliation),
        csvContent,
        fileName: `health-canada-ctls-${reportingPeriod}-v${amendmentSequence}.csv`,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CTLS_MONTHLY_REPORT',
        entityId: reportingPeriod,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.CTLS_EXPORTED,
        previousState: currentAuthoritative
          ? {
              previousAuditLogId: currentAuthoritative.auditLogId,
              previousAmendmentSequence: currentAuthoritative.amendmentSequence,
            }
          : null,
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'export-ctls',
            commandFingerprint,
            result,
          },
          filingSnapshot: {
            reportKind: 'CTLS',
            reportingPeriod,
            amendmentSequence,
            amendsAuditLogId,
            amendmentReasonNote,
            csvSha256Hash,
            exportedAt: exportedAt.toISOString(),
            exportedByUserId: tenantCtx.userId,
            ledgerCumulativeClosingByClass: serializeCtlsBalancesToJson(
              cumulativeFold.ctlsByClass,
            ),
            expectedClosingByClass: serializeCtlsBalancesToJson(
              expectedClosingByClass,
            ),
            reportedClosingByClass: serializeCtlsBalancesToJson(
              verifiedReportedClosingByClass,
            ),
          },
        },
        createdAt: exportedAt,
      });

      return result;
    });
  }

  public async exportCraB300MonthlyReport(
    session: AuthSessionContext,
    rawCommand: unknown,
  ): Promise<ExportCraB300MonthlyResult> {
    assertComplianceExportCapability(session);
    const command = parseCraB300ExportCommand(rawCommand);
    const tenantCtx = toTenantExecutionContext(session);
    const normalizedKey = command.idempotencyKey.toLowerCase();
    const { reportingPeriod, periodStartUtc, periodEndExclusiveUtc } =
      parseReportingPeriodBounds(command.reportingPeriod);
    const previousReportingPeriod = getPreviousReportingPeriod(reportingPeriod);

    if (
      command.allowAmendedExport === true &&
      (!command.amendmentReasonNote ||
        command.amendmentReasonNote.trim().length < 5)
    ) {
      throw new ComplianceReportingError(
        'INVALID_COMPLIANCE_INPUT',
        'amendmentReasonNote (>= 5 characters) is required when allowAmendedExport is true.',
      );
    }

    const receiptAuditId = deriveIssue25ReceiptAuditId(
      tenantCtx.organizationId,
      normalizedKey,
    );
    const commandFingerprint = computeIssue25CommandFingerprint({
      organizationId: tenantCtx.organizationId,
      actorUserId: tenantCtx.userId,
      action: 'export-b300',
      payload: {
        reportingPeriod,
        format: command.format,
        reportedClosingBalances: command.reportedClosingBalances ?? null,
        priorPeriodClosingBalances: command.priorPeriodClosingBalances ?? null,
        allowAmendedExport: command.allowAmendedExport === true,
        amendmentReasonNote: command.amendmentReasonNote?.trim() ?? null,
      },
    });

    return this.repository.withTenantTransaction(tenantCtx, async (tx) => {
      await tx.acquireExportAdvisoryLock(tenantCtx.organizationId, 'B300');

      const existingReceipt = await tx.findCommandReceipt(
        tenantCtx.organizationId,
        receiptAuditId,
      );
      const replay = resolveReplayReceipt<ExportCraB300MonthlyResult>({
        existingReceipt,
        expectedAction: 'export-b300',
        expectedIdempotencyKey: normalizedKey,
        expectedFingerprint: commandFingerprint,
      });
      if (replay) {
        return {
          ...replay,
          replayed: true,
        };
      }

      const org = await tx.readOrganizationRecord(tenantCtx.organizationId);
      if (!org) {
        throw new ComplianceReportingError(
          'COMPLIANCE_INTEGRITY_ERROR',
          `Active organization "${tenantCtx.organizationId}" not found.`,
        );
      }

      const [
        currentAuthoritative,
        latestPriorPeriod,
        laterPeriod,
        allEvents,
      ] = await Promise.all([
        resolveAuthoritativeB300ReceiptForPeriod(
          tx,
          tenantCtx.organizationId,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodBefore(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
          reportingPeriod,
        ),
        tx.findLatestFiledPeriodAfter(
          tenantCtx.organizationId,
          COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
          reportingPeriod,
        ),
        tx.listCanonicalEventsBefore(
          tenantCtx.organizationId,
          periodEndExclusiveUtc,
        ),
      ]);

      if (currentAuthoritative !== null) {
        if (command.allowAmendedExport !== true) {
          throw new ComplianceReportingError(
            'REPORTING_PERIOD_ALREADY_EXPORTED',
            `CRA Form B300 return for "${reportingPeriod}" has already been exported (amendmentSequence=${currentAuthoritative.amendmentSequence}). Supply allowAmendedExport=true with amendmentReasonNote to issue an audited amendment.`,
            {
              reportingPeriod,
              existingAuditLogId: currentAuthoritative.auditLogId,
              amendmentSequence: currentAuthoritative.amendmentSequence,
            },
          );
        }
      } else if (command.allowAmendedExport === true) {
        throw new ComplianceReportingError(
          'INVALID_COMPLIANCE_INPUT',
          `Cannot set allowAmendedExport=true for "${reportingPeriod}" because no prior CRA B300 return exists for that period.`,
        );
      }

      if (laterPeriod !== null) {
        throw new ComplianceReportingError(
          'SUBSEQUENT_PERIOD_ALREADY_EXPORTED',
          `Cannot ${currentAuthoritative !== null ? 'amend' : 'retroactively export'} CRA B300 return for "${reportingPeriod}" because subsequent period "${laterPeriod}" has already been exported.`,
          { reportingPeriod, laterPeriod },
        );
      }

      if (
        latestPriorPeriod !== null &&
        latestPriorPeriod !== previousReportingPeriod
      ) {
        throw new ComplianceReportingError(
          'PRIOR_REPORTING_PERIOD_UNFILED',
          `Cannot export CRA Form B300 return for "${reportingPeriod}": immediate prior period "${previousReportingPeriod}" is unfiled (latest prior filing is "${latestPriorPeriod}").`,
          {
            reportingPeriod,
            expectedPriorPeriod: previousReportingPeriod,
            latestPriorPeriod,
          },
        );
      }

      const priorAuthoritative =
        latestPriorPeriod !== null
          ? await resolveAuthoritativeB300ReceiptForPeriod(
              tx,
              tenantCtx.organizationId,
              latestPriorPeriod,
            )
          : null;

      const historicalEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() < periodStartUtc.getTime(),
      );
      const inPeriodEvents = allEvents.filter(
        (ev) => ev.occurredAt.getTime() >= periodStartUtc.getTime(),
      );

      const historicalFold = foldHistoricalLedgerOpeningBalances({
        organizationId: tenantCtx.organizationId,
        events: historicalEvents,
      });
      const cumulativeFold = foldHistoricalLedgerOpeningBalances({
        organizationId: tenantCtx.organizationId,
        events: allEvents,
      });

      const callerPriorClosing = toB300Balances(
        command.priorPeriodClosingBalances,
        'priorPeriodClosingBalances',
      );

      if (
        priorAuthoritative !== null &&
        !b300BalancesEqual(
          historicalFold.b300,
          priorAuthoritative.reportedClosingBalances,
        )
      ) {
        throw new DomainRuleError(
          'B300_OPENING_BALANCE_DRIFT',
          `CRA Form B300 opening ledger for "${reportingPeriod}" drifts from authoritative prior period "${previousReportingPeriod}" filed closing.`,
          {
            reportingPeriod,
            priorReportingPeriod: previousReportingPeriod,
          },
        );
      }

      if (
        priorAuthoritative !== null &&
        callerPriorClosing !== null &&
        !b300BalancesEqual(
          callerPriorClosing,
          priorAuthoritative.reportedClosingBalances,
        )
      ) {
        throw new DomainRuleError(
          'B300_OPENING_BALANCE_DRIFT',
          `Caller-supplied priorPeriodClosingBalances disagrees with authoritative filed closing for "${previousReportingPeriod}".`,
          {
            reportingPeriod,
            priorReportingPeriod: previousReportingPeriod,
          },
        );
      }

      const effectivePriorClosing =
        callerPriorClosing ??
        (priorAuthoritative ? priorAuthoritative.reportedClosingBalances : null);

      const reportedClosingBalances = toB300Balances(
        command.reportedClosingBalances,
        'reportedClosingBalances',
      );

      const b300Result = assertCraB300ZeroDrift({
        organizationId: tenantCtx.organizationId,
        reportingPeriod,
        openingBalances: historicalFold.b300,
        priorPeriodClosingBalances: effectivePriorClosing,
        reportedClosingBalances,
        events: toCraB300EventInputs(inPeriodEvents),
      });

      const amendmentSequence = currentAuthoritative
        ? currentAuthoritative.amendmentSequence + 1
        : 0;
      const amendsAuditLogId = currentAuthoritative
        ? currentAuthoritative.auditLogId
        : null;
      const amendmentReasonNote =
        command.allowAmendedExport === true
          ? command.amendmentReasonNote!.trim()
          : null;

      const csvContent = serializeCraB300MonthlyCsv({
        organizationName: org.name,
        craBusinessNumberBn15: org.craBusinessNumberBn15,
        amendmentSequence,
        b300: b300Result,
      });
      const csvSha256Hash = createHash('sha256')
        .update(csvContent, 'utf8')
        .digest('hex');
      const exportedAt = this.clock.now();

      const filingReceipt: FilingReceiptJson = {
        auditLogId: receiptAuditId,
        reportKind: 'B300',
        reportingPeriod,
        amendmentSequence,
        amendsAuditLogId,
        amendmentReasonNote,
        csvSha256Hash,
        exportedAt: exportedAt.toISOString(),
        exportedByUserId: tenantCtx.userId,
      };

      const verifiedClosing: CraB300ScheduleBalances = {
        floweringMassTenthGrams:
          b300Result.schedules.floweringMaterial.reportedClosing!,
        nonFloweringMassTenthGrams:
          b300Result.schedules.nonFloweringMaterial.reportedClosing!,
        vegetativePlants: b300Result.schedules.vegetativePlants.reportedClosing!,
        extractTotalThcMg:
          b300Result.schedules.extractTotalThc.reportedClosing!,
      };

      const result: ExportCraB300MonthlyResult = {
        replayed: false,
        format: command.format,
        filingReceipt,
        b300: serializeCraB300Projection(b300Result),
        csvContent,
        fileName: `cra-form-b300-${reportingPeriod}-v${amendmentSequence}.csv`,
      };

      await tx.createAuditLog({
        id: receiptAuditId,
        organizationId: tenantCtx.organizationId,
        actorUserId: tenantCtx.userId,
        entityType: 'CRA_B300_MONTHLY_REPORT',
        entityId: reportingPeriod,
        action: COMPLIANCE_REPORTING_AUDIT_ACTIONS.CRA_B300_EXPORTED,
        previousState: currentAuthoritative
          ? {
              previousAuditLogId: currentAuthoritative.auditLogId,
              previousAmendmentSequence: currentAuthoritative.amendmentSequence,
            }
          : null,
        nextState: {
          commandReceipt: {
            schemaVersion: COMPLIANCE_REPORTING_RECEIPT_SCHEMA_VERSION,
            idempotencyKey: normalizedKey,
            action: 'export-b300',
            commandFingerprint,
            result,
          },
          filingSnapshot: {
            reportKind: 'B300',
            reportingPeriod,
            amendmentSequence,
            amendsAuditLogId,
            amendmentReasonNote,
            csvSha256Hash,
            exportedAt: exportedAt.toISOString(),
            exportedByUserId: tenantCtx.userId,
            ledgerCumulativeClosingBalances: serializeB300BalancesToJson(
              cumulativeFold.b300,
            ),
            reportedClosingBalances:
              serializeB300BalancesToJson(verifiedClosing),
          },
        },
        createdAt: exportedAt,
      });

      return result;
    });
  }
}
