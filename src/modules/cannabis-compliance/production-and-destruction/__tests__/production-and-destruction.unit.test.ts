import { randomUUID } from 'node:crypto';
import {
  CannabisDestructionStream,
  CannabisLotStage,
  CannabisProductionRunStatus,
  CannabisRunType,
  CannabisTrackingUnit,
  CanonicalCannabisEventType,
  LocationOperationalStatus,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  type CtlsReportingClass,
  projectCraB300MonthlyReturn,
  projectCtlsMonthlyReconciliation,
} from '@/core/domain/cannabis';
import { AuthError } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { LocationZoningService } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import {
  InMemoryStorageAdapter,
  type StorageSecurityRepository,
} from '@/modules/shared-ops/storage';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  type ActiveMemberInfo,
  type CannabisDestructionLogRecord,
  type CanonicalEventRecord,
  createDestructionUseCase,
  createProductionRunUseCase,
  DestructionUseCase,
  handleCannabisDestructionGet,
  handleCannabisDestructionPost,
  handleCannabisProductionGet,
  handleCannabisProductionPatch,
  handleCannabisProductionPost,
  type LockedProductionLotRecord,
  type LockedProductionStorageLocation,
  parseIssue24ReceiptNextState,
  type ProductionAndDestructionRepository,
  type ProductionAndDestructionTx,
  type ProductionRunInputRecord,
  type ProductionRunOutputRecord,
  type ProductionRunRecord,
  ProductionRunUseCase,
  type ProductionStrainSummary,
} from '../index';

const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const ORG_SALVAGE = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const QAP_USER = PHASE1A_SEED_IDS.users.cannabisQap;
const TECH_USER = PHASE1A_SEED_IDS.users.nurseryTech;
const CFO_USER = PHASE1A_SEED_IDS.users.architectCfo;
const HUNTER_USER = PHASE1A_SEED_IDS.users.hunterMechanic;
const STRIPPER_USER = PHASE1A_SEED_IDS.users.ontarioStripper;

function makeSession(input: {
  userId: string;
  role: UserRole;
  organizationId?: string;
  organizationType?: OrganizationType;
  organizationName?: string;
  aal?: 'aal1' | 'aal2';
}) {
  const orgId = input.organizationId ?? ORG_CANNABIS;
  const orgType =
    input.organizationType ?? OrganizationType.CANNABIS_NURSERY_AND_PROCESSING;
  return createAuthSessionContext({
    userId: input.userId,
    activeOrganizationId: orgId,
    role: input.role,
    activeOrganizationType: orgType,
    activeMemberships: [
      {
        membershipId: randomUUID(),
        organizationId: orgId,
        organizationSlug:
          orgType === OrganizationType.CANNABIS_NURSERY_AND_PROCESSING
            ? 'ORG_CANNABIS_NURSERY_PROC'
            : 'ORG_SALVAGE_EXPORT',
        organizationName:
          input.organizationName ?? 'Cannabis Nursery & Processing (Brockville)',
        organizationType: orgType,
        role: input.role,
        isDefaultWorkspace: true,
      },
    ],
    aal: input.aal ?? 'aal2',
    mfaEnrolled: true,
  });
}

function createInMemoryProductionAndDestructionHarness(options?: {
  nowIso?: string;
  requireSecondWitnessForExciseStampedDestruction?: boolean;
}) {
  let currentTime = new Date(options?.nowIso ?? '2027-11-01T12:00:00.000Z');
  const strains = new Map<string, ProductionStrainSummary>();
  const lots = new Map<string, LockedProductionLotRecord>();
  const runs = new Map<string, ProductionRunRecord>();
  const destructionLogs = new Map<string, CannabisDestructionLogRecord>();
  const canonicalEvents: CanonicalEventRecord[] = [];
  const custodyEvents = new Map<string, { id: string; organizationId: string }>();
  const auditLogs = new Map<
    string,
    {
      id: string;
      organizationId: string;
      entityType: string;
      entityId: string;
      action: string;
      nextState: Record<string, unknown>;
      createdAt: Date;
    }
  >();

  const strainId = '90000000-0000-4000-8000-000000000001';
  strains.set(strainId, {
    id: strainId,
    name: 'Pink Kush',
    lineage: 'OG Kush',
  });

  const brockPropId = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;
  const brockCureId = '40000000-0000-4000-8000-000000000092';
  const locations = new Map<string, LockedProductionStorageLocation>([
    [
      brockPropId,
      {
        id: brockPropId,
        organizationId: ORG_CANNABIS,
        allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        locationOperationalStatus: LocationOperationalStatus.ACTIVE,
        allowsWholeVehicleDismantling: false,
        maxActiveAssetCapacity: null,
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'PROP',
        fullQrBarcode: 'BROCK-PROP-R1-T2',
      },
    ],
    [
      brockCureId,
      {
        id: brockCureId,
        organizationId: ORG_CANNABIS,
        allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        locationOperationalStatus: LocationOperationalStatus.ACTIVE,
        allowsWholeVehicleDismantling: false,
        maxActiveAssetCapacity: null,
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'CURE',
        fullQrBarcode: 'BROCK-CURE-R1-S1-B1',
      },
    ],
  ]);

  const members = new Map<string, ActiveMemberInfo>([
    [
      QAP_USER.toLowerCase(),
      {
        userId: QAP_USER.toLowerCase(),
        fullName: 'Brockville QAP',
        role: UserRole.CANNABIS_QAP_COMPLIANCE,
        userIsActive: true,
        membershipIsActive: true,
      },
    ],
    [
      TECH_USER.toLowerCase(),
      {
        userId: TECH_USER.toLowerCase(),
        fullName: 'Nursery Tech',
        role: UserRole.NURSERY_CULTIVATION_TECH,
        userIsActive: true,
        membershipIsActive: true,
      },
    ],
    [
      CFO_USER.toLowerCase(),
      {
        userId: CFO_USER.toLowerCase(),
        fullName: 'Architect CFO',
        role: UserRole.ARCHITECT_CFO,
        userIsActive: true,
        membershipIsActive: true,
      },
    ],
    [
      HUNTER_USER.toLowerCase(),
      {
        userId: HUNTER_USER.toLowerCase(),
        fullName: 'Hunter Witness',
        role: UserRole.HUNTER_MECHANIC,
        userIsActive: true,
        membershipIsActive: true,
      },
    ],
  ]);

  const orgPolicy =
    options?.requireSecondWitnessForExciseStampedDestruction !== undefined
      ? {
          cannabisCompliance: {
            requireSecondWitnessForExciseStampedDestruction:
              options.requireSecondWitnessForExciseStampedDestruction,
          },
        }
      : null;

  function hydrateRun(run: ProductionRunRecord): ProductionRunRecord {
    const inputs: ProductionRunInputRecord[] = run.inputs.map((i) => {
      const lot = lots.get(i.sourceLotId)!;
      return {
        ...i,
        sourceLotBarcode: lot.lotBarcode,
        sourceLotStage: lot.lotStage,
        strainName: lot.strainName,
        sourceRoomCode: lot.roomCode,
        sourceIsGrownOnSite: lot.isGrownOnSite,
        sourceLotTotalThcMg: lot.totalThcMg,
      };
    });
    const outputs: ProductionRunOutputRecord[] = run.outputs.map((o) => {
      const lot = lots.get(o.outputLotId)!;
      return {
        ...o,
        outputLotBarcode: lot.lotBarcode,
        outputLotStage: lot.lotStage,
        strainName: lot.strainName,
        outputRoomCode: lot.roomCode,
        outputIsGrownOnSite: lot.isGrownOnSite,
        outputComplianceHold: lot.complianceHold,
      };
    });
    const events = canonicalEvents.filter(
      (e) => e.productionRunId === run.id,
    );
    return { ...run, inputs, outputs, canonicalEvents: events };
  }

  const repository: ProductionAndDestructionRepository = {
    async withTenantTransaction(_ctx, fn) {
      const tx: ProductionAndDestructionTx = {
        async acquireFinalizationAdvisoryLock() {},
        async readOrganizationRecord(organizationId) {
          if (organizationId !== ORG_CANNABIS) return null;
          return {
            organizationId,
            name: 'Cannabis Nursery & Processing (Brockville)',
            policyConfigJson: orgPolicy,
          };
        },
        async findCommandReceipt(organizationId, receiptAuditId) {
          const a = auditLogs.get(receiptAuditId);
          if (!a || a.organizationId !== organizationId) return null;
          return parseIssue24ReceiptNextState(a.id, a.nextState);
        },
        async findCanonicalEventByIdempotencyKey(
          organizationId,
          idempotencyKey,
        ) {
          const found = canonicalEvents.find(
            (e) =>
              e.organizationId === organizationId &&
              e.idempotencyKey === idempotencyKey,
          );
          return found ? { id: found.id } : null;
        },
        async findCustodyEventByIdempotencyKey(organizationId, idempotencyKey) {
          const found = custodyEvents.get(idempotencyKey);
          return found && found.organizationId === organizationId
            ? { id: found.id }
            : null;
        },
        async listStrains() {
          return [...strains.values()];
        },
        async findStrainById(_orgId, id) {
          return strains.get(id.toLowerCase()) ?? null;
        },
        async listCannabisLocations(orgId) {
          return [...locations.values()].filter(
            (l) => l.organizationId === orgId,
          );
        },
        async findStorageLocationForUpdate(orgId, lookup) {
          for (const loc of locations.values()) {
            if (loc.organizationId !== orgId) continue;
            if (
              lookup.storageLocationId &&
              loc.id === lookup.storageLocationId.toLowerCase()
            ) {
              return loc;
            }
            if (
              lookup.locationBarcode &&
              loc.fullQrBarcode.toUpperCase() ===
                lookup.locationBarcode.toUpperCase()
            ) {
              return loc;
            }
          }
          return null;
        },
        async listLots(orgId) {
          return [...lots.values()].filter((l) => l.organizationId === orgId);
        },
        async findLotById(orgId, lotId) {
          const l = lots.get(lotId.toLowerCase());
          return l && l.organizationId === orgId ? l : null;
        },
        async findLotForUpdate(orgId, lookup) {
          for (const l of lots.values()) {
            if (l.organizationId !== orgId) continue;
            if (lookup.lotId && l.id === lookup.lotId.toLowerCase()) return l;
            if (
              lookup.lotBarcode &&
              l.lotBarcode.toUpperCase() ===
                lookup.lotBarcode.trim().toUpperCase()
            ) {
              return l;
            }
          }
          return null;
        },
        async lockLotsForUpdateByIds(orgId, lotIds) {
          return lotIds
            .map((id) => lots.get(id.toLowerCase()))
            .filter(
              (l): l is LockedProductionLotRecord =>
                Boolean(l) && l!.organizationId === orgId,
            );
        },
        async createLot(input) {
          const strain = strains.get(input.strainId.toLowerCase())!;
          const loc = locations.get(input.storageLocationId.toLowerCase());
          const created: LockedProductionLotRecord = {
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            lotBarcode: input.lotBarcode,
            strainId: input.strainId.toLowerCase(),
            strainName: strain.name,
            parentMotherLotId: input.parentMotherLotId,
            lotStage: input.lotStage,
            trackingUnit: input.trackingUnit,
            discreteUnits: input.discreteUnits,
            netMassTenthGrams: input.netMassTenthGrams,
            flowerMassTenthGrams: input.flowerMassTenthGrams,
            nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
            totalThcMg: input.totalThcMg,
            isGrownOnSite: input.isGrownOnSite,
            roomCode: input.roomCode,
            storageLocationId: input.storageLocationId.toLowerCase(),
            locationBarcode: loc?.fullQrBarcode ?? null,
            complianceHold: input.complianceHold,
            nncpNoticeId: input.nncpNoticeId,
            version: 1,
            createdAt: currentTime,
            updatedAt: currentTime,
          };
          lots.set(created.id, created);
          return created;
        },
        async updateLotBalancesAndFlags(input) {
          const existing = lots.get(input.lotId.toLowerCase());
          if (!existing || existing.version !== input.expectedVersion) {
            throw new Error('CONCURRENCY_CONFLICT');
          }
          const updated: LockedProductionLotRecord = {
            ...existing,
            discreteUnits: input.discreteUnits,
            netMassTenthGrams: input.netMassTenthGrams,
            flowerMassTenthGrams: input.flowerMassTenthGrams,
            nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
            totalThcMg: input.totalThcMg,
            isGrownOnSite: input.isGrownOnSite,
            roomCode: input.roomCode,
            complianceHold: input.complianceHold,
            version: existing.version + 1,
            updatedAt: currentTime,
          };
          lots.set(updated.id, updated);
          return updated;
        },
        async findLotEstablishedCtlsCategories(orgId, lotIds) {
          const map = new Map<string, CtlsReportingClass>();
          const set = new Set(lotIds.map((i) => i.toLowerCase()));
          const sorted = [...canonicalEvents]
            .filter(
              (e) => e.organizationId === orgId && set.has(e.cannabisLotId),
            )
            .sort(
              (a, b) =>
                a.occurredAt.getTime() - b.occurredAt.getTime() ||
                a.id.localeCompare(b.id),
            );
          for (const e of sorted) {
            if (!map.has(e.cannabisLotId)) {
              map.set(e.cannabisLotId, e.ctlsReportingCategory);
            }
          }
          return map;
        },
        async listProductionRuns(orgId) {
          return [...runs.values()]
            .filter((r) => r.organizationId === orgId)
            .map(hydrateRun);
        },
        async findProductionRunById(orgId, id) {
          const r = runs.get(id.toLowerCase());
          return r && r.organizationId === orgId ? hydrateRun(r) : null;
        },
        async findProductionRunForUpdate(orgId, id) {
          const r = runs.get(id.toLowerCase());
          return r && r.organizationId === orgId ? hydrateRun(r) : null;
        },
        async listFinalizedRunsInCalendarYear(orgId, year) {
          return [...runs.values()]
            .filter(
              (r) =>
                r.organizationId === orgId &&
                r.status === 'FINALIZED' &&
                r.completedAt !== null &&
                r.completedAt.getUTCFullYear() === year,
            )
            .map(hydrateRun);
        },
        async createProductionRun(input) {
          const created: ProductionRunRecord = {
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            runNumber: input.runNumber,
            runType: input.runType,
            status: 'DRAFT',
            totalInputMassTenthGrams: 0n,
            totalOutputMassTenthGrams: 0n,
            processLossMassTenthGrams: 0n,
            destroyedByproductMassTenthGrams: 0n,
            unaccountedVarianceTenthGrams: 0n,
            variancePercentage: '0.000',
            requiresQapVarianceReview: false,
            qapVarianceReasonNote: null,
            executedByUserId: input.executedByUserId,
            verifiedByQapUserId: null,
            voidReason: null,
            voidedAt: null,
            reversesProductionRunId: input.reversesProductionRunId,
            startedAt: input.startedAt,
            completedAt: null,
            inputs: [],
            outputs: [],
            canonicalEvents: [],
          };
          runs.set(created.id, created);
          return created;
        },
        async startProductionRun(input) {
          const existing = runs.get(input.productionRunId.toLowerCase())!;
          const updated: ProductionRunRecord = {
            ...existing,
            status: 'IN_PROGRESS',
            startedAt: input.startedAt,
          };
          runs.set(updated.id, updated);
          return hydrateRun(updated);
        },
        async upsertProductionRunInput(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const lot = lots.get(input.sourceLotId.toLowerCase())!;
          const line: ProductionRunInputRecord = {
            id: input.id,
            organizationId: input.organizationId,
            productionRunId: input.productionRunId,
            sourceLotId: input.sourceLotId,
            sourceLotBarcode: lot.lotBarcode,
            sourceLotStage: lot.lotStage,
            strainName: lot.strainName,
            sourceRoomCode: lot.roomCode,
            sourceIsGrownOnSite: lot.isGrownOnSite,
            sourceLotTotalThcMg: lot.totalThcMg,
            consumedMassTenthGrams: input.consumedMassTenthGrams,
            consumedFlowerMassTenthGrams: input.consumedFlowerMassTenthGrams,
            consumedNonFlowerMassTenthGrams:
              input.consumedNonFlowerMassTenthGrams,
            consumedDiscreteUnits: input.consumedDiscreteUnits,
            consumedTotalThcMg: input.consumedTotalThcMg,
          };
          const filtered = run.inputs.filter(
            (i) => i.sourceLotId !== input.sourceLotId,
          );
          runs.set(run.id, { ...run, inputs: [...filtered, line] });
        },
        async deleteProductionRunInput(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const before = run.inputs.length;
          const remaining = run.inputs.filter(
            (i) => i.sourceLotId !== input.sourceLotId,
          );
          runs.set(run.id, { ...run, inputs: remaining });
          return remaining.length < before;
        },
        async upsertProductionRunOutput(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const lot = lots.get(input.outputLotId.toLowerCase())!;
          const line: ProductionRunOutputRecord = {
            id: input.id,
            organizationId: input.organizationId,
            productionRunId: input.productionRunId,
            outputLotId: input.outputLotId,
            outputLotBarcode: lot.lotBarcode,
            outputLotStage: lot.lotStage,
            strainName: lot.strainName,
            outputRoomCode: lot.roomCode,
            outputIsGrownOnSite: lot.isGrownOnSite,
            outputComplianceHold: lot.complianceHold,
            yieldedMassTenthGrams: input.yieldedMassTenthGrams,
            yieldedFlowerMassTenthGrams: input.yieldedFlowerMassTenthGrams,
            yieldedNonFlowerMassTenthGrams: input.yieldedNonFlowerMassTenthGrams,
            yieldedDiscreteUnits: input.yieldedDiscreteUnits,
            yieldedTotalThcMg: input.yieldedTotalThcMg,
          };
          const filtered = run.outputs.filter(
            (o) => o.outputLotId !== input.outputLotId,
          );
          runs.set(run.id, { ...run, outputs: [...filtered, line] });
        },
        async deleteProductionRunOutput(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const before = run.outputs.length;
          const remaining = run.outputs.filter(
            (o) => o.outputLotId !== input.outputLotId,
          );
          runs.set(run.id, { ...run, outputs: remaining });
          return remaining.length < before;
        },
        async updateProductionRunCachedTotals(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          runs.set(run.id, {
            ...run,
            totalInputMassTenthGrams: input.totalInputMassTenthGrams,
            totalOutputMassTenthGrams: input.totalOutputMassTenthGrams,
          });
        },
        async voidProductionRun(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const updated: ProductionRunRecord = {
            ...run,
            status: 'VOIDED',
            voidReason: input.voidReason,
            voidedAt: input.voidedAt,
          };
          runs.set(updated.id, updated);
          return hydrateRun(updated);
        },
        async finalizeProductionRun(input) {
          const run = runs.get(input.productionRunId.toLowerCase())!;
          const updated: ProductionRunRecord = {
            ...run,
            status: 'FINALIZED',
            totalInputMassTenthGrams: input.totalInputMassTenthGrams,
            totalOutputMassTenthGrams: input.totalOutputMassTenthGrams,
            processLossMassTenthGrams: input.processLossMassTenthGrams,
            destroyedByproductMassTenthGrams:
              input.destroyedByproductMassTenthGrams,
            unaccountedVarianceTenthGrams: input.unaccountedVarianceTenthGrams,
            variancePercentage: input.variancePercentage,
            requiresQapVarianceReview: input.requiresQapVarianceReview,
            qapVarianceReasonNote: input.qapVarianceReasonNote,
            verifiedByQapUserId: input.verifiedByQapUserId,
            completedAt: input.completedAt,
          };
          runs.set(updated.id, updated);
          return hydrateRun(updated);
        },
        async findCanonicalEventById(orgId, eventId) {
          return (
            canonicalEvents.find(
              (e) =>
                e.organizationId === orgId &&
                e.id === eventId.toLowerCase(),
            ) ?? null
          );
        },
        async createCanonicalInventoryEvent(input) {
          const lot = lots.get(input.cannabisLotId.toLowerCase())!;
          const created: CanonicalEventRecord = {
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            cannabisLotId: input.cannabisLotId.toLowerCase(),
            lotBarcode: lot.lotBarcode,
            productionRunId: input.productionRunId,
            destructionLogId: input.destructionLogId,
            eventType: input.eventType,
            ctlsReportingCategory: input.ctlsReportingCategory,
            netMassTenthGrams: input.netMassTenthGrams,
            flowerMassTenthGrams: input.flowerMassTenthGrams,
            nonFlowerMassTenthGrams: input.nonFlowerMassTenthGrams,
            discreteUnits: input.discreteUnits,
            totalThcMg: input.totalThcMg,
            reversesCanonicalEventId: input.reversesCanonicalEventId,
            reasonNote: input.reasonNote,
            recordedByUserId: input.recordedByUserId.toLowerCase(),
            idempotencyKey: input.idempotencyKey,
            occurredAt: input.occurredAt,
          };
          canonicalEvents.push(created);
          return created;
        },
        async createCustodyEvent(input) {
          custodyEvents.set(input.idempotencyKey, {
            id: input.id,
            organizationId: input.organizationId,
          });
          return { id: input.id };
        },
        async findReversalRunReasonNotes(orgId, runIds) {
          const map = new Map<string, string>();
          const set = new Set(runIds.map((r) => r.toLowerCase()));
          for (const a of auditLogs.values()) {
            if (
              a.organizationId === orgId &&
              a.entityType === 'ProductionRun' &&
              set.has(a.entityId) &&
              a.action === 'CANNABIS_REVERSAL_RUN_CREATED'
            ) {
              const reason = a.nextState.reasonNote;
              if (typeof reason === 'string') {
                map.set(a.entityId, reason);
              }
            }
          }
          return map;
        },
        async findActiveOrganizationMember(_orgId, userId) {
          return members.get(userId.toLowerCase()) ?? null;
        },
        async listActiveOrganizationMembers() {
          return [...members.values()].filter(
            (m) => m.userIsActive && m.membershipIsActive,
          );
        },
        async listDestructionLogs(orgId) {
          return [...destructionLogs.values()]
            .filter((d) => d.organizationId === orgId)
            .map((d) => {
              const evt = canonicalEvents.find(
                (e) => e.destructionLogId === d.id,
              );
              return {
                ...d,
                canonicalEventId: evt?.id ?? null,
                ctlsReportingCategory: evt?.ctlsReportingCategory ?? null,
              };
            });
        },
        async createDestructionLog(input) {
          const lot = lots.get(input.lotId.toLowerCase())!;
          const created: CannabisDestructionLogRecord = {
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            lotId: input.lotId.toLowerCase(),
            lotBarcode: lot.lotBarcode,
            lotStage: lot.lotStage,
            strainName: lot.strainName,
            destructionStream: input.destructionStream,
            destroyedNetMassTenthGrams: input.destroyedNetMassTenthGrams,
            destroyedPlantCount: input.destroyedPlantCount,
            destructionReason: input.destructionReason,
            destructionMethod: input.destructionMethod,
            attestationStatement: input.attestationStatement,
            evidencePhotoStorageKey: input.evidencePhotoStorageKey,
            primaryUserId: input.primaryUserId.toLowerCase(),
            witnessUserId: input.witnessUserId,
            secondWitnessUserId: input.secondWitnessUserId,
            destroyedAt: input.destroyedAt,
            canonicalEventId: null,
            ctlsReportingCategory: null,
          };
          destructionLogs.set(created.id, created);
          return created;
        },
        async createAuditLog(input) {
          auditLogs.set(input.id.toLowerCase(), {
            id: input.id.toLowerCase(),
            organizationId: input.organizationId.toLowerCase(),
            entityType: input.entityType,
            entityId: input.entityId.toLowerCase(),
            action: input.action,
            nextState: input.nextState,
            createdAt: input.createdAt ?? currentTime,
          });
          return { id: input.id.toLowerCase() };
        },
      };

      return fn(tx);
    },
  };

  const storageSecurityRepo: StorageSecurityRepository = {
    async verifyActiveTenantAccess() {},
    async recordPrivateEvidenceAudit() {},
  };
  const storage = new InMemoryStorageAdapter({
    securityRepository: storageSecurityRepo,
    clock: { now: () => currentTime },
  });

  const productionUseCase = new ProductionRunUseCase({
    repository,
    zoningService: new LocationZoningService(),
    clock: { now: () => currentTime },
  });

  const destructionUseCase = new DestructionUseCase({
    repository,
    storage,
    clock: { now: () => currentTime },
  });

  function seedPlantLot(params: {
    id?: string;
    barcode?: string;
    lotStage?: CannabisLotStage;
    discreteUnits: number;
    roomCode?: string;
  }): LockedProductionLotRecord {
    const id = (params.id ?? randomUUID()).toLowerCase();
    const lot: LockedProductionLotRecord = {
      id,
      organizationId: ORG_CANNABIS,
      lotBarcode: params.barcode ?? `MOM-${id.slice(0, 8).toUpperCase()}`,
      strainId,
      strainName: 'Pink Kush',
      parentMotherLotId: null,
      lotStage: params.lotStage ?? 'VEGETATIVE_BATCH',
      trackingUnit: 'PLANTS',
      discreteUnits: params.discreteUnits,
      netMassTenthGrams: 0n,
      flowerMassTenthGrams: 0n,
      nonFlowerMassTenthGrams: 0n,
      totalThcMg: null,
      isGrownOnSite: true,
      roomCode: params.roomCode ?? 'ROOM_124',
      storageLocationId: brockPropId,
      locationBarcode: 'BROCK-PROP-R1-T2',
      complianceHold: false,
      nncpNoticeId: null,
      version: 1,
      createdAt: currentTime,
      updatedAt: currentTime,
    };
    lots.set(id, lot);
    return lot;
  }

  return {
    strainId,
    brockPropId,
    brockCureId,
    lots,
    runs,
    canonicalEvents,
    destructionLogs,
    members,
    storage,
    productionUseCase,
    destructionUseCase,
    seedPlantLot,
    setNow(iso: string) {
      currentTime = new Date(iso);
    },
  };
}

describe('Issue #24 (FR-CAN-02 & FR-CAN-03): Production Runs & 3-Stream Destruction Unit Suite', () => {
  it('enforces RBAC & MFA aal2 boundaries across roles and rejects QAP user spoofing', async () => {
    const h = createInMemoryProductionAndDestructionHarness();
    const techAal1 = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal1',
    });
    const qapAal1 = makeSession({
      userId: QAP_USER,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      aal: 'aal1',
    });
    const qapAal2 = makeSession({
      userId: QAP_USER,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      aal: 'aal2',
    });
    const hunterAal2 = makeSession({
      userId: HUNTER_USER,
      role: UserRole.HUNTER_MECHANIC,
      aal: 'aal2',
    });
    const salvageStripper = makeSession({
      userId: STRIPPER_USER,
      role: UserRole.ONTARIO_STRIPPER,
      organizationId: ORG_SALVAGE,
      organizationType: OrganizationType.SALVAGE_AND_EXPORT,
      aal: 'aal2',
    });

    await expect(
      h.productionUseCase.getOverview(salvageStripper),
    ).rejects.toThrow(AuthError);

    await expect(
      h.destructionUseCase.getOverview(techAal1),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    await expect(
      h.destructionUseCase.recordDestruction(hunterAal2, {
        idempotencyKey: randomUUID(),
        lotId: randomUUID(),
        destructionStream: 'CULTIVATION_WASTE',
        destructionReason: 'Trim',
        destructionMethod: 'Compost',
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    await expect(
      h.productionUseCase.recordCompensatingCorrection(qapAal1, {
        idempotencyKey: randomUUID(),
        mode: 'REVERSAL_PRODUCTION_RUN',
        reversesProductionRunId: randomUUID(),
        reasonNote: 'Needs aal2 MFA assurance',
      }),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    // Anti-spoofing: QAP user cannot supply a different verifiedByQapUserId
    await expect(
      h.productionUseCase.finalizeProductionRun(qapAal2, {
        idempotencyKey: randomUUID(),
        productionRunId: randomUUID(),
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
        verifiedByQapUserId: CFO_USER,
        qapVarianceReasonNote: 'Attempting to spoof another QAP verifier',
      }),
    ).rejects.toMatchObject({ code: 'QAP_SIGNOFF_UNAUTHORIZED', status: 422 });
  });

  it('CONSUMER-26-REQ-1: preserves Room 124 harvest origin & explicit chop startedAt across curing into BROCK-CURE-R1-S1-B1 (both staging orders)', async () => {
    const h = createInMemoryProductionAndDestructionHarness({
      nowIso: '2027-11-01T09:00:00.000Z',
    });
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal1',
    });

    const plantLot = h.seedPlantLot({
      discreteUnits: 40,
      roomCode: 'ROOM_124',
    });

    const intake = await h.productionUseCase.recordHarvestIntake(techSession, {
      idempotencyKey: randomUUID(),
      strainId: h.strainId,
      parentLotId: plantLot.id,
      lotStage: 'FRESH_HARVEST',
      locationBarcode: 'BROCK-CURE-R1-S1-B1',
      harvestedAt: '2027-10-30T14:00:00.000Z',
      netMassTenthGrams: '100000',
    });
    expect(intake.lot.roomCode).toBe('ROOM_124');
    expect(intake.roomCodeSource).toBe('INHERITED_FROM_SOURCE_LOT');
    expect(intake.harvestedAtSource).toBe('EXPLICIT_CHOP_TIMESTAMP');

    // Output-first staging order: stage DRIED_FLOWER & TRIM_BIOMASS BEFORE attaching input
    const createdRun = await h.productionUseCase.createProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        runType: 'DRYING_CURING',
        startedAt: '2027-10-30T14:00:00.000Z',
      },
    );
    expect(createdRun.startedAtSource).toBe('EXPLICIT_CHOP_TIMESTAMP');
    expect(createdRun.run.startedAt).toBe('2027-10-30T14:00:00.000Z');

    await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: createdRun.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '18000',
    });
    await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: createdRun.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'TRIM_BIOMASS',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '5000',
    });

    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: createdRun.run.id,
      sourceLotId: intake.lot.id,
      consumedMassTenthGrams: '100000',
    });

    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: createdRun.run.id,
    });

    const finalized = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: createdRun.run.id,
        processLossMassTenthGrams: '76000',
        destroyedByproductMassTenthGrams: '1000',
        unaccountedVarianceTenthGrams: '0',
      },
    );

    expect(finalized.run.startedAt).toBe('2027-10-30T14:00:00.000Z');
    expect(finalized.run.completedAt).toBe('2027-11-01T09:00:00.000Z');
    expect(finalized.run.derivedOriginRoomCode).toBe('ROOM_124');
    expect(
      finalized.run.outputs.every((o) => o.outputRoomCode === 'ROOM_124'),
    ).toBe(true);

    // Reject completedAt < startedAt
    const futureRun = await h.productionUseCase.createProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        runType: 'DRYING_CURING',
        startedAt: '2028-01-01T00:00:00.000Z',
      },
    );
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: futureRun.run.id,
    });
    await expect(
      h.productionUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: futureRun.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TIMESTAMP', status: 422 });
  });

  it('CONSUMER-25-REQ-1: preserves 14-class CTLS continuity, exact 5-field B300 sub-balances, and projects zero-drift CTLS + CRA B300 returns', async () => {
    const h = createInMemoryProductionAndDestructionHarness({
      nowIso: '2027-11-01T10:00:00.000Z',
    });
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal2',
    });

    // 1. Harvest 100,000 FRESH_HARVEST -> cure into 18,000 DRIED_FLOWER + 5,000 TRIM_BIOMASS
    const harvest = await h.productionUseCase.recordHarvestIntake(techSession, {
      idempotencyKey: randomUUID(),
      strainId: h.strainId,
      lotStage: 'FRESH_HARVEST',
      locationBarcode: 'BROCK-CURE-R1-S1-B1',
      roomCode: 'ROOM_124',
      netMassTenthGrams: '100000',
    });

    const cureRun = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'DRYING_CURING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: cureRun.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: cureRun.run.id,
      sourceLotId: harvest.lot.id,
      consumedMassTenthGrams: '100000',
    });
    const cureOut1 = await h.productionUseCase.addOrUpdateRunOutput(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: cureRun.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '18000',
      },
    );
    const flowerLotId = cureOut1.run.outputs.find(
      (o) => o.outputLotStage === 'DRIED_FLOWER',
    )!.outputLotId;

    const cureOut2 = await h.productionUseCase.addOrUpdateRunOutput(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: cureRun.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'TRIM_BIOMASS',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '5000',
      },
    );
    const trimLotId = cureOut2.run.outputs.find(
      (o) => o.outputLotStage === 'TRIM_BIOMASS',
    )!.outputLotId;

    await h.productionUseCase.finalizeProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: cureRun.run.id,
      processLossMassTenthGrams: '76000',
      destroyedByproductMassTenthGrams: '1000',
      unaccountedVarianceTenthGrams: '0',
    });

    // 2. Press 5,000 TRIM_BIOMASS -> 2,000 LIVE_ROSIN_EXTRACT under explicit EXTRACTS_INGESTED + 50,000 mg THC
    const pressRun = await h.productionUseCase.createProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        runType: 'ROSIN_PRESSING',
      },
    );
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: pressRun.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: pressRun.run.id,
      sourceLotId: trimLotId,
      consumedMassTenthGrams: '5000',
    });
    const pressOut = await h.productionUseCase.addOrUpdateRunOutput(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: pressRun.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'LIVE_ROSIN_EXTRACT',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '2000',
        yieldedTotalThcMg: '50000',
      },
    );
    const extractLotId = pressOut.run.outputs[0]!.outputLotId;

    const finalizedPress = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: pressRun.run.id,
        processLossMassTenthGrams: '500',
        destroyedByproductMassTenthGrams: '2500',
        unaccountedVarianceTenthGrams: '0',
        outputCtlsCategories: {
          [extractLotId]: 'EXTRACTS_INGESTED',
        },
      },
    );
    expect(
      finalizedPress.run.outputs[0]!.outputCtlsReportingCategory,
    ).toBe('EXTRACTS_INGESTED');

    // 3. Partial consumption of extract without consumedTotalThcMg -> 422 B300_THC_DELTA_REQUIRED
    const packRun = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: packRun.run.id,
    });

    await expect(
      h.productionUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: packRun.run.id,
        sourceLotId: extractLotId,
        consumedMassTenthGrams: '400',
      }),
    ).rejects.toMatchObject({ code: 'B300_THC_DELTA_REQUIRED', status: 422 });

    // Mixed THC + anatomical -> 422 B300_AMBIGUOUS_DUTY_BASIS
    await expect(
      h.productionUseCase.addOrUpdateRunInput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: packRun.run.id,
        sourceLotId: extractLotId,
        consumedMassTenthGrams: '400',
        consumedTotalThcMg: '10000',
        consumedFlowerMassTenthGrams: '100',
      }),
    ).rejects.toMatchObject({ code: 'B300_AMBIGUOUS_DUTY_BASIS', status: 422 });

    // Valid partial consumption of extract (400 mass, 10,000 mg THC) + 1,750 flower -> packaged units
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: packRun.run.id,
      sourceLotId: extractLotId,
      consumedMassTenthGrams: '400',
      consumedTotalThcMg: '10000',
    });

    const extractPackOut = await h.productionUseCase.addOrUpdateRunOutput(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: packRun.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'PACKAGED_RETAIL_UNIT',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '400',
        yieldedTotalThcMg: '10000',
        yieldedDiscreteUnits: 20,
      },
    );
    const packagedExtractLotId = extractPackOut.run.outputs[0]!.outputLotId;

    // Conflicting CTLS override on existing or packaged extract class -> 422 INVALID_CTLS_CLASS
    await expect(
      h.productionUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: packRun.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
        outputCtlsCategories: {
          [packagedExtractLotId]: 'PACKAGED_DRIED_AND_FRESH',
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CTLS_CLASS', status: 422 });

    const finalizedPack = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: packRun.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      },
    );
    expect(
      finalizedPack.run.outputs[0]!.outputCtlsReportingCategory,
    ).toBe('PACKAGED_EXTRACTS_AND_OTHER');

    // Re-consuming remaining extract must reuse EXTRACTS_INGESTED (never default to EXTRACTS_INHALED)
    const uploadedPhoto = await h.destructionUseCase.uploadDestructionEvidence(
      techSession,
      {
        evidence: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        contentType: 'image/jpeg',
      },
    );

    // Counterexample: WHOLE_PLANTS on PACKAGED_RETAIL_UNIT -> 422 INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE
    await expect(
      h.destructionUseCase.recordDestruction(techSession, {
        idempotencyKey: randomUUID(),
        lotId: packagedExtractLotId,
        destructionStream: 'WHOLE_PLANTS',
        destroyedPlantCount: 2,
        destructionReason: 'Bad stream attempt',
        destructionMethod: 'Grinding',
        evidencePhotoStorageKey: uploadedPhoto.storageKey,
        witnessUserId: HUNTER_USER,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_DESTRUCTION_STREAM_FOR_LOT_STAGE',
      status: 422,
    });

    // PACKAGED_RETAIL_UNIT OTHER_CANNABIS without destroyedDiscreteUnits -> 422 DESTRUCTION_DISCRETE_UNITS_REQUIRED
    await expect(
      h.destructionUseCase.recordDestruction(techSession, {
        idempotencyKey: randomUUID(),
        lotId: packagedExtractLotId,
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: '200',
        destroyedTotalThcMg: '5000',
        destructionReason: 'Damaged seal',
        destructionMethod: 'Rendering unusable',
        evidencePhotoStorageKey: uploadedPhoto.storageKey,
        witnessUserId: HUNTER_USER,
      }),
    ).rejects.toMatchObject({
      code: 'DESTRUCTION_DISCRETE_UNITS_REQUIRED',
      status: 422,
    });

    // Valid partial destruction on packaged extract (10 units, 200 mass, 5,000 mg THC)
    await h.destructionUseCase.recordDestruction(techSession, {
      idempotencyKey: randomUUID(),
      lotId: packagedExtractLotId,
      destructionStream: 'OTHER_CANNABIS',
      destroyedNetMassTenthGrams: '200',
      destroyedTotalThcMg: '5000',
      destroyedDiscreteUnits: 10,
      destructionReason: 'Damaged seal',
      destructionMethod: 'Rendering unusable',
      attestationStatement: 'Witnessed 10 packaged jars rendered unusable per s. 229.',
      evidencePhotoStorageKey: uploadedPhoto.storageKey,
      witnessUserId: HUNTER_USER,
    });

    // Partial destruction on remaining bulk extract (1,600 mass -> destroy 600 mass, 15,000 mg THC)
    const bulkExtractDestruction = await h.destructionUseCase.recordDestruction(
      techSession,
      {
        idempotencyKey: randomUUID(),
        lotId: extractLotId,
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: '600',
        destroyedTotalThcMg: '15000',
        destructionReason: 'QC spill',
        destructionMethod: 'Solvent denature',
        evidencePhotoStorageKey: uploadedPhoto.storageKey,
        witnessUserId: QAP_USER,
      },
    );
    expect(bulkExtractDestruction.log.ctlsReportingCategory).toBe(
      'EXTRACTS_INGESTED',
    );

    // Project directly through Issue #22 CTLS + CRA Form B300 calculators
    const logsById = new Map(
      [...h.destructionLogs.values()].map((d) => [d.id, d]),
    );

    const expectedCtlsClosing = {
      FRESH_CANNABIS: { massTenthGrams: 0n, discreteUnits: 0 },
      DRIED_CANNABIS: { massTenthGrams: 18_000n, discreteUnits: 0 },
      EXTRACTS_INGESTED: { massTenthGrams: 1_000n, discreteUnits: 0 },
      PACKAGED_EXTRACTS_AND_OTHER: { massTenthGrams: 200n, discreteUnits: 10 },
    };

    const ctlsResult = projectCtlsMonthlyReconciliation({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2027-11',
      openingByClass: {},
      reportedClosingByClass: expectedCtlsClosing,
      events: h.canonicalEvents.map((e) => ({
        eventId: e.id,
        organizationId: e.organizationId,
        eventType: e.eventType,
        ctlsReportingCategory: e.ctlsReportingCategory,
        netMassTenthGrams: e.netMassTenthGrams,
        discreteUnits: e.discreteUnits,
        destructionLogId: e.destructionLogId,
        destructionStream: e.destructionLogId
          ? (logsById.get(e.destructionLogId)?.destructionStream ?? null)
          : null,
        occurredAt: e.occurredAt,
      })),
    });
    expect(ctlsResult.violatingClasses).toEqual([]);
    const ingestedRow = ctlsResult.rows.find(
      (r) => r.ctlsClass === 'EXTRACTS_INGESTED',
    )!;
    expect(ingestedRow.closingVerificationStatus).toBe(
      'VERIFIED_WITHIN_TOLERANCE',
    );
    expect(ingestedRow.expectedClosingMassTenthGrams).toBe(1_000n);

    // Check flower lot + extract lots match event ledger sums 1:1
    const flowerLot = h.lots.get(flowerLotId)!;
    expect(flowerLot.flowerMassTenthGrams).toBe(18_000n);

    const b300Result = projectCraB300MonthlyReturn({
      organizationId: ORG_CANNABIS,
      reportingPeriod: '2027-11',
      openingBalances: {
        floweringMassTenthGrams: 0n,
        nonFloweringMassTenthGrams: 0n,
        vegetativePlants: 0,
        extractTotalThcMg: 0n,
      },
      reportedClosingBalances: {
        floweringMassTenthGrams: 18_000n,
        nonFloweringMassTenthGrams: 0n,
        vegetativePlants: 0,
        extractTotalThcMg: 30_000n, // 50k produced - 10k consumed + 10k packaged - 5k pkg dest - 15k bulk dest = 30k
      },
      events: h.canonicalEvents.map((e) => ({
        eventId: e.id,
        organizationId: e.organizationId,
        eventType: e.eventType,
        ctlsReportingCategory: e.ctlsReportingCategory,
        flowerMassTenthGrams: e.flowerMassTenthGrams,
        nonFlowerMassTenthGrams: e.nonFlowerMassTenthGrams,
        discreteUnits: e.discreteUnits,
        totalThcMg: e.totalThcMg,
        destructionStream: e.destructionLogId
          ? (logsById.get(e.destructionLogId)?.destructionStream ?? null)
          : null,
        occurredAt: e.occurredAt,
      })),
    });
    expect(b300Result.zeroDriftVerified).toBe(true);
    expect(b300Result.driftSchedules).toEqual([]);
  });

  it('ISSUE-24-FR-CAN-02-MICRO-CAP: propagates isGrownOnSite=false even when output is staged first and enforces 2,400 kg/yr cap vs s. 21(3)', async () => {
    const h = createInMemoryProductionAndDestructionHarness({
      nowIso: '2027-06-15T12:00:00.000Z',
    });
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal1',
    });

    const externalIntake = await h.productionUseCase.recordHarvestIntake(
      techSession,
      {
        idempotencyKey: randomUUID(),
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        netMassTenthGrams: '20000000', // 2,000 kg external dried flower
        isGrownOnSite: false,
      },
    );

    const run1 = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    // Output staged BEFORE external input
    const out1 = await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run1.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '15000000', // 1,500 kg
    });
    const o1Id = out1.run.outputs[0]!.outputLotId;

    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run1.run.id,
      sourceLotId: externalIntake.lot.id,
      consumedMassTenthGrams: '15000000',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run1.run.id,
    });
    await h.productionUseCase.finalizeProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run1.run.id,
      processLossMassTenthGrams: 0n,
      destroyedByproductMassTenthGrams: 0n,
      unaccountedVarianceTenthGrams: 0n,
    });
    expect(h.lots.get(o1Id)!.isGrownOnSite).toBe(false);

    // Run 2 consumes 1,000 kg of O1 -> 1,500 + 1,000 = 2,500 kg > 2,400 kg -> blocked!
    const run2 = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run2.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run2.run.id,
      sourceLotId: o1Id,
      consumedMassTenthGrams: '10000000',
    });
    await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run2.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '10000000',
    });

    await expect(
      h.productionUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run2.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      }),
    ).rejects.toMatchObject({
      code: 'MICRO_PROCESSING_ANNUAL_CAP_EXCEEDED',
      status: 422,
    });

    // Separate UTC calendar year (2028) resets cap & 100% on-site in 2029 exceeds 2,400 kg via s. 21(3)
    h.setNow('2029-03-01T12:00:00.000Z');
    const onSiteBig = await h.productionUseCase.recordHarvestIntake(
      techSession,
      {
        idempotencyKey: randomUUID(),
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        netMassTenthGrams: '30000000', // 3,000 kg 100% on-site
        isGrownOnSite: true,
      },
    );
    const run3 = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run3.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run3.run.id,
      sourceLotId: onSiteBig.lot.id,
      consumedMassTenthGrams: '30000000',
    });
    await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run3.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '30000000',
    });
    const finalizedOnSite = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: run3.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      },
    );
    expect(
      finalizedOnSite.microProcessingCapStatus.s21_3ExemptionApplies,
    ).toBe(true);
  });

  it('ISSUE-24-FR-CAN-02-CORRECTIONS & ISSUE-24-FR-CAN-03-DESTRUCTION: blocks unauthorized reversal run creation, enforces AuditLog reversal reasonNote, and validates CULTIVATION_WASTE R2 keys', async () => {
    const h = createInMemoryProductionAndDestructionHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal2',
    });
    const qapSession = makeSession({
      userId: QAP_USER,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      aal: 'aal2',
    });

    // Reject reversesProductionRunId on createProductionRun
    await expect(
      h.productionUseCase.createProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        runType: 'DRYING_CURING',
        reversesProductionRunId: randomUUID(),
      } as never),
    ).rejects.toMatchObject({ code: 'INVALID_PRODUCTION_INPUT', status: 400 });

    // Optional cross-tenant R2 key on CULTIVATION_WASTE fails closed with 403 STORAGE_KEY_FORBIDDEN
    const plantLot = h.seedPlantLot({ discreteUnits: 10 });
    await expect(
      h.destructionUseCase.recordDestruction(techSession, {
        idempotencyKey: randomUUID(),
        lotId: plantLot.id,
        destructionStream: 'CULTIVATION_WASTE',
        destructionReason: 'Defoliation trim',
        destructionMethod: 'Compost',
        evidencePhotoStorageKey: `${ORG_SALVAGE}/evidence/${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_KEY_FORBIDDEN', status: 403 });

    // Valid CULTIVATION_WASTE emits 0 CanonicalInventoryEvent rows
    const wasteRes = await h.destructionUseCase.recordDestruction(techSession, {
      idempotencyKey: randomUUID(),
      lotId: plantLot.id,
      destructionStream: 'CULTIVATION_WASTE',
      destructionReason: 'Defoliation trim',
      destructionMethod: 'Compost',
    });
    expect(wasteRes.canonicalInventoryEventId).toBeNull();
    expect(wasteRes.requiresCtlsDestructionReporting).toBe(false);

    // Reversal run via QAP aal2 persists AuditLog reasonNote & stamps finalized reversal event reasonNote
    const harvest = await h.productionUseCase.recordHarvestIntake(techSession, {
      idempotencyKey: randomUUID(),
      strainId: h.strainId,
      lotStage: 'DRIED_FLOWER',
      locationBarcode: 'BROCK-CURE-R1-S1-B1',
      netMassTenthGrams: '5000',
    });
    const r1 = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: r1.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: r1.run.id,
      sourceLotId: harvest.lot.id,
      consumedMassTenthGrams: '1000',
    });
    const out1 = await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: r1.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '1000',
    });
    const finalizedR1 = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: r1.run.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      },
    );

    const reversal = await h.productionUseCase.recordCompensatingCorrection(
      qapSession,
      {
        idempotencyKey: randomUUID(),
        mode: 'REVERSAL_PRODUCTION_RUN',
        reversesProductionRunId: finalizedR1.run.id,
        reasonNote: 'Correcting misweighed lot attribution post-finalization.',
      },
    );
    expect(reversal.reversalRun?.reversalReasonNote).toBe(
      'Correcting misweighed lot attribution post-finalization.',
    );

    // Finalizing the reversal run stamps reversal rationale onto CanonicalInventoryEvent.reasonNote
    await h.productionUseCase.startProductionRun(qapSession, {
      idempotencyKey: randomUUID(),
      productionRunId: reversal.reversalRun!.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(qapSession, {
      idempotencyKey: randomUUID(),
      productionRunId: reversal.reversalRun!.id,
      sourceLotId: out1.run.outputs[0]!.outputLotId,
      consumedMassTenthGrams: '1000',
    });
    await h.productionUseCase.addOrUpdateRunOutput(qapSession, {
      idempotencyKey: randomUUID(),
      productionRunId: reversal.reversalRun!.id,
      outputLotId: harvest.lot.id,
      yieldedMassTenthGrams: '1000',
    });
    const finalizedRev = await h.productionUseCase.finalizeProductionRun(
      qapSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: reversal.reversalRun!.id,
        processLossMassTenthGrams: 0n,
        destroyedByproductMassTenthGrams: 0n,
        unaccountedVarianceTenthGrams: 0n,
      },
    );
    expect(finalizedRev.run.reversalReasonNote).toBe(
      'Correcting misweighed lot attribution post-finalization.',
    );
    expect(finalizedRev.run.canonicalEvents[0]?.reasonNote).toContain(
      finalizedR1.run.runNumber,
    );

    // Verify all returned DTOs serialize cleanly with JSON.stringify (zero raw BigInt leaks)
    expect(() => JSON.stringify(finalizedRev)).not.toThrow();
    expect(() => JSON.stringify(wasteRes)).not.toThrow();
  });

  it('route handlers enforce headers, multipart upload, idempotency, and composition roots instantiate cleanly', async () => {
    const h = createInMemoryProductionAndDestructionHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal2',
    });

    const getProdRes = await handleCannabisProductionGet(
      new Request('https://erp.local/api/cannabis/production?calendarYear=2027'),
      {
        resolveSession: async () => techSession,
        useCase: h.productionUseCase,
      },
    );
    expect(getProdRes.status).toBe(200);
    expect(getProdRes.headers.get('cache-control')).toContain('no-store');

    const badPostRes = await handleCannabisProductionPost(
      new Request('https://erp.local/api/cannabis/production', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          action: 'create-run',
          runType: 'DRYING_CURING',
          reversesProductionRunId: randomUUID(),
        }),
      }),
      {
        resolveSession: async () => techSession,
        useCase: h.productionUseCase,
      },
    );
    expect(badPostRes.status).toBe(400);

    const keyCreate = randomUUID();
    const createRunRes = await handleCannabisProductionPost(
      new Request('https://erp.local/api/cannabis/production', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': keyCreate,
        },
        body: JSON.stringify({
          action: 'create-run',
          runType: 'DRYING_CURING',
        }),
      }),
      {
        resolveSession: async () => techSession,
        useCase: h.productionUseCase,
      },
    );
    expect(createRunRes.status).toBe(201);
    const createdJson = (await createRunRes.json()) as {
      run: { id: string };
    };

    const startRes = await handleCannabisProductionPatch(
      new Request('https://erp.local/api/cannabis/production', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          action: 'start-run',
          productionRunId: createdJson.run.id,
        }),
      }),
      {
        resolveSession: async () => techSession,
        useCase: h.productionUseCase,
      },
    );
    expect(startRes.status).toBe(200);

    // Multipart evidence upload via destruction route handler
    const form = new FormData();
    const uploadKey = randomUUID();
    form.append(
      'metadata',
      JSON.stringify({ action: 'upload-evidence', idempotencyKey: uploadKey }),
    );
    form.append(
      'file',
      new File([new Uint8Array([0xff, 0xd8, 0xff])], 'proof.jpg', {
        type: 'image/jpeg',
      }),
    );
    const uploadReq = new Request('https://erp.local/api/cannabis/destruction', {
      method: 'POST',
      headers: { 'idempotency-key': uploadKey },
    });
    Object.defineProperty(uploadReq, 'headers', {
      value: new Headers({
        'content-type': 'multipart/form-data; boundary=unit-test',
        'idempotency-key': uploadKey,
      }),
    });
    Object.defineProperty(uploadReq, 'formData', {
      value: async () => form,
    });

    const uploadRes = await handleCannabisDestructionPost(uploadReq, {
      resolveSession: async () => techSession,
      useCase: h.destructionUseCase,
    });
    expect(uploadRes.status).toBe(201);
    const uploadedBody = (await uploadRes.json()) as { storageKey: string };
    expect(uploadedBody.storageKey).toContain(`${ORG_CANNABIS}/evidence/`);

    const getDestRes = await handleCannabisDestructionGet(
      new Request('https://erp.local/api/cannabis/destruction'),
      {
        resolveSession: async () => techSession,
        useCase: h.destructionUseCase,
      },
    );
    expect(getDestRes.status).toBe(200);

    // Production composition-root smoke check (lazy Prisma & Storage initialization)
    expect(createProductionRunUseCase()).toBeInstanceOf(ProductionRunUseCase);
    expect(createDestructionUseCase()).toBeInstanceOf(DestructionUseCase);
  });

  it('rejects zero-mass TENTH_GRAMS outputs, discreteUnits > 0 on TENTH_GRAMS stages, plant-tracked existing outputs, and mixed duty-basis existing packaged credits', async () => {
    const h = createInMemoryProductionAndDestructionHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal2',
    });

    const flowerIntake = await h.productionUseCase.recordHarvestIntake(
      techSession,
      {
        idempotencyKey: randomUUID(),
        strainId: h.strainId,
        lotStage: 'DRIED_FLOWER',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        netMassTenthGrams: '5000',
      },
    );
    const pkgIntake = await h.productionUseCase.recordHarvestIntake(
      techSession,
      {
        idempotencyKey: randomUUID(),
        strainId: h.strainId,
        lotStage: 'PACKAGED_RETAIL_UNIT',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        netMassTenthGrams: '1750',
        flowerMassTenthGrams: '1750',
        discreteUnits: 50,
      },
    );
    const plantLot = h.seedPlantLot({ discreteUnits: 10 });

    const run = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'PACKAGING_LABELLING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run.run.id,
      sourceLotId: flowerIntake.lot.id,
      consumedMassTenthGrams: '5000',
    });

    // Zero-mass DRIED_FLOWER output -> 422 PRODUCTION_RUN_OUTPUTS_REQUIRED
    await expect(
      h.productionUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '0',
      }),
    ).rejects.toMatchObject({
      code: 'PRODUCTION_RUN_OUTPUTS_REQUIRED',
      status: 422,
    });

    // Positive discreteUnits on TENTH_GRAMS stage -> 400 INVALID_PRODUCTION_INPUT
    await expect(
      h.productionUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        newOutputLot: {
          strainId: h.strainId,
          lotStage: 'DRIED_FLOWER',
          locationBarcode: 'BROCK-CURE-R1-S1-B1',
        },
        yieldedMassTenthGrams: '1000',
        yieldedDiscreteUnits: 5,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PRODUCTION_INPUT',
      status: 400,
    });

    // Existing plant-tracked lot as output -> 400 INVALID_PRODUCTION_INPUT
    await expect(
      h.productionUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        outputLotId: plantLot.id,
        yieldedMassTenthGrams: '0',
        yieldedDiscreteUnits: 2,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PRODUCTION_INPUT',
      status: 400,
    });

    // Existing PACKAGED_DRIED_AND_FRESH lot credited with extract THC -> 422 B300_AMBIGUOUS_DUTY_BASIS
    await expect(
      h.productionUseCase.addOrUpdateRunOutput(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        outputLotId: pkgIntake.lot.id,
        yieldedMassTenthGrams: '400',
        yieldedDiscreteUnits: 10,
        yieldedTotalThcMg: '10000',
      }),
    ).rejects.toMatchObject({
      code: 'B300_AMBIGUOUS_DUTY_BASIS',
      status: 422,
    });
  });

  it('normalizes uppercase outputCtlsCategories keys, keeps allOutputsOnComplianceHold consistent with DB, handles PACKAGED_EXTRACTS_AND_OTHER reversal, and blocks uppercase self-witness & aal1 multipart upload', async () => {
    const h = createInMemoryProductionAndDestructionHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal2',
    });
    const qapSession = makeSession({
      userId: QAP_USER,
      role: UserRole.CANNABIS_QAP_COMPLIANCE,
      aal: 'aal2',
    });

    const intake = await h.productionUseCase.recordHarvestIntake(techSession, {
      idempotencyKey: randomUUID(),
      strainId: h.strainId,
      lotStage: 'TRIM_BIOMASS',
      locationBarcode: 'BROCK-CURE-R1-S1-B1',
      netMassTenthGrams: '5000',
    });
    const run = await h.productionUseCase.createProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      runType: 'ROSIN_PRESSING',
    });
    await h.productionUseCase.startProductionRun(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run.run.id,
    });
    await h.productionUseCase.addOrUpdateRunInput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run.run.id,
      sourceLotId: intake.lot.id,
      consumedMassTenthGrams: '5000',
    });
    const out = await h.productionUseCase.addOrUpdateRunOutput(techSession, {
      idempotencyKey: randomUUID(),
      productionRunId: run.run.id,
      newOutputLot: {
        strainId: h.strainId,
        lotStage: 'LIVE_ROSIN_EXTRACT',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
      },
      yieldedMassTenthGrams: '1000',
      yieldedTotalThcMg: '25000',
    });
    const extractLotId = out.run.outputs[0]!.outputLotId;

    // Unknown outputCtlsCategories key -> 400 INVALID_PRODUCTION_INPUT
    await expect(
      h.productionUseCase.finalizeProductionRun(techSession, {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        processLossMassTenthGrams: '4000',
        destroyedByproductMassTenthGrams: '0',
        unaccountedVarianceTenthGrams: '0',
        outputCtlsCategories: {
          [randomUUID()]: 'EXTRACTS_INGESTED',
        },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_PRODUCTION_INPUT',
      status: 400,
    });

    // Uppercase UUID key in outputCtlsCategories is normalized; placeOutputsOnComplianceHold=true with 0 variance keeps allOutputsOnComplianceHold=false matching persisted DB state
    const finalized = await h.productionUseCase.finalizeProductionRun(
      techSession,
      {
        idempotencyKey: randomUUID(),
        productionRunId: run.run.id,
        processLossMassTenthGrams: '4000',
        destroyedByproductMassTenthGrams: '0',
        unaccountedVarianceTenthGrams: '0',
        placeOutputsOnComplianceHold: true,
        outputCtlsCategories: {
          [extractLotId.toUpperCase()]: 'EXTRACTS_INGESTED',
        },
      },
    );
    expect(finalized.run.outputs[0]!.outputCtlsReportingCategory).toBe(
      'EXTRACTS_INGESTED',
    );
    expect(finalized.allOutputsOnComplianceHold).toBe(false);
    expect(h.lots.get(extractLotId)!.complianceHold).toBe(false);

    // PACKAGED_EXTRACTS_AND_OTHER full negation in CANONICAL_EVENT_REVERSAL succeeds cleanly, while stage-illegal overrides fail
    const pkgExtract = await h.productionUseCase.recordHarvestIntake(
      techSession,
      {
        idempotencyKey: randomUUID(),
        strainId: h.strainId,
        lotStage: 'PACKAGED_RETAIL_UNIT',
        locationBarcode: 'BROCK-CURE-R1-S1-B1',
        netMassTenthGrams: '400',
        totalThcMg: '10000',
        discreteUnits: 20,
      },
    );
    const uploaded = await h.destructionUseCase.uploadDestructionEvidence(
      techSession,
      {
        evidence: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        contentType: 'image/jpeg',
      },
    );
    const destPkg = await h.destructionUseCase.recordDestruction(techSession, {
      idempotencyKey: randomUUID(),
      lotId: pkgExtract.lot.id,
      destructionStream: 'OTHER_CANNABIS',
      destroyedNetMassTenthGrams: '200',
      destroyedTotalThcMg: '5000',
      destroyedDiscreteUnits: 10,
      destructionReason: 'Mislabelled test jar',
      destructionMethod: 'Denature',
      evidencePhotoStorageKey: uploaded.storageKey,
      witnessUserId: QAP_USER,
    });
    const fullNegation =
      await h.productionUseCase.recordCompensatingCorrection(qapSession, {
        idempotencyKey: randomUUID(),
        mode: 'CANONICAL_EVENT_REVERSAL',
        reversesCanonicalEventId: destPkg.canonicalInventoryEventId!,
        reasonNote: 'Full negation of misattributed packaged extract destruction.',
      });
    expect(fullNegation.updatedLot?.netMassTenthGrams).toBe('400');
    expect(fullNegation.updatedLot?.discreteUnits).toBe(20);
    expect(fullNegation.updatedLot?.totalThcMg).toBe('10000');

    // Stage-illegal override on DRIED_FLOWER (adding totalThcMg) fails closed
    const flowerEvent = h.canonicalEvents.find(
      (e) => e.cannabisLotId === intake.lot.id && e.eventType === 'HARVEST_INTAKE',
    )!;
    await expect(
      h.productionUseCase.recordCompensatingCorrection(qapSession, {
        idempotencyKey: randomUUID(),
        mode: 'CANONICAL_EVENT_REVERSAL',
        reversesCanonicalEventId: flowerEvent.id,
        overrideNetMassTenthGrams: '0',
        overrideFlowerMassTenthGrams: '0',
        overrideNonFlowerMassTenthGrams: '0',
        overrideTotalThcMg: '100',
        reasonNote: 'Illegal THC override on TRIM_BIOMASS lot.',
      }),
    ).rejects.toMatchObject({
      code: 'B300_AMBIGUOUS_DUTY_BASIS',
      status: 422,
    });

    // Uppercase witnessUserId matching actor fails closed on CULTIVATION_WASTE & WHOLE_PLANTS
    const plantLot = h.seedPlantLot({ discreteUnits: 10 });
    await expect(
      h.destructionUseCase.recordDestruction(techSession, {
        idempotencyKey: randomUUID(),
        lotId: plantLot.id,
        destructionStream: 'CULTIVATION_WASTE',
        destructionReason: 'Leafing',
        destructionMethod: 'Compost',
        witnessUserId: TECH_USER.toUpperCase(),
      }),
    ).rejects.toMatchObject({
      code: 'DESTRUCTION_SELF_WITNESS_FORBIDDEN',
      status: 422,
    });
    await expect(
      h.destructionUseCase.recordDestruction(techSession, {
        idempotencyKey: randomUUID(),
        lotId: plantLot.id,
        destructionStream: 'WHOLE_PLANTS',
        destroyedPlantCount: 2,
        destructionReason: 'Cull',
        destructionMethod: 'Grind',
        evidencePhotoStorageKey: uploaded.storageKey,
        witnessUserId: TECH_USER.toUpperCase(),
      }),
    ).rejects.toMatchObject({
      code: 'DESTRUCTION_SELF_WITNESS_FORBIDDEN',
      status: 422,
    });

    // handleCannabisDestructionPost rejects aal1 BEFORE reading multipart formData
    const techAal1 = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
      aal: 'aal1',
    });
    let formDataCalled = false;
    const reqAal1 = new Request('https://erp.local/api/cannabis/destruction', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=test',
        'idempotency-key': randomUUID(),
      },
    });
    Object.defineProperty(reqAal1, 'formData', {
      value: async () => {
        formDataCalled = true;
        return new FormData();
      },
    });
    const resAal1 = await handleCannabisDestructionPost(reqAal1, {
      resolveSession: async () => techAal1,
      useCase: h.destructionUseCase,
    });
    expect(resAal1.status).toBe(403);
    expect(formDataCalled).toBe(false);
  });
});
