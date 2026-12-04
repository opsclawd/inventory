-- Issue #23 (FR-CAN-01): Additive mother pathogen/HLVd status, tested timestamp,
-- stacked canopy area (cm²), and room code tracking on cannabis.CannabisLot.
-- Preserves FORCE ROW LEVEL SECURITY, composite tenant FKs, and erp_app_user least-privilege grants.

-- 1. Create CannabisPathogenStatus enum in cannabis schema
CREATE TYPE "cannabis"."CannabisPathogenStatus" AS ENUM (
  'UNTESTED',
  'PENDING_LAB',
  'CLEAN',
  'QUARANTINED_POSITIVE'
);

-- 2. Add nullable/defaulted tracking columns on cannabis.CannabisLot
ALTER TABLE "cannabis"."CannabisLot"
  ADD COLUMN "pathogenStatus" "cannabis"."CannabisPathogenStatus" NOT NULL DEFAULT 'UNTESTED',
  ADD COLUMN "pathogenTestedAt" TIMESTAMP(3),
  ADD COLUMN "canopyAreaSqCm" INTEGER,
  ADD COLUMN "roomCode" TEXT;

-- 3. Enforce non-negative and statutory 800 m² (8,000,000 cm²) single-lot ceiling CHECK constraint
ALTER TABLE "cannabis"."CannabisLot"
  ADD CONSTRAINT "cannabis_lot_canopy_area_non_negative" CHECK (
    "canopyAreaSqCm" IS NULL
    OR ("canopyAreaSqCm" >= 0 AND "canopyAreaSqCm" <= 8000000)
  );

-- 4. Add composite tenant query indexes for pathogen screening & mother-clone genealogy
CREATE INDEX "CannabisLot_organizationId_pathogenStatus_idx"
  ON "cannabis"."CannabisLot"("organizationId", "pathogenStatus");

CREATE INDEX "CannabisLot_organizationId_parentMotherLotId_idx"
  ON "cannabis"."CannabisLot"("organizationId", "parentMotherLotId");
