import type { ExpenseCategory, PrismaClient } from '@prisma/client';
import { JsonPolicyConfigAdapter } from '@/core/config/policy-loader';
import {
  bigIntToSafeNumber,
  computeWholesaleOrderPreTaxRevenue,
  divideBigIntHalfUp,
} from '@/core/domain';
import type { PricingAndCompliancePolicy } from '@/core/ports';
import { deriveCommonInputRoomCode } from '@/modules/cannabis-compliance/production-and-destruction/production-and-destruction.contracts';
import {
  type AuthSessionContext,
  toTenantExecutionContext,
} from '@/modules/shared-ops/auth';
import {
  evaluateLotSpecSheetReleaseStatus,
  validatePublicMacroPhotoUrls,
} from './lot-spec-sheet.generator';
import {
  assertScoreboardReadCapability,
  type ActualB2bRevenueSummary,
  type BuyoutScoreboardSnapshot,
  type BuyoutUnderwritingSummary,
  CANONICAL_ROOM_SET,
  CommercialScoreboardError,
  type CostLedgerSummary,
  type CutoffAttributionBucket,
  type ExpenseCategoryCostBreakdownRow,
  type Gate2CriterionEvaluation,
  type Gate2Recommendation,
  type HarvestCycleAttributionRow,
  type InProgressPipelineRow,
  resolveCommercialScoreboardPolicy,
  type RoomScoreboardCard,
  type ScoreboardCanonicalEventRecord,
  type ScoreboardExpenseRecord,
  type ScoreboardLabCoaRecord,
  type ScoreboardLotRecord,
  type ScoreboardProductionRunRecord,
  type ScoreboardRepository,
  type ScoreboardRepositoryData,
  type ScoreboardWholesaleOrderRecord,
  type WholesaleLotSpecSummary,
} from './scoreboard.contracts';
import {
  CANONICAL_SCOREBOARD_ROOMS,
  formatBpsPct,
  formatCadMinor,
  formatCostPerGramCad,
  formatTenthGramsAsKg,
  isValidUtcDateString,
  normalizeRoomCode,
  parseUtcDateCutoffEndExclusive,
} from './scoreboard.formatters';

const SQ_CM_PER_SQ_FT = 929.0304;

interface CycleInternal {
  readonly cycleId: string;
  readonly sourceKind: 'DRYING_CURING_RUN' | 'DIRECT_HARVEST_INTAKE';
  readonly referenceCode: string;
  readonly roomCode: string | null;
  readonly strainNames: readonly string[];
  readonly chopAt: Date;
  readonly completedAt: Date | null;
  readonly cutoffBucket: CutoffAttributionBucket;
  readonly dryFlowerTenthGrams: bigint;
  readonly trimBiomassTenthGrams: bigint;
  readonly outputLotIds: readonly string[];
  readonly sourceAndOutputLotsForCanopy: readonly {
    readonly lotId: string;
    readonly canopyAreaSqCm: number | null;
  }[];
  readonly dryFlowerMassByLotId: ReadonlyMap<string, bigint>;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function classifyExpense(
  expense: Pick<
    ScoreboardExpenseRecord,
    'category' | 'description' | 'receiptOcrJson'
  >,
  capexCategories: ReadonlySet<string>,
  capexTagsUpper: readonly string[],
): 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING' {
  if (
    expense.category === 'PARTNER_PROFIT_DRAW' ||
    expense.category === 'PARTNER_TIME_LOG_MEMO'
  ) {
    return 'EXCLUDED_NON_OPERATING';
  }
  if (capexCategories.has(expense.category)) {
    return 'CAPEX';
  }
  if (isPlainRecord(expense.receiptOcrJson)) {
    const cls = expense.receiptOcrJson.costClassification;
    if (typeof cls === 'string' && cls.trim().toUpperCase() === 'CAPEX') {
      return 'CAPEX';
    }
    if (expense.receiptOcrJson.isCapex === true) {
      return 'CAPEX';
    }
  }
  const upperDesc = expense.description.toUpperCase();
  if (capexTagsUpper.some((tag) => upperDesc.includes(tag))) {
    return 'CAPEX';
  }
  return 'OPEX';
}

function resolveCoaQualityMetrics(params: {
  readonly lotIds: readonly string[];
  readonly coasByLotId: ReadonlyMap<string, readonly ScoreboardLabCoaRecord[]>;
  readonly dryFlowerWeightByLotId: ReadonlyMap<string, bigint>;
  readonly targetCureMoisturePctBps: number;
  readonly targetCureMoistureToleranceBps: number;
}): {
  readonly firstPassMicrobialSampleCount: number;
  readonly firstPassMicrobialPassCount: number;
  readonly firstPassMicrobialPassRateBps: number | null;
  readonly latestMicrobialPassRateBps: number | null;
  readonly avgThcPctBps: number | null;
  readonly avgTerpenePctBps: number | null;
  readonly avgMoisturePctBps: number | null;
  readonly moistureDeltaFromTargetBps: number | null;
  readonly isMoistureWithinTargetBand: boolean | null;
} {
  const uniqueLotIds = Array.from(new Set(params.lotIds));

  let firstPassSampleCount = 0;
  let firstPassPassCount = 0;
  let latestMicrobialSampleCount = 0;
  let latestMicrobialPassCount = 0;

  let thcWeightedSum = 0n;
  let thcWeightSum = 0n;
  let thcUnweightedSum = 0n;
  let thcCount = 0;

  let terpWeightedSum = 0n;
  let terpWeightSum = 0n;
  let terpUnweightedSum = 0n;
  let terpCount = 0;

  let moistWeightedSum = 0n;
  let moistWeightSum = 0n;
  let moistUnweightedSum = 0n;
  let moistCount = 0;

  for (const lotId of uniqueLotIds) {
    const coas = params.coasByLotId.get(lotId);
    if (!coas || coas.length === 0) {
      continue;
    }

    const firstMicrobial = coas.find((c) => c.microbialPass !== null);
    if (firstMicrobial) {
      firstPassSampleCount += 1;
      if (firstMicrobial.microbialPass === true) {
        firstPassPassCount += 1;
      }
    }

    let latestMicrobial: ScoreboardLabCoaRecord | undefined;
    for (let i = coas.length - 1; i >= 0; i -= 1) {
      if (coas[i]!.microbialPass !== null) {
        latestMicrobial = coas[i]!;
        break;
      }
    }
    if (latestMicrobial) {
      latestMicrobialSampleCount += 1;
      if (latestMicrobial.microbialPass === true) {
        latestMicrobialPassCount += 1;
      }
    }

    const latestCoa = coas[coas.length - 1]!;
    const weight = params.dryFlowerWeightByLotId.get(lotId) ?? 0n;

    if (latestCoa.thcPctBps !== null) {
      thcCount += 1;
      thcUnweightedSum += BigInt(latestCoa.thcPctBps);
      if (weight > 0n) {
        thcWeightedSum += BigInt(latestCoa.thcPctBps) * weight;
        thcWeightSum += weight;
      }
    }
    if (latestCoa.terpenePctBps !== null) {
      terpCount += 1;
      terpUnweightedSum += BigInt(latestCoa.terpenePctBps);
      if (weight > 0n) {
        terpWeightedSum += BigInt(latestCoa.terpenePctBps) * weight;
        terpWeightSum += weight;
      }
    }
    if (latestCoa.moisturePctBps !== null) {
      moistCount += 1;
      moistUnweightedSum += BigInt(latestCoa.moisturePctBps);
      if (weight > 0n) {
        moistWeightedSum += BigInt(latestCoa.moisturePctBps) * weight;
        moistWeightSum += weight;
      }
    }
  }

  const firstPassMicrobialPassRateBps =
    firstPassSampleCount > 0
      ? Number(
          divideBigIntHalfUp(
            BigInt(firstPassPassCount) * 10_000n,
            BigInt(firstPassSampleCount),
          ),
        )
      : null;

  const latestMicrobialPassRateBps =
    latestMicrobialSampleCount > 0
      ? Number(
          divideBigIntHalfUp(
            BigInt(latestMicrobialPassCount) * 10_000n,
            BigInt(latestMicrobialSampleCount),
          ),
        )
      : null;

  const avgThcPctBps =
    thcCount === 0
      ? null
      : thcWeightSum > 0n
        ? Number(divideBigIntHalfUp(thcWeightedSum, thcWeightSum))
        : Number(divideBigIntHalfUp(thcUnweightedSum, BigInt(thcCount)));

  const avgTerpenePctBps =
    terpCount === 0
      ? null
      : terpWeightSum > 0n
        ? Number(divideBigIntHalfUp(terpWeightedSum, terpWeightSum))
        : Number(divideBigIntHalfUp(terpUnweightedSum, BigInt(terpCount)));

  const avgMoisturePctBps =
    moistCount === 0
      ? null
      : moistWeightSum > 0n
        ? Number(divideBigIntHalfUp(moistWeightedSum, moistWeightSum))
        : Number(divideBigIntHalfUp(moistUnweightedSum, BigInt(moistCount)));

  const moistureDeltaFromTargetBps =
    avgMoisturePctBps !== null
      ? avgMoisturePctBps - params.targetCureMoisturePctBps
      : null;

  const isMoistureWithinTargetBand =
    moistureDeltaFromTargetBps !== null
      ? Math.abs(moistureDeltaFromTargetBps) <=
        params.targetCureMoistureToleranceBps
      : null;

  return {
    firstPassMicrobialSampleCount: firstPassSampleCount,
    firstPassMicrobialPassCount: firstPassPassCount,
    firstPassMicrobialPassRateBps,
    latestMicrobialPassRateBps,
    avgThcPctBps,
    avgTerpenePctBps,
    avgMoisturePctBps,
    moistureDeltaFromTargetBps,
    isMoistureWithinTargetBand,
  };
}

function resolveEffectiveCanopySqFt(
  configuredSqFt: number | null | undefined,
  canopyLots: readonly { readonly lotId: string; readonly canopyAreaSqCm: number | null }[],
): number | null {
  if (typeof configuredSqFt === 'number' && configuredSqFt > 0) {
    return configuredSqFt;
  }
  const seen = new Set<string>();
  let totalSqCm = 0;
  for (const lot of canopyLots) {
    if (seen.has(lot.lotId)) {
      continue;
    }
    seen.add(lot.lotId);
    if (typeof lot.canopyAreaSqCm === 'number' && lot.canopyAreaSqCm > 0) {
      totalSqCm += lot.canopyAreaSqCm;
    }
  }
  if (totalSqCm <= 0) {
    return null;
  }
  return Math.round((totalSqCm / SQ_CM_PER_SQ_FT) * 100) / 100;
}

function computeGramsPerSqFtTenths(
  dryFlowerTenthGrams: bigint,
  canopySqFt: number | null,
): bigint | null {
  if (canopySqFt === null || canopySqFt <= 0) {
    return null;
  }
  const sqFtHundredths = BigInt(Math.round(canopySqFt * 100));
  if (sqFtHundredths <= 0n) {
    return null;
  }
  return divideBigIntHalfUp(dryFlowerTenthGrams * 100n, sqFtHundredths);
}

/**
 * Pure deterministic calculator transforming tenant cannabis production runs,
 * canonical inventory events, lab CoAs, and shared.Expense ledger rows into
 * the 3-Room 11-Month Brockville Takeover & $600k Buyout Scoreboard snapshot.
 */
export function computeBuyoutScoreboardSnapshot(params: {
  readonly accessMode: 'FULL' | 'SUMMARY_ONLY';
  readonly data: ScoreboardRepositoryData;
  readonly policy: PricingAndCompliancePolicy;
  readonly cutoffDateOverride?: string;
}): BuyoutScoreboardSnapshot {
  const scoreboardPolicy = resolveCommercialScoreboardPolicy(params.policy);
  const takeoverCutoffDate =
    params.cutoffDateOverride ?? scoreboardPolicy.takeoverCutoffDate;
  if (!isValidUtcDateString(takeoverCutoffDate)) {
    throw new CommercialScoreboardError(
      'INVALID_SCOREBOARD_INPUT',
      `Invalid cutoffDate "${takeoverCutoffDate}"; expected real UTC calendar date YYYY-MM-DD.`,
    );
  }
  const cutoffEndExclusiveMs = parseUtcDateCutoffEndExclusive(takeoverCutoffDate);
  const cutoffEndExclusiveIso = new Date(cutoffEndExclusiveMs).toISOString();

  const diagnosticWarnings: string[] = [];
  const { organization, lots, productionRuns, canonicalEvents, labCoaRecords, expenses } =
    params.data;

  const lotById = new Map<string, ScoreboardLotRecord>();
  for (const lot of lots) {
    lotById.set(lot.id.toLowerCase(), lot);
  }

  // Chronologically ascending CoAs per lot (earliest -> latest)
  const sortedCoas = [...labCoaRecords].sort(
    (a, b) =>
      a.testedAt.getTime() - b.testedAt.getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
  const coasByLotId = new Map<string, ScoreboardLabCoaRecord[]>();
  for (const coa of sortedCoas) {
    const key = coa.cannabisLotId.toLowerCase();
    const list = coasByLotId.get(key) ?? [];
    list.push(coa);
    coasByLotId.set(key, list);
  }

  // 1. Identify reversed ProductionRuns across ANY runType
  const reversedTargetRunIds = new Set<string>();
  for (const run of productionRuns) {
    if (
      run.reversesProductionRunId !== null &&
      run.status === 'FINALIZED'
    ) {
      reversedTargetRunIds.add(run.reversesProductionRunId.toLowerCase());
    }
  }

  // 2. Trace transitive compensating CanonicalInventoryEvent adjustments to root events
  const eventById = new Map<string, ScoreboardCanonicalEventRecord>();
  for (const ev of canonicalEvents) {
    eventById.set(ev.id.toLowerCase(), ev);
  }

  const compensatingDeltaByRootEventId = new Map<
    string,
    { net: bigint; flower: bigint; nonFlower: bigint }
  >();
  let cycleDetected = false;

  for (const ev of canonicalEvents) {
    if (
      ev.eventType !== 'INVENTORY_ADJUSTMENT' ||
      ev.reversesCanonicalEventId === null
    ) {
      continue;
    }
    const visited = new Set<string>([ev.id.toLowerCase()]);
    let cursorId: string | null = ev.reversesCanonicalEventId.toLowerCase();
    let rootEvent: ScoreboardCanonicalEventRecord | undefined;

    while (cursorId !== null) {
      if (visited.has(cursorId)) {
        cycleDetected = true;
        break;
      }
      visited.add(cursorId);
      const target = eventById.get(cursorId);
      if (!target) {
        break;
      }
      if (target.reversesCanonicalEventId === null) {
        rootEvent = target;
        break;
      }
      cursorId = target.reversesCanonicalEventId.toLowerCase();
    }

    if (
      rootEvent &&
      (rootEvent.eventType === 'HARVEST_INTAKE' ||
        rootEvent.eventType === 'PRODUCTION_OUTPUT_YIELD')
    ) {
      const rootId = rootEvent.id.toLowerCase();
      const prev = compensatingDeltaByRootEventId.get(rootId) ?? {
        net: 0n,
        flower: 0n,
        nonFlower: 0n,
      };
      compensatingDeltaByRootEventId.set(rootId, {
        net: prev.net + ev.netMassTenthGrams,
        flower: prev.flower + ev.flowerMassTenthGrams,
        nonFlower: prev.nonFlower + ev.nonFlowerMassTenthGrams,
      });
    }
  }
  if (cycleDetected) {
    diagnosticWarnings.push('CANONICAL_REVERSAL_CYCLE_DETECTED');
  }

  // Index PRODUCTION_OUTPUT_YIELD compensating deltas by (runId, lotId)
  const outputDeltaByRunAndLot = new Map<
    string,
    { net: bigint; flower: bigint; nonFlower: bigint }
  >();
  for (const ev of canonicalEvents) {
    if (
      ev.eventType !== 'PRODUCTION_OUTPUT_YIELD' ||
      ev.productionRunId === null
    ) {
      continue;
    }
    const adj = compensatingDeltaByRootEventId.get(ev.id.toLowerCase());
    if (!adj) {
      continue;
    }
    const key = `${ev.productionRunId.toLowerCase()}:${ev.cannabisLotId.toLowerCase()}`;
    const prev = outputDeltaByRunAndLot.get(key) ?? {
      net: 0n,
      flower: 0n,
      nonFlower: 0n,
    };
    outputDeltaByRunAndLot.set(key, {
      net: prev.net + adj.net,
      flower: prev.flower + adj.flower,
      nonFlower: prev.nonFlower + adj.nonFlower,
    });
  }

  // 3. Process DRYING_CURING runs and track covered output lot IDs
  let excludedReversedRunCount = 0;
  let excludedCompensatedZeroYieldCount = 0;
  const dryingOutputLotIds = new Set<string>();
  const cycles: CycleInternal[] = [];
  const inProgressPipeline: InProgressPipelineRow[] = [];

  const sortedRuns = [...productionRuns].sort(
    (a, b) =>
      a.startedAt.getTime() - b.startedAt.getTime() ||
      a.runNumber.localeCompare(b.runNumber),
  );

  for (const run of sortedRuns) {
    if (run.reversesProductionRunId !== null) {
      continue;
    }
    if (run.runType !== 'DRYING_CURING') {
      continue;
    }
    if (run.status === 'VOIDED') {
      continue;
    }

    const inputRoom = deriveCommonInputRoomCode(
      run.inputs.map((inp) => normalizeRoomCode(inp.sourceLotRoomCode)),
    );
    const outputRoom = deriveCommonInputRoomCode(
      run.outputs.map((out) => normalizeRoomCode(out.outputLotRoomCode)),
    );
    const roomCode = inputRoom ?? outputRoom;

    if (run.status === 'DRAFT' || run.status === 'IN_PROGRESS') {
      inProgressPipeline.push({
        runId: run.id.toLowerCase(),
        runNumber: run.runNumber,
        status: run.status,
        roomCode,
        startedAt: run.startedAt.toISOString(),
        cutoffBucket:
          run.startedAt.getTime() < cutoffEndExclusiveMs
            ? 'PRE_CUTOFF_ELIGIBLE'
            : 'POST_CUTOFF_PROJECTION',
        inputMassTenthGrams: run.totalInputMassTenthGrams.toString(),
        inputMassKg: formatTenthGramsAsKg(run.totalInputMassTenthGrams),
      });
      continue;
    }

    // FINALIZED DRYING_CURING run
    if (reversedTargetRunIds.has(run.id.toLowerCase())) {
      excludedReversedRunCount += 1;
      continue;
    }

    let dryFlowerTenthGrams = 0n;
    let trimBiomassTenthGrams = 0n;
    const outputLotIds: string[] = [];
    const strainNameSet = new Set<string>();
    const dryFlowerMassByLotId = new Map<string, bigint>();
    const canopyLots: Array<{ lotId: string; canopyAreaSqCm: number | null }> = [];

    for (const inp of run.inputs) {
      canopyLots.push({
        lotId: inp.sourceLotId.toLowerCase(),
        canopyAreaSqCm: inp.sourceLotCanopyAreaSqCm,
      });
    }

    for (const out of run.outputs) {
      const lotId = out.outputLotId.toLowerCase();
      outputLotIds.push(lotId);
      strainNameSet.add(out.outputLotStrainName);
      canopyLots.push({
        lotId,
        canopyAreaSqCm: out.outputLotCanopyAreaSqCm,
      });

      const delta = outputDeltaByRunAndLot.get(
        `${run.id.toLowerCase()}:${lotId}`,
      );
      const netMass = maxBigInt(
        0n,
        out.yieldedMassTenthGrams + (delta?.net ?? 0n),
      );
      const netFlowerMass = maxBigInt(
        0n,
        out.yieldedFlowerMassTenthGrams + (delta?.flower ?? 0n),
      );

      if (out.outputLotStage === 'DRIED_FLOWER') {
        dryFlowerTenthGrams += netMass;
        dryFlowerMassByLotId.set(
          lotId,
          (dryFlowerMassByLotId.get(lotId) ?? 0n) + netMass,
        );
      } else if (out.outputLotStage === 'TRIM_BIOMASS') {
        trimBiomassTenthGrams += netMass;
      } else if (netFlowerMass > 0n) {
        dryFlowerTenthGrams += netFlowerMass;
        dryFlowerMassByLotId.set(
          lotId,
          (dryFlowerMassByLotId.get(lotId) ?? 0n) + netFlowerMass,
        );
      }
    }

    if (dryFlowerTenthGrams === 0n && trimBiomassTenthGrams === 0n) {
      excludedCompensatedZeroYieldCount += 1;
      continue;
    }

    for (const out of run.outputs) {
      dryingOutputLotIds.add(out.outputLotId.toLowerCase());
    }

    const cutoffBucket: CutoffAttributionBucket =
      run.startedAt.getTime() < cutoffEndExclusiveMs
        ? 'PRE_CUTOFF_ELIGIBLE'
        : 'POST_CUTOFF_PROJECTION';

    cycles.push({
      cycleId: run.id.toLowerCase(),
      sourceKind: 'DRYING_CURING_RUN',
      referenceCode: run.runNumber,
      roomCode,
      strainNames: Array.from(strainNameSet).sort((a, b) => a.localeCompare(b)),
      chopAt: run.startedAt,
      completedAt: run.completedAt,
      cutoffBucket,
      dryFlowerTenthGrams,
      trimBiomassTenthGrams,
      outputLotIds: Array.from(new Set(outputLotIds)),
      sourceAndOutputLotsForCanopy: canopyLots,
      dryFlowerMassByLotId,
    });
  }

  // 4. Standalone DIRECT_HARVEST_INTAKE DRIED_FLOWER cycles (immutable event mass net of compensating adjustments)
  const sortedHarvestEvents = canonicalEvents
    .filter((ev) => ev.eventType === 'HARVEST_INTAKE')
    .sort(
      (a, b) =>
        a.occurredAt.getTime() - b.occurredAt.getTime() ||
        a.id.localeCompare(b.id),
    );

  for (const ev of sortedHarvestEvents) {
    const lotId = ev.cannabisLotId.toLowerCase();
    const lot = lotById.get(lotId);
    if (!lot || lot.lotStage !== 'DRIED_FLOWER') {
      continue;
    }
    if (dryingOutputLotIds.has(lotId)) {
      continue;
    }
    const delta = compensatingDeltaByRootEventId.get(ev.id.toLowerCase());
    const netCycleMass = ev.netMassTenthGrams + (delta?.net ?? 0n);
    if (netCycleMass <= 0n) {
      excludedCompensatedZeroYieldCount += 1;
      continue;
    }

    const roomCode = normalizeRoomCode(lot.roomCode);
    const cutoffBucket: CutoffAttributionBucket =
      ev.occurredAt.getTime() < cutoffEndExclusiveMs
        ? 'PRE_CUTOFF_ELIGIBLE'
        : 'POST_CUTOFF_PROJECTION';

    const dryFlowerMassByLotId = new Map<string, bigint>([[lotId, netCycleMass]]);

    cycles.push({
      cycleId: ev.id.toLowerCase(),
      sourceKind: 'DIRECT_HARVEST_INTAKE',
      referenceCode: lot.lotBarcode,
      roomCode,
      strainNames: [lot.strainName],
      chopAt: ev.occurredAt,
      completedAt: ev.occurredAt,
      cutoffBucket,
      dryFlowerTenthGrams: netCycleMass,
      trimBiomassTenthGrams: 0n,
      outputLotIds: [lotId],
      sourceAndOutputLotsForCanopy: [
        { lotId, canopyAreaSqCm: lot.canopyAreaSqCm },
      ],
      dryFlowerMassByLotId,
    });
  }

  cycles.sort(
    (a, b) =>
      a.chopAt.getTime() - b.chopAt.getTime() ||
      a.referenceCode.localeCompare(b.referenceCode),
  );

  // 5. Build Room Cards (Canonical 3 Rooms + Unattributed/Extra Rooms)
  const allRoomKeys = new Set<string>(CANONICAL_SCOREBOARD_ROOMS);
  for (const c of cycles) {
    const key = c.roomCode ?? 'UNATTRIBUTED';
    allRoomKeys.add(key);
  }
  for (const p of inProgressPipeline) {
    const key = p.roomCode ?? 'UNATTRIBUTED';
    allRoomKeys.add(key);
  }

  const eligibleDryFlowerWeightByLotGlobal = new Map<string, bigint>();
  const eligibleCycles = cycles.filter(
    (c) => c.cutoffBucket === 'PRE_CUTOFF_ELIGIBLE',
  );
  const postCutoffCycles = cycles.filter(
    (c) => c.cutoffBucket === 'POST_CUTOFF_PROJECTION',
  );

  for (const c of eligibleCycles) {
    for (const [lotId, mass] of c.dryFlowerMassByLotId.entries()) {
      eligibleDryFlowerWeightByLotGlobal.set(
        lotId,
        (eligibleDryFlowerWeightByLotGlobal.get(lotId) ?? 0n) + mass,
      );
    }
  }

  const buildRoomCard = (roomKey: string): RoomScoreboardCard => {
    const isCanonicalRoom = CANONICAL_ROOM_SET.has(roomKey);
    const roomPolicy = scoreboardPolicy.rooms[roomKey];
    const fixtureCount = roomPolicy?.fixtureCount ?? 0;
    const plannedCyclesBeforeCutoff = roomPolicy?.plannedCyclesBeforeCutoff ?? 0;

    const roomEligible = eligibleCycles.filter(
      (c) => (c.roomCode ?? 'UNATTRIBUTED') === roomKey,
    );
    const roomPost = postCutoffCycles.filter(
      (c) => (c.roomCode ?? 'UNATTRIBUTED') === roomKey,
    );
    const roomInProgress = inProgressPipeline.filter(
      (p) => (p.roomCode ?? 'UNATTRIBUTED') === roomKey,
    );

    let eligibleDryFlowerTenthGrams = 0n;
    let eligibleTrimBiomassTenthGrams = 0n;
    let postCutoffDryFlowerTenthGrams = 0n;
    const eligibleLotIds: string[] = [];
    const canopyLots: Array<{ lotId: string; canopyAreaSqCm: number | null }> = [];
    const roomWeightByLotId = new Map<string, bigint>();

    for (const c of roomEligible) {
      eligibleDryFlowerTenthGrams += c.dryFlowerTenthGrams;
      eligibleTrimBiomassTenthGrams += c.trimBiomassTenthGrams;
      eligibleLotIds.push(...c.outputLotIds);
      canopyLots.push(...c.sourceAndOutputLotsForCanopy);
      for (const [lotId, mass] of c.dryFlowerMassByLotId.entries()) {
        roomWeightByLotId.set(
          lotId,
          (roomWeightByLotId.get(lotId) ?? 0n) + mass,
        );
      }
    }
    for (const c of roomPost) {
      postCutoffDryFlowerTenthGrams += c.dryFlowerTenthGrams;
    }

    const canopySqFt = resolveEffectiveCanopySqFt(
      roomPolicy?.canopySqFt,
      canopyLots,
    );

    const avgDryKgPerCycle =
      roomEligible.length > 0
        ? formatTenthGramsAsKg(
            divideBigIntHalfUp(
              eligibleDryFlowerTenthGrams,
              BigInt(roomEligible.length),
            ),
          )
        : null;

    const avgGramsPerLightTenths =
      roomEligible.length > 0 && fixtureCount > 0
        ? divideBigIntHalfUp(
            eligibleDryFlowerTenthGrams,
            BigInt(roomEligible.length * fixtureCount),
          ).toString()
        : null;

    const avgGramsPerSqFtTenths =
      roomEligible.length > 0 && canopySqFt !== null && canopySqFt > 0
        ? computeGramsPerSqFtTenths(
            divideBigIntHalfUp(
              eligibleDryFlowerTenthGrams,
              BigInt(roomEligible.length),
            ),
            canopySqFt,
          )?.toString() ?? null
        : null;

    const quality = resolveCoaQualityMetrics({
      lotIds: eligibleLotIds,
      coasByLotId,
      dryFlowerWeightByLotId: roomWeightByLotId,
      targetCureMoisturePctBps: scoreboardPolicy.targetCureMoisturePctBps,
      targetCureMoistureToleranceBps:
        scoreboardPolicy.targetCureMoistureToleranceBps,
    });

    return {
      roomCode: roomKey,
      displayName:
        roomPolicy?.displayName ??
        (roomKey === 'UNATTRIBUTED' ? 'Unattributed Room' : roomKey),
      isCanonicalRoom,
      fixtureCount,
      canopySqFt,
      plannedCyclesBeforeCutoff,
      eligibleCycleCount: roomEligible.length,
      postCutoffCycleCount: roomPost.length,
      inProgressCycleCount: roomInProgress.length,
      eligibleDryFlowerTenthGrams: eligibleDryFlowerTenthGrams.toString(),
      eligibleDryFlowerKg: formatTenthGramsAsKg(eligibleDryFlowerTenthGrams),
      eligibleTrimBiomassTenthGrams: eligibleTrimBiomassTenthGrams.toString(),
      eligibleTrimBiomassKg: formatTenthGramsAsKg(eligibleTrimBiomassTenthGrams),
      postCutoffDryFlowerTenthGrams: postCutoffDryFlowerTenthGrams.toString(),
      postCutoffDryFlowerKg: formatTenthGramsAsKg(postCutoffDryFlowerTenthGrams),
      avgDryKgPerCycle,
      avgGramsPerLightTenths,
      avgGramsPerSqFtTenths,
      ...quality,
    };
  };

  const primaryRooms = CANONICAL_SCOREBOARD_ROOMS.map((roomCode) =>
    buildRoomCard(roomCode),
  );
  const extraRoomKeys = Array.from(allRoomKeys)
    .filter((k) => !CANONICAL_ROOM_SET.has(k))
    .sort((a, b) => a.localeCompare(b));
  const unattributedRooms = extraRoomKeys
    .map((k) => buildRoomCard(k))
    .filter(
      (card) =>
        card.eligibleCycleCount > 0 ||
        card.postCutoffCycleCount > 0 ||
        card.inProgressCycleCount > 0,
    );

  if (unattributedRooms.length > 0) {
    diagnosticWarnings.push('UNATTRIBUTED_OR_NON_CANONICAL_ROOMS_PRESENT');
  }

  // Map cycle attribution rows with per-cycle g/light & g/sq ft
  const roomCardByCode = new Map<string, RoomScoreboardCard>();
  for (const card of [...primaryRooms, ...unattributedRooms]) {
    roomCardByCode.set(card.roomCode, card);
  }

  const toCycleRow = (c: CycleInternal): HarvestCycleAttributionRow => {
    const roomKey = c.roomCode ?? 'UNATTRIBUTED';
    const roomPolicy = scoreboardPolicy.rooms[roomKey];
    const roomCard = roomCardByCode.get(roomKey);
    const fixtureCount = roomPolicy?.fixtureCount ?? 0;
    const cycleCanopySqFt =
      roomPolicy?.canopySqFt ??
      resolveEffectiveCanopySqFt(null, c.sourceAndOutputLotsForCanopy) ??
      roomCard?.canopySqFt ??
      null;

    const gramsPerLightTenths =
      fixtureCount > 0
        ? divideBigIntHalfUp(
            c.dryFlowerTenthGrams,
            BigInt(fixtureCount),
          ).toString()
        : null;
    const gramsPerSqFtTenths =
      computeGramsPerSqFtTenths(
        c.dryFlowerTenthGrams,
        cycleCanopySqFt,
      )?.toString() ?? null;

    return {
      cycleId: c.cycleId,
      sourceKind: c.sourceKind,
      referenceCode: c.referenceCode,
      roomCode: c.roomCode,
      strainNames: c.strainNames,
      chopAt: c.chopAt.toISOString(),
      completedAt: c.completedAt ? c.completedAt.toISOString() : null,
      cutoffBucket: c.cutoffBucket,
      dryFlowerTenthGrams: c.dryFlowerTenthGrams.toString(),
      dryFlowerKg: formatTenthGramsAsKg(c.dryFlowerTenthGrams),
      trimBiomassTenthGrams: c.trimBiomassTenthGrams.toString(),
      trimBiomassKg: formatTenthGramsAsKg(c.trimBiomassTenthGrams),
      gramsPerLightTenths,
      gramsPerSqFtTenths,
      outputLotIds: c.outputLotIds,
    };
  };

  const eligibleCycleRows = eligibleCycles.map(toCycleRow);
  const postCutoffCycleRows = postCutoffCycles.map(toCycleRow);

  // Portfolio totals across ALL eligible cycles (including unattributed if any)
  let totalEligibleDryFlower = 0n;
  let totalEligibleTrim = 0n;
  let totalPostDryFlower = 0n;
  const allEligibleLotIds: string[] = [];

  let portfolioLightMassSum = 0n;
  let portfolioFixtureCountSum = 0;
  let portfolioSqFtMassSum = 0n;
  let portfolioSqFtHundredthsSum = 0n;

  for (const c of eligibleCycles) {
    totalEligibleDryFlower += c.dryFlowerTenthGrams;
    totalEligibleTrim += c.trimBiomassTenthGrams;
    allEligibleLotIds.push(...c.outputLotIds);

    const roomKey = c.roomCode ?? 'UNATTRIBUTED';
    const roomPolicy = scoreboardPolicy.rooms[roomKey];
    const fixtureCount = roomPolicy?.fixtureCount ?? 0;
    if (fixtureCount > 0) {
      portfolioLightMassSum += c.dryFlowerTenthGrams;
      portfolioFixtureCountSum += fixtureCount;
    }

    const cycleSqFt =
      roomPolicy?.canopySqFt ??
      resolveEffectiveCanopySqFt(null, c.sourceAndOutputLotsForCanopy) ??
      roomCardByCode.get(roomKey)?.canopySqFt ??
      null;
    if (cycleSqFt !== null && cycleSqFt > 0) {
      portfolioSqFtMassSum += c.dryFlowerTenthGrams;
      portfolioSqFtHundredthsSum += BigInt(Math.round(cycleSqFt * 100));
    }
  }
  for (const c of postCutoffCycles) {
    totalPostDryFlower += c.dryFlowerTenthGrams;
  }

  const portfolioAvgGramsPerLightTenths =
    portfolioFixtureCountSum > 0
      ? divideBigIntHalfUp(
          portfolioLightMassSum,
          BigInt(portfolioFixtureCountSum),
        ).toString()
      : null;

  const portfolioAvgGramsPerSqFtTenths =
    portfolioSqFtHundredthsSum > 0n
      ? divideBigIntHalfUp(
          portfolioSqFtMassSum * 100n,
          portfolioSqFtHundredthsSum,
        ).toString()
      : null;

  const portfolioQuality = resolveCoaQualityMetrics({
    lotIds: allEligibleLotIds,
    coasByLotId,
    dryFlowerWeightByLotId: eligibleDryFlowerWeightByLotGlobal,
    targetCureMoisturePctBps: scoreboardPolicy.targetCureMoisturePctBps,
    targetCureMoistureToleranceBps:
      scoreboardPolicy.targetCureMoistureToleranceBps,
  });

  // 6. Expense Ledger Join (Reversal-first across FULL org ledger, then exclusive UTC cutoff)
  const capexCategories = new Set(scoreboardPolicy.capexExpenseCategories);
  const capexTagsUpper = scoreboardPolicy.capexDescriptionTags.map((t) =>
    t.toUpperCase(),
  );
  const isGstHstRegistered = params.policy.domesticTaxPolicy.isGstHstRegistered === true;

  const originalStates = new Map<
    string,
    {
      readonly expense: ScoreboardExpenseRecord;
      readonly classification: 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING';
      readonly isItcEligible: boolean;
      readonly isPreCutoff: boolean;
      netAmountCadMinor: number;
      netItcCadMinor: number;
      netDeferredAccrualCadMinor: number;
    }
  >();

  for (const exp of expenses) {
    if (exp.isReversalEntry) {
      continue;
    }
    const isItcEligible =
      isGstHstRegistered &&
      exp.receiptVerificationState === 'VERIFIED_RECEIPT' &&
      typeof exp.receiptStorageKey === 'string' &&
      exp.receiptStorageKey.trim().length > 0;
    const classification = classifyExpense(exp, capexCategories, capexTagsUpper);
    originalStates.set(exp.id.toLowerCase(), {
      expense: exp,
      classification,
      isItcEligible,
      isPreCutoff: exp.incurredAt.getTime() < cutoffEndExclusiveMs,
      netAmountCadMinor: Math.max(0, exp.amountCadMinor),
      netItcCadMinor: isItcEligible ? Math.max(0, exp.itcReceivableCadMinor) : 0,
      netDeferredAccrualCadMinor:
        exp.isDeferredIntercompanyAccrual && exp.accrualSettledAt === null
          ? Math.max(0, exp.amountCadMinor)
          : 0,
    });
  }

  let crossCutoffReversalCount = 0;
  const standaloneReversals: Array<{
    readonly expense: ScoreboardExpenseRecord;
    readonly classification: 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING';
    readonly isPreCutoff: boolean;
    readonly isItcEligible: boolean;
  }> = [];

  for (const rev of expenses) {
    if (!rev.isReversalEntry) {
      continue;
    }
    const targetId = rev.reversesExpenseId?.toLowerCase() ?? null;
    const origState = targetId ? originalStates.get(targetId) : undefined;
    if (origState) {
      origState.netAmountCadMinor = Math.max(
        0,
        origState.netAmountCadMinor - rev.amountCadMinor,
      );
      if (origState.isItcEligible) {
        origState.netItcCadMinor = Math.max(
          0,
          origState.netItcCadMinor - rev.itcReceivableCadMinor,
        );
      }
      if (origState.netDeferredAccrualCadMinor > 0) {
        origState.netDeferredAccrualCadMinor = Math.max(
          0,
          origState.netDeferredAccrualCadMinor - rev.amountCadMinor,
        );
      }
      const revIsPreCutoff = rev.incurredAt.getTime() < cutoffEndExclusiveMs;
      if (revIsPreCutoff !== origState.isPreCutoff) {
        crossCutoffReversalCount += 1;
      }
    } else {
      const isItcEligible =
        isGstHstRegistered &&
        rev.receiptVerificationState === 'VERIFIED_RECEIPT' &&
        typeof rev.receiptStorageKey === 'string' &&
        rev.receiptStorageKey.trim().length > 0;
      standaloneReversals.push({
        expense: rev,
        classification: classifyExpense(rev, capexCategories, capexTagsUpper),
        isPreCutoff: rev.incurredAt.getTime() < cutoffEndExclusiveMs,
        isItcEligible,
      });
    }
  }

  let eligibleOpexCadMinor = 0;
  let eligibleCapexCadMinor = 0;
  let verifiedOpexItcCadMinor = 0;
  let verifiedCapexItcCadMinor = 0;
  let deferredAccrualOpexCadMinor = 0;
  let directLotLinkedOpexCadMinor = 0;
  let sharedFacilityOpexCadMinor = 0;

  let excludedEntryCount = 0;
  let excludedTotalCadMinor = 0;
  let postCutoffEntryCount = 0;
  let postCutoffOpexCadMinor = 0;
  let postCutoffCapexCadMinor = 0;

  const categoryAccumulator = new Map<
    string,
    {
      category: ExpenseCategory;
      classification: 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING';
      entryCount: number;
      netAmountCadMinor: number;
      verifiedItcCadMinor: number;
    }
  >();

  const touchCategoryRow = (
    category: ExpenseCategory,
    classification: 'OPEX' | 'CAPEX' | 'EXCLUDED_NON_OPERATING',
    amountDelta: number,
    itcDelta: number,
  ) => {
    const key = `${category}:${classification}`;
    const existing = categoryAccumulator.get(key) ?? {
      category,
      classification,
      entryCount: 0,
      netAmountCadMinor: 0,
      verifiedItcCadMinor: 0,
    };
    existing.entryCount += 1;
    existing.netAmountCadMinor = Math.max(
      0,
      existing.netAmountCadMinor + amountDelta,
    );
    existing.verifiedItcCadMinor = Math.max(
      0,
      existing.verifiedItcCadMinor + itcDelta,
    );
    categoryAccumulator.set(key, existing);
  };

  for (const state of originalStates.values()) {
    const { expense, classification, isPreCutoff } = state;
    if (classification === 'EXCLUDED_NON_OPERATING') {
      if (isPreCutoff && state.netAmountCadMinor > 0) {
        excludedEntryCount += 1;
        excludedTotalCadMinor += state.netAmountCadMinor;
        touchCategoryRow(
          expense.category,
          'EXCLUDED_NON_OPERATING',
          state.netAmountCadMinor,
          0,
        );
      }
      continue;
    }

    if (!isPreCutoff) {
      if (state.netAmountCadMinor > 0) {
        postCutoffEntryCount += 1;
        if (classification === 'CAPEX') {
          postCutoffCapexCadMinor += state.netAmountCadMinor;
        } else {
          postCutoffOpexCadMinor += state.netAmountCadMinor;
        }
      }
      continue;
    }

    if (state.netAmountCadMinor > 0 || state.netItcCadMinor > 0) {
      if (classification === 'CAPEX') {
        eligibleCapexCadMinor += state.netAmountCadMinor;
        verifiedCapexItcCadMinor += state.netItcCadMinor;
      } else {
        eligibleOpexCadMinor += state.netAmountCadMinor;
        verifiedOpexItcCadMinor += state.netItcCadMinor;
        deferredAccrualOpexCadMinor += state.netDeferredAccrualCadMinor;
        if (expense.cannabisLotId !== null) {
          directLotLinkedOpexCadMinor += state.netAmountCadMinor;
        } else {
          sharedFacilityOpexCadMinor += state.netAmountCadMinor;
        }
      }
      touchCategoryRow(
        expense.category,
        classification,
        state.netAmountCadMinor,
        state.netItcCadMinor,
      );
    }
  }

  for (const rev of standaloneReversals) {
    if (rev.classification === 'EXCLUDED_NON_OPERATING') {
      if (rev.isPreCutoff) {
        excludedTotalCadMinor = Math.max(
          0,
          excludedTotalCadMinor - rev.expense.amountCadMinor,
        );
      }
      continue;
    }
    if (!rev.isPreCutoff) {
      if (rev.classification === 'CAPEX') {
        postCutoffCapexCadMinor = Math.max(
          0,
          postCutoffCapexCadMinor - rev.expense.amountCadMinor,
        );
      } else {
        postCutoffOpexCadMinor = Math.max(
          0,
          postCutoffOpexCadMinor - rev.expense.amountCadMinor,
        );
      }
      continue;
    }
    if (rev.classification === 'CAPEX') {
      eligibleCapexCadMinor = Math.max(
        0,
        eligibleCapexCadMinor - rev.expense.amountCadMinor,
      );
      if (rev.isItcEligible) {
        verifiedCapexItcCadMinor = Math.max(
          0,
          verifiedCapexItcCadMinor - rev.expense.itcReceivableCadMinor,
        );
      }
    } else {
      eligibleOpexCadMinor = Math.max(
        0,
        eligibleOpexCadMinor - rev.expense.amountCadMinor,
      );
      if (rev.expense.cannabisLotId !== null) {
        directLotLinkedOpexCadMinor = Math.max(
          0,
          directLotLinkedOpexCadMinor - rev.expense.amountCadMinor,
        );
      } else {
        sharedFacilityOpexCadMinor = Math.max(
          0,
          sharedFacilityOpexCadMinor - rev.expense.amountCadMinor,
        );
      }
      if (rev.isItcEligible) {
        verifiedOpexItcCadMinor = Math.max(
          0,
          verifiedOpexItcCadMinor - rev.expense.itcReceivableCadMinor,
        );
      }
    }
    touchCategoryRow(
      rev.expense.category,
      rev.classification,
      -rev.expense.amountCadMinor,
      rev.isItcEligible ? -rev.expense.itcReceivableCadMinor : 0,
    );
  }

  const verifiedItcReceivableCadMinor =
    verifiedOpexItcCadMinor + verifiedCapexItcCadMinor;
  const eligibleAllInCostCadMinor = eligibleOpexCadMinor + eligibleCapexCadMinor;
  const netOfItcOpexCadMinor = Math.max(
    0,
    eligibleOpexCadMinor - verifiedOpexItcCadMinor,
  );
  const netOfItcAllInCostCadMinor = Math.max(
    0,
    eligibleAllInCostCadMinor - verifiedItcReceivableCadMinor,
  );

  const operatingOpexPerGramCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            BigInt(eligibleOpexCadMinor) * 10n,
            totalEligibleDryFlower,
          ),
        )
      : null;

  const retrofitCapexPerGramCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            BigInt(eligibleCapexCadMinor) * 10n,
            totalEligibleDryFlower,
          ),
        )
      : null;

  const allInCostPerGramCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            BigInt(eligibleAllInCostCadMinor) * 10n,
            totalEligibleDryFlower,
          ),
        )
      : null;

  const netOfItcOperatingOpexPerGramCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            BigInt(netOfItcOpexCadMinor) * 10n,
            totalEligibleDryFlower,
          ),
        )
      : null;

  const netOfItcAllInCostPerGramCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            BigInt(netOfItcAllInCostCadMinor) * 10n,
            totalEligibleDryFlower,
          ),
        )
      : null;

  const categoryBreakdown: ExpenseCategoryCostBreakdownRow[] = Array.from(
    categoryAccumulator.values(),
  )
    .map((row) => ({
      category: row.category,
      costClassification: row.classification,
      entryCount: row.entryCount,
      netAmountCadMinor: row.netAmountCadMinor,
      verifiedItcCadMinor: row.verifiedItcCadMinor,
    }))
    .sort((a, b) => a.category.localeCompare(b.category));

  const costLedger: CostLedgerSummary = {
    isGstHstRegistered,
    eligibleOpexCadMinor,
    eligibleCapexCadMinor,
    eligibleAllInCostCadMinor,
    verifiedItcReceivableCadMinor,
    netOfItcOpexCadMinor,
    netOfItcAllInCostCadMinor,
    deferredAccrualOpexCadMinor,
    directLotLinkedOpexCadMinor,
    sharedFacilityOpexCadMinor,
    operatingOpexPerGramCadMinor,
    retrofitCapexPerGramCadMinor,
    allInCostPerGramCadMinor,
    netOfItcOperatingOpexPerGramCadMinor,
    netOfItcAllInCostPerGramCadMinor,
    crossCutoffReversalCount,
    excludedNonOperatingExpenses: {
      entryCount: excludedEntryCount,
      totalCadMinor: excludedTotalCadMinor,
    },
    postCutoffExpenses: {
      entryCount: postCutoffEntryCount,
      opexCadMinor: postCutoffOpexCadMinor,
      capexCadMinor: postCutoffCapexCadMinor,
    },
    categoryBreakdown,
  };

  // 7. $600k Buyout Underwriting Summary & Gate-2 Criteria
  const assumedWholesalePricePerGramCadMinor =
    scoreboardPolicy.assumedWholesalePricePerGramCadMinor;
  const impliedEligibleWholesaleRevenueCadMinor = Number(
    divideBigIntHalfUp(
      totalEligibleDryFlower * BigInt(assumedWholesalePricePerGramCadMinor),
      10n,
    ),
  );
  const realizedEligibleOperatingEbitdaCadMinor =
    impliedEligibleWholesaleRevenueCadMinor - eligibleOpexCadMinor;
  const netCashFlowAfterCapexCadMinor =
    realizedEligibleOperatingEbitdaCadMinor - eligibleCapexCadMinor;

  let projectedRemainingPreCutoffDryFlowerTenthGrams = 0n;
  for (const card of [...primaryRooms, ...unattributedRooms]) {
    const remainingCycles = Math.max(
      0,
      card.plannedCyclesBeforeCutoff - card.eligibleCycleCount,
    );
    if (card.eligibleCycleCount > 0 && remainingCycles > 0) {
      const avgPerCycle = divideBigIntHalfUp(
        BigInt(card.eligibleDryFlowerTenthGrams),
        BigInt(card.eligibleCycleCount),
      );
      projectedRemainingPreCutoffDryFlowerTenthGrams +=
        avgPerCycle * BigInt(remainingCycles);
    }
  }

  const projectedAdditionalWholesaleRevenueCadMinor = Number(
    divideBigIntHalfUp(
      projectedRemainingPreCutoffDryFlowerTenthGrams *
        BigInt(assumedWholesalePricePerGramCadMinor),
      10n,
    ),
  );
  const projectedAdditionalOpexCadMinor =
    totalEligibleDryFlower > 0n
      ? Number(
          divideBigIntHalfUp(
            projectedRemainingPreCutoffDryFlowerTenthGrams *
              BigInt(eligibleOpexCadMinor),
            totalEligibleDryFlower,
          ),
        )
      : 0;
  const projectedTotalPreCutoffOperatingEbitdaCadMinor =
    realizedEligibleOperatingEbitdaCadMinor +
    (projectedAdditionalWholesaleRevenueCadMinor -
      projectedAdditionalOpexCadMinor);

  const buyoutCreditAccumulatedCadMinor =
    realizedEligibleOperatingEbitdaCadMinor > 0
      ? Number(
          divideBigIntHalfUp(
            BigInt(realizedEligibleOperatingEbitdaCadMinor) *
              BigInt(scoreboardPolicy.buyoutCreditShareBps),
            10_000n,
          ),
        )
      : 0;
  const remainingBuyoutBalanceCadMinor = Math.max(
    0,
    scoreboardPolicy.buyoutPriceCadMinor - buyoutCreditAccumulatedCadMinor,
  );
  const buyoutCoverageBps =
    scoreboardPolicy.buyoutPriceCadMinor > 0
      ? Math.min(
          10_000,
          Number(
            divideBigIntHalfUp(
              BigInt(buyoutCreditAccumulatedCadMinor) * 10_000n,
              BigInt(scoreboardPolicy.buyoutPriceCadMinor),
            ),
          ),
        )
      : 10_000;

  const targets = scoreboardPolicy.gate2Targets;
  const minCumulativeTenthGrams = BigInt(
    Math.round(targets.minCumulativeDryKg * 10_000),
  );
  const minGramsPerLightTenths = BigInt(
    Math.round(targets.minGramsPerLight * 10),
  );

  const gate2Criteria: Gate2CriterionEvaluation[] = [
    {
      criterionCode: 'CUMULATIVE_DRY_KG',
      label: 'Cumulative Eligible Dry Flower (kg)',
      evaluated: eligibleCycles.length > 0,
      passed:
        eligibleCycles.length > 0 &&
        totalEligibleDryFlower >= minCumulativeTenthGrams,
      actualDisplay: `${formatTenthGramsAsKg(totalEligibleDryFlower)} kg`,
      targetDisplay: `>= ${targets.minCumulativeDryKg.toFixed(1)} kg`,
    },
    {
      criterionCode: 'FIRST_PASS_MICROBIAL_RATE',
      label: 'First-Pass Microbial CoA Pass Rate',
      evaluated: portfolioQuality.firstPassMicrobialPassRateBps !== null,
      passed:
        portfolioQuality.firstPassMicrobialPassRateBps !== null &&
        portfolioQuality.firstPassMicrobialPassRateBps >=
          targets.minFirstPassMicrobialRateBps,
      actualDisplay: formatBpsPct(
        portfolioQuality.firstPassMicrobialPassRateBps,
      ),
      targetDisplay: `>= ${formatBpsPct(targets.minFirstPassMicrobialRateBps)}`,
    },
    {
      criterionCode: 'OPERATING_COST_PER_GRAM',
      label: 'True Operating OpEx $/g',
      evaluated: operatingOpexPerGramCadMinor !== null,
      passed:
        operatingOpexPerGramCadMinor !== null &&
        operatingOpexPerGramCadMinor <= targets.maxOperatingCostPerGramCadMinor,
      actualDisplay: formatCostPerGramCad(operatingOpexPerGramCadMinor),
      targetDisplay: `<= ${formatCostPerGramCad(targets.maxOperatingCostPerGramCadMinor)}`,
    },
    {
      criterionCode: 'OPERATING_EBITDA',
      label: 'Realized Operating EBITDA (Excl. CapEx)',
      evaluated: eligibleCycles.length > 0,
      passed:
        eligibleCycles.length > 0 &&
        realizedEligibleOperatingEbitdaCadMinor >=
          targets.minOperatingEbitdaCadMinor,
      actualDisplay: formatCadMinor(realizedEligibleOperatingEbitdaCadMinor),
      targetDisplay: `>= ${formatCadMinor(targets.minOperatingEbitdaCadMinor)}`,
    },
    {
      criterionCode: 'AVG_THC_POTENCY',
      label: 'Mass-Weighted Average THC %',
      evaluated: portfolioQuality.avgThcPctBps !== null,
      passed:
        portfolioQuality.avgThcPctBps !== null &&
        portfolioQuality.avgThcPctBps >= targets.minAvgThcPctBps,
      actualDisplay: formatBpsPct(portfolioQuality.avgThcPctBps),
      targetDisplay: `>= ${formatBpsPct(targets.minAvgThcPctBps)}`,
    },
    {
      criterionCode: 'AVG_GRAMS_PER_LIGHT',
      label: 'Average Grams per Light',
      evaluated: portfolioAvgGramsPerLightTenths !== null,
      passed:
        portfolioAvgGramsPerLightTenths !== null &&
        BigInt(portfolioAvgGramsPerLightTenths) >= minGramsPerLightTenths,
      actualDisplay:
        portfolioAvgGramsPerLightTenths !== null
          ? `${(Number(portfolioAvgGramsPerLightTenths) / 10).toFixed(1)} g/light`
          : 'N/A',
      targetDisplay: `>= ${targets.minGramsPerLight.toFixed(1)} g/light`,
    },
  ];

  const passedCount = gate2Criteria.filter((c) => c.passed).length;
  const microbialOk =
    gate2Criteria.find((c) => c.criterionCode === 'FIRST_PASS_MICROBIAL_RATE')
      ?.passed === true;
  const costOk =
    gate2Criteria.find((c) => c.criterionCode === 'OPERATING_COST_PER_GRAM')
      ?.passed === true;

  let gate2Recommendation: Gate2Recommendation;
  if (eligibleCycles.length === 0) {
    gate2Recommendation = 'INSUFFICIENT_DATA';
  } else if (passedCount === gate2Criteria.length) {
    gate2Recommendation = 'GO';
  } else if (passedCount >= 4 && microbialOk && costOk) {
    gate2Recommendation = 'CONDITIONAL_REVIEW';
  } else {
    gate2Recommendation = 'NO_GO';
  }

  // 7b. Actual B2B Wholesale Revenue Rollup (Net Pre-Tax, Excl. HST, DRAFT & VOIDED)
  const wholesaleOrders: readonly ScoreboardWholesaleOrderRecord[] =
    params.data.wholesaleOrders ?? [];
  let activeOrderCount = 0;
  let preCutoffOrderCount = 0;
  let postCutoffOrderCount = 0;
  let billedPreTaxTotal = 0n;
  let settledPreTaxTotal = 0n;
  let outstandingPreTaxTotal = 0n;
  let billedTaxTotal = 0n;
  let preCutoffBilledPreTax = 0n;
  let preCutoffSettledPreTax = 0n;
  let postCutoffBilledPreTax = 0n;
  let postCutoffSettledPreTax = 0n;
  let flowerBilledPreTax = 0n;
  let cloneBilledPreTax = 0n;

  for (const order of wholesaleOrders) {
    if (order.status === 'DRAFT' || order.status === 'VOIDED') {
      continue;
    }
    const rev = computeWholesaleOrderPreTaxRevenue(order);
    activeOrderCount += 1;
    billedPreTaxTotal += rev.billedPreTaxCents;
    settledPreTaxTotal += rev.settledPreTaxCents;
    outstandingPreTaxTotal += rev.outstandingPreTaxCents;
    billedTaxTotal += rev.billedTaxCents;

    const attributionDate =
      order.deliveredToPurchaserAt ??
      order.shippedAt ??
      order.invoicedAt ??
      order.createdAt;
    if (attributionDate.getTime() < cutoffEndExclusiveMs) {
      preCutoffOrderCount += 1;
      preCutoffBilledPreTax += rev.billedPreTaxCents;
      preCutoffSettledPreTax += rev.settledPreTaxCents;
    } else {
      postCutoffOrderCount += 1;
      postCutoffBilledPreTax += rev.billedPreTaxCents;
      postCutoffSettledPreTax += rev.settledPreTaxCents;
    }

    for (const line of order.lines) {
      if (line.lineItemKind === 'BULK_FLOWER') {
        flowerBilledPreTax += line.lineSubtotalCents;
      } else {
        cloneBilledPreTax += line.lineSubtotalCents;
      }
    }
  }

  const actualB2bRevenue: ActualB2bRevenueSummary = {
    revenueRecognitionBasis: 'NET_PRE_TAX_EXCLUDING_HST',
    orderCount: activeOrderCount,
    preCutoffOrderCount,
    postCutoffOrderCount,
    billedPreTaxCadMinor: bigIntToSafeNumber(
      billedPreTaxTotal,
      'billedPreTaxCadMinor',
    ),
    settledPreTaxCadMinor: bigIntToSafeNumber(
      settledPreTaxTotal,
      'settledPreTaxCadMinor',
    ),
    outstandingPreTaxCadMinor: bigIntToSafeNumber(
      outstandingPreTaxTotal,
      'outstandingPreTaxCadMinor',
    ),
    billedTaxExcludedCadMinor: bigIntToSafeNumber(
      billedTaxTotal,
      'billedTaxExcludedCadMinor',
    ),
    preCutoffBilledPreTaxCadMinor: bigIntToSafeNumber(
      preCutoffBilledPreTax,
      'preCutoffBilledPreTaxCadMinor',
    ),
    preCutoffSettledPreTaxCadMinor: bigIntToSafeNumber(
      preCutoffSettledPreTax,
      'preCutoffSettledPreTaxCadMinor',
    ),
    postCutoffBilledPreTaxCadMinor: bigIntToSafeNumber(
      postCutoffBilledPreTax,
      'postCutoffBilledPreTaxCadMinor',
    ),
    postCutoffSettledPreTaxCadMinor: bigIntToSafeNumber(
      postCutoffSettledPreTax,
      'postCutoffSettledPreTaxCadMinor',
    ),
    flowerBilledPreTaxCadMinor: bigIntToSafeNumber(
      flowerBilledPreTax,
      'flowerBilledPreTaxCadMinor',
    ),
    cloneBilledPreTaxCadMinor: bigIntToSafeNumber(
      cloneBilledPreTax,
      'cloneBilledPreTaxCadMinor',
    ),
  };

  const buyoutUnderwriting: BuyoutUnderwritingSummary = {
    revenueBasis: 'POLICY_WHOLESALE_BENCHMARK',
    assumedWholesalePricePerGramCadMinor,
    buyoutPriceCadMinor: scoreboardPolicy.buyoutPriceCadMinor,
    buyoutCreditShareBps: scoreboardPolicy.buyoutCreditShareBps,
    cumulativeEligibleDryFlowerTenthGrams: totalEligibleDryFlower.toString(),
    cumulativeEligibleDryFlowerKg: formatTenthGramsAsKg(totalEligibleDryFlower),
    impliedEligibleWholesaleRevenueCadMinor,
    realizedEligibleOperatingEbitdaCadMinor,
    netCashFlowAfterCapexCadMinor,
    buyoutCreditAccumulatedCadMinor,
    remainingBuyoutBalanceCadMinor,
    buyoutCoverageBps,
    projectedRemainingPreCutoffDryFlowerTenthGrams:
      projectedRemainingPreCutoffDryFlowerTenthGrams.toString(),
    projectedRemainingPreCutoffDryFlowerKg: formatTenthGramsAsKg(
      projectedRemainingPreCutoffDryFlowerTenthGrams,
    ),
    projectedTotalPreCutoffOperatingEbitdaCadMinor,
    actualBilledPreTaxRevenueCadMinor: actualB2bRevenue.billedPreTaxCadMinor,
    actualSettledPreTaxRevenueCadMinor: actualB2bRevenue.settledPreTaxCadMinor,
    actualOutstandingPreTaxArCadMinor:
      actualB2bRevenue.outstandingPreTaxCadMinor,
    actualSettledOperatingEbitdaCadMinor:
      actualB2bRevenue.preCutoffSettledPreTaxCadMinor -
      costLedger.eligibleOpexCadMinor,
    gate2Recommendation,
    gate2Criteria,
  };

  // 8. Wholesale Lot Spec Sheet Readiness List (uses LIVE netMassTenthGrams)
  const wholesaleCandidateLots = [...lots]
    .filter((lot) => {
      const lotId = lot.id.toLowerCase();
      return (
        lot.lotStage === 'DRIED_FLOWER' ||
        lot.lotStage === 'PACKAGED_RETAIL_UNIT' ||
        dryingOutputLotIds.has(lotId) ||
        coasByLotId.has(lotId)
      );
    })
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        a.lotBarcode.localeCompare(b.lotBarcode),
    );

  const wholesaleLots: WholesaleLotSpecSummary[] = wholesaleCandidateLots.map(
    (lot) => {
      const lotCoas = coasByLotId.get(lot.id.toLowerCase()) ?? [];
      const latestCoa =
        lotCoas.length > 0 ? lotCoas[lotCoas.length - 1]! : null;
      const { releaseStatus, blockingReasons } =
        evaluateLotSpecSheetReleaseStatus(lot, latestCoa);

      let hasInvalidMacroPhotoUrl = false;
      try {
        validatePublicMacroPhotoUrls(lot.macroPhotoUrls, organization.id);
      } catch {
        hasInvalidMacroPhotoUrl = true;
      }

      if (hasInvalidMacroPhotoUrl) {
        diagnosticWarnings.push(`INVALID_MACRO_PHOTO_URL:${lot.lotBarcode}`);
      }

      return {
        lotId: lot.id.toLowerCase(),
        lotBarcode: lot.lotBarcode,
        strainName: lot.strainName,
        strainLineage: lot.strainLineage,
        roomCode: normalizeRoomCode(lot.roomCode),
        lotStage: lot.lotStage,
        availableNetMassTenthGrams: lot.netMassTenthGrams.toString(),
        availableNetMassKg: formatTenthGramsAsKg(lot.netMassTenthGrams),
        complianceHold: lot.complianceHold,
        pathogenStatus: lot.pathogenStatus,
        qapReleasedAt: lot.qapReleasedAt ? lot.qapReleasedAt.toISOString() : null,
        latestCoa: latestCoa
          ? {
              coaCertificateNumber: latestCoa.coaCertificateNumber,
              labName: latestCoa.labName,
              thcPctBps: latestCoa.thcPctBps,
              terpenePctBps: latestCoa.terpenePctBps,
              moisturePctBps: latestCoa.moisturePctBps,
              microbialPass: latestCoa.microbialPass,
              heavyMetalsPass: latestCoa.heavyMetalsPass,
              pesticidesPass: latestCoa.pesticidesPass,
              testedAt: latestCoa.testedAt.toISOString(),
            }
          : null,
        macroPhotoCount: lot.macroPhotoUrls.length,
        hasInvalidMacroPhotoUrl,
        releaseStatus,
        blockingReasons,
      };
    },
  );

  return {
    accessMode: params.accessMode,
    organizationId: organization.id.toLowerCase(),
    organizationName: organization.name,
    healthCanadaLicenseNumber: organization.healthCanadaLicenseNumber,
    takeoverCutoffDate,
    takeoverCutoffEndExclusiveUtc: cutoffEndExclusiveIso,
    targetCureMoisturePctBps: scoreboardPolicy.targetCureMoisturePctBps,
    targetCureMoistureToleranceBps:
      scoreboardPolicy.targetCureMoistureToleranceBps,
    excludedReversedRunCount,
    excludedCompensatedZeroYieldCount,
    diagnosticWarnings: Array.from(new Set(diagnosticWarnings)),
    primaryRooms,
    unattributedRooms,
    portfolioTotals: {
      eligibleCycleCount: eligibleCycles.length,
      postCutoffCycleCount: postCutoffCycles.length,
      eligibleDryFlowerTenthGrams: totalEligibleDryFlower.toString(),
      eligibleDryFlowerKg: formatTenthGramsAsKg(totalEligibleDryFlower),
      eligibleTrimBiomassTenthGrams: totalEligibleTrim.toString(),
      eligibleTrimBiomassKg: formatTenthGramsAsKg(totalEligibleTrim),
      postCutoffDryFlowerTenthGrams: totalPostDryFlower.toString(),
      postCutoffDryFlowerKg: formatTenthGramsAsKg(totalPostDryFlower),
      avgGramsPerLightTenths: portfolioAvgGramsPerLightTenths,
      avgGramsPerSqFtTenths: portfolioAvgGramsPerSqFtTenths,
      firstPassMicrobialPassRateBps:
        portfolioQuality.firstPassMicrobialPassRateBps,
      latestMicrobialPassRateBps: portfolioQuality.latestMicrobialPassRateBps,
      avgThcPctBps: portfolioQuality.avgThcPctBps,
      avgTerpenePctBps: portfolioQuality.avgTerpenePctBps,
      avgMoisturePctBps: portfolioQuality.avgMoisturePctBps,
      moistureDeltaFromTargetBps: portfolioQuality.moistureDeltaFromTargetBps,
    },
    costLedger,
    actualB2bRevenue,
    buyoutUnderwriting,
    eligibleCycles: eligibleCycleRows,
    postCutoffCycles: postCutoffCycleRows,
    inProgressPipeline,
    wholesaleLots,
  };
}

export interface BuyoutScoreboardQueryServiceDeps {
  readonly repository: ScoreboardRepository;
  readonly getPolicyForOrg?: (
    organizationId: string,
    orgPolicyJson: unknown,
  ) => Promise<PricingAndCompliancePolicy>;
}

export class BuyoutScoreboardQueryService {
  private readonly repository: ScoreboardRepository;
  private readonly customGetPolicyForOrg?: (
    organizationId: string,
    orgPolicyJson: unknown,
  ) => Promise<PricingAndCompliancePolicy>;

  public constructor(deps: BuyoutScoreboardQueryServiceDeps) {
    this.repository = deps.repository;
    this.customGetPolicyForOrg = deps.getPolicyForOrg;
  }

  public async getScoreboardSnapshot(
    session: AuthSessionContext,
    options: { readonly cutoffDate?: string } = {},
  ): Promise<BuyoutScoreboardSnapshot> {
    const accessMode = assertScoreboardReadCapability(session);

    if (
      options.cutoffDate !== undefined &&
      !isValidUtcDateString(options.cutoffDate)
    ) {
      throw new CommercialScoreboardError(
        'INVALID_SCOREBOARD_INPUT',
        `Invalid cutoffDate "${options.cutoffDate}". Expected YYYY-MM-DD calendar date.`,
      );
    }

    const tenantCtx = toTenantExecutionContext(session);
    const data = await this.repository.withTenantTransaction(
      tenantCtx,
      async (tx) => tx.loadScoreboardData(tenantCtx.organizationId),
    );

    const policy = this.customGetPolicyForOrg
      ? await this.customGetPolicyForOrg(
          tenantCtx.organizationId,
          data.organization.policyConfigJson,
        )
      : await new JsonPolicyConfigAdapter({
          readOrganizationPolicy: async (orgId) => ({
            organizationId: orgId,
            policyConfigJson: data.organization.policyConfigJson,
          }),
        }).getPolicyForOrg(tenantCtx.organizationId);

    return computeBuyoutScoreboardSnapshot({
      accessMode,
      data,
      policy,
      cutoffDateOverride: options.cutoffDate,
    });
  }
}

export type ScoreboardServicePrismaClient = PrismaClient;
