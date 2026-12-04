-- Issue #25 (FR-CAN-04): Append-only cannabis.LabCoaRecord + QAP Release, NNCP, and PCP
-- invariants and cross-module quarantine auto-revocation trigger on cannabis.CannabisLot.
-- Preserves FORCE ROW LEVEL SECURITY, composite tenant FKs, and erp_app_user least-privilege grants.

-- 1. Create append-only cannabis.LabCoaRecord table
CREATE TABLE "cannabis"."LabCoaRecord" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "cannabisLotId" UUID NOT NULL,
    "coaStorageKey" TEXT NOT NULL,
    "coaSha256Hash" TEXT,
    "coaCertificateNumber" TEXT NOT NULL,
    "labName" TEXT NOT NULL,
    "thcPctBps" INTEGER,
    "terpenePctBps" INTEGER,
    "moisturePctBps" INTEGER,
    "microbialPass" BOOLEAN,
    "heavyMetalsPass" BOOLEAN,
    "pesticidesPass" BOOLEAN,
    "testedAt" TIMESTAMP(3) NOT NULL,
    "recordedByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LabCoaRecord_pkey" PRIMARY KEY ("id")
);

-- 2. Unique composite tenant key and deterministic CoA ordering index
CREATE UNIQUE INDEX "LabCoaRecord_organizationId_id_key"
  ON "cannabis"."LabCoaRecord"("organizationId", "id");

CREATE INDEX "LabCoaRecord_organizationId_cannabisLotId_testedAt_createdAt_id_idx"
  ON "cannabis"."LabCoaRecord"("organizationId", "cannabisLotId", "testedAt", "createdAt", "id");

-- 3. Composite intra-tenant and shared foreign keys
ALTER TABLE "cannabis"."LabCoaRecord"
  ADD CONSTRAINT "LabCoaRecord_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cannabis"."LabCoaRecord"
  ADD CONSTRAINT "LabCoaRecord_organizationId_cannabisLotId_fkey"
  FOREIGN KEY ("organizationId", "cannabisLotId") REFERENCES "cannabis"."CannabisLot"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cannabis"."LabCoaRecord"
  ADD CONSTRAINT "LabCoaRecord_recordedByUserId_fkey"
  FOREIGN KEY ("recordedByUserId") REFERENCES "shared"."User"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. CHECK constraint on LabCoaRecord basis-point ranges and non-empty references
ALTER TABLE "cannabis"."LabCoaRecord"
  ADD CONSTRAINT "cannabis_lab_coa_bps_and_key_check" CHECK (
    length(btrim("coaStorageKey")) > 0
    AND ("coaSha256Hash" IS NULL OR length(btrim("coaSha256Hash")) > 0)
    AND length(btrim("coaCertificateNumber")) > 0
    AND length(btrim("labName")) > 0
    AND ("thcPctBps" IS NULL OR ("thcPctBps" >= 0 AND "thcPctBps" <= 10000))
    AND ("terpenePctBps" IS NULL OR ("terpenePctBps" >= 0 AND "terpenePctBps" <= 10000))
    AND ("moisturePctBps" IS NULL OR ("moisturePctBps" >= 0 AND "moisturePctBps" <= 10000))
  );

-- 5. Least-privilege grants, FORCE RLS, and append-only immutability on cannabis.LabCoaRecord
REVOKE ALL ON TABLE "cannabis"."LabCoaRecord" FROM PUBLIC, erp_app_user;
GRANT SELECT, INSERT ON TABLE "cannabis"."LabCoaRecord" TO erp_app_user;

ALTER TABLE "cannabis"."LabCoaRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cannabis"."LabCoaRecord" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_lab_coa_record ON "cannabis"."LabCoaRecord"
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE TRIGGER lock_lab_coa_record
  BEFORE UPDATE OR DELETE ON "cannabis"."LabCoaRecord"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

-- 6. Additive NNCP, PCP, and QAP release columns on cannabis.CannabisLot
ALTER TABLE "cannabis"."CannabisLot"
  ADD COLUMN "nncpSubmittedAt" TIMESTAMP(3),
  ADD COLUMN "pcpDocumentStorageKey" TEXT,
  ADD COLUMN "pcpSha256Hash" TEXT,
  ADD COLUMN "releaseProductClass" TEXT,
  ADD COLUMN "qapReleasedAt" TIMESTAMP(3),
  ADD COLUMN "qapReleasedByUserId" UUID;

ALTER TABLE "cannabis"."CannabisLot"
  ADD CONSTRAINT "CannabisLot_qapReleasedByUserId_fkey"
  FOREIGN KEY ("qapReleasedByUserId") REFERENCES "shared"."User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "CannabisLot_organizationId_qapReleasedAt_idx"
  ON "cannabis"."CannabisLot"("organizationId", "qapReleasedAt");

-- 7. Enforce all 7 conditional QAP release, NNCP, PCP, and vegetative anti-bypass invariants
ALTER TABLE "cannabis"."CannabisLot"
  ADD CONSTRAINT "cannabis_lot_qap_release_and_pcp_check" CHECK (
    (("qapReleasedAt" IS NULL) = ("qapReleasedByUserId" IS NULL))
    AND (
      "qapReleasedAt" IS NULL
      OR (
        "complianceHold" = false
        AND "pathogenStatus" <> 'QUARANTINED_POSITIVE'
        AND "releaseProductClass" IS NOT NULL
      )
    )
    AND (
      "qapReleasedAt" IS NULL
      OR "releaseProductClass" = 'VEGETATIVE_PLANTS_OR_SEEDS'
      OR ("labCoaStorageKey" IS NOT NULL AND length(btrim("labCoaStorageKey")) > 0)
    )
    AND (
      "releaseProductClass" IS NULL
      OR "releaseProductClass" <> 'VEGETATIVE_PLANTS_OR_SEEDS'
      OR "lotStage" IN ('MOTHER_PLANT', 'CLONE_TRAY', 'VEGETATIVE_BATCH')
    )
    AND (
      "qapReleasedAt" IS NULL
      OR "releaseProductClass" NOT IN ('CANNABIS_EXTRACT', 'CANNABIS_TOPICAL', 'EDIBLE_CANNABIS')
      OR (
        "nncpNoticeId" IS NOT NULL
        AND length(btrim("nncpNoticeId")) > 0
        AND "nncpSubmittedAt" IS NOT NULL
        AND "pcpDocumentStorageKey" IS NOT NULL
        AND length(btrim("pcpDocumentStorageKey")) > 0
      )
    )
    AND (
      ("pcpDocumentStorageKey" IS NULL OR length(btrim("pcpDocumentStorageKey")) > 0)
      AND ("pcpSha256Hash" IS NULL OR ("pcpDocumentStorageKey" IS NOT NULL AND length(btrim("pcpSha256Hash")) > 0))
      AND ("nncpSubmittedAt" IS NULL OR ("nncpNoticeId" IS NOT NULL AND length(btrim("nncpNoticeId")) > 0))
    )
    AND (
      "releaseProductClass" IS NULL
      OR "releaseProductClass" IN (
        'DRIED_CANNABIS',
        'FRESH_CANNABIS',
        'CANNABIS_EXTRACT',
        'CANNABIS_TOPICAL',
        'EDIBLE_CANNABIS',
        'VEGETATIVE_PLANTS_OR_SEEDS'
      )
    )
  );

-- 8. Defensive auto-revocation trigger when cross-module quarantine/hold fires on an already-released lot
CREATE OR REPLACE FUNCTION "cannabis"."revoke_qap_release_on_compliance_hold"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (NEW."complianceHold" = true OR NEW."pathogenStatus" = 'QUARANTINED_POSITIVE')
    AND OLD."qapReleasedAt" IS NOT NULL
    AND NEW."qapReleasedAt" IS NOT DISTINCT FROM OLD."qapReleasedAt"
    AND NEW."qapReleasedByUserId" IS NOT DISTINCT FROM OLD."qapReleasedByUserId"
  THEN
    NEW."qapReleasedAt" := NULL;
    NEW."qapReleasedByUserId" := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION "cannabis"."revoke_qap_release_on_compliance_hold"() FROM PUBLIC;

CREATE TRIGGER revoke_qap_release_on_compliance_hold
  BEFORE UPDATE ON "cannabis"."CannabisLot"
  FOR EACH ROW EXECUTE FUNCTION "cannabis"."revoke_qap_release_on_compliance_hold"();
