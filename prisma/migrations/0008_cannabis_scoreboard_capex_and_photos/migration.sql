-- Issue #26 (Commercial Scoreboard): Add FACILITY_RETROFIT_CAPEX to shared.ExpenseCategory
-- and macroPhotoUrls public R2 media array to cannabis.CannabisLot.
-- Preserves FORCE ROW LEVEL SECURITY and erp_app_user least-privilege grants.

ALTER TYPE "shared"."ExpenseCategory" ADD VALUE IF NOT EXISTS 'FACILITY_RETROFIT_CAPEX';

ALTER TABLE "cannabis"."CannabisLot"
  ADD COLUMN IF NOT EXISTS "macroPhotoUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
