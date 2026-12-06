import type {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisProductionRunStatus,
  CannabisRunType,
  CanonicalCannabisEventType,
  CurrencyCode,
  ExpenseCategory,
  OrganizationType,
  ReceiptVerificationState,
} from '@prisma/client';
import type {
  CannabisCommercialScoreboardPolicy,
  CannabisScoreboardGate2Targets,
  CannabisScoreboardRoomPolicy,
  PricingAndCompliancePolicy,
} from '@/core/ports';
import type { TenantExecutionContext } from '@/infrastructure/db/tenant-transaction';
import { type AuthSessionContext, assertCapability } from '@/modules/shared-ops/auth';
import {
  CANONICAL_SCOREBOARD_ROOMS,
  normalizeRoomCode,
} from './scoreboard.formatters';

export type CommercialScoreboardErrorCode =
  | 'INVALID_SCOREBOARD_INPUT'
  | 'CAPABILITY_FORBIDDEN'
  | 'MEMBERSHIP_REVOKED_OR_INACTIVE'
  | 'LOT_NOT_FOUND'
  | 'LOT_SPEC_SHEET_NOT_RELEASED'
  | 'INVALID_PUBLIC_MEDIA_URL'
  | 'SCOREBOARD_INTEGRITY_ERROR';

export type CommercialScoreboardErrorStatus =
  | 400
  | 403
  | 404
  | 422
  | 500;

const ERROR_STATUS_BY_CODE: Readonly<
  Record<CommercialScoreboardErrorCode, CommercialScoreboardErrorStatus>
> = {
  INVALID_SCOREBOARD_INPUT: 400,
  CAPABILITY_FORBIDDEN: 403,
  MEMBERSHIP_REVOKED_OR_INACTIVE: 403,
  LOT_NOT_FOUND: 404,
  LOT_SPEC_SHEET_NOT_RELEASED: 422,
  INVALID_PUBLIC_MEDIA_URL: 422,
  SCOREBOARD_INTEGRITY_ERROR: 500,
};

export class CommercialScoreboardError extends Error {
  public readonly code: CommercialScoreboardErrorCode;
  public readonly status: CommercialScoreboardErrorStatus;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(
    code: CommercialScoreboardErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'CommercialScoreboardError';
    this.code = code;
    this.status = ERROR_STATUS_BY_CODE[code];
    this.details = details;
  }
}

export function assertScoreboardReadCapability(
  session: AuthSessionContext,
): 'FULL' | 'SUMMARY_ONLY' {
  if (session.role === 'HUNTER_MECHANIC') {
    assertCapability(session, 'FR-CAN-04:read-summary');
    return 'SUMMARY_ONLY';
  }
  assertCapability(session, 'FR-CAN-04:read');
  return 'FULL';
}

export const DEFAULT_SCOREBOARD_ROOMS: Readonly<
  Record<string, CannabisScoreboardRoomPolicy>
> = {
  ROOM_124: {
    displayName: 'Room 124',
    fixtureCount: 40,
    canopySqFt: 800,
    plannedCyclesBeforeCutoff: 4,
  },
  ROOM_115: {
    displayName: 'Room 115',
    fixtureCount: 36,
    canopySqFt: 720,
    plannedCyclesBeforeCutoff: 4,
  },
  ROOM_C: {
    displayName: 'Room C',
    fixtureCount: 24,
    canopySqFt: 480,
    plannedCyclesBeforeCutoff: 4,
  },
};

export const DEFAULT_SCOREBOARD_GATE2_TARGETS: CannabisScoreboardGate2Targets = {
  minCumulativeDryKg: 300,
  minFirstPassMicrobialRateBps: 9000,
  maxOperatingCostPerGramCadMinor: 150,
  minOperatingEbitdaCadMinor: 30_000_000,
  minAvgThcPctBps: 2400,
  minGramsPerLight: 900,
};

export const DEFAULT_COMMERCIAL_SCOREBOARD_POLICY: CannabisCommercialScoreboardPolicy =
  {
    takeoverCutoffDate: '2027-10-31',
    targetCureMoisturePctBps: 1150,
    targetCureMoistureToleranceBps: 100,
    buyoutPriceCadMinor: 60_000_000,
    buyoutCreditShareBps: 10_000,
    assumedWholesalePricePerGramCadMinor: 350,
    capexExpenseCategories: ['FACILITY_RETROFIT_CAPEX'],
    capexDescriptionTags: ['[CAPEX]', '[RETROFIT]'],
    rooms: DEFAULT_SCOREBOARD_ROOMS,
    gate2Targets: DEFAULT_SCOREBOARD_GATE2_TARGETS,
  };

export function resolveCommercialScoreboardPolicy(
  policy: PricingAndCompliancePolicy,
): CannabisCommercialScoreboardPolicy {
  const configured = policy.cannabisCompliance.commercialScoreboard;
  const mergedRooms: Record<string, CannabisScoreboardRoomPolicy> = {};

  for (const [rawCode, roomCfg] of Object.entries(DEFAULT_SCOREBOARD_ROOMS)) {
    const key = normalizeRoomCode(rawCode);
    if (key) {
      mergedRooms[key] = { ...roomCfg };
    }
  }

  if (configured?.rooms) {
    for (const [rawCode, roomCfg] of Object.entries(configured.rooms)) {
      const key = normalizeRoomCode(rawCode);
      if (!key) {
        continue;
      }
      const base = mergedRooms[key];
      mergedRooms[key] = {
        displayName: roomCfg.displayName ?? base?.displayName ?? key,
        fixtureCount: roomCfg.fixtureCount,
        canopySqFt:
          roomCfg.canopySqFt !== undefined
            ? roomCfg.canopySqFt
            : (base?.canopySqFt ?? null),
        plannedCyclesBeforeCutoff:
          roomCfg.plannedCyclesBeforeCutoff ??
          base?.plannedCyclesBeforeCutoff ??
          0,
      };
    }
  }

  return {
    takeoverCutoffDate:
      configured?.takeoverCutoffDate ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.takeoverCutoffDate,
    targetCureMoisturePctBps:
      configured?.targetCureMoisturePctBps ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.targetCureMoisturePctBps,
    targetCureMoistureToleranceBps:
      configured?.targetCureMoistureToleranceBps ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.targetCureMoistureToleranceBps,
    buyoutPriceCadMinor:
      configured?.buyoutPriceCadMinor ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.buyoutPriceCadMinor,
    buyoutCreditShareBps:
      configured?.buyoutCreditShareBps ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.buyoutCreditShareBps,
    assumedWholesalePricePerGramCadMinor:
      configured?.assumedWholesalePricePerGramCadMinor ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.assumedWholesalePricePerGramCadMinor,
    capexExpenseCategories:
      configured?.capexExpenseCategories ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.capexExpenseCategories,
    capexDescriptionTags:
      configured?.capexDescriptionTags ??
      DEFAULT_COMMERCIAL_SCOREBOARD_POLICY.capexDescriptionTags,
    rooms: mergedRooms,
    gate2Targets: {
      ...DEFAULT_SCOREBOARD_GATE2_TARGETS,
      ...(configured?.gate2Targets ?? {}),
    },
  };
}

export type LotSpecSheetBlockingReason =
  | 'LOT_COMPLIANCE_HOLD_ACTIVE'
  | 'MOTHER_PATHOGEN_QUARANTINED'
  | 'LAB_COA_MISSING'
  | 'LAB_COA_PANEL_FAILED'
  | 'LAB_COA_MICROBIAL_PENDING'
  | 'QAP_RELEASE_PENDING';

export type LotSpecSheetReleaseStatus = 'RELEASED' | 'DRAFT_NOT_RELEASED';

export type CutoffAttributionBucket =
  | 'PRE_CUTOFF_ELIGIBLE'
  | 'POST_CUTOFF_PROJECTION';

export type HarvestCycleSourceKind =
  | 'DRYING_CURING_RUN'
  | 'DIRECT_HARVEST_INTAKE';

export interface ScoreboardOrganizationRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly legalEntityName: string | null;
  readonly organizationType: OrganizationType;
  readonly healthCanadaLicenseNumber: string | null;
  readonly craBusinessNumberBn15: string | null;
  readonly policyConfigJson: unknown;
}

export interface ScoreboardLotRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly lotBarcode: string;
  readonly strainId: string;
  readonly strainName: string;
  readonly strainLineage: string | null;
  readonly lotStage: CannabisLotStage;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly canopyAreaSqCm: number | null;
  readonly roomCode: string | null;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly complianceHold: boolean;
  readonly labCoaStorageKey: string | null;
  readonly macroPhotoUrls: readonly string[];
  readonly qapReleasedAt: Date | null;
  readonly createdAt: Date;
}

export interface ScoreboardRunInputRecord {
  readonly id: string;
  readonly sourceLotId: string;
  readonly sourceLotRoomCode: string | null;
  readonly sourceLotCanopyAreaSqCm: number | null;
  readonly consumedMassTenthGrams: bigint;
}

export interface ScoreboardRunOutputRecord {
  readonly id: string;
  readonly outputLotId: string;
  readonly outputLotStage: CannabisLotStage;
  readonly outputLotRoomCode: string | null;
  readonly outputLotCanopyAreaSqCm: number | null;
  readonly outputLotStrainName: string;
  readonly yieldedMassTenthGrams: bigint;
  readonly yieldedFlowerMassTenthGrams: bigint;
  readonly yieldedNonFlowerMassTenthGrams: bigint;
}

export interface ScoreboardProductionRunRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly runNumber: string;
  readonly runType: CannabisRunType;
  readonly status: CannabisProductionRunStatus;
  readonly reversesProductionRunId: string | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly totalInputMassTenthGrams: bigint;
  readonly totalOutputMassTenthGrams: bigint;
  readonly processLossMassTenthGrams: bigint;
  readonly inputs: readonly ScoreboardRunInputRecord[];
  readonly outputs: readonly ScoreboardRunOutputRecord[];
}

export interface ScoreboardCanonicalEventRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly productionRunId: string | null;
  readonly eventType: CanonicalCannabisEventType;
  readonly netMassTenthGrams: bigint;
  readonly flowerMassTenthGrams: bigint;
  readonly nonFlowerMassTenthGrams: bigint;
  readonly reversesCanonicalEventId: string | null;
  readonly occurredAt: Date;
}

export interface ScoreboardLabCoaRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string;
  readonly coaStorageKey: string;
  readonly coaCertificateNumber: string;
  readonly labName: string;
  readonly thcPctBps: number | null;
  readonly terpenePctBps: number | null;
  readonly moisturePctBps: number | null;
  readonly microbialPass: boolean | null;
  readonly heavyMetalsPass: boolean | null;
  readonly pesticidesPass: boolean | null;
  readonly testedAt: Date;
  readonly createdAt: Date;
}

export interface ScoreboardExpenseRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly cannabisLotId: string | null;
  readonly category: ExpenseCategory;
  readonly vendorName: string;
  readonly description: string;
  readonly currencyOriginal: CurrencyCode;
  readonly amountCadMinor: number;
  readonly itcReceivableCadMinor: number;
  readonly isDeferredIntercompanyAccrual: boolean;
  readonly accrualSettledAt: Date | null;
  readonly isReversalEntry: boolean;
  readonly reversesExpenseId: string | null;
  readonly receiptVerificationState: ReceiptVerificationState;
  readonly receiptStorageKey: string | null;
  readonly receiptOcrJson: unknown;
  readonly incurredAt: Date;
}

export interface ScoreboardWholesaleOrderLineRecord {
  readonly lineItemKind: 'BULK_FLOWER' | 'CLONE';
  readonly quantityTenthGrams: bigint;
  readonly quantityDiscreteUnits: number;
  readonly lineSubtotalCents: bigint;
}

export interface ScoreboardWholesaleOrderRecord {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: 'DRAFT' | 'INVOICED' | 'PARTIAL' | 'PAID' | 'VOIDED';
  readonly subtotalCents: bigint;
  readonly taxCents: bigint;
  readonly totalCents: bigint;
  readonly amountPaidCents: bigint;
  readonly invoicedAt: Date | null;
  readonly shippedAt: Date | null;
  readonly deliveredToPurchaserAt: Date | null;
  readonly createdAt: Date;
  readonly lines: readonly ScoreboardWholesaleOrderLineRecord[];
}

export interface ScoreboardRepositoryData {
  readonly organization: ScoreboardOrganizationRecord;
  readonly lots: readonly ScoreboardLotRecord[];
  readonly productionRuns: readonly ScoreboardProductionRunRecord[];
  readonly canonicalEvents: readonly ScoreboardCanonicalEventRecord[];
  readonly labCoaRecords: readonly ScoreboardLabCoaRecord[];
  readonly expenses: readonly ScoreboardExpenseRecord[];
  readonly wholesaleOrders?: readonly ScoreboardWholesaleOrderRecord[];
}

export interface ScoreboardTx {
  loadScoreboardData(organizationId: string): Promise<ScoreboardRepositoryData>;
  loadLotSpecSheetSource(
    organizationId: string,
    lotId: string,
  ): Promise<{
    readonly organization: ScoreboardOrganizationRecord;
    readonly lot: ScoreboardLotRecord;
    readonly latestCoa: ScoreboardLabCoaRecord | null;
    readonly harvestChopAt: Date | null;
    readonly cureCompletedAt: Date | null;
  } | null>;
}

export interface ScoreboardRepository {
  withTenantTransaction<T>(
    ctx: TenantExecutionContext,
    fn: (tx: ScoreboardTx) => Promise<T>,
  ): Promise<T>;
}

export interface HarvestCycleAttributionRow {
  readonly cycleId: string;
  readonly sourceKind: HarvestCycleSourceKind;
  readonly referenceCode: string;
  readonly roomCode: string | null;
  readonly strainNames: readonly string[];
  readonly chopAt: string;
  readonly completedAt: string | null;
  readonly cutoffBucket: CutoffAttributionBucket;
  readonly dryFlowerTenthGrams: string;
  readonly dryFlowerKg: string;
  readonly trimBiomassTenthGrams: string;
  readonly trimBiomassKg: string;
  readonly gramsPerLightTenths: string | null;
  readonly gramsPerSqFtTenths: string | null;
  readonly outputLotIds: readonly string[];
}

export interface InProgressPipelineRow {
  readonly runId: string;
  readonly runNumber: string;
  readonly status: 'DRAFT' | 'IN_PROGRESS';
  readonly roomCode: string | null;
  readonly startedAt: string;
  readonly cutoffBucket: CutoffAttributionBucket;
  readonly inputMassTenthGrams: string;
  readonly inputMassKg: string;
}

export interface RoomScoreboardCard {
  readonly roomCode: string;
  readonly displayName: string;
  readonly isCanonicalRoom: boolean;
  readonly fixtureCount: number;
  readonly canopySqFt: number | null;
  readonly plannedCyclesBeforeCutoff: number;
  readonly eligibleCycleCount: number;
  readonly postCutoffCycleCount: number;
  readonly inProgressCycleCount: number;
  readonly eligibleDryFlowerTenthGrams: string;
  readonly eligibleDryFlowerKg: string;
  readonly eligibleTrimBiomassTenthGrams: string;
  readonly eligibleTrimBiomassKg: string;
  readonly postCutoffDryFlowerTenthGrams: string;
  readonly postCutoffDryFlowerKg: string;
  readonly avgDryKgPerCycle: string | null;
  readonly avgGramsPerLightTenths: string | null;
  readonly avgGramsPerSqFtTenths: string | null;
  readonly firstPassMicrobialSampleCount: number;
  readonly firstPassMicrobialPassCount: number;
  readonly firstPassMicrobialPassRateBps: number | null;
  readonly latestMicrobialPassRateBps: number | null;
  readonly avgThcPctBps: number | null;
  readonly avgTerpenePctBps: number | null;
  readonly avgMoisturePctBps: number | null;
  readonly moistureDeltaFromTargetBps: number | null;
  readonly isMoistureWithinTargetBand: boolean | null;
}

export interface ExpenseCategoryCostBreakdownRow {
  readonly category: ExpenseCategory;
  readonly costClassification: 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING';
  readonly entryCount: number;
  readonly netAmountCadMinor: number;
  readonly verifiedItcCadMinor: number;
}

export interface CostLedgerSummary {
  readonly isGstHstRegistered: boolean;
  readonly eligibleOpexCadMinor: number;
  readonly eligibleCapexCadMinor: number;
  readonly eligibleAllInCostCadMinor: number;
  readonly verifiedItcReceivableCadMinor: number;
  readonly netOfItcOpexCadMinor: number;
  readonly netOfItcAllInCostCadMinor: number;
  readonly deferredAccrualOpexCadMinor: number;
  readonly directLotLinkedOpexCadMinor: number;
  readonly sharedFacilityOpexCadMinor: number;
  readonly operatingOpexPerGramCadMinor: number | null;
  readonly retrofitCapexPerGramCadMinor: number | null;
  readonly allInCostPerGramCadMinor: number | null;
  readonly netOfItcOperatingOpexPerGramCadMinor: number | null;
  readonly netOfItcAllInCostPerGramCadMinor: number | null;
  readonly crossCutoffReversalCount: number;
  readonly excludedNonOperatingExpenses: {
    readonly entryCount: number;
    readonly totalCadMinor: number;
  };
  readonly postCutoffExpenses: {
    readonly entryCount: number;
    readonly opexCadMinor: number;
    readonly capexCadMinor: number;
  };
  readonly categoryBreakdown: readonly ExpenseCategoryCostBreakdownRow[];
}

export interface Gate2CriterionEvaluation {
  readonly criterionCode:
    | 'CUMULATIVE_DRY_KG'
    | 'FIRST_PASS_MICROBIAL_RATE'
    | 'OPERATING_COST_PER_GRAM'
    | 'OPERATING_EBITDA'
    | 'AVG_THC_POTENCY'
    | 'AVG_GRAMS_PER_LIGHT';
  readonly label: string;
  readonly passed: boolean;
  readonly evaluated: boolean;
  readonly actualDisplay: string;
  readonly targetDisplay: string;
}

export type Gate2Recommendation =
  | 'INSUFFICIENT_DATA'
  | 'GO'
  | 'CONDITIONAL_REVIEW'
  | 'NO_GO';

export interface BuyoutUnderwritingSummary {
  readonly revenueBasis: 'POLICY_WHOLESALE_BENCHMARK';
  readonly assumedWholesalePricePerGramCadMinor: number;
  readonly buyoutPriceCadMinor: number;
  readonly buyoutCreditShareBps: number;
  readonly cumulativeEligibleDryFlowerTenthGrams: string;
  readonly cumulativeEligibleDryFlowerKg: string;
  readonly impliedEligibleWholesaleRevenueCadMinor: number;
  readonly realizedEligibleOperatingEbitdaCadMinor: number;
  readonly netCashFlowAfterCapexCadMinor: number;
  readonly buyoutCreditAccumulatedCadMinor: number;
  readonly remainingBuyoutBalanceCadMinor: number;
  readonly buyoutCoverageBps: number;
  readonly projectedRemainingPreCutoffDryFlowerTenthGrams: string;
  readonly projectedRemainingPreCutoffDryFlowerKg: string;
  readonly projectedTotalPreCutoffOperatingEbitdaCadMinor: number;
  readonly actualBilledPreTaxRevenueCadMinor: number;
  readonly actualSettledPreTaxRevenueCadMinor: number;
  readonly actualOutstandingPreTaxArCadMinor: number;
  readonly actualSettledOperatingEbitdaCadMinor: number;
  readonly gate2Recommendation: Gate2Recommendation;
  readonly gate2Criteria: readonly Gate2CriterionEvaluation[];
}

export interface ActualB2bRevenueSummary {
  readonly revenueRecognitionBasis: 'NET_PRE_TAX_EXCLUDING_HST';
  readonly orderCount: number;
  readonly preCutoffOrderCount: number;
  readonly postCutoffOrderCount: number;
  readonly billedPreTaxCadMinor: number;
  readonly settledPreTaxCadMinor: number;
  readonly outstandingPreTaxCadMinor: number;
  readonly billedTaxExcludedCadMinor: number;
  readonly preCutoffBilledPreTaxCadMinor: number;
  readonly preCutoffSettledPreTaxCadMinor: number;
  readonly postCutoffBilledPreTaxCadMinor: number;
  readonly postCutoffSettledPreTaxCadMinor: number;
  readonly flowerBilledPreTaxCadMinor: number;
  readonly cloneBilledPreTaxCadMinor: number;
}

export interface WholesaleLotSpecSummary {
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly strainName: string;
  readonly strainLineage: string | null;
  readonly roomCode: string | null;
  readonly lotStage: CannabisLotStage;
  readonly availableNetMassTenthGrams: string;
  readonly availableNetMassKg: string;
  readonly complianceHold: boolean;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly qapReleasedAt: string | null;
  readonly latestCoa: {
    readonly coaCertificateNumber: string;
    readonly labName: string;
    readonly thcPctBps: number | null;
    readonly terpenePctBps: number | null;
    readonly moisturePctBps: number | null;
    readonly microbialPass: boolean | null;
    readonly heavyMetalsPass: boolean | null;
    readonly pesticidesPass: boolean | null;
    readonly testedAt: string;
  } | null;
  readonly macroPhotoCount: number;
  readonly hasInvalidMacroPhotoUrl: boolean;
  readonly releaseStatus: LotSpecSheetReleaseStatus;
  readonly blockingReasons: readonly LotSpecSheetBlockingReason[];
}

export interface BuyoutScoreboardSnapshot {
  readonly accessMode: 'FULL' | 'SUMMARY_ONLY';
  readonly organizationId: string;
  readonly organizationName: string;
  readonly healthCanadaLicenseNumber: string | null;
  readonly takeoverCutoffDate: string;
  readonly takeoverCutoffEndExclusiveUtc: string;
  readonly targetCureMoisturePctBps: number;
  readonly targetCureMoistureToleranceBps: number;
  readonly excludedReversedRunCount: number;
  readonly excludedCompensatedZeroYieldCount: number;
  readonly diagnosticWarnings: readonly string[];
  readonly primaryRooms: readonly RoomScoreboardCard[];
  readonly unattributedRooms: readonly RoomScoreboardCard[];
  readonly portfolioTotals: {
    readonly eligibleCycleCount: number;
    readonly postCutoffCycleCount: number;
    readonly eligibleDryFlowerTenthGrams: string;
    readonly eligibleDryFlowerKg: string;
    readonly eligibleTrimBiomassTenthGrams: string;
    readonly eligibleTrimBiomassKg: string;
    readonly postCutoffDryFlowerTenthGrams: string;
    readonly postCutoffDryFlowerKg: string;
    readonly avgGramsPerLightTenths: string | null;
    readonly avgGramsPerSqFtTenths: string | null;
    readonly firstPassMicrobialPassRateBps: number | null;
    readonly latestMicrobialPassRateBps: number | null;
    readonly avgThcPctBps: number | null;
    readonly avgTerpenePctBps: number | null;
    readonly avgMoisturePctBps: number | null;
    readonly moistureDeltaFromTargetBps: number | null;
  };
  readonly costLedger: CostLedgerSummary;
  readonly actualB2bRevenue: ActualB2bRevenueSummary;
  readonly buyoutUnderwriting: BuyoutUnderwritingSummary;
  readonly eligibleCycles: readonly HarvestCycleAttributionRow[];
  readonly postCutoffCycles: readonly HarvestCycleAttributionRow[];
  readonly inProgressPipeline: readonly InProgressPipelineRow[];
  readonly wholesaleLots: readonly WholesaleLotSpecSummary[];
}

export interface LotSpecSheetInput {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly healthCanadaLicenseNumber: string | null;
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly strainName: string;
  readonly strainLineage: string | null;
  readonly roomCode: string | null;
  readonly lotStage: CannabisLotStage;
  readonly netMassTenthGrams: bigint;
  readonly pathogenStatus: CannabisPathogenStatus;
  readonly complianceHold: boolean;
  readonly qapReleasedAt: Date | null;
  readonly harvestChopAt: Date | null;
  readonly cureCompletedAt: Date | null;
  readonly macroPhotoUrls: readonly string[];
  readonly latestCoa: {
    readonly coaStorageKey: string;
    readonly coaCertificateNumber: string;
    readonly labName: string;
    readonly thcPctBps: number | null;
    readonly terpenePctBps: number | null;
    readonly moisturePctBps: number | null;
    readonly microbialPass: boolean | null;
    readonly heavyMetalsPass: boolean | null;
    readonly pesticidesPass: boolean | null;
    readonly testedAt: Date;
  } | null;
  readonly targetCureMoisturePctBps?: number;
}

export interface GeneratedLotSpecSheet {
  readonly lotId: string;
  readonly lotBarcode: string;
  readonly releaseStatus: LotSpecSheetReleaseStatus;
  readonly blockingReasons: readonly LotSpecSheetBlockingReason[];
  readonly isDraftWatermark: boolean;
  readonly validatedMacroPhotoUrls: readonly string[];
  readonly pdfBytes: Uint8Array;
  readonly htmlContent: string;
  readonly svgContent: string;
  readonly suggestedFilename: string;
}

export const CANONICAL_ROOM_SET: ReadonlySet<string> = new Set(
  CANONICAL_SCOREBOARD_ROOMS,
);
