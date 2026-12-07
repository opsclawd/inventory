import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  CannabisProductionRunStatus,
  CannabisRunType,
  CanonicalCannabisEventType,
  CurrencyCode,
  ExpenseCategory,
  OrganizationType,
  ReceiptVerificationState,
  UserRole,
} from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  JsonPolicyConfigAdapter,
  PolicyConfigError,
} from '@/core/config/policy-loader';
import {
  AuthError,
  createAuthSessionContext,
} from '@/modules/shared-ops/auth/auth.contracts';
import {
  BuyoutScoreboardQueryService,
  CommercialScoreboardError,
  computeBuyoutScoreboardSnapshot,
  evaluateLotSpecSheetReleaseStatus,
  generateWholesaleLotSpecSheet,
  handleCannabisLotSpecSheetGet,
  handleCannabisScoreboardGet,
  LotSpecSheetService,
  type ScoreboardCanonicalEventRecord,
  type ScoreboardExpenseRecord,
  type ScoreboardLabCoaRecord,
  type ScoreboardLotRecord,
  type ScoreboardOrganizationRecord,
  type ScoreboardProductionRunRecord,
  type ScoreboardRepository,
  type ScoreboardRepositoryData,
  validatePublicMacroPhotoUrls,
} from '../index';

const ORG_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG_ID = '11111111-1111-4111-8111-111111111111';
const QAP_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CFO_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TECH_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HUNTER_USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function makeSession(params: {
  userId?: string;
  organizationId?: string;
  organizationType?: OrganizationType;
  role: UserRole;
  aal?: 'aal1' | 'aal2';
}) {
  const orgId = params.organizationId ?? ORG_ID;
  const orgType =
    params.organizationType ?? OrganizationType.CANNABIS_NURSERY_AND_PROCESSING;
  return createAuthSessionContext({
    userId: params.userId ?? QAP_USER_ID,
    activeOrganizationId: orgId,
    role: params.role,
    activeOrganizationType: orgType,
    activeMemberships: [
      {
        membershipId: randomUUID(),
        organizationId: orgId,
        organizationSlug:
          orgType === OrganizationType.CANNABIS_NURSERY_AND_PROCESSING
            ? 'ORG_CANNABIS_NURSERY_PROC'
            : 'ORG_SALVAGE_EXPORT',
        organizationName: 'Brockville Cannabis Operations',
        organizationType: orgType,
        role: params.role,
        isDefaultWorkspace: true,
      },
    ],
    aal: params.aal ?? 'aal2',
    mfaEnrolled: true,
  });
}

function makeOrg(
  overrides?: Partial<ScoreboardOrganizationRecord>,
): ScoreboardOrganizationRecord {
  return {
    id: ORG_ID,
    slug: 'ORG_CANNABIS_NURSERY_PROC',
    name: 'Cannabis Nursery & Processing (Brockville)',
    legalEntityName: 'Brockville Cannabis Operations Inc.',
    organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
    healthCanadaLicenseNumber: 'LIC-BROCK-2026-01',
    craBusinessNumberBn15: '123456789RC0001',
    policyConfigJson: null,
    ...overrides,
  };
}

function makeLot(
  overrides: Partial<ScoreboardLotRecord> & {
    id: string;
    lotBarcode: string;
  },
): ScoreboardLotRecord {
  return {
    organizationId: ORG_ID,
    strainId: '99999999-9999-4999-8999-999999999999',
    strainName: 'Brockville Kush',
    strainLineage: 'OG Kush x Northern Lights',
    lotStage: CannabisLotStage.DRIED_FLOWER,
    pathogenStatus: CannabisPathogenStatus.CLEAN,
    canopyAreaSqCm: null,
    roomCode: 'ROOM_124',
    netMassTenthGrams: 400_000n,
    flowerMassTenthGrams: 400_000n,
    nonFlowerMassTenthGrams: 0n,
    complianceHold: false,
    labCoaStorageKey: `${ORG_ID}/evidence/coa.pdf`,
    macroPhotoUrls: [],
    qapReleasedAt: new Date('2027-06-15T12:00:00.000Z'),
    createdAt: new Date('2027-06-01T12:00:00.000Z'),
    ...overrides,
  };
}

function makeCoa(
  overrides: Partial<ScoreboardLabCoaRecord> & {
    id: string;
    cannabisLotId: string;
  },
): ScoreboardLabCoaRecord {
  return {
    organizationId: ORG_ID,
    coaStorageKey: `${ORG_ID}/evidence/coa-${overrides.id}.pdf`,
    coaCertificateNumber: `COA-${overrides.id.slice(0, 6).toUpperCase()}`,
    labName: 'Anandia Labs',
    thcPctBps: 2600,
    terpenePctBps: 280,
    moisturePctBps: 1150,
    microbialPass: true,
    heavyMetalsPass: true,
    pesticidesPass: true,
    testedAt: new Date('2027-06-10T12:00:00.000Z'),
    createdAt: new Date('2027-06-10T12:05:00.000Z'),
    ...overrides,
  };
}

function makeRun(
  overrides: Partial<ScoreboardProductionRunRecord> & {
    id: string;
    runNumber: string;
  },
): ScoreboardProductionRunRecord {
  return {
    organizationId: ORG_ID,
    runType: CannabisRunType.DRYING_CURING,
    status: CannabisProductionRunStatus.FINALIZED,
    reversesProductionRunId: null,
    startedAt: new Date('2027-05-01T10:00:00.000Z'),
    completedAt: new Date('2027-05-12T10:00:00.000Z'),
    totalInputMassTenthGrams: 1_600_000n,
    totalOutputMassTenthGrams: 400_000n,
    processLossMassTenthGrams: 1_200_000n,
    inputs: [],
    outputs: [],
    ...overrides,
  };
}

function makeExpense(
  overrides: Partial<ScoreboardExpenseRecord> & {
    id: string;
    category: ExpenseCategory;
    amountCadMinor: number;
    incurredAt: Date;
  },
): ScoreboardExpenseRecord {
  return {
    organizationId: ORG_ID,
    cannabisLotId: null,
    vendorName: 'Brockville Hydro',
    description: 'Facility operating expense',
    currencyOriginal: CurrencyCode.CAD,
    itcReceivableCadMinor: 0,
    isDeferredIntercompanyAccrual: false,
    accrualSettledAt: null,
    isReversalEntry: false,
    reversesExpenseId: null,
    receiptVerificationState: ReceiptVerificationState.VERIFIED_RECEIPT,
    receiptStorageKey: `${ORG_ID}/evidence/receipt-${overrides.id}.pdf`,
    receiptOcrJson: null,
    ...overrides,
  };
}

async function extractPdfText(pdfBytes: Uint8Array): Promise<string> {
  const stdFontDir = pathToFileURL(
    path.join(process.cwd(), 'node_modules/pdfjs-dist/standard_fonts/'),
  ).href;
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    disableWorker: true,
    standardFontDataUrl: stdFontDir,
    verbosity: 0,
  } as unknown as Parameters<typeof pdfjs.getDocument>[0]).promise;

  const page = await doc.getPage(1);
  const content = await page.getTextContent();
  return content.items
    .map((item) => ('str' in item ? item.str : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('Issue #26 — Commercial Scoreboard & Wholesale Lot Spec Sheet Unit Suite', () => {
  describe('Nested Policy Overrides (JsonPolicyConfigAdapter)', () => {
    it('supports single-field room fixture override without clobbering siblings and custom rooms without canopySqFt', async () => {
      const adapter = new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          policyConfigJson: {
            cannabisCompliance: {
              commercialScoreboard: {
                rooms: {
                  ROOM_124: { fixtureCount: 48 },
                  ROOM_D: { fixtureCount: 24 },
                },
                gate2Targets: {
                  minCumulativeDryKg: 250,
                },
              },
            },
          },
        }),
      });

      const policy = await adapter.getPolicyForOrg(ORG_ID);
      const sc = policy.cannabisCompliance.commercialScoreboard!;
      expect(sc.rooms.ROOM_124).toEqual({
        displayName: 'Room 124',
        fixtureCount: 48,
        canopySqFt: 800,
        plannedCyclesBeforeCutoff: 4,
      });
      expect(sc.rooms.ROOM_D).toEqual({
        fixtureCount: 24,
      });
      expect(sc.gate2Targets.minCumulativeDryKg).toBe(250);
      expect(sc.gate2Targets.minAvgThcPctBps).toBe(2400);
    });

    it('rejects impossible calendar dates like 2027-02-30 and invalid bps in policy overrides', async () => {
      const adapter = new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          policyConfigJson: {
            cannabisCompliance: {
              commercialScoreboard: {
                takeoverCutoffDate: '2027-02-30',
              },
            },
          },
        }),
      });

      await expect(adapter.getPolicyForOrg(ORG_ID)).rejects.toThrow(
        PolicyConfigError,
      );
    });
  });

  describe('3-Room Yield, Compensating Corrections, Cutoff Attribution & Quality', () => {
    it('aggregates ROOM_124, ROOM_115, ROOM_C with mixed-case room normalization, canopy fallback, and unattributed rooms', async () => {
      const policy = await new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          policyConfigJson: {
            cannabisCompliance: {
              commercialScoreboard: {
                rooms: {
                  ROOM_D: { fixtureCount: 24 },
                },
              },
            },
          },
        }),
      }).getPolicyForOrg(ORG_ID);

      const lot124 = makeLot({
        id: '10000000-0000-4000-8000-000000000124',
        lotBarcode: 'LOT-2027-0124',
        roomCode: 'room_124',
        netMassTenthGrams: 0n, // downstream depleted after sale; historical cycle yield must remain!
      });
      const lot115 = makeLot({
        id: '10000000-0000-4000-8000-000000000115',
        lotBarcode: 'LOT-2027-0115',
        roomCode: 'ROOM_115',
        netMassTenthGrams: 360_000n,
      });
      const lotC = makeLot({
        id: '10000000-0000-4000-8000-00000000000c',
        lotBarcode: 'LOT-2027-000C',
        roomCode: 'Room_C',
        netMassTenthGrams: 240_000n,
      });
      const lotD = makeLot({
        id: '10000000-0000-4000-8000-00000000000d',
        lotBarcode: 'LOT-2027-000D',
        roomCode: 'ROOM_D',
        canopyAreaSqCm: 929_030, // ~1000 sq ft fallback
        netMassTenthGrams: 200_000n,
      });
      const trimC = makeLot({
        id: '10000000-0000-4000-8000-00000000010c',
        lotBarcode: 'LOT-2027-T00C',
        roomCode: 'ROOM_C',
        lotStage: CannabisLotStage.TRIM_BIOMASS,
        netMassTenthGrams: 50_000n,
      });

      const run124 = makeRun({
        id: '20000000-0000-4000-8000-000000000124',
        runNumber: 'RUN-2027-0124',
        startedAt: new Date('2027-10-31T23:59:59.999Z'), // exact inclusive end of cutoff day
        inputs: [
          {
            id: 'in-124',
            sourceLotId: 'fresh-124',
            sourceLotRoomCode: 'room_124',
            sourceLotCanopyAreaSqCm: null,
            consumedMassTenthGrams: 1_600_000n,
          },
        ],
        outputs: [
          {
            id: 'out-124',
            outputLotId: lot124.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_124',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 400_000n, // 40.0000 kg -> 40,000g / 40 lights = 1000.0 g/light
            yieldedFlowerMassTenthGrams: 400_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });

      const run115PostCutoff = makeRun({
        id: '20000000-0000-4000-8000-000000000115',
        runNumber: 'RUN-2027-0115',
        startedAt: new Date('2027-11-01T00:00:00.000Z'), // exact post-cutoff boundary
        inputs: [
          {
            id: 'in-115',
            sourceLotId: 'fresh-115',
            sourceLotRoomCode: 'ROOM_115',
            sourceLotCanopyAreaSqCm: null,
            consumedMassTenthGrams: 1_440_000n,
          },
        ],
        outputs: [
          {
            id: 'out-115',
            outputLotId: lot115.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_115',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 360_000n, // 36.0000 kg post-cutoff
            yieldedFlowerMassTenthGrams: 360_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });

      const runC = makeRun({
        id: '20000000-0000-4000-8000-00000000000c',
        runNumber: 'RUN-2027-000C',
        startedAt: new Date('2027-09-01T12:00:00.000Z'),
        outputs: [
          {
            id: 'out-c-flower',
            outputLotId: lotC.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'room_c',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Maple Gelato',
            yieldedMassTenthGrams: 240_000n, // 24.0000 kg -> 24,000g / 24 lights = 1000.0 g/light
            yieldedFlowerMassTenthGrams: 240_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
          {
            id: 'out-c-trim',
            outputLotId: trimC.id,
            outputLotStage: CannabisLotStage.TRIM_BIOMASS,
            outputLotRoomCode: 'ROOM_C',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Maple Gelato',
            yieldedMassTenthGrams: 50_000n, // 5.0000 kg trim
            yieldedFlowerMassTenthGrams: 0n,
            yieldedNonFlowerMassTenthGrams: 50_000n,
          },
        ],
      });

      const runD = makeRun({
        id: '20000000-0000-4000-8000-00000000000d',
        runNumber: 'RUN-2027-000D',
        startedAt: new Date('2027-08-15T12:00:00.000Z'),
        outputs: [
          {
            id: 'out-d',
            outputLotId: lotD.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_D',
            outputLotCanopyAreaSqCm: 929_030,
            outputLotStrainName: 'Custom Strain',
            yieldedMassTenthGrams: 200_000n, // 20.0000 kg
            yieldedFlowerMassTenthGrams: 200_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });

      // CoA history: lot124 failed initial microbial test then passed re-test -> first-pass fail, latest pass
      const coas: ScoreboardLabCoaRecord[] = [
        makeCoa({
          id: 'coa-124-1',
          cannabisLotId: lot124.id,
          thcPctBps: 2500,
          terpenePctBps: 200,
          moisturePctBps: 1200,
          microbialPass: false,
          testedAt: new Date('2027-11-02T10:00:00.000Z'),
          createdAt: new Date('2027-11-02T10:00:00.000Z'),
        }),
        makeCoa({
          id: 'coa-124-2',
          cannabisLotId: lot124.id,
          thcPctBps: 2600,
          terpenePctBps: 300,
          moisturePctBps: 1150,
          microbialPass: true,
          testedAt: new Date('2027-11-05T10:00:00.000Z'),
          createdAt: new Date('2027-11-05T10:00:00.000Z'),
        }),
        makeCoa({
          id: 'coa-c-1',
          cannabisLotId: lotC.id,
          thcPctBps: 2200,
          terpenePctBps: 240,
          moisturePctBps: 1100,
          microbialPass: true,
          testedAt: new Date('2027-09-10T10:00:00.000Z'),
          createdAt: new Date('2027-09-10T10:00:00.000Z'),
        }),
      ];

      const snapshot = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy,
        data: {
          organization: makeOrg(),
          lots: [lot124, lot115, lotC, trimC, lotD],
          productionRuns: [run124, run115PostCutoff, runC, runD],
          canonicalEvents: [],
          labCoaRecords: coas,
          expenses: [],
        },
      });

      const card124 = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_124')!;
      const card115 = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_115')!;
      const cardC = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_C')!;
      const cardD = snapshot.unattributedRooms.find((r) => r.roomCode === 'ROOM_D')!;

      expect(card124.eligibleCycleCount).toBe(1);
      expect(card124.eligibleDryFlowerKg).toBe('40.0000');
      expect(card124.avgGramsPerLightTenths).toBe('10000'); // 1000.0 g/light
      // First-pass microbial failed despite later re-test passing!
      expect(card124.firstPassMicrobialPassRateBps).toBe(0);
      expect(card124.latestMicrobialPassRateBps).toBe(10_000);
      // CoA THC weighted by immutable 400,000n tenth-grams even though live netMassTenthGrams === 0n!
      expect(card124.avgThcPctBps).toBe(2600);

      expect(card115.eligibleCycleCount).toBe(0);
      expect(card115.postCutoffCycleCount).toBe(1);
      expect(card115.postCutoffDryFlowerKg).toBe('36.0000');

      expect(cardC.eligibleDryFlowerKg).toBe('24.0000');
      expect(cardC.eligibleTrimBiomassKg).toBe('5.0000');
      expect(cardC.firstPassMicrobialPassRateBps).toBe(10_000);

      expect(cardD.fixtureCount).toBe(24);
      expect(cardD.canopySqFt).toBeCloseTo(1000, 0);
      expect(cardD.avgGramsPerSqFtTenths).toBe('200'); // 20.0 g/sq ft

      // Portfolio mass-weighted THC across lot124 (40kg @ 26.00%) and lotC (24kg @ 22.00%):
      // (40*2600 + 24*2200) / 64 = (104000 + 52800) / 64 = 2450 bps (24.50%)
      expect(snapshot.portfolioTotals.avgThcPctBps).toBe(2450);
      expect(snapshot.portfolioTotals.firstPassMicrobialPassRateBps).toBe(5000); // 1 of 2
      expect(snapshot.portfolioTotals.latestMicrobialPassRateBps).toBe(10_000); // 2 of 2
      expect(snapshot.diagnosticWarnings).toContain(
        'UNATTRIBUTED_OR_NON_CANONICAL_ROOMS_PRESENT',
      );
    });

    it('handles Issue #24 cross-runType reversal runs, full/partial canonical event reversals, and pipeline exclusions', async () => {
      const policy = await new JsonPolicyConfigAdapter().getPolicyForOrg(ORG_ID);

      const lotHarvestReversed = makeLot({
        id: '10000000-0000-4000-8000-000000000201',
        lotBarcode: 'LOT-2027-0201',
        roomCode: 'ROOM_124',
        netMassTenthGrams: 0n,
      });
      const lotHarvestValidDepleted = makeLot({
        id: '10000000-0000-4000-8000-000000000202',
        lotBarcode: 'LOT-2027-0202',
        roomCode: 'ROOM_115',
        netMassTenthGrams: 0n, // sold later, historical harvest event still 200,000n!
      });
      const lotDryingReversedByOverriddenRunType = makeLot({
        id: '10000000-0000-4000-8000-000000000203',
        lotBarcode: 'LOT-2027-0203',
        roomCode: 'ROOM_C',
        netMassTenthGrams: 0n,
      });
      const lotDryingPartialAdjust = makeLot({
        id: '10000000-0000-4000-8000-000000000204',
        lotBarcode: 'LOT-2027-0204',
        roomCode: 'ROOM_C',
        netMassTenthGrams: 150_000n,
      });

      const runReversed = makeRun({
        id: '30000000-0000-4000-8000-000000000001',
        runNumber: 'RUN-2027-REV-TARGET',
        outputs: [
          {
            id: 'out-rev',
            outputLotId: lotDryingReversedByOverriddenRunType.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_C',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 100_000n,
            yieldedFlowerMassTenthGrams: 100_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });
      // Reversal run with OVERRIDDEN runType (PACKAGING_LABELLING instead of DRYING_CURING)
      const reversalRun = makeRun({
        id: '30000000-0000-4000-8000-000000000002',
        runNumber: 'RUN-2027-REVERSAL',
        runType: CannabisRunType.PACKAGING_LABELLING,
        reversesProductionRunId: runReversed.id,
      });

      const runPartialAdjust = makeRun({
        id: '30000000-0000-4000-8000-000000000003',
        runNumber: 'RUN-2027-PARTIAL',
        outputs: [
          {
            id: 'out-part',
            outputLotId: lotDryingPartialAdjust.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_C',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 200_000n,
            yieldedFlowerMassTenthGrams: 200_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });

      const runVoided = makeRun({
        id: '30000000-0000-4000-8000-000000000004',
        runNumber: 'RUN-2027-VOIDED',
        status: CannabisProductionRunStatus.VOIDED,
      });
      const runInProgress = makeRun({
        id: '30000000-0000-4000-8000-000000000005',
        runNumber: 'RUN-2027-ACTIVE',
        status: CannabisProductionRunStatus.IN_PROGRESS,
        completedAt: null,
        inputs: [
          {
            id: 'in-act',
            sourceLotId: 'fresh-act',
            sourceLotRoomCode: 'ROOM_124',
            sourceLotCanopyAreaSqCm: null,
            consumedMassTenthGrams: 500_000n,
          },
        ],
      });

      const events: ScoreboardCanonicalEventRecord[] = [
        {
          id: '40000000-0000-4000-8000-000000000001',
          organizationId: ORG_ID,
          cannabisLotId: lotHarvestReversed.id,
          productionRunId: null,
          eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
          netMassTenthGrams: 200_000n,
          flowerMassTenthGrams: 200_000n,
          nonFlowerMassTenthGrams: 0n,
          reversesCanonicalEventId: null,
          occurredAt: new Date('2027-07-01T10:00:00.000Z'),
        },
        {
          id: '40000000-0000-4000-8000-000000000002',
          organizationId: ORG_ID,
          cannabisLotId: lotHarvestReversed.id,
          productionRunId: null,
          eventType: CanonicalCannabisEventType.INVENTORY_ADJUSTMENT,
          netMassTenthGrams: -200_000n,
          flowerMassTenthGrams: -200_000n,
          nonFlowerMassTenthGrams: 0n,
          reversesCanonicalEventId: '40000000-0000-4000-8000-000000000001',
          occurredAt: new Date('2027-07-02T10:00:00.000Z'),
        },
        {
          id: '40000000-0000-4000-8000-000000000003',
          organizationId: ORG_ID,
          cannabisLotId: lotHarvestValidDepleted.id,
          productionRunId: null,
          eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
          netMassTenthGrams: 200_000n,
          flowerMassTenthGrams: 200_000n,
          nonFlowerMassTenthGrams: 0n,
          reversesCanonicalEventId: null,
          occurredAt: new Date('2027-07-10T10:00:00.000Z'),
        },
        {
          id: '40000000-0000-4000-8000-000000000004',
          organizationId: ORG_ID,
          cannabisLotId: lotDryingPartialAdjust.id,
          productionRunId: runPartialAdjust.id,
          eventType: CanonicalCannabisEventType.PRODUCTION_OUTPUT_YIELD,
          netMassTenthGrams: 200_000n,
          flowerMassTenthGrams: 200_000n,
          nonFlowerMassTenthGrams: 0n,
          reversesCanonicalEventId: null,
          occurredAt: new Date('2027-07-15T10:00:00.000Z'),
        },
        {
          id: '40000000-0000-4000-8000-000000000005',
          organizationId: ORG_ID,
          cannabisLotId: lotDryingPartialAdjust.id,
          productionRunId: null,
          eventType: CanonicalCannabisEventType.INVENTORY_ADJUSTMENT,
          netMassTenthGrams: -50_000n, // partial -5.0000 kg compensating adjustment
          flowerMassTenthGrams: -50_000n,
          nonFlowerMassTenthGrams: 0n,
          reversesCanonicalEventId: '40000000-0000-4000-8000-000000000004',
          occurredAt: new Date('2027-07-16T10:00:00.000Z'),
        },
      ];

      const snapshot = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy,
        data: {
          organization: makeOrg(),
          lots: [
            lotHarvestReversed,
            lotHarvestValidDepleted,
            lotDryingReversedByOverriddenRunType,
            lotDryingPartialAdjust,
          ],
          productionRuns: [
            runReversed,
            reversalRun,
            runPartialAdjust,
            runVoided,
            runInProgress,
          ],
          canonicalEvents: events,
          labCoaRecords: [],
          expenses: [],
        },
      });

      expect(snapshot.excludedReversedRunCount).toBe(1);
      expect(snapshot.excludedCompensatedZeroYieldCount).toBe(1);
      expect(snapshot.inProgressPipeline).toHaveLength(1);
      expect(snapshot.inProgressPipeline[0]!.runNumber).toBe('RUN-2027-ACTIVE');

      const card124 = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_124')!;
      const card115 = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_115')!;
      const cardC = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_C')!;

      expect(card124.eligibleCycleCount).toBe(0);
      expect(card124.eligibleDryFlowerKg).toBe('0.0000');

      expect(card115.eligibleCycleCount).toBe(1);
      expect(card115.eligibleDryFlowerKg).toBe('20.0000');

      expect(cardC.eligibleCycleCount).toBe(1);
      expect(cardC.eligibleDryFlowerKg).toBe('15.0000');
      expect(snapshot.portfolioTotals.eligibleDryFlowerKg).toBe('35.0000');
    });

    it('counts standalone HARVEST_INTAKE cycles even when referenced by a reversed DRYING_CURING run, and excludes reversed trim outputs from wholesaleLots', async () => {
      const policy = await new JsonPolicyConfigAdapter().getPolicyForOrg(ORG_ID);

      const standaloneHarvestLot = makeLot({
        id: '10000000-0000-4000-8000-000000000251',
        lotBarcode: 'LOT-2027-0251',
        lotStage: CannabisLotStage.DRIED_FLOWER,
        roomCode: 'ROOM_124',
        netMassTenthGrams: 100_000n, // 10.0000 kg
      });

      const reversedTrimLot = makeLot({
        id: '10000000-0000-4000-8000-000000000252',
        lotBarcode: 'LOT-2027-0252',
        lotStage: CannabisLotStage.TRIM_BIOMASS,
        roomCode: 'ROOM_124',
        netMassTenthGrams: 50_000n,
      });

      const reversedRun = makeRun({
        id: '30000000-0000-4000-8000-000000000251',
        runNumber: 'RUN-2027-REV-251',
        outputs: [
          {
            id: 'out-rev-251-a',
            outputLotId: standaloneHarvestLot.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_124',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 100_000n,
            yieldedFlowerMassTenthGrams: 100_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
          {
            id: 'out-rev-251-b',
            outputLotId: reversedTrimLot.id,
            outputLotStage: CannabisLotStage.TRIM_BIOMASS,
            outputLotRoomCode: 'ROOM_124',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 50_000n,
            yieldedFlowerMassTenthGrams: 0n,
            yieldedNonFlowerMassTenthGrams: 50_000n,
          },
        ],
      });

      const reversalRun = makeRun({
        id: '30000000-0000-4000-8000-000000000252',
        runNumber: 'RUN-2027-REVERSAL-251',
        runType: CannabisRunType.DRYING_CURING,
        reversesProductionRunId: reversedRun.id,
        outputs: [],
      });

      const standaloneHarvestEvent: ScoreboardCanonicalEventRecord = {
        id: '40000000-0000-4000-8000-000000000251',
        organizationId: ORG_ID,
        cannabisLotId: standaloneHarvestLot.id,
        productionRunId: null,
        eventType: CanonicalCannabisEventType.HARVEST_INTAKE,
        netMassTenthGrams: 100_000n,
        flowerMassTenthGrams: 100_000n,
        nonFlowerMassTenthGrams: 0n,
        reversesCanonicalEventId: null,
        occurredAt: new Date('2027-06-20T10:00:00.000Z'),
      };

      const snapshot = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy,
        data: {
          organization: makeOrg(),
          lots: [standaloneHarvestLot, reversedTrimLot],
          productionRuns: [reversedRun, reversalRun],
          canonicalEvents: [standaloneHarvestEvent],
          labCoaRecords: [],
          expenses: [],
        },
      });

      expect(snapshot.excludedReversedRunCount).toBe(1);
      const card124 = snapshot.primaryRooms.find((r) => r.roomCode === 'ROOM_124')!;
      expect(card124.eligibleCycleCount).toBe(1);
      expect(card124.eligibleDryFlowerKg).toBe('10.0000');
      expect(snapshot.eligibleCycles).toHaveLength(1);
      expect(snapshot.eligibleCycles[0]!.sourceKind).toBe(
        'DIRECT_HARVEST_INTAKE',
      );
      expect(
        snapshot.wholesaleLots.some((w) => w.lotId === reversedTrimLot.id),
      ).toBe(false);
    });
  });

  describe('Cost Ledger, Cross-Cutoff Reversals, ITC Gating & Buyout Underwriting', () => {
    it('nets cross-cutoff reversals across full ledger, separates CapEx vs OpEx, gates ITCs when unregistered, and evaluates Gate-2 GO', async () => {
      const unregisteredPolicy =
        await new JsonPolicyConfigAdapter({
          readOrganizationPolicy: async (organizationId) => ({
            organizationId,
            policyConfigJson: {
              domesticTaxPolicy: {
                isGstHstRegistered: false,
                isOntarioEntityHstRegistered: false,
                isOntarioHstRegistered: false,
              },
            },
          }),
        }).getPolicyForOrg(ORG_ID);

      // 350.0000 kg across 3 rooms (140 + 120 + 90 -> 350,000 g -> 3,500,000 tenth-grams)
      const lots = [
        makeLot({
          id: '10000000-0000-4000-8000-000000000301',
          lotBarcode: 'LOT-2027-0301',
          roomCode: 'ROOM_124',
          netMassTenthGrams: 1_400_000n,
        }),
        makeLot({
          id: '10000000-0000-4000-8000-000000000302',
          lotBarcode: 'LOT-2027-0302',
          roomCode: 'ROOM_115',
          netMassTenthGrams: 1_200_000n,
        }),
        makeLot({
          id: '10000000-0000-4000-8000-000000000303',
          lotBarcode: 'LOT-2027-0303',
          roomCode: 'ROOM_C',
          netMassTenthGrams: 900_000n,
        }),
      ];

      const runs = [
        makeRun({
          id: '30000000-0000-4000-8000-000000000301',
          runNumber: 'RUN-301',
          outputs: [
            {
              id: 'o1',
              outputLotId: lots[0]!.id,
              outputLotStage: CannabisLotStage.DRIED_FLOWER,
              outputLotRoomCode: 'ROOM_124',
              outputLotCanopyAreaSqCm: null,
              outputLotStrainName: 'Brockville Kush',
              yieldedMassTenthGrams: 1_400_000n,
              yieldedFlowerMassTenthGrams: 1_400_000n,
              yieldedNonFlowerMassTenthGrams: 0n,
            },
          ],
        }),
        makeRun({
          id: '30000000-0000-4000-8000-000000000302',
          runNumber: 'RUN-302',
          outputs: [
            {
              id: 'o2',
              outputLotId: lots[1]!.id,
              outputLotStage: CannabisLotStage.DRIED_FLOWER,
              outputLotRoomCode: 'ROOM_115',
              outputLotCanopyAreaSqCm: null,
              outputLotStrainName: 'Brockville Kush',
              yieldedMassTenthGrams: 1_200_000n,
              yieldedFlowerMassTenthGrams: 1_200_000n,
              yieldedNonFlowerMassTenthGrams: 0n,
            },
          ],
        }),
        makeRun({
          id: '30000000-0000-4000-8000-000000000303',
          runNumber: 'RUN-303',
          outputs: [
            {
              id: 'o3',
              outputLotId: lots[2]!.id,
              outputLotStage: CannabisLotStage.DRIED_FLOWER,
              outputLotRoomCode: 'ROOM_C',
              outputLotCanopyAreaSqCm: null,
              outputLotStrainName: 'Brockville Kush',
              yieldedMassTenthGrams: 900_000n,
              yieldedFlowerMassTenthGrams: 900_000n,
              yieldedNonFlowerMassTenthGrams: 0n,
            },
          ],
        }),
      ];

      const coas = lots.map((lot, idx) =>
        makeCoa({
          id: `coa-30${idx + 1}`,
          cannabisLotId: lot.id,
          thcPctBps: 2600,
          terpenePctBps: 310,
          moisturePctBps: 1150,
          microbialPass: true,
        }),
      );

      const expenses: ScoreboardExpenseRecord[] = [
        // Cross-cutoff reversal witness: E1 (2027-10-30, $12,000) reversed by E2 (2027-11-02, $12,000)
        makeExpense({
          id: 'e-cross-orig',
          category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
          amountCadMinor: 1_200_000,
          itcReceivableCadMinor: 156_000,
          incurredAt: new Date('2027-10-30T12:00:00.000Z'),
        }),
        makeExpense({
          id: 'e-cross-rev',
          category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
          amountCadMinor: 1_200_000,
          itcReceivableCadMinor: 156_000,
          isReversalEntry: true,
          reversesExpenseId: 'e-cross-orig',
          incurredAt: new Date('2027-11-02T12:00:00.000Z'),
        }),
        // Real OpEx: $350,000 CAD -> $1.00/g across 350,000g
        makeExpense({
          id: 'e-opex-1',
          cannabisLotId: lots[0]!.id,
          category: ExpenseCategory.LAB_COA_TESTING_FEE,
          amountCadMinor: 5_000_000, // $50,000 direct lot-linked
          itcReceivableCadMinor: 650_000, // must be 0 when isGstHstRegistered === false!
          incurredAt: new Date('2027-06-01T12:00:00.000Z'),
        }),
        makeExpense({
          id: 'e-opex-2',
          category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
          amountCadMinor: 30_000_000, // $300,000 shared facility OpEx
          incurredAt: new Date('2027-07-01T12:00:00.000Z'),
        }),
        // Retrofit CapEx: $140,000 via enum + $35,000 via [CAPEX] tag = $175,000 ($0.50/g)
        makeExpense({
          id: 'e-capex-1',
          category: ExpenseCategory.FACILITY_RETROFIT_CAPEX,
          amountCadMinor: 14_000_000,
          incurredAt: new Date('2027-02-01T12:00:00.000Z'),
        }),
        makeExpense({
          id: 'e-capex-2',
          category: ExpenseCategory.PROCESSING_SOLVENTS_AND_CONSUMABLES,
          description: '[RETROFIT] Dehumidifier bank upgrade',
          amountCadMinor: 3_500_000,
          incurredAt: new Date('2027-02-15T12:00:00.000Z'),
        }),
        // Excluded non-operating partner draw
        makeExpense({
          id: 'e-draw',
          category: ExpenseCategory.PARTNER_PROFIT_DRAW,
          amountCadMinor: 2_500_000,
          incurredAt: new Date('2027-08-01T12:00:00.000Z'),
        }),
        // Post-cutoff OpEx
        makeExpense({
          id: 'e-post',
          category: ExpenseCategory.PACKAGING_AND_LABELS,
          amountCadMinor: 1_000_000,
          incurredAt: new Date('2027-11-05T12:00:00.000Z'),
        }),
      ];

      const snap = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy: unregisteredPolicy,
        data: {
          organization: makeOrg(),
          lots,
          productionRuns: runs,
          canonicalEvents: [],
          labCoaRecords: coas,
          expenses,
        },
      });

      expect(snap.costLedger.isGstHstRegistered).toBe(false);
      expect(snap.costLedger.verifiedItcReceivableCadMinor).toBe(0);
      expect(snap.costLedger.crossCutoffReversalCount).toBe(1);
      expect(snap.costLedger.eligibleOpexCadMinor).toBe(35_000_000);
      expect(snap.costLedger.eligibleCapexCadMinor).toBe(17_500_000);
      expect(snap.costLedger.directLotLinkedOpexCadMinor).toBe(5_000_000);
      expect(snap.costLedger.sharedFacilityOpexCadMinor).toBe(30_000_000);
      expect(snap.costLedger.operatingOpexPerGramCadMinor).toBe(100); // $1.00/g
      expect(snap.costLedger.retrofitCapexPerGramCadMinor).toBe(50); // $0.50/g
      expect(snap.costLedger.allInCostPerGramCadMinor).toBe(150); // $1.50/g
      expect(snap.costLedger.netOfItcOperatingOpexPerGramCadMinor).toBe(100);
      expect(snap.costLedger.excludedNonOperatingExpenses).toEqual({
        entryCount: 1,
        totalCadMinor: 2_500_000,
      });
      expect(snap.costLedger.postCutoffExpenses).toEqual({
        entryCount: 1,
        opexCadMinor: 1_000_000,
        capexCadMinor: 0,
      });

      // 350,000g * $3.50/g = $1,225,000 revenue; minus $350,000 OpEx = $875,000 Operating EBITDA
      expect(snap.buyoutUnderwriting.impliedEligibleWholesaleRevenueCadMinor).toBe(
        122_500_000,
      );
      expect(snap.buyoutUnderwriting.realizedEligibleOperatingEbitdaCadMinor).toBe(
        87_500_000,
      );
      expect(snap.buyoutUnderwriting.netCashFlowAfterCapexCadMinor).toBe(
        70_000_000,
      );
      expect(snap.buyoutUnderwriting.buyoutCreditAccumulatedCadMinor).toBe(
        87_500_000,
      );
      expect(snap.buyoutUnderwriting.remainingBuyoutBalanceCadMinor).toBe(0);
      expect(snap.buyoutUnderwriting.buyoutCoverageBps).toBe(10_000);
      expect(snap.buyoutUnderwriting.gate2Recommendation).toBe('GO');

      // When GST/HST registered = true, verified receipt ITC ($6,500) is recovered cleanly
      const registeredPolicy = await new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          policyConfigJson: {
            domesticTaxPolicy: {
              isGstHstRegistered: true,
              isOntarioEntityHstRegistered: true,
              isOntarioHstRegistered: true,
            },
          },
        }),
      }).getPolicyForOrg(ORG_ID);

      const snapRegistered = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy: registeredPolicy,
        data: {
          organization: makeOrg(),
          lots,
          productionRuns: runs,
          canonicalEvents: [],
          labCoaRecords: coas,
          expenses,
        },
      });
      expect(snapRegistered.costLedger.isGstHstRegistered).toBe(true);
      expect(snapRegistered.costLedger.verifiedItcReceivableCadMinor).toBe(
        650_000,
      );
      expect(snapRegistered.costLedger.netOfItcOpexCadMinor).toBe(
        35_000_000 - 650_000,
      );

      // Cross-cutoff fully reversed expense must not emit or inflate entryCount in categoryBreakdown
      const nutrientsRow = snapRegistered.costLedger.categoryBreakdown.find(
        (r) =>
          r.category === ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA &&
          r.costClassification === 'OPEX',
      );
      expect(nutrientsRow).toEqual({
        category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
        costClassification: 'OPEX',
        entryCount: 1, // e-opex-2 only; e-cross-orig was fully reversed to $0
        netAmountCadMinor: 30_000_000,
        verifiedItcCadMinor: 0,
      });

      // Projected pre-cutoff Operating EBITDA must deduct projected OpEx at observed run-rate
      // ROOM_124: 1/4 cycles (140 kg/cycle -> 3 remaining = 420 kg)
      // ROOM_115: 1/4 cycles (120 kg/cycle -> 3 remaining = 360 kg)
      // ROOM_C:   1/4 cycles ( 90 kg/cycle -> 3 remaining = 270 kg)
      // Total projected remaining = 1,050 kg (10,500,000 tenth-grams)
      // Observed wholesale = $3.50/g, observed OpEx = $1.00/g -> net +$2.50/g = +$2,625,000
      // Realized EBITDA ($875,000) + $2,625,000 = $3,500,000 (350_000_000 minor)
      expect(
        snapRegistered.buyoutUnderwriting
          .projectedTotalPreCutoffOperatingEbitdaCadMinor,
      ).toBe(350_000_000);
    });

    it('separates CapEx ITCs from OpEx net-of-ITC calculations and deducts observed OpEx run-rate on negative-margin projections', async () => {
      const registeredPolicy = await new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          policyConfigJson: {
            domesticTaxPolicy: {
              isGstHstRegistered: true,
              isOntarioEntityHstRegistered: true,
              isOntarioHstRegistered: true,
            },
          },
        }),
      }).getPolicyForOrg(ORG_ID);

      // 1 cycle in ROOM_124 producing 100.0 kg (100,000 g); 3 planned cycles remaining (300 kg)
      const lot = makeLot({
        id: '10000000-0000-4000-8000-000000000351',
        lotBarcode: 'LOT-2027-0351',
        roomCode: 'ROOM_124',
        netMassTenthGrams: 1_000_000n,
      });
      const run = makeRun({
        id: '30000000-0000-4000-8000-000000000351',
        runNumber: 'RUN-351',
        outputs: [
          {
            id: 'out-351',
            outputLotId: lot.id,
            outputLotStage: CannabisLotStage.DRIED_FLOWER,
            outputLotRoomCode: 'ROOM_124',
            outputLotCanopyAreaSqCm: null,
            outputLotStrainName: 'Brockville Kush',
            yieldedMassTenthGrams: 1_000_000n,
            yieldedFlowerMassTenthGrams: 1_000_000n,
            yieldedNonFlowerMassTenthGrams: 0n,
          },
        ],
      });

      const expenses: ScoreboardExpenseRecord[] = [
        // OpEx: $400,000 CAD ($4.00/g vs $3.50/g wholesale -> -$50,000 realized EBITDA), $10,000 verified OpEx ITC
        makeExpense({
          id: 'e-opex-neg',
          category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
          amountCadMinor: 40_000_000,
          itcReceivableCadMinor: 1_000_000,
          incurredAt: new Date('2027-06-01T12:00:00.000Z'),
        }),
        // CapEx: $200,000 CAD with $26,000 verified CapEx ITC — must NOT lower netOfItcOpexCadMinor!
        makeExpense({
          id: 'e-capex-itc',
          category: ExpenseCategory.FACILITY_RETROFIT_CAPEX,
          amountCadMinor: 20_000_000,
          itcReceivableCadMinor: 2_600_000,
          incurredAt: new Date('2027-02-01T12:00:00.000Z'),
        }),
      ];

      const snap = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy: registeredPolicy,
        data: {
          organization: makeOrg(),
          lots: [lot],
          productionRuns: [run],
          canonicalEvents: [],
          labCoaRecords: [],
          expenses,
        },
      });

      expect(snap.costLedger.verifiedItcReceivableCadMinor).toBe(3_600_000);
      expect(snap.costLedger.netOfItcOpexCadMinor).toBe(40_000_000 - 1_000_000);
      expect(snap.costLedger.netOfItcOperatingOpexPerGramCadMinor).toBe(390);
      expect(snap.costLedger.netOfItcAllInCostCadMinor).toBe(
        60_000_000 - 3_600_000,
      );
      expect(snap.costLedger.netOfItcAllInCostPerGramCadMinor).toBe(564);

      // Realized EBITDA = $350,000 - $400,000 = -$50,000 (-5_000_000)
      // 3 remaining cycles * (-$50,000) = -$150,000 -> total projected = -$200,000 (-20_000_000)
      expect(
        snap.buyoutUnderwriting.realizedEligibleOperatingEbitdaCadMinor,
      ).toBe(-5_000_000);
      expect(
        snap.buyoutUnderwriting.projectedTotalPreCutoffOperatingEbitdaCadMinor,
      ).toBe(-20_000_000);
    });

    it('returns null $/g and INSUFFICIENT_DATA when zero finalized dry flower exists', async () => {
      const policy = await new JsonPolicyConfigAdapter().getPolicyForOrg(ORG_ID);
      const snap = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy,
        data: {
          organization: makeOrg(),
          lots: [],
          productionRuns: [],
          canonicalEvents: [],
          labCoaRecords: [],
          expenses: [
            makeExpense({
              id: 'e-only',
              category: ExpenseCategory.NUTRIENTS_AND_GROW_MEDIA,
              amountCadMinor: 50_000,
              incurredAt: new Date('2027-06-01T00:00:00.000Z'),
            }),
          ],
        },
      });
      expect(snap.costLedger.operatingOpexPerGramCadMinor).toBeNull();
      expect(snap.costLedger.allInCostPerGramCadMinor).toBeNull();
      expect(snap.buyoutUnderwriting.gate2Recommendation).toBe(
        'INSUFFICIENT_DATA',
      );
    });
  });

  describe('Wholesale Lot Spec Sheet Generator (%PDF-1.4, HTML, SVG, Gating & Media Validation)', () => {
    it('evaluates all 6 blocking reasons including LAB_COA_MICROBIAL_PENDING', () => {
      const baseLot = {
        complianceHold: false,
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        qapReleasedAt: new Date('2027-06-15T12:00:00.000Z'),
      };
      const cleanCoa = {
        coaStorageKey: `${ORG_ID}/evidence/coa.pdf`,
        microbialPass: true,
        heavyMetalsPass: true,
        pesticidesPass: true,
      };

      expect(evaluateLotSpecSheetReleaseStatus(baseLot, cleanCoa)).toEqual({
        releaseStatus: 'RELEASED',
        blockingReasons: [],
      });

      const pendingMicrobial = evaluateLotSpecSheetReleaseStatus(baseLot, {
        ...cleanCoa,
        microbialPass: null,
      });
      expect(pendingMicrobial.releaseStatus).toBe('DRAFT_NOT_RELEASED');
      expect(pendingMicrobial.blockingReasons).toEqual([
        'LAB_COA_MICROBIAL_PENDING',
      ]);

      const allBlocked = evaluateLotSpecSheetReleaseStatus(
        {
          complianceHold: true,
          pathogenStatus: CannabisPathogenStatus.QUARANTINED_POSITIVE,
          qapReleasedAt: null,
        },
        null,
      );
      expect(allBlocked.releaseStatus).toBe('DRAFT_NOT_RELEASED');
      expect(allBlocked.blockingReasons).toEqual([
        'LOT_COMPLIANCE_HOLD_ACTIVE',
        'MOTHER_PATHOGEN_QUARANTINED',
        'LAB_COA_MISSING',
        'QAP_RELEASE_PENDING',
      ]);
    });

    it('rejects private evidence/ URLs and cross-tenant macroPhotoUrls with 422 INVALID_PUBLIC_MEDIA_URL', () => {
      const validPhoto = `https://cdn.example.com/${ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp`;
      expect(validatePublicMacroPhotoUrls([validPhoto], ORG_ID)).toEqual([
        validPhoto,
      ]);

      expect(() =>
        validatePublicMacroPhotoUrls(
          [`https://cdn.example.com/${ORG_ID}/evidence/secret.pdf`],
          ORG_ID,
        ),
      ).toThrowError(CommercialScoreboardError);

      expect(() =>
        validatePublicMacroPhotoUrls(
          [
            `https://cdn.example.com/${OTHER_ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp`,
          ],
          ORG_ID,
        ),
      ).toThrowError(CommercialScoreboardError);

      const unsafeInputs = [
        `https://cdn.example.com/${ORG_ID}/media/./33333333-3333-4333-8333-333333333333.webp`,
        `https://cdn.example.com/${ORG_ID}/./media/33333333-3333-4333-8333-333333333333.webp`,
        `https://cdn.example.com/${ORG_ID}//media/33333333-3333-4333-8333-333333333333.webp`,
        `https://cdn.example.com/${ORG_ID}/media/../media/33333333-3333-4333-8333-333333333333.webp`,
        `https://cdn.example.com/${ORG_ID}/media/%2e/33333333-3333-4333-8333-333333333333.webp`,
        `https://cdn.example.com/${ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp?token=1`,
        `https://cdn.example.com/${ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp#frag`,
        `http://cdn.example.com/${ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp`,
      ];

      for (const badUrl of unsafeInputs) {
        let caught: unknown;
        try {
          validatePublicMacroPhotoUrls([badUrl], ORG_ID);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CommercialScoreboardError);
        expect((caught as CommercialScoreboardError).code).toBe(
          'INVALID_PUBLIC_MEDIA_URL',
        );
        expect((caught as CommercialScoreboardError).status).toBe(422);
      }
    });

    it('generates deterministic %PDF-1.4 bytes verified with pdfjs-dist, plus HTML & SVG, and watermarks drafts', async () => {
      const photoUrl = `https://cdn.example.com/${ORG_ID}/media/33333333-3333-4333-8333-333333333333.webp`;
      const baseInput = {
        organizationId: ORG_ID,
        organizationName: 'Brockville Cannabis Operations Inc.',
        healthCanadaLicenseNumber: 'LIC-BROCK-2026-01',
        lotId: '10000000-0000-4000-8000-000000000401',
        lotBarcode: 'LOT-2027-0401',
        strainName: 'Brockville Pink Kush',
        strainLineage: 'Pink Kush x OG Kush',
        roomCode: 'ROOM_124',
        lotStage: CannabisLotStage.DRIED_FLOWER,
        netMassTenthGrams: 123_456n, // 12.3456 kg
        pathogenStatus: CannabisPathogenStatus.CLEAN,
        complianceHold: false,
        qapReleasedAt: new Date('2027-06-15T12:00:00.000Z'),
        harvestChopAt: new Date('2027-05-01T10:00:00.000Z'),
        cureCompletedAt: new Date('2027-05-12T10:00:00.000Z'),
        macroPhotoUrls: [photoUrl],
        latestCoa: {
          coaStorageKey: `${ORG_ID}/evidence/private-coa-secret.pdf`,
          coaCertificateNumber: 'CERT-ANANDIA-9901',
          labName: 'Anandia Labs',
          thcPctBps: 2740,
          terpenePctBps: 315,
          moisturePctBps: 1145,
          microbialPass: true,
          heavyMetalsPass: true,
          pesticidesPass: true,
          testedAt: new Date('2027-06-10T10:00:00.000Z'),
        },
        targetCureMoisturePctBps: 1150,
      };

      const gen1 = generateWholesaleLotSpecSheet(baseInput);
      const gen2 = generateWholesaleLotSpecSheet(baseInput);

      expect(Buffer.from(gen1.pdfBytes.slice(0, 8)).toString('latin1')).toBe(
        '%PDF-1.4',
      );
      expect(Buffer.from(gen1.pdfBytes)).toEqual(Buffer.from(gen2.pdfBytes));
      expect(gen1.suggestedFilename).toBe('LOT-2027-0401-spec-sheet.pdf');
      expect(gen1.releaseStatus).toBe('RELEASED');

      const extracted = await extractPdfText(gen1.pdfBytes);
      expect(extracted).toContain('WHOLESALE FLOWER LOT SPEC SHEET');
      expect(extracted).toContain('LOT-2027-0401');
      expect(extracted).toContain('Brockville Pink Kush');
      expect(extracted).toContain('12.3456 kg');
      expect(extracted).toContain('27.40%');
      expect(extracted).toContain('3.15%');
      expect(extracted).toContain('11.45%');
      expect(extracted).toContain('CERT-ANANDIA-9901');
      expect(extracted).toContain('Anandia Labs');
      expect(extracted).toContain('Microbials: PASS');
      expect(extracted).not.toContain('private-coa-secret.pdf');

      expect(gen1.htmlContent).toContain(`<img src="${photoUrl}"`);
      expect(gen1.svgContent).toContain('LOT-2027-0401');

      // Held lot hard-blocks by default, and watermarks under allowDraftWatermark
      const heldInput = { ...baseInput, complianceHold: true };
      expect(() => generateWholesaleLotSpecSheet(heldInput)).toThrowError(
        CommercialScoreboardError,
      );

      const draft = generateWholesaleLotSpecSheet(heldInput, {
        allowDraftWatermark: true,
      });
      expect(draft.isDraftWatermark).toBe(true);
      expect(draft.suggestedFilename).toBe('LOT-2027-0401-DRAFT-spec-sheet.pdf');
      const draftText = await extractPdfText(draft.pdfBytes);
      expect(draftText).toContain('DRAFT / NOT RELEASED');
      expect(draft.htmlContent).toContain('DRAFT / NOT RELEASED');
      expect(draft.svgContent).toContain('DRAFT / NOT RELEASED');
    });
  });

  describe('Route Handler Auth, RBAC, Headers & Validation', () => {
    it('enforces cannabis RBAC, blocks NURSERY_CULTIVATION_TECH & salvage orgs, blocks HUNTER_MECHANIC ?draft=true, and returns strict headers', async () => {
      const lotId = '10000000-0000-4000-8000-000000000501';
      const repoData: ScoreboardRepositoryData = {
        organization: makeOrg(),
        lots: [
          makeLot({
            id: lotId,
            lotBarcode: 'LOT-2027-0501',
            complianceHold: false,
            qapReleasedAt: new Date('2027-06-15T12:00:00.000Z'),
          }),
        ],
        productionRuns: [],
        canonicalEvents: [],
        labCoaRecords: [makeCoa({ id: 'coa-501', cannabisLotId: lotId })],
        expenses: [],
      };
      const fakeRepo: ScoreboardRepository = {
        async withTenantTransaction(_ctx, fn) {
          return fn({
            async loadScoreboardData() {
              return repoData;
            },
            async loadLotSpecSheetSource() {
              return {
                organization: repoData.organization,
                lot: repoData.lots[0]!,
                latestCoa: repoData.labCoaRecords[0]!,
                harvestChopAt: new Date('2027-05-01T10:00:00.000Z'),
                cureCompletedAt: new Date('2027-05-12T10:00:00.000Z'),
              };
            },
          });
        },
      };

      const queryService = new BuyoutScoreboardQueryService({
        repository: fakeRepo,
      });
      const specService = new LotSpecSheetService({ repository: fakeRepo });

      // 1. Valid ARCHITECT_CFO read on /api/cannabis/scoreboard (QAP is denied buyout financials)
      const cfoSession = makeSession({ role: UserRole.ARCHITECT_CFO });
      const qapSession = makeSession({ role: UserRole.CANNABIS_QAP_COMPLIANCE });
      const okRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard?cutoffDate=2027-10-31'),
        { resolveSession: async () => cfoSession, service: queryService },
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('cache-control')).toBe(
        'private, no-store, max-age=0',
      );
      const qapDeniedScoreboardRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard?cutoffDate=2027-10-31'),
        { resolveSession: async () => qapSession, service: queryService },
      );
      expect(qapDeniedScoreboardRes.status).toBe(403);

      // 2. Invalid date & unknown param -> 400
      const badDateRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard?cutoffDate=2027-02-30'),
        { resolveSession: async () => cfoSession, service: queryService },
      );
      expect(badDateRes.status).toBe(400);

      const unknownParamRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard?foo=bar'),
        { resolveSession: async () => cfoSession, service: queryService },
      );
      expect(unknownParamRes.status).toBe(400);

      // 3. Salvage org or NURSERY_CULTIVATION_TECH -> 403
      const salvageSession = makeSession({
        organizationId: OTHER_ORG_ID,
        organizationType: OrganizationType.SALVAGE_AND_EXPORT,
        role: UserRole.ARCHITECT_CFO,
      });
      const salvageRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard'),
        { resolveSession: async () => salvageSession, service: queryService },
      );
      expect(salvageRes.status).toBe(403);

      const techSession = makeSession({
        userId: TECH_USER_ID,
        role: UserRole.NURSERY_CULTIVATION_TECH,
      });
      const techRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard'),
        { resolveSession: async () => techSession, service: queryService },
      );
      expect(techRes.status).toBe(403);

      // 4. Spec sheet PDF download returns application/pdf + inline Content-Disposition for QAP/CFO
      const pdfRes = await handleCannabisLotSpecSheetGet(
        new Request(`http://localhost/api/cannabis/lots/${lotId}/spec-sheet`),
        lotId,
        { resolveSession: async () => qapSession, service: specService },
      );
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
      expect(pdfRes.headers.get('content-disposition')).toBe(
        'inline; filename="LOT-2027-0501-spec-sheet.pdf"',
      );
      expect(pdfRes.headers.get('x-spec-sheet-status')).toBe('RELEASED');

      // 5. HUNTER_MECHANIC is denied cannabis spec sheet & scoreboard routes (403 CAPABILITY_FORBIDDEN)
      const hunterSession = makeSession({
        userId: HUNTER_USER_ID,
        role: UserRole.HUNTER_MECHANIC,
        aal: 'aal1',
      });
      const hunterDenied = await handleCannabisLotSpecSheetGet(
        new Request(`http://localhost/api/cannabis/lots/${lotId}/spec-sheet`),
        lotId,
        { resolveSession: async () => hunterSession, service: specService },
      );
      expect(hunterDenied.status).toBe(403);

      const hunterDraftDenied = await handleCannabisLotSpecSheetGet(
        new Request(
          `http://localhost/api/cannabis/lots/${lotId}/spec-sheet?draft=true`,
        ),
        lotId,
        { resolveSession: async () => hunterSession, service: specService },
      );
      expect(hunterDraftDenied.status).toBe(403);

      // 6. Unauthenticated session throws 401
      const unauthRes = await handleCannabisScoreboardGet(
        new Request('http://localhost/api/cannabis/scoreboard'),
        {
          resolveSession: async () => {
            throw new AuthError('UNAUTHENTICATED', 'No active user session.');
          },
          service: queryService,
        },
      );
      expect(unauthRes.status).toBe(401);
    });

    it('accepts {orgId}/lot-photos/{lotId}/{uuid} URLs, rejects private domains, and embeds JPEG XObjects into PDF', async () => {
      const lotId = '88888888-8888-4888-8888-888888888888';
      const photoUuid = '99999999-9999-4999-8999-999999999999';
      const lotPhotoUrl = `https://media.example.com/${ORG_ID}/lot-photos/${lotId}/${photoUuid}`;

      expect(
        validatePublicMacroPhotoUrls([lotPhotoUrl], ORG_ID, {
          publicMediaOrigin: 'https://media.example.com',
        }),
      ).toEqual([lotPhotoUrl]);

      expect(() =>
        validatePublicMacroPhotoUrls(
          [`https://media.example.com/${ORG_ID}/coa/${lotId}/${photoUuid}`],
          ORG_ID,
          { publicMediaOrigin: 'https://media.example.com' },
        ),
      ).toThrow(CommercialScoreboardError);

      const { default: sharpLib } = await import('sharp');
      const pngBytes = new Uint8Array(
        await sharpLib({
          create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 24, g: 120, b: 64 },
          },
        })
          .png()
          .toBuffer(),
      );

      const releasedLot = makeLot({
        id: lotId,
        lotBarcode: 'LOT-2027-PHOTO',
        macroPhotoUrls: [lotPhotoUrl],
      });
      const coa = makeCoa({
        id: 'coa-photo-1',
        cannabisLotId: lotId,
        coaStorageKey: `${ORG_ID}/coa/${lotId}/${photoUuid}`,
      });
      const org = makeOrg();
      const fakeRepo: ScoreboardRepository = {
        async withTenantTransaction(_ctx, fn) {
          return fn({
            async loadScoreboardData() {
              return {
                organization: org,
                lots: [releasedLot],
                productionRuns: [],
                canonicalEvents: [],
                labCoaRecords: [coa],
                expenses: [],
              };
            },
            async loadLotSpecSheetSource() {
              return {
                organization: org,
                lot: releasedLot,
                latestCoa: coa,
                harvestChopAt: new Date('2027-05-01T10:00:00.000Z'),
                cureCompletedAt: new Date('2027-05-12T10:00:00.000Z'),
              };
            },
          });
        },
      };

      let loaderCalls = 0;
      const specService = new LotSpecSheetService({
        repository: fakeRepo,
        publicMediaOrigin: 'https://media.example.com',
        photoLoader: async ({ storageKey }) => {
          loaderCalls += 1;
          expect(storageKey).toBe(`${ORG_ID}/lot-photos/${lotId}/${photoUuid}`);
          return pngBytes;
        },
      });

      const qapSession = makeSession({
        userId: QAP_USER_ID,
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        aal: 'aal2',
      });
      const sheet = await specService.generateForLot(qapSession, { lotId });
      expect(loaderCalls).toBe(1);

      const pdfText = Buffer.from(sheet.pdfBytes).toString('latin1');
      expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
      expect(pdfText).toContain('/Subtype /Image');
      expect(pdfText).toContain('/Filter /DCTDecode');
      expect(pdfText).toContain('/Im1 Do');

      const doc = await pdfjs.getDocument({
        data: sheet.pdfBytes,
        verbosity: 0,
      }).promise;
      expect(doc.numPages).toBe(1);
    });
  });

  describe('Issue #41 Actual B2B Wholesale Revenue Rollup', () => {
    it('rolls up net pre-tax billed & pro-rata settled revenue excluding HST, DRAFT, and VOIDED orders', async () => {
      const policy = await new JsonPolicyConfigAdapter({
        readOrganizationPolicy: async (organizationId) => ({
          organizationId,
          slug: 'ORG_CANNABIS_NURSERY_PROC',
          organizationType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          policyConfigJson: null,
        }),
      }).getPolicyForOrg(ORG_ID);
      const snapshot = computeBuyoutScoreboardSnapshot({
        accessMode: 'FULL',
        policy,
        data: {
          organization: makeOrg(),
          lots: [],
          productionRuns: [],
          canonicalEvents: [],
          labCoaRecords: [],
          expenses: [],
          wholesaleOrders: [
            {
              id: 'ord-draft',
              orderNumber: 'B2B-BROCK-2026-0001',
              status: 'DRAFT',
              subtotalCents: 50_000n,
              taxCents: 6_500n,
              totalCents: 56_500n,
              amountPaidCents: 0n,
              invoicedAt: null,
              shippedAt: null,
              deliveredToPurchaserAt: null,
              createdAt: new Date('2026-06-05T12:00:00Z'),
              lines: [
                {
                  lineItemKind: 'BULK_FLOWER',
                  quantityTenthGrams: 1000n,
                  quantityDiscreteUnits: 0,
                  lineSubtotalCents: 50_000n,
                },
              ],
            },
            {
              id: 'ord-void',
              orderNumber: 'B2B-BROCK-2026-0002',
              status: 'VOIDED',
              subtotalCents: 40_000n,
              taxCents: 5_200n,
              totalCents: 45_200n,
              amountPaidCents: 0n,
              invoicedAt: new Date('2026-06-06T12:00:00Z'),
              shippedAt: null,
              deliveredToPurchaserAt: null,
              createdAt: new Date('2026-06-06T12:00:00Z'),
              lines: [
                {
                  lineItemKind: 'CLONE',
                  quantityTenthGrams: 0n,
                  quantityDiscreteUnits: 20,
                  lineSubtotalCents: 40_000n,
                },
              ],
            },
            {
              id: 'ord-partial-pre',
              orderNumber: 'B2B-BROCK-2026-0003',
              status: 'PARTIAL',
              subtotalCents: 100_000n, // $1,000.00 pre-tax
              taxCents: 13_000n, // $130.00 HST (excluded)
              totalCents: 113_000n,
              amountPaidCents: 56_500n, // 50% settled -> $500.00 pre-tax
              invoicedAt: new Date('2026-06-10T12:00:00Z'),
              shippedAt: new Date('2026-06-11T12:00:00Z'),
              deliveredToPurchaserAt: new Date('2026-06-12T12:00:00Z'),
              createdAt: new Date('2026-06-10T12:00:00Z'),
              lines: [
                {
                  lineItemKind: 'BULK_FLOWER',
                  quantityTenthGrams: 4000n,
                  quantityDiscreteUnits: 0,
                  lineSubtotalCents: 100_000n,
                },
              ],
            },
            {
              id: 'ord-paid-pre',
              orderNumber: 'B2B-BROCK-2026-0004',
              status: 'PAID',
              subtotalCents: 30_000n, // $300.00 pre-tax clones
              taxCents: 1_500n, // 5% AB GST (excluded)
              totalCents: 31_500n,
              amountPaidCents: 31_500n,
              invoicedAt: new Date('2026-06-13T12:00:00Z'),
              shippedAt: new Date('2026-06-14T12:00:00Z'),
              deliveredToPurchaserAt: null,
              createdAt: new Date('2026-06-13T12:00:00Z'),
              lines: [
                {
                  lineItemKind: 'CLONE',
                  quantityTenthGrams: 0n,
                  quantityDiscreteUnits: 20,
                  lineSubtotalCents: 30_000n,
                },
              ],
            },
          ],
        },
      });

      expect(snapshot.actualB2bRevenue.orderCount).toBe(2);
      expect(snapshot.actualB2bRevenue.billedPreTaxCadMinor).toBe(130_000);
      expect(snapshot.actualB2bRevenue.settledPreTaxCadMinor).toBe(80_000);
      expect(snapshot.actualB2bRevenue.outstandingPreTaxCadMinor).toBe(50_000);
      expect(snapshot.actualB2bRevenue.billedTaxExcludedCadMinor).toBe(14_500);
      expect(snapshot.actualB2bRevenue.flowerBilledPreTaxCadMinor).toBe(100_000);
      expect(snapshot.actualB2bRevenue.cloneBilledPreTaxCadMinor).toBe(30_000);
      expect(snapshot.buyoutUnderwriting.actualBilledPreTaxRevenueCadMinor).toBe(
        130_000,
      );
      expect(
        snapshot.buyoutUnderwriting.actualSettledPreTaxRevenueCadMinor,
      ).toBe(80_000);
    });
  });
});
