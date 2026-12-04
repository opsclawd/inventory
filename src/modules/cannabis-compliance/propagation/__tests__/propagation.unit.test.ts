import { randomUUID } from 'node:crypto';
import {
  CannabisLotStage,
  CannabisPathogenStatus,
  LocationOperationalStatus,
  OrganizationType,
  UserRole,
} from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { AuthError } from '@/modules/shared-ops/auth';
import { createAuthSessionContext } from '@/modules/shared-ops/auth/auth.contracts';
import { LocationZoningService } from '@/modules/shared-ops/locations-qr/location-zoning.service';
import { QrTagSheetAndZplGenerator } from '@/modules/shared-ops/locations-qr/qr-tag-sheet-and-zpl.generator';
import { PHASE1A_SEED_IDS } from '../../../../../prisma/seed';
import {
  ACTIVE_CANOPY_CULTIVATION_STAGES,
  type CannabisStrainSummary,
  handleCannabisPropagationGet,
  handleCannabisPropagationPatch,
  handleCannabisPropagationPost,
  type LockedCannabisLotRecord,
  type LockedPropagationStorageLocation,
  parsePropagationReceiptNextState,
  type PersistCanonicalPropagationEventInput,
  type PersistLotCustodyEventInput,
  PropagateClonesUseCase,
  type PropagationRepository,
  type PropagationTx,
  sanitizeAsciiTagCaption,
} from '../index';

const ORG_CANNABIS = PHASE1A_SEED_IDS.orgs.ORG_CANNABIS_NURSERY_PROC;
const ORG_SALVAGE = PHASE1A_SEED_IDS.orgs.ORG_SALVAGE_EXPORT;
const QAP_USER = PHASE1A_SEED_IDS.users.cannabisQap;
const TECH_USER = PHASE1A_SEED_IDS.users.nurseryTech;
const CFO_USER = PHASE1A_SEED_IDS.users.architectCfo;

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

function createInMemoryPropagationHarness(options?: {
  orgName?: string;
  complianceEnforcementMode?: 'WARN_ONLY' | 'STRICT_BLOCK';
  brockPropStatus?: LocationOperationalStatus;
}) {
  const strains = new Map<string, CannabisStrainSummary>();
  const lots = new Map<string, LockedCannabisLotRecord>();
  const custodyEvents: PersistLotCustodyEventInput[] = [];
  const canonicalEvents: PersistCanonicalPropagationEventInput[] = [];
  const auditLogs = new Map<
    string,
    { id: string; organizationId: string; nextState: Record<string, unknown> }
  >();
  let lotForUpdateCalls = 0;
  let lotByIdCalls = 0;

  const brockPropId = PHASE1A_SEED_IDS.locations.BROCK_PROP_R1_T2;
  const brockVegId = '40000000-0000-4000-8000-000000000091';
  const kempBinId = PHASE1A_SEED_IDS.locations.KEMP_C01;

  const locations = new Map<string, LockedPropagationStorageLocation>([
    [
      brockPropId,
      {
        id: brockPropId,
        organizationId: ORG_CANNABIS,
        allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        locationOperationalStatus: options?.brockPropStatus ?? 'ACTIVE',
        allowsWholeVehicleDismantling: false,
        maxActiveAssetCapacity: null,
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'PROP',
        rackCode: 'R1',
        shelfCode: 'T2',
        binCode: 'B01',
        fullQrBarcode: 'BROCK-PROP-R1-T2',
      },
    ],
    [
      brockVegId,
      {
        id: brockVegId,
        organizationId: ORG_CANNABIS,
        allowedOrgType: OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
        locationOperationalStatus: 'ACTIVE',
        allowsWholeVehicleDismantling: false,
        maxActiveAssetCapacity: null,
        siteCode: 'BROCK',
        zoneCode: 'ZONE_BROCKVILLE_FACILITY',
        containerCode: 'VEG',
        rackCode: 'R1',
        shelfCode: 'T1',
        binCode: 'B01',
        fullQrBarcode: 'BROCK-VEG-R1-T1',
      },
    ],
    [
      kempBinId,
      {
        id: kempBinId,
        organizationId: ORG_SALVAGE,
        allowedOrgType: OrganizationType.SALVAGE_AND_EXPORT,
        locationOperationalStatus: 'ACTIVE',
        allowsWholeVehicleDismantling: false,
        maxActiveAssetCapacity: null,
        siteCode: 'KEMP',
        zoneCode: 'ZONE_CONTAINER_PAD',
        containerCode: 'C01',
        rackCode: 'R01',
        shelfCode: 'S01',
        binCode: 'B01',
        fullQrBarcode: 'KEMP-C01-R01-S01-B01',
      },
    ],
  ]);

  const orgPolicy = options?.complianceEnforcementMode
    ? {
        operationalGates: {
          complianceEnforcementMode: options.complianceEnforcementMode,
        },
      }
    : null;

  const repository: PropagationRepository = {
    async withTenantTransaction(ctx, fn) {
      const tx: PropagationTx = {
        async acquireOrganizationLock() {},
        async readOrganizationRecord(organizationId) {
          if (organizationId !== ORG_CANNABIS && organizationId !== ORG_SALVAGE) {
            return null;
          }
          return {
            organizationId,
            name:
              options?.orgName ?? 'Cannabis Nursery & Processing (Brockville)',
            policyConfigJson: orgPolicy,
          };
        },
        async findCommandReceipt(organizationId, receiptAuditId) {
          const audit = auditLogs.get(receiptAuditId);
          if (!audit || audit.organizationId !== organizationId) {
            return null;
          }
          return parsePropagationReceiptNextState(audit.id, audit.nextState);
        },
        async findCustodyEventByIdempotencyKey(organizationId, idempotencyKey) {
          const hit = custodyEvents.find(
            (e) =>
              e.organizationId === organizationId &&
              e.idempotencyKey === idempotencyKey,
          );
          return hit ? { id: hit.id } : null;
        },
        async findCanonicalEventByIdempotencyKey(
          organizationId,
          idempotencyKey,
        ) {
          const hit = canonicalEvents.find(
            (e) =>
              e.organizationId === organizationId &&
              e.idempotencyKey === idempotencyKey,
          );
          return hit ? { id: hit.id } : null;
        },
        async findStrainById(organizationId, strainId) {
          const s = strains.get(strainId);
          return s && s.organizationId === organizationId ? s : null;
        },
        async findStrainByName(organizationId, name) {
          const normalized = name.trim().toLowerCase();
          return (
            [...strains.values()].find(
              (s) =>
                s.organizationId === organizationId &&
                s.name.toLowerCase() === normalized,
            ) ?? null
          );
        },
        async listStrains(organizationId) {
          return [...strains.values()].filter(
            (s) => s.organizationId === organizationId,
          );
        },
        async listCannabisLots(organizationId) {
          return [...lots.values()].filter(
            (l) => l.organizationId === organizationId,
          );
        },
        async listActiveCultivationLotsForUpdate(organizationId) {
          return [...lots.values()].filter(
            (l) =>
              l.organizationId === organizationId &&
              ACTIVE_CANOPY_CULTIVATION_STAGES.includes(l.lotStage) &&
              l.discreteUnits > 0,
          );
        },
        async listCannabisLocations(organizationId) {
          return [...locations.values()].filter(
            (loc) =>
              loc.organizationId === organizationId &&
              loc.allowedOrgType ===
                OrganizationType.CANNABIS_NURSERY_AND_PROCESSING,
          );
        },
        async findStorageLocationForUpdate(organizationId, lookup) {
          for (const loc of locations.values()) {
            if (loc.organizationId !== organizationId) {
              continue;
            }
            if (lookup.storageLocationId && loc.id === lookup.storageLocationId) {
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
        async findCannabisLotById(organizationId, lotId) {
          lotByIdCalls += 1;
          const lot = lots.get(lotId);
          return lot && lot.organizationId === organizationId ? lot : null;
        },
        async findCannabisLotForUpdate(organizationId, lookup) {
          lotForUpdateCalls += 1;
          for (const lot of lots.values()) {
            if (lot.organizationId !== organizationId) {
              continue;
            }
            if (lookup.lotId && lot.id === lookup.lotId) {
              return lot;
            }
            if (
              lookup.lotBarcode &&
              lot.lotBarcode.toUpperCase() === lookup.lotBarcode.toUpperCase()
            ) {
              return lot;
            }
          }
          return null;
        },
        async createStrain(input) {
          const created: CannabisStrainSummary = {
            id: input.id,
            organizationId: input.organizationId,
            name: input.name,
            lineage: input.lineage,
            targetThcPct:
              input.targetThcPct !== null ? String(input.targetThcPct) : null,
            targetTerpeneProfile: input.targetTerpeneProfile,
            createdAt: '2026-12-01T10:00:00.000Z',
          };
          strains.set(created.id, created);
          return created;
        },
        async createLot(input) {
          const strain = strains.get(input.strainId)!;
          const loc = locations.get(input.storageLocationId)!;
          const parent = input.parentMotherLotId
            ? lots.get(input.parentMotherLotId)
            : null;
          const now = new Date('2026-12-01T12:00:00.000Z');
          const created: LockedCannabisLotRecord = {
            id: input.id,
            organizationId: input.organizationId,
            lotBarcode: input.lotBarcode,
            strainId: input.strainId,
            strainName: strain.name,
            parentMotherLotId: input.parentMotherLotId,
            parentMotherLotBarcode: parent?.lotBarcode ?? null,
            lotStage: input.lotStage,
            pathogenStatus: input.pathogenStatus,
            pathogenTestedAt: input.pathogenTestedAt,
            trackingUnit: input.trackingUnit,
            discreteUnits: input.discreteUnits,
            canopyAreaSqCm: input.canopyAreaSqCm,
            roomCode: input.roomCode,
            storageLocationId: input.storageLocationId,
            locationBarcode: loc.fullQrBarcode,
            complianceHold: input.complianceHold,
            version: 1,
            createdAt: now,
            updatedAt: now,
          };
          lots.set(created.id, created);
          return created;
        },
        async updateLotPathogenStatus(input) {
          const existing = lots.get(input.lotId)!;
          const updated: LockedCannabisLotRecord = {
            ...existing,
            pathogenStatus: input.pathogenStatus,
            pathogenTestedAt: input.pathogenTestedAt,
            complianceHold: input.complianceHold,
            version: existing.version + 1,
            updatedAt: new Date('2026-12-01T13:00:00.000Z'),
          };
          lots.set(updated.id, updated);
          return updated;
        },
        async updateLotLocationAndCanopy(input) {
          const existing = lots.get(input.lotId)!;
          const loc = locations.get(input.storageLocationId)!;
          const updated: LockedCannabisLotRecord = {
            ...existing,
            storageLocationId: input.storageLocationId,
            locationBarcode: loc.fullQrBarcode,
            roomCode: input.roomCode,
            canopyAreaSqCm: input.canopyAreaSqCm,
            version: existing.version + 1,
            updatedAt: new Date('2026-12-01T14:00:00.000Z'),
          };
          lots.set(updated.id, updated);
          return updated;
        },
        async createCustodyEvent(input) {
          custodyEvents.push(input);
          return { id: input.id };
        },
        async createCanonicalInventoryEvent(input) {
          canonicalEvents.push(input);
          return { id: input.id };
        },
        async createAuditLog(input) {
          auditLogs.set(input.id, {
            id: input.id,
            organizationId: input.organizationId,
            nextState: input.nextState,
          });
          return { id: input.id };
        },
      };
      return fn(tx);
    },
  };

  const fixedNow = new Date('2026-12-01T12:00:00.000Z');
  const useCase = new PropagateClonesUseCase({
    repository,
    zoningService: new LocationZoningService(),
    labelTagPort: new QrTagSheetAndZplGenerator(),
    clock: { now: () => fixedNow },
  });

  return {
    useCase,
    strains,
    lots,
    locations,
    custodyEvents,
    canonicalEvents,
    auditLogs,
    getLotForUpdateCalls: () => lotForUpdateCalls,
    getLotByIdCalls: () => lotByIdCalls,
    brockPropId,
    brockVegId,
    kempBinId,
  };
}

describe('Issue #23 (FR-CAN-01): Propagation Use Case & Route Handlers (Offline)', () => {
  it('registers mother lot with UUID-derived MOM-XXXXXXXX barcode, CustodyEvent, CanonicalInventoryEvent, and ASCII-sanitized QR/ZPL labels', async () => {
    const h = createInMemoryPropagationHarness({
      orgName: 'Brockville Cannabis — Québec & Côte d’Azur Lab (800 m² × 2)',
    });
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });

    const reg = await h.useCase.registerMother(techSession, {
      idempotencyKey: randomUUID(),
      newStrain: {
        name: 'Crème Brûlée — 1.25 m² × 2 Ultra Long Phenotype Name 2026 Edition',
      },
      locationBarcode: 'BROCK-PROP-R1-T2',
      pathogenStatus: 'CLEAN',
      canopyAreaSqCm: 15_000,
    });

    expect(reg.replayed).toBe(false);
    expect(reg.lot.lotStage).toBe('MOTHER_PLANT');
    expect(reg.lot.lotBarcode).toMatch(/^MOM-[A-F0-9]{8}$/);
    expect(reg.lot.trackingUnit).toBe('PLANTS');
    expect(reg.lot.discreteUnits).toBe(1);
    expect(reg.lot.roomCode).toBe('PROP');
    expect(reg.lot.pathogenStatus).toBe('CLEAN');
    expect(reg.lot.pathogenTestedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(reg.pathogenTestedAtSource).toBe('SERVER_CLOCK_FALLBACK');
    expect(reg.canopyMeter.totalActiveAreaSqCm).toBe(15_000);

    // Witness 4: Accented / non-ASCII / >64-char captions never trigger 400 LABEL_INVALID_CAPTION
    expect(reg.labels.qrSheetSvgPages[0]).toContain('<svg');
    expect(
      Buffer.from(reg.labels.qrSheetPdfBase64, 'base64').toString('ascii'),
    ).toContain('%PDF-1.4');
    expect(reg.labels.zpl).toContain('^XA');
    expect(reg.labels.zpl).toContain(reg.lot.lotBarcode);
    expect(reg.labels.zpl).toContain('Creme Brulee');

    expect(h.canonicalEvents).toHaveLength(1);
    expect(h.canonicalEvents[0]!.eventType).toBe('PROPAGATION_SPAWN');
    expect(h.canonicalEvents[0]!.ctlsReportingCategory).toBe('VEGETATIVE_PLANTS');
    expect(h.canonicalEvents[0]!.netMassTenthGrams).toBe(0n);
    expect(h.canonicalEvents[0]!.discreteUnits).toBe(1);

    // Rejects plantCount <= 0 on registerMother
    await expect(
      h.useCase.registerMother(techSession, {
        idempotencyKey: randomUUID(),
        strainId: reg.lot.strainId,
        locationBarcode: 'BROCK-PROP-R1-T2',
        plantCount: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROPAGATION_INPUT', status: 400 });

    // Sanitizer unit assertion
    const sanitized = sanitizeAsciiTagCaption(
      '  Crème Brûlée — 1.25 m² × 2 (Extremely Long Cultivar Caption Over 64 Chars)  ',
    );
    expect(sanitized).toBeDefined();
    expect(sanitized!.length).toBeLessThanOrEqual(64);
    expect(/^[\x20-\x7E]+$/.test(sanitized!)).toBe(true);
  });

  it('hard-blocks clone propagation on QUARANTINED_POSITIVE mother and enforces pathogenTestedAt & hold-release matrix', async () => {
    const h = createInMemoryPropagationHarness();
    const techSession = makeSession({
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

    const motherReg = await h.useCase.registerMother(techSession, {
      idempotencyKey: randomUUID(),
      newStrain: { name: 'Gelato 33' },
      lotBarcode: 'MOM-001',
      locationBarcode: 'BROCK-PROP-R1-T2',
      pathogenStatus: 'UNTESTED',
    });

    // UNTESTED + explicit pathogenTestedAt -> 400 INVALID_PROPAGATION_INPUT
    await expect(
      h.useCase.updateMotherPathogenStatus(techSession, {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'PENDING_LAB',
        pathogenTestedAt: '2026-12-01T10:00:00.000Z',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROPAGATION_INPUT', status: 400 });

    // UNTESTED mother produces non-blocking advisory
    const clone1 = await h.useCase.propagateClones(techSession, {
      idempotencyKey: randomUUID(),
      parentMotherLotId: motherReg.lot.id,
      lotStage: 'CLONE_TRAY',
      plantCount: 12,
      locationBarcode: 'BROCK-PROP-R1-T2',
    });
    expect(clone1.advisoryCodes).toContain('MOTHER_PATHOGEN_UNTESTED');
    expect(clone1.lot.strainId).toBe(motherReg.lot.strainId);
    expect(clone1.lot.lotBarcode).toMatch(/^LOT-2026-[A-F0-9]{8}$/);

    // Non-MOTHER_PLANT target rejected with 422 INVALID_MOTHER_LOT_STAGE
    await expect(
      h.useCase.updateMotherPathogenStatus(qapAal2, {
        idempotencyKey: randomUUID(),
        lotId: clone1.lot.id,
        pathogenStatus: 'CLEAN',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_MOTHER_LOT_STAGE', status: 422 });

    // Any FR-CAN-01 floor tech can immediately quarantine mother -> complianceHold = true
    const quarantined = await h.useCase.updateMotherPathogenStatus(techSession, {
      idempotencyKey: randomUUID(),
      lotId: motherReg.lot.id,
      pathogenStatus: 'QUARANTINED_POSITIVE',
      pathogenTestedAt: '2026-12-01T11:30:00.000Z',
    });
    expect(quarantined.lot.complianceHold).toBe(true);
    expect(quarantined.pathogenTestedAtSource).toBe('EXPLICIT_LAB_TIMESTAMP');

    // Hard-block clone propagation on QUARANTINED_POSITIVE mother -> 422 MOTHER_PATHOGEN_QUARANTINED
    const prevLotCount = h.lots.size;
    await expect(
      h.useCase.propagateClones(techSession, {
        idempotencyKey: randomUUID(),
        parentMotherLotBarcode: 'MOM-001',
        plantCount: 10,
        locationBarcode: 'BROCK-PROP-R1-T2',
      }),
    ).rejects.toMatchObject({ code: 'MOTHER_PATHOGEN_QUARANTINED', status: 422 });
    expect(h.lots.size).toBe(prevLotCount);

    // Nursery tech cannot release quarantine -> 403 CAPABILITY_FORBIDDEN
    await expect(
      h.useCase.updateMotherPathogenStatus(techSession, {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'CLEAN',
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    // QAP with aal1 cannot release quarantine -> 403 MFA_AAL2_REQUIRED
    await expect(
      h.useCase.updateMotherPathogenStatus(qapAal1, {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'CLEAN',
      }),
    ).rejects.toMatchObject({ code: 'MFA_AAL2_REQUIRED', status: 403 });

    // QAP aal2 transitioning QUARANTINED_POSITIVE -> PENDING_LAB keeps complianceHold = true
    const retest = await h.useCase.updateMotherPathogenStatus(qapAal2, {
      idempotencyKey: randomUUID(),
      lotId: motherReg.lot.id,
      pathogenStatus: 'PENDING_LAB',
      expectedVersion: quarantined.lot.version,
    });
    expect(retest.lot.complianceHold).toBe(true);
    expect(retest.lot.pathogenTestedAt).toBeNull();

    // Version conflict check -> 409 CONCURRENCY_CONFLICT
    await expect(
      h.useCase.updateMotherPathogenStatus(qapAal2, {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'CLEAN',
        expectedVersion: quarantined.lot.version,
      }),
    ).rejects.toMatchObject({ code: 'CONCURRENCY_CONFLICT', status: 409 });

    // Witness 3A: Independent pre-existing complianceHold = true is preserved when tech marks CLEAN
    const heldMother = h.lots.get(motherReg.lot.id)!;
    h.lots.set(heldMother.id, {
      ...heldMother,
      pathogenStatus: CannabisPathogenStatus.PENDING_LAB,
      complianceHold: true,
    });
    const techCleanWithHold = await h.useCase.updateMotherPathogenStatus(
      techSession,
      {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'CLEAN',
      },
    );
    expect(techCleanWithHold.lot.pathogenStatus).toBe('CLEAN');
    expect(techCleanWithHold.lot.complianceHold).toBe(true);

    // Tech explicitly requesting releaseComplianceHold: true -> 403 CAPABILITY_FORBIDDEN
    await expect(
      h.useCase.updateMotherPathogenStatus(techSession, {
        idempotencyKey: randomUUID(),
        lotId: motherReg.lot.id,
        pathogenStatus: 'CLEAN',
        releaseComplianceHold: true,
      }),
    ).rejects.toMatchObject({ code: 'CAPABILITY_FORBIDDEN', status: 403 });

    // QAP aal2 explicitly releasing hold -> complianceHold = false
    const released = await h.useCase.updateMotherPathogenStatus(qapAal2, {
      idempotencyKey: randomUUID(),
      lotId: motherReg.lot.id,
      pathogenStatus: 'CLEAN',
      releaseComplianceHold: true,
    });
    expect(released.lot.complianceHold).toBe(false);
  });

  it('enforces 800 m² stacked canopy ceiling, rejects conflicting canopy inputs, and synchronizes roomCode & in-place canopy on moveLotLocation', async () => {
    const h = createInMemoryPropagationHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });

    const mother = await h.useCase.registerMother(techSession, {
      idempotencyKey: randomUUID(),
      newStrain: { name: 'Blue Dream' },
      locationBarcode: 'BROCK-PROP-R1-T2',
      pathogenStatus: 'CLEAN',
      canopyAreaSqCm: 4_000_000, // 400 m²
    });

    // Rejects mixing direct canopyAreaSqCm with stacked-tier geometry
    await expect(
      h.useCase.propagateClones(techSession, {
        idempotencyKey: randomUUID(),
        parentMotherLotId: mother.lot.id,
        plantCount: 10,
        locationBarcode: 'BROCK-PROP-R1-T2',
        canopyAreaSqCm: 100_000,
        stackedTierCount: 2,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CANOPY_AREA', status: 422 });

    // Stacked vertical tiers: 200cm * 100cm * 200 tiers = 4,000,000 cm² -> exact 800 m²
    const cloneExact = await h.useCase.propagateClones(techSession, {
      idempotencyKey: randomUUID(),
      parentMotherLotId: mother.lot.id,
      lotStage: 'VEGETATIVE_BATCH',
      plantCount: 50,
      locationBarcode: 'BROCK-PROP-R1-T2',
      lengthCm: 200,
      widthCm: 100,
      stackedTierCount: 200,
    });
    expect(cloneExact.canopyMeter.totalActiveAreaSqCm).toBe(8_000_000);
    expect(cloneExact.canopyMeter.totalActiveAreaSqmFormatted).toBe('800.0000');

    // +1 cm² exceeds 800 m² -> 422 CANOPY_LIMIT_EXCEEDED
    await expect(
      h.useCase.propagateClones(techSession, {
        idempotencyKey: randomUUID(),
        parentMotherLotId: mother.lot.id,
        plantCount: 1,
        locationBarcode: 'BROCK-PROP-R1-T2',
        canopyAreaSqCm: 1,
      }),
    ).rejects.toMatchObject({ code: 'CANOPY_LIMIT_EXCEEDED', status: 422 });

    // Witness 1 & 3B: moveLotLocation from PROP to VEG syncs roomCode to 'VEG' and replaces canopy in-place
    const moved = await h.useCase.moveLotLocation(techSession, {
      idempotencyKey: randomUUID(),
      lotId: cloneExact.lot.id,
      locationBarcode: 'BROCK-VEG-R1-T1',
      canopyAreaSqCm: 2_500_000, // shrink from 4,000,000 -> 2,500,000 (total 6,500,000 cm²)
      expectedVersion: cloneExact.lot.version,
    });
    expect(moved.lot.roomCode).toBe('VEG');
    expect(moved.previousRoomCode).toBe('PROP');
    expect(moved.lot.canopyAreaSqCm).toBe(2_500_000);
    expect(moved.canopyMeter.totalActiveAreaSqCm).toBe(6_500_000);
    expect(moved.canopyMeter.roomBreakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          roomCode: 'PROP',
          totalAreaSqCm: 4_000_000,
        }),
        expect.objectContaining({
          roomCode: 'VEG',
          totalAreaSqCm: 2_500_000,
        }),
      ]),
    );

    // Growing in-place beyond remaining ceiling -> 422 CANOPY_LIMIT_EXCEEDED
    await expect(
      h.useCase.moveLotLocation(techSession, {
        idempotencyKey: randomUUID(),
        lotId: moved.lot.id,
        locationBarcode: 'BROCK-VEG-R1-T1',
        canopyAreaSqCm: 4_000_001,
      }),
    ).rejects.toMatchObject({ code: 'CANOPY_LIMIT_EXCEEDED', status: 422 });
  });

  it('enforces RULE-ZONE-001, PROPOSED_INACTIVE modes, idempotency replay/conflict, and HTTP route RBAC', async () => {
    const hWarn = createInMemoryPropagationHarness({
      complianceEnforcementMode: 'WARN_ONLY',
      brockPropStatus: 'PROPOSED_INACTIVE',
    });
    const hStrict = createInMemoryPropagationHarness({
      complianceEnforcementMode: 'STRICT_BLOCK',
      brockPropStatus: 'PROPOSED_INACTIVE',
    });
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });
    const salvageSession = makeSession({
      userId: CFO_USER,
      role: UserRole.ARCHITECT_CFO,
      organizationId: ORG_SALVAGE,
      organizationType: OrganizationType.SALVAGE_AND_EXPORT,
    });

    // KEMP salvage location blocked with 422 SITE_ZONING_VIOLATION
    await expect(
      hWarn.useCase.registerMother(techSession, {
        idempotencyKey: randomUUID(),
        newStrain: { name: 'OG Kush' },
        locationBarcode: 'KEMP-C01-R01-S01-B01',
      }),
    ).rejects.toMatchObject({ code: 'SITE_ZONING_VIOLATION', status: 422 });

    // PROPOSED_INACTIVE BROCK warns in WARN_ONLY and blocks in STRICT_BLOCK
    const key1 = randomUUID();
    const warned = await hWarn.useCase.registerMother(techSession, {
      idempotencyKey: key1,
      newStrain: { name: 'OG Kush' },
      locationBarcode: 'BROCK-PROP-R1-T2',
      pathogenStatus: 'CLEAN',
    });
    expect(warned.complianceWarnings).toContain(
      'PROPOSED_INACTIVE_LOCATION_WARNING',
    );

    // Idempotent HTTP POST replay -> 200 replayed: true
    const postReplay = await handleCannabisPropagationPost(
      new Request('https://erp.local/api/cannabis/propagation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key1,
        },
        body: JSON.stringify({
          action: 'register-mother',
          newStrain: { name: 'OG Kush' },
          locationBarcode: 'BROCK-PROP-R1-T2',
          pathogenStatus: 'CLEAN',
        }),
      }),
      { resolveSession: async () => techSession, useCase: hWarn.useCase },
    );
    expect(postReplay.status).toBe(200);
    const replayBody = await postReplay.json();
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.lot.id).toBe(warned.lot.id);

    // Reusing same Idempotency-Key with different payload -> 409 IDEMPOTENCY_KEY_REUSED
    const postConflict = await handleCannabisPropagationPost(
      new Request('https://erp.local/api/cannabis/propagation', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': key1,
        },
        body: JSON.stringify({
          action: 'register-mother',
          newStrain: { name: 'Different Strain' },
          locationBarcode: 'BROCK-PROP-R1-T2',
          pathogenStatus: 'CLEAN',
        }),
      }),
      { resolveSession: async () => techSession, useCase: hWarn.useCase },
    );
    expect(postConflict.status).toBe(409);

    // Label endpoint streams PDF / SVG / ZPL
    const pdfRes = await handleCannabisPropagationGet(
      new Request(
        `https://erp.local/api/cannabis/propagation?view=label&lotId=${warned.lot.id}&format=pdf`,
      ),
      { resolveSession: async () => techSession, useCase: hWarn.useCase },
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(Buffer.from(await pdfRes.arrayBuffer()).toString('ascii')).toContain(
      '%PDF-1.4',
    );

    const zplRes = await handleCannabisPropagationGet(
      new Request(
        `https://erp.local/api/cannabis/propagation?view=label&lotId=${warned.lot.id}&format=zpl`,
      ),
      { resolveSession: async () => techSession, useCase: hWarn.useCase },
    );
    expect(zplRes.status).toBe(200);
    expect(await zplRes.text()).toContain(warned.lot.lotBarcode);

    // STRICT_BLOCK blocks PROPOSED_INACTIVE
    await expect(
      hStrict.useCase.registerMother(techSession, {
        idempotencyKey: randomUUID(),
        newStrain: { name: 'OG Kush' },
        locationBarcode: 'BROCK-PROP-R1-T2',
      }),
    ).rejects.toMatchObject({ code: 'LOCATION_PROPOSED_INACTIVE', status: 422 });

    // Salvage workspace denied 403 CAPABILITY_FORBIDDEN
    const salvageDenied = await handleCannabisPropagationGet(
      new Request('https://erp.local/api/cannabis/propagation?view=overview'),
      { resolveSession: async () => salvageSession, useCase: hWarn.useCase },
    );
    expect(salvageDenied.status).toBe(403);

    // Unauthenticated -> 401
    const unauth = await handleCannabisPropagationPatch(
      new Request('https://erp.local/api/cannabis/propagation', {
        method: 'PATCH',
      }),
      {
        resolveSession: async () => {
          throw new AuthError('UNAUTHENTICATED', 'Authentication required.');
        },
        useCase: hWarn.useCase,
      },
    );
    expect(unauth.status).toBe(401);
  });

  it('resolves review findings: 800m2 ceiling on non-active lots, lotId/lotBarcode mismatch guard, move-location null-vs-undefined idempotency, and read-only label lookup', async () => {
    const h = createInMemoryPropagationHarness();
    const techSession = makeSession({
      userId: TECH_USER,
      role: UserRole.NURSERY_CULTIVATION_TECH,
    });

    const mother = await h.useCase.registerMother(techSession, {
      idempotencyKey: randomUUID(),
      newStrain: { name: 'Northern Lights' },
      lotBarcode: 'MOM-101',
      locationBarcode: 'BROCK-PROP-R1-T2',
      pathogenStatus: 'CLEAN',
      canopyAreaSqCm: 100_000,
    });

    // F-afeedd03: generateLotLabel uses read-only findCannabisLotById without FOR UPDATE
    const forUpdateBeforeLabel = h.getLotForUpdateCalls();
    const byIdBeforeLabel = h.getLotByIdCalls();
    const label = await h.useCase.generateLotLabel(techSession, {
      lotId: mother.lot.id,
      format: 'zpl',
    });
    expect(label.bodyText).toContain(mother.lot.lotBarcode);
    expect(h.getLotByIdCalls()).toBe(byIdBeforeLabel + 1);
    expect(h.getLotForUpdateCalls()).toBe(forUpdateBeforeLabel);

    // F-fac06e06: mismatched lotId + lotBarcode fails closed with 400 INVALID_PROPAGATION_INPUT
    await expect(
      h.useCase.updateMotherPathogenStatus(techSession, {
        idempotencyKey: randomUUID(),
        lotId: mother.lot.id,
        lotBarcode: 'MOM-WRONG',
        pathogenStatus: 'PENDING_LAB',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROPAGATION_INPUT', status: 400 });

    await expect(
      h.useCase.moveLotLocation(techSession, {
        idempotencyKey: randomUUID(),
        lotId: mother.lot.id,
        lotBarcode: 'MOM-WRONG',
        locationBarcode: 'BROCK-VEG-R1-T1',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROPAGATION_INPUT', status: 400 });

    // F-bd9fd85a: omitted canopyAreaSqCm (retain) vs explicit canopyAreaSqCm: null (clear)
    // must not collide on idempotency fingerprint
    const moveKey = randomUUID();
    const movedKeep = await h.useCase.moveLotLocation(techSession, {
      idempotencyKey: moveKey,
      lotId: mother.lot.id,
      locationBarcode: 'BROCK-VEG-R1-T1',
    });
    expect(movedKeep.lot.canopyAreaSqCm).toBe(100_000);

    await expect(
      h.useCase.moveLotLocation(techSession, {
        idempotencyKey: moveKey,
        lotId: mother.lot.id,
        locationBarcode: 'BROCK-VEG-R1-T1',
        canopyAreaSqCm: null,
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });

    // F-12d65c9e: non-active lot (e.g., DRIED_FLOWER or discreteUnits === 0) rejects > 800 m²
    // with 422 CANOPY_LIMIT_EXCEEDED before persistence (both direct and stacked-tier)
    const inactiveLotId = randomUUID();
    const existingMother = h.lots.get(mother.lot.id)!;
    h.lots.set(inactiveLotId, {
      ...existingMother,
      id: inactiveLotId,
      lotBarcode: 'LOT-2026-DRIED001',
      lotStage: CannabisLotStage.DRIED_FLOWER,
      discreteUnits: 0,
      canopyAreaSqCm: null,
      version: 1,
    });

    await expect(
      h.useCase.moveLotLocation(techSession, {
        idempotencyKey: randomUUID(),
        lotId: inactiveLotId,
        locationBarcode: 'BROCK-VEG-R1-T1',
        canopyAreaSqCm: 8_000_001,
      }),
    ).rejects.toMatchObject({ code: 'CANOPY_LIMIT_EXCEEDED', status: 422 });

    await expect(
      h.useCase.moveLotLocation(techSession, {
        idempotencyKey: randomUUID(),
        lotId: inactiveLotId,
        locationBarcode: 'BROCK-VEG-R1-T1',
        areaPerTierSqCm: 4_000_001,
        stackedTierCount: 2,
      }),
    ).rejects.toMatchObject({ code: 'CANOPY_LIMIT_EXCEEDED', status: 422 });
  });
});
