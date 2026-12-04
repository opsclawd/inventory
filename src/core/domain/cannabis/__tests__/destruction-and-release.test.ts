import { describe, expect, it } from 'vitest';
import { DomainRuleError } from '../../domain-primitives';
import {
  assertCannabisDestructionValid,
  assertProductEligibleForRelease,
  evaluateCannabisDestruction,
  evaluateProductReleaseGates,
  mapLotStageToReleaseProductClass,
} from '../destruction-and-release';

const ORG_CANNABIS = 'org-cannabis-brockville';
const ORG_OTHER = 'org-salvage-kemptville';

describe('destruction-and-release: SOR/2025-45 3-Stream Destruction', () => {
  it('allows CULTIVATION_WASTE with 0 witnesses, 0 s.229 records, and 0 CTLS reporting', () => {
    const res = assertCannabisDestructionValid({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-veg-1',
      destructionStream: 'CULTIVATION_WASTE',
      destructionReason: 'Routine lower canopy defoliation',
      destructionMethod: 'Composted with cat litter & water',
      primaryUserId: 'user-tech-1',
    });

    expect(res.allowed).toBe(true);
    expect(res.requiredWitnessCount).toBe(0);
    expect(res.requiresSection229Record).toBe(false);
    expect(res.requiresCtlsDestructionReporting).toBe(false);
    expect(res.advisoryCodes).toEqual([]);
    expect(res.boundaryKind).toBe('STATUTORY_HEALTH_CANADA_SOR_2025_45');
  });

  it('requires 1 distinct witness and destroyedPlantCount > 0 (no weight required) for WHOLE_PLANTS', () => {
    const valid = assertCannabisDestructionValid({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-plants-1',
      destructionStream: 'WHOLE_PLANTS',
      destroyedPlantCount: 12,
      destructionReason: 'Positive HLVd screen on mother clone tray',
      destructionMethod: 'Shredded and denatured on-site',
      primaryUserId: 'user-tech-1',
      witnessUserId: 'user-qap-1',
    });
    expect(valid.allowed).toBe(true);
    expect(valid.requiredWitnessCount).toBe(1);
    expect(valid.requiresSection229Record).toBe(true);
    expect(valid.requiresCtlsDestructionReporting).toBe(true);
    expect(valid.advisoryCodes).toEqual(['DESTRUCTION_EVIDENCE_PHOTO_MISSING']);

    // Missing witness or plantCount <= 0 blocks
    const missingBoth = evaluateCannabisDestruction({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-plants-1',
      destructionStream: 'WHOLE_PLANTS',
      destroyedPlantCount: 0,
      destructionReason: 'Failed plant',
      destructionMethod: 'Shredded',
      primaryUserId: 'user-tech-1',
    });
    expect(missingBoth.allowed).toBe(false);
    expect(missingBoth.blockingCodes).toContain('DESTRUCTION_WITNESS_REQUIRED');
    expect(missingBoth.blockingCodes).toContain('DESTRUCTION_PLANT_COUNT_REQUIRED');

    // Self-witnessing blocked
    const selfWitness = evaluateCannabisDestruction({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-plants-1',
      destructionStream: 'WHOLE_PLANTS',
      destroyedPlantCount: 5,
      destructionReason: 'Failed plant',
      destructionMethod: 'Shredded',
      primaryUserId: 'user-tech-1',
      witnessUserId: 'user-tech-1',
    });
    expect(selfWitness.allowed).toBe(false);
    expect(selfWitness.blockingCodes).toContain('DESTRUCTION_SELF_WITNESS_FORBIDDEN');
  });

  it('enforces OTHER_CANNABIS mass > 0, optional 2nd witness toggle for excise-stamped goods, and optional photo gate', () => {
    // Excise-stamped with toggle OFF -> 1 witness sufficient
    const singleWitnessOk = assertCannabisDestructionValid(
      {
        organizationId: ORG_CANNABIS,
        lotId: 'lot-stamped-1',
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: 500n,
        destructionReason: 'Damaged retail seal',
        destructionMethod: 'Incineration',
        primaryUserId: 'user-tech-1',
        witnessUserId: 'user-qap-1',
        isExciseStamped: true,
      },
      { requireSecondWitnessForExciseStampedDestruction: false },
    );
    expect(singleWitnessOk.requiredWitnessCount).toBe(1);

    // Excise-stamped with toggle ON -> requires 2nd distinct witness
    const needsSecond = evaluateCannabisDestruction(
      {
        organizationId: ORG_CANNABIS,
        lotId: 'lot-stamped-1',
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: 500n,
        destructionReason: 'Damaged retail seal',
        destructionMethod: 'Incineration',
        primaryUserId: 'user-tech-1',
        witnessUserId: 'user-qap-1',
        isExciseStamped: true,
      },
      { requireSecondWitnessForExciseStampedDestruction: true },
    );
    expect(needsSecond.allowed).toBe(false);
    expect(needsSecond.requiredWitnessCount).toBe(2);
    expect(needsSecond.blockingCodes).toContain('DESTRUCTION_SECOND_WITNESS_REQUIRED');

    // Duplicate witness as 2nd witness blocked
    const dupSecond = evaluateCannabisDestruction(
      {
        organizationId: ORG_CANNABIS,
        lotId: 'lot-stamped-1',
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: 500n,
        destructionReason: 'Damaged retail seal',
        destructionMethod: 'Incineration',
        primaryUserId: 'user-tech-1',
        witnessUserId: 'user-qap-1',
        secondWitnessUserId: 'user-qap-1',
        isExciseStamped: true,
      },
      { requireSecondWitnessForExciseStampedDestruction: true },
    );
    expect(dupSecond.allowed).toBe(false);
    expect(dupSecond.blockingCodes).toContain('DESTRUCTION_SELF_WITNESS_FORBIDDEN');

    // Non-stamped with toggle ON still requires only 1 witness
    const nonStampedOk = assertCannabisDestructionValid(
      {
        organizationId: ORG_CANNABIS,
        lotId: 'lot-puck-1',
        destructionStream: 'OTHER_CANNABIS',
        destroyedNetMassTenthGrams: 1_200n,
        destructionReason: 'Spent rosin press pucks',
        destructionMethod: 'Denatured & disposed',
        primaryUserId: 'user-tech-1',
        witnessUserId: 'user-qap-1',
        isExciseStamped: false,
        evidencePhotoStorageKey: 'r2://private/destruction/puck-1.jpg',
      },
      {
        requireSecondWitnessForExciseStampedDestruction: true,
        requireEvidencePhoto: true,
      },
    );
    expect(nonStampedOk.requiredWitnessCount).toBe(1);
    expect(nonStampedOk.advisoryCodes).toEqual([]);

    // Missing photo when requireEvidencePhoto=true blocks
    expect(() =>
      assertCannabisDestructionValid(
        {
          organizationId: ORG_CANNABIS,
          lotId: 'lot-puck-2',
          destructionStream: 'OTHER_CANNABIS',
          destroyedNetMassTenthGrams: 1_200n,
          destructionReason: 'Spent rosin press pucks',
          destructionMethod: 'Denatured & disposed',
          primaryUserId: 'user-tech-1',
          witnessUserId: 'user-qap-1',
        },
        { requireEvidencePhoto: true },
      ),
    ).toThrowError(DomainRuleError);

    // Cross-org actor rejected
    expect(() =>
      evaluateCannabisDestruction({
        organizationId: ORG_CANNABIS,
        lotId: 'lot-puck-3',
        destructionStream: 'CULTIVATION_WASTE',
        destructionReason: 'Trim waste',
        destructionMethod: 'Composted',
        primaryUserId: 'user-1',
        primaryUserOrganizationId: ORG_OTHER,
      }),
    ).toThrowError(/belongs to/);
  });
});

describe('destruction-and-release: Post-2025 Product Release Gates & Structured CoA', () => {
  it('exempts DRIED_CANNABIS and FRESH_CANNABIS from 60-day NNCP & PCP while requiring passing Lab CoA', () => {
    expect(mapLotStageToReleaseProductClass('DRIED_FLOWER')).toBe('DRIED_CANNABIS');
    expect(mapLotStageToReleaseProductClass('FRESH_HARVEST')).toBe('FRESH_CANNABIS');
    expect(mapLotStageToReleaseProductClass('PACKAGED_RETAIL_UNIT')).toBeNull();

    const driedOk = assertProductEligibleForRelease({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-dried-1',
      lotStage: 'DRIED_FLOWER',
      complianceHold: false,
      evaluatedAt: '2026-06-01T00:00:00Z',
      coa: {
        labCoaStorageKey: 'r2://private/coa/dried-1.pdf',
        microbialPass: true,
        heavyMetalsPass: true,
        pesticidesPass: true,
      },
    });

    expect(driedOk.allowed).toBe(true);
    expect(driedOk.nncpExemptUnderS244).toBe(true);
    expect(driedOk.nncpRequired).toBe(false);
    expect(driedOk.pcpRequired).toBe(false);
    expect(driedOk.coaAssessment.passed).toBe(true);
    expect(driedOk.coaAssessment.provenance).toBe('STRUCTURED_PANELS');

    // Missing CoA blocks dried flower
    const noCoa = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-dried-nocoA',
      lotStage: 'DRIED_FLOWER',
      complianceHold: false,
      evaluatedAt: '2026-06-01T00:00:00Z',
    });
    expect(noCoa.allowed).toBe(false);
    expect(noCoa.blockingCodes).toEqual(['LAB_COA_REQUIRED']);
  });

  it('enforces 60-day NNCP (day 59 block vs day 60 pass) & PCP on CANNABIS_EXTRACT, CANNABIS_TOPICAL, and EDIBLE_CANNABIS', () => {
    // Day 59 block on LIVE_ROSIN_EXTRACT
    const day59 = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-rosin-59',
      lotStage: 'LIVE_ROSIN_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-06-30T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-001',
      nncpSubmittedAt: '2026-05-02T00:00:00Z', // 59 days earlier
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: true,
      containerTotalThcMg: 750n,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin-1.pdf',
        microbialPass: true,
      },
    });
    expect(day59.allowed).toBe(false);
    expect(day59.nncpElapsedDays).toBe(59);
    expect(day59.blockingCodes).toEqual(['PRODUCT_NNCP_REQUIRED']);

    // Exact day 60 pass
    const day60 = assertProductEligibleForRelease({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-rosin-60',
      lotStage: 'LIVE_ROSIN_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-001',
      nncpSubmittedAt: '2026-05-02T00:00:00Z', // Exact 60 days earlier
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: true,
      containerTotalThcMg: 1_000n,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin-1.pdf',
        microbialPass: true,
      },
    });
    expect(day60.allowed).toBe(true);
    expect(day60.nncpElapsedDays).toBe(60);

    // PACKAGED_RETAIL_UNIT with explicit EDIBLE_CANNABIS & CANNABIS_TOPICAL without NNCP/PCP
    for (const productClass of ['EDIBLE_CANNABIS', 'CANNABIS_TOPICAL'] as const) {
      const blocked = evaluateProductReleaseGates({
        organizationId: ORG_CANNABIS,
        lotId: `lot-${productClass}`,
        lotStage: 'PACKAGED_RETAIL_UNIT',
        productClass,
        complianceHold: false,
        evaluatedAt: '2026-07-01T00:00:00Z',
        coa: {
          labCoaStorageKey: 'r2://private/coa/pkg.pdf',
          microbialPass: true,
        },
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.blockingCodes).toContain('PRODUCT_NNCP_REQUIRED');
      expect(blocked.blockingCodes).toContain('PRODUCT_PCP_REQUIRED');
    }

    // PACKAGED_RETAIL_UNIT omitting explicit productClass fails closed
    expect(() =>
      evaluateProductReleaseGates({
        organizationId: ORG_CANNABIS,
        lotId: 'lot-pkg-ambiguous',
        lotStage: 'PACKAGED_RETAIL_UNIT',
        complianceHold: false,
        evaluatedAt: '2026-07-01T00:00:00Z',
      }),
    ).toThrowError(/must specify an explicit productClass/);
  });

  it('fails closed on null containerTotalThcMg and > 1,000 mg THC on non-discrete extracts (s. 101.3)', () => {
    const nullThc = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-rosin-null-thc',
      lotStage: 'LIVE_ROSIN_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-001',
      nncpSubmittedAt: '2026-05-01T00:00:00Z',
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: true,
      containerTotalThcMg: null,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin.pdf',
        microbialPass: true,
      },
    });
    expect(nullThc.allowed).toBe(false);
    expect(nullThc.blockingCodes).toEqual(['EXTRACT_THC_MEASUREMENT_REQUIRED']);

    const overCap = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-rosin-1001',
      lotStage: 'LIVE_ROSIN_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-001',
      nncpSubmittedAt: '2026-05-01T00:00:00Z',
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: true,
      containerTotalThcMg: 1_001n,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin.pdf',
        microbialPass: true,
      },
    });
    expect(overCap.allowed).toBe(false);
    expect(overCap.blockingCodes).toEqual(['EXTRACT_THC_CONTAINER_CAP_EXCEEDED']);

    // Discrete extract units are exempt from non-discrete 1,000 mg container cap
    const discreteOk = assertProductEligibleForRelease({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-extract-discrete',
      lotStage: 'PACKAGED_RETAIL_UNIT',
      productClass: 'CANNABIS_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-001',
      nncpSubmittedAt: '2026-05-01T00:00:00Z',
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: false,
      containerTotalThcMg: null,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin.pdf',
        microbialPass: true,
      },
    });
    expect(discreteOk.allowed).toBe(true);
    expect(discreteOk.extractNonDiscreteThcCapApplies).toBe(false);

    // Reject relaxing maxContainerThcMg above 1,000 mg
    expect(() =>
      evaluateProductReleaseGates(
        {
          organizationId: ORG_CANNABIS,
          lotId: 'lot-rosin-relax',
          lotStage: 'LIVE_ROSIN_EXTRACT',
          complianceHold: false,
          evaluatedAt: '2026-07-01T00:00:00Z',
        },
        { maxContainerThcMg: 1_001n },
      ),
    ).toThrowError(DomainRuleError);
  });

  it('blocks any failed Lab CoA panel even when other panels or summary flag pass, and supports strict all-panel mode', () => {
    const failedHeavyMetals = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-flower-hm-fail',
      lotStage: 'DRIED_FLOWER',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      coa: {
        labCoaStorageKey: 'r2://private/coa/flower-hm.pdf',
        microbialPass: true,
        heavyMetalsPass: false,
        pesticidesPass: true,
      },
    });
    expect(failedHeavyMetals.allowed).toBe(false);
    expect(failedHeavyMetals.blockingCodes).toEqual(['LAB_COA_PANEL_FAILED']);
    expect(failedHeavyMetals.coaAssessment.failedPanels).toEqual([
      'heavyMetalsPass',
    ]);

    // Failed pesticidesPass overrides isLabCoaPassing=true
    const failedPesticidesOverride = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-flower-pest-fail',
      lotStage: 'DRIED_FLOWER',
      complianceHold: true,
      evaluatedAt: '2026-07-01T00:00:00Z',
      coa: {
        labCoaStorageKey: 'r2://private/coa/flower-pest.pdf',
        pesticidesPass: false,
        isLabCoaPassing: true,
      },
    });
    expect(failedPesticidesOverride.allowed).toBe(false);
    expect(failedPesticidesOverride.blockingCodes).toEqual([
      'LOT_COMPLIANCE_HOLD_ACTIVE',
      'LAB_COA_PANEL_FAILED',
    ]);
    expect(failedPesticidesOverride.coaAssessment.failedPanels).toEqual([
      'pesticidesPass',
    ]);

    // Strict all-panel mode blocks when heavyMetalsPass/pesticidesPass are missing
    const missingInStrictMode = evaluateProductReleaseGates(
      {
        organizationId: ORG_CANNABIS,
        lotId: 'lot-flower-partial-coa',
        lotStage: 'DRIED_FLOWER',
        complianceHold: false,
        evaluatedAt: '2026-07-01T00:00:00Z',
        coa: {
          labCoaStorageKey: 'r2://private/coa/flower-partial.pdf',
          microbialPass: true,
        },
      },
      { requireAllContaminantPanels: true },
    );
    expect(missingInStrictMode.allowed).toBe(false);
    expect(missingInStrictMode.blockingCodes).toEqual(['LAB_COA_REQUIRED']);
    expect(missingInStrictMode.coaAssessment.missingPanels).toEqual([
      'heavyMetalsPass',
      'pesticidesPass',
    ]);
  });

  it('normalizes nncpElapsedDays to +0 (never -0) when evaluatedAt precedes nncpSubmittedAt by < 24 hours', () => {
    const res = evaluateProductReleaseGates({
      organizationId: ORG_CANNABIS,
      lotId: 'lot-rosin-subday-negative',
      lotStage: 'LIVE_ROSIN_EXTRACT',
      complianceHold: false,
      evaluatedAt: '2026-07-01T00:00:00Z',
      nncpNoticeId: 'NNCP-2026-002',
      nncpSubmittedAt: '2026-07-01T12:00:00Z', // 12 hours after evaluatedAt
      pcpDocumentReference: 'r2://private/pcp/rosin-v1.pdf',
      isNonDiscreteContainer: true,
      containerTotalThcMg: 500n,
      coa: {
        labCoaStorageKey: 'r2://private/coa/rosin.pdf',
        microbialPass: true,
      },
    });
    expect(res.allowed).toBe(false);
    expect(res.blockingCodes).toEqual(['PRODUCT_NNCP_REQUIRED']);
    expect(Object.is(res.nncpElapsedDays, 0)).toBe(true);
  });
});
