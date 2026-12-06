-- Issue #41 (Issue 22): Bulk B2B Wholesale Orders (Flower & Clones) & Buyout Revenue Loop
-- 1. Extends cannabis."CanonicalCannabisEventType" with 'B2B_WHOLESALE_TRANSFER' (excise-free CTLS reduction).
-- 2. Creates normalized B2B wholesale order, append-only line item, and append-only A/R payment tables
--    in @@schema("cannabis") with composite (organizationId, ...) intra-tenant FKs and CHECK invariants.
-- 3. Adds nullable "wholesaleOrderId" traceability column + composite FK on cannabis."CanonicalInventoryEvent".
-- 4. Enforces FORCE ROW LEVEL SECURITY, permissive tenant isolation, AS RESTRICTIVE EDGE_GATEWAY deny-all
--    policies, shared.prevent_audit_tampering() immutability triggers, and explicit least-privilege
--    erp_app_user grants (zero ALL TABLES, zero ALTER DEFAULT PRIVILEGES).

-- 0. Pre-flight assertion: Migration MUST execute as a BYPASSRLS or SUPERUSER owner
--    so SECURITY DEFINER helpers cannot recurse under FORCE ROW LEVEL SECURITY.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper = true OR rolbypassrls = true)
  ) THEN
    RAISE EXCEPTION 'Migration must execute via DIRECT_URL as a BYPASSRLS or SUPERUSER owner so SECURITY DEFINER RLS helpers cannot recurse under FORCE ROW LEVEL SECURITY.';
  END IF;
END $$;

-- 1. Extend CanonicalCannabisEventType enum
ALTER TYPE "cannabis"."CanonicalCannabisEventType" ADD VALUE IF NOT EXISTS 'B2B_WHOLESALE_TRANSFER';

-- 2. Create B2B wholesale enums in cannabis schema
CREATE TYPE "cannabis"."CannabisWholesaleOrderStatus" AS ENUM (
  'DRAFT',
  'INVOICED',
  'PARTIAL',
  'PAID',
  'VOIDED'
);

CREATE TYPE "cannabis"."CannabisWholesaleLineItemKind" AS ENUM (
  'BULK_FLOWER',
  'CLONE'
);

CREATE TYPE "cannabis"."CannabisWholesalePaymentMethod" AS ENUM (
  'EFT_WIRE',
  'INTERAC_ETRANSFER',
  'CHEQUE',
  'BANK_DRAFT',
  'OTHER'
);

-- 3. Create CannabisWholesaleOrder
CREATE TABLE "cannabis"."CannabisWholesaleOrder" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "orderNumber" TEXT NOT NULL,
  "status" "cannabis"."CannabisWholesaleOrderStatus" NOT NULL DEFAULT 'DRAFT',
  "buyerName" TEXT NOT NULL,
  "buyerLicenseNumber" TEXT NOT NULL,
  "buyerJurisdiction" TEXT NOT NULL,
  "buyerAddress" TEXT,
  "buyerContactEmail" TEXT,
  "invoicedAt" TIMESTAMP(3),
  "shippedAt" TIMESTAMP(3),
  "shippedByUserId" UUID,
  "deliveredToPurchaserAt" TIMESTAMP(3),
  "voidedAt" TIMESTAMP(3),
  "voidReason" TEXT,
  "subtotalCents" BIGINT NOT NULL,
  "appliedTaxJurisdiction" TEXT NOT NULL,
  "appliedTaxRateBps" INTEGER NOT NULL,
  "taxCents" BIGINT NOT NULL,
  "totalCents" BIGINT NOT NULL,
  "amountPaidCents" BIGINT NOT NULL DEFAULT 0,
  "manifestPdfStorageKey" TEXT,
  "manifestPdfSha256Hash" TEXT,
  "manifestGeneratedAt" TIMESTAMP(3),
  "notes" TEXT,
  "createdByUserId" UUID NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "CannabisWholesaleOrder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CannabisWholesaleOrder_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrder_shippedByUserId_fkey"
    FOREIGN KEY ("shippedByUserId") REFERENCES "shared"."User"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrder_createdByUserId_fkey"
    FOREIGN KEY ("createdByUserId") REFERENCES "shared"."User"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrder_buyer_identity_check" CHECK (
    char_length(btrim("buyerName")) > 0
    AND char_length(btrim("buyerLicenseNumber")) > 0
    AND char_length(btrim("orderNumber")) > 0
    AND "buyerJurisdiction" IN ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT')
    AND "appliedTaxJurisdiction" IN ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT')
  ),
  CONSTRAINT "CannabisWholesaleOrder_shipment_pairing_check" CHECK (
    (("shippedAt" IS NULL) = ("shippedByUserId" IS NULL))
    AND ("deliveredToPurchaserAt" IS NULL OR ("shippedAt" IS NOT NULL AND "deliveredToPurchaserAt" >= "shippedAt"))
  ),
  CONSTRAINT "CannabisWholesaleOrder_currency_bounds_check" CHECK (
    "subtotalCents" >= 0
    AND "appliedTaxRateBps" >= 0
    AND "taxCents" >= 0
    AND "totalCents" = ("subtotalCents" + "taxCents")
    AND "amountPaidCents" >= 0
    AND "amountPaidCents" <= "totalCents"
  ),
  CONSTRAINT "CannabisWholesaleOrder_status_state_check" CHECK (
    (
      "status" = 'DRAFT'
      AND "invoicedAt" IS NULL
      AND "amountPaidCents" = 0
      AND "shippedAt" IS NULL
      AND "deliveredToPurchaserAt" IS NULL
      AND "voidedAt" IS NULL
    )
    OR (
      "status" = 'INVOICED'
      AND "invoicedAt" IS NOT NULL
      AND "amountPaidCents" = 0
      AND "voidedAt" IS NULL
    )
    OR (
      "status" = 'PARTIAL'
      AND "invoicedAt" IS NOT NULL
      AND "amountPaidCents" > 0
      AND "amountPaidCents" < "totalCents"
      AND "voidedAt" IS NULL
    )
    OR (
      "status" = 'PAID'
      AND "invoicedAt" IS NOT NULL
      AND "totalCents" > 0
      AND "amountPaidCents" = "totalCents"
      AND "voidedAt" IS NULL
    )
    OR (
      "status" = 'VOIDED'
      AND "voidedAt" IS NOT NULL
      AND char_length(btrim(COALESCE("voidReason", ''))) >= 5
      AND "shippedAt" IS NULL
      AND "amountPaidCents" = 0
    )
  ),
  CONSTRAINT "CannabisWholesaleOrder_manifest_pairing_check" CHECK (
    (("manifestPdfStorageKey" IS NULL) = ("manifestPdfSha256Hash" IS NULL))
    AND (("manifestPdfStorageKey" IS NULL) = ("manifestGeneratedAt" IS NULL))
    AND (
      "manifestPdfStorageKey" IS NULL
      OR (char_length(btrim("manifestPdfStorageKey")) > 0 AND char_length(btrim("manifestPdfSha256Hash")) > 0)
    )
  )
);

CREATE UNIQUE INDEX "CannabisWholesaleOrder_organizationId_id_key"
  ON "cannabis"."CannabisWholesaleOrder"("organizationId", "id");
CREATE UNIQUE INDEX "CannabisWholesaleOrder_organizationId_orderNumber_key"
  ON "cannabis"."CannabisWholesaleOrder"("organizationId", "orderNumber");
CREATE INDEX "CannabisWholesaleOrder_organizationId_status_createdAt_idx"
  ON "cannabis"."CannabisWholesaleOrder"("organizationId", "status", "createdAt");
CREATE INDEX "CannabisWholesaleOrder_organizationId_shippedAt_idx"
  ON "cannabis"."CannabisWholesaleOrder"("organizationId", "shippedAt");

-- 4. Create CannabisWholesaleOrderLine (Append-Only)
CREATE TABLE "cannabis"."CannabisWholesaleOrderLine" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "wholesaleOrderId" UUID NOT NULL,
  "cannabisLotId" UUID NOT NULL,
  "lineItemKind" "cannabis"."CannabisWholesaleLineItemKind" NOT NULL,
  "quantityTenthGrams" BIGINT NOT NULL DEFAULT 0,
  "quantityDiscreteUnits" INTEGER NOT NULL DEFAULT 0,
  "deductedFlowerMassTenthGrams" BIGINT NOT NULL DEFAULT 0,
  "deductedNonFlowerMassTenthGrams" BIGINT NOT NULL DEFAULT 0,
  "unitPriceCents" BIGINT NOT NULL,
  "lineSubtotalCents" BIGINT NOT NULL,
  "lotBarcodeSnapshot" TEXT NOT NULL,
  "strainNameSnapshot" TEXT NOT NULL,
  "pathogenStatusSnapshot" "cannabis"."CannabisPathogenStatus" NOT NULL,
  "pathogenWarningAcknowledged" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CannabisWholesaleOrderLine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CannabisWholesaleOrderLine_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrderLine_org_order_fkey"
    FOREIGN KEY ("organizationId", "wholesaleOrderId")
    REFERENCES "cannabis"."CannabisWholesaleOrder"("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrderLine_org_lot_fkey"
    FOREIGN KEY ("organizationId", "cannabisLotId")
    REFERENCES "cannabis"."CannabisLot"("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesaleOrderLine_kind_qty_check" CHECK (
    (
      (
        "lineItemKind" = 'BULK_FLOWER'
        AND "quantityTenthGrams" > 0
        AND "quantityDiscreteUnits" = 0
        AND "deductedFlowerMassTenthGrams" >= 0
        AND "deductedNonFlowerMassTenthGrams" >= 0
        AND ("deductedFlowerMassTenthGrams" + "deductedNonFlowerMassTenthGrams") = "quantityTenthGrams"
      )
      OR (
        "lineItemKind" = 'CLONE'
        AND "quantityDiscreteUnits" > 0
        AND "quantityTenthGrams" = 0
        AND "deductedFlowerMassTenthGrams" = 0
        AND "deductedNonFlowerMassTenthGrams" = 0
      )
    )
    AND "unitPriceCents" > 0
    AND "lineSubtotalCents" > 0
  )
);

CREATE UNIQUE INDEX "CannabisWholesaleOrderLine_organizationId_id_key"
  ON "cannabis"."CannabisWholesaleOrderLine"("organizationId", "id");
CREATE UNIQUE INDEX "CannabisWholesaleOrderLine_organizationId_wholesaleOrderId_cannabisLotId_key"
  ON "cannabis"."CannabisWholesaleOrderLine"("organizationId", "wholesaleOrderId", "cannabisLotId");
CREATE INDEX "CannabisWholesaleOrderLine_organizationId_wholesaleOrderId_idx"
  ON "cannabis"."CannabisWholesaleOrderLine"("organizationId", "wholesaleOrderId");
CREATE INDEX "CannabisWholesaleOrderLine_organizationId_cannabisLotId_idx"
  ON "cannabis"."CannabisWholesaleOrderLine"("organizationId", "cannabisLotId");

-- 5. Create CannabisWholesalePayment (Append-Only A/R Ledger)
CREATE TABLE "cannabis"."CannabisWholesalePayment" (
  "id" UUID NOT NULL,
  "organizationId" UUID NOT NULL,
  "wholesaleOrderId" UUID NOT NULL,
  "amountCents" BIGINT NOT NULL,
  "paymentMethod" "cannabis"."CannabisWholesalePaymentMethod" NOT NULL,
  "referenceNumber" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL,
  "recordedByUserId" UUID NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CannabisWholesalePayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CannabisWholesalePayment_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "shared"."Organization"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesalePayment_org_order_fkey"
    FOREIGN KEY ("organizationId", "wholesaleOrderId")
    REFERENCES "cannabis"."CannabisWholesaleOrder"("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesalePayment_recordedByUserId_fkey"
    FOREIGN KEY ("recordedByUserId") REFERENCES "shared"."User"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CannabisWholesalePayment_amount_ref_check" CHECK (
    "amountCents" > 0
    AND char_length(btrim("referenceNumber")) > 0
    AND char_length(btrim("idempotencyKey")) > 0
  )
);

CREATE UNIQUE INDEX "CannabisWholesalePayment_organizationId_id_key"
  ON "cannabis"."CannabisWholesalePayment"("organizationId", "id");
CREATE UNIQUE INDEX "CannabisWholesalePayment_idempotencyKey_key"
  ON "cannabis"."CannabisWholesalePayment"("idempotencyKey");
CREATE INDEX "CannabisWholesalePayment_organizationId_wholesaleOrderId_receivedAt_idx"
  ON "cannabis"."CannabisWholesalePayment"("organizationId", "wholesaleOrderId", "receivedAt");

-- 6. Additive traceability column on CanonicalInventoryEvent
ALTER TABLE "cannabis"."CanonicalInventoryEvent"
  ADD COLUMN IF NOT EXISTS "wholesaleOrderId" UUID;

CREATE INDEX IF NOT EXISTS "CanonicalInventoryEvent_organizationId_wholesaleOrderId_idx"
  ON "cannabis"."CanonicalInventoryEvent"("organizationId", "wholesaleOrderId");

ALTER TABLE "cannabis"."CanonicalInventoryEvent"
  ADD CONSTRAINT "CanonicalInventoryEvent_org_wholesale_order_fkey"
  FOREIGN KEY ("organizationId", "wholesaleOrderId")
  REFERENCES "cannabis"."CannabisWholesaleOrder"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 7. Enable + FORCE ROW LEVEL SECURITY and attach permissive + EDGE_GATEWAY restrictive policies
ALTER TABLE "cannabis"."CannabisWholesaleOrder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cannabis"."CannabisWholesaleOrder" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_cannabis_wholesale_order ON "cannabis"."CannabisWholesaleOrder"
  FOR ALL
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY edge_gateway_deny_all_cannabis_wholesale_order ON "cannabis"."CannabisWholesaleOrder"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

ALTER TABLE "cannabis"."CannabisWholesaleOrderLine" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cannabis"."CannabisWholesaleOrderLine" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_cannabis_wholesale_order_line ON "cannabis"."CannabisWholesaleOrderLine"
  FOR ALL
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY edge_gateway_deny_all_cannabis_wholesale_order_line ON "cannabis"."CannabisWholesaleOrderLine"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

ALTER TABLE "cannabis"."CannabisWholesalePayment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cannabis"."CannabisWholesalePayment" FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_cannabis_wholesale_payment ON "cannabis"."CannabisWholesalePayment"
  FOR ALL
  USING ("organizationId" = "shared"."current_org_id"())
  WITH CHECK ("organizationId" = "shared"."current_org_id"());

CREATE POLICY edge_gateway_deny_all_cannabis_wholesale_payment ON "cannabis"."CannabisWholesalePayment"
  AS RESTRICTIVE FOR ALL
  USING ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY')
  WITH CHECK ("shared"."current_role"() IS DISTINCT FROM 'EDGE_GATEWAY');

-- 8. Immutability triggers (prevent_audit_tampering)
CREATE TRIGGER lock_cannabis_wholesale_order_delete
  BEFORE DELETE ON "cannabis"."CannabisWholesaleOrder"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

CREATE TRIGGER lock_cannabis_wholesale_order_line
  BEFORE UPDATE OR DELETE ON "cannabis"."CannabisWholesaleOrderLine"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

CREATE TRIGGER lock_cannabis_wholesale_payment
  BEFORE UPDATE OR DELETE ON "cannabis"."CannabisWholesalePayment"
  FOR EACH ROW EXECUTE FUNCTION "shared"."prevent_audit_tampering"();

-- 9. Explicit least-privilege erp_app_user grants (zero ALL TABLES, zero ALTER DEFAULT PRIVILEGES)
GRANT SELECT, INSERT, UPDATE ON TABLE "cannabis"."CannabisWholesaleOrder" TO erp_app_user;
GRANT SELECT, INSERT ON TABLE "cannabis"."CannabisWholesaleOrderLine" TO erp_app_user;
GRANT SELECT, INSERT ON TABLE "cannabis"."CannabisWholesalePayment" TO erp_app_user;
