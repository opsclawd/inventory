# System Map (Code-Derived)

> Generated deterministically by `scripts/generate-system-map.mjs` (`pnpm review:system-map`). Do not edit manually.

## 1. Module Dependency Graph

- **Cross-domain boundary check (`salvage` / `cannabis` / `facility`):** PASS (0 cross-domain leaks)

```mermaid
flowchart LR

subgraph 0["src"]
subgraph 1["core"]
2["config"]
3["domain"]
4["ports"]
end
subgraph 5["infrastructure"]
6["db"]
end
subgraph 7["modules"]
8["cannabis-compliance"]
9["cfo-subledger"]
A["dismantling"]
B["facility-os"]
C["logistics-vault"]
D["marketplace"]
E["shared-ops"]
end
end
2-->4
4-->3
8-->2
8-->3
8-->E
8-->4
8-->6
9-->3
A-->2
A-->3
A-->E
A-->6
A-->4
A-->9
B-->6
B-->E
B-->3
C-->2
C-->3
C-->4
C-->E
C-->6
C-->9
C-->D
D-->3
D-->E
D-->2
D-->C
D-->4
D-->6
D-->9
E-->6
E-->4
E-->3
E-->2
E-->9
```

## 2. Prisma Schema Inventory

- **Schemas (4):** `cannabis`, `facility`, `salvage`, `shared`
- **Models:** 37 total (35 tenant-scoped; 35/35 with composite `@@unique([organizationId, id])`)
- **`Float` fields check:** 0 (PASS)

| Schema | Model | Tenant-Scoped (`organizationId`) | Composite `[organizationId, id]` | `Float` Fields |
|---|---|---|---|---|
| `shared` | `Organization` | No | N/A | 0 |
| `shared` | `User` | No | N/A | 0 |
| `shared` | `OrganizationMembership` | Yes | Yes | 0 |
| `shared` | `StorageLocation` | Yes | Yes | 0 |
| `shared` | `CustodyEvent` | Yes | Yes | 0 |
| `shared` | `Expense` | Yes | Yes | 0 |
| `shared` | `CashCustodyTransfer` | Yes | Yes | 0 |
| `shared` | `OutboxEvent` | Yes | Yes | 0 |
| `shared` | `AuditLog` | Yes | Yes | 0 |
| `salvage` | `Vehicle` | Yes | Yes | 0 |
| `salvage` | `Part` | Yes | Yes | 0 |
| `salvage` | `ScrapComponentLog` | Yes | Yes | 0 |
| `salvage` | `Shipment` | Yes | Yes | 0 |
| `salvage` | `ShipmentPallet` | Yes | Yes | 0 |
| `salvage` | `PreOrderWishList` | Yes | Yes | 0 |
| `salvage` | `B2BReservation` | Yes | Yes | 0 |
| `salvage` | `SaleTransaction` | Yes | Yes | 0 |
| `salvage` | `SaleTransactionPartItem` | Yes | Yes | 0 |
| `salvage` | `SaleTransactionVehicleItem` | Yes | Yes | 0 |
| `salvage` | `CycleCountTask` | Yes | Yes | 0 |
| `salvage` | `CurrencySettlement` | Yes | Yes | 0 |
| `cannabis` | `CannabisStrain` | Yes | Yes | 0 |
| `cannabis` | `CannabisLot` | Yes | Yes | 0 |
| `cannabis` | `ProductionRun` | Yes | Yes | 0 |
| `cannabis` | `ProductionRunInput` | Yes | Yes | 0 |
| `cannabis` | `ProductionRunOutput` | Yes | Yes | 0 |
| `cannabis` | `CannabisDestructionLog` | Yes | Yes | 0 |
| `cannabis` | `CanonicalInventoryEvent` | Yes | Yes | 0 |
| `cannabis` | `LabCoaRecord` | Yes | Yes | 0 |
| `facility` | `FacilityDevice` | Yes | Yes | 0 |
| `facility` | `FacilityAlertRule` | Yes | Yes | 0 |
| `facility` | `FacilityAlertIncident` | Yes | Yes | 0 |
| `facility` | `FacilityTelemetryRollup` | Yes | Yes | 0 |
| `facility` | `FacilityEdgeToken` | Yes | Yes | 0 |
| `cannabis` | `CannabisWholesaleOrder` | Yes | Yes | 0 |
| `cannabis` | `CannabisWholesaleOrderLine` | Yes | Yes | 0 |
| `cannabis` | `CannabisWholesalePayment` | Yes | Yes | 0 |

## 3. API Route Security Matrix

| Route | Methods | Auth Boundary | Required Roles | `withTenantTransaction` |
|---|---|---|---|---|
| `/api/admin/users/[membershipId]` | PATCH | `AAL2` | ARCHITECT_CFO | Yes (`withTenantTransaction`) |
| `/api/admin/users` | GET, POST | `AAL2` | ARCHITECT_CFO | Yes (`withTenantTransaction`) |
| `/api/auth/logout` | POST | `PUBLIC` | Public | No |
| `/api/auth/mfa/sync` | POST | `AAL1` | Authenticated org member | Bootstrap (`withAuthBootstrapTransaction`) |
| `/api/cannabis/compliance/coa` | GET, POST, PATCH | `GET: AAL1; POST: AAL1; PATCH: AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/compliance/ctls` | GET, POST | `GET: AAL1; POST: AAL2` | **GET:** ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC; **POST:** ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/destruction` | GET, POST | `GET: AAL1 / AAL2; POST: AAL2` | **GET:** ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH; **POST:** ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, NURSERY_CULTIVATION_TECH | Yes (`withTenantTransaction`) |
| `/api/cannabis/lots/[lotId]/spec-sheet` | GET | `AAL1` | Authenticated org member | Yes (`withTenantTransaction`) |
| `/api/cannabis/orders/[orderId]/manifest` | GET, POST | `GET: AAL1; POST: AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/orders/[orderId]/payments` | POST | `AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/orders/[orderId]` | GET, PATCH | `GET: AAL1; PATCH: AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/orders` | GET, POST | `GET: AAL1; POST: AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/cannabis/production` | GET, POST, PATCH | `AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH | Yes (`withTenantTransaction`) |
| `/api/cannabis/propagation` | GET, POST, PATCH | `GET: AAL1; POST: AAL1; PATCH: AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH | Yes (`withTenantTransaction`) |
| `/api/cannabis/scoreboard` | GET | `AAL1` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC | Yes (`withTenantTransaction`) |
| `/api/edge/alerts` | POST | `EDGE_GATEWAY` | EDGE_GATEWAY | Yes (`withTenantTransaction`) |
| `/api/edge/rollups` | POST | `EDGE_GATEWAY` | EDGE_GATEWAY | Yes (`withTenantTransaction`) |
| `/api/facility/alert-incidents/[incidentId]/acknowledge` | POST | `AAL1` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH | Yes (`withTenantTransaction`) |
| `/api/facility/alert-incidents` | GET | `AAL1` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH | Yes (`withTenantTransaction`) |
| `/api/facility/edge-tokens/[tokenId]/revoke` | POST | `AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/facility/edge-tokens/[tokenId]/rotate` | POST | `AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/facility/edge-tokens` | GET, POST | `GET: AAL1; POST: AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE | Yes (`withTenantTransaction`) |
| `/api/health` | GET | `PUBLIC` | Public | No (bare `SELECT 1`) |
| `/api/marketplace/local-ad-payload/[sku]` | GET, PATCH | `AAL1` | ARCHITECT_CFO, HUNTER_MECHANIC | Yes (`withTenantTransaction`) |
| `/api/salvage/checkout/domestic` | GET, POST, PATCH | `GET: AAL1 / AAL2; POST: AAL2; PATCH: AAL2` | **GET:** ARCHITECT_CFO, HUNTER_MECHANIC; **POST:** ARCHITECT_CFO, HUNTER_MECHANIC; **PATCH:** ARCHITECT_CFO | Yes (`withTenantTransaction`) |
| `/api/salvage/parts` | GET, POST, PATCH | `AAL1` | ARCHITECT_CFO, HUNTER_MECHANIC, ONTARIO_STRIPPER | Yes (`withTenantTransaction`) |
| `/api/salvage/syndication/ebay-csv` | GET, POST, PATCH | `AAL1` | **GET:** ARCHITECT_CFO, HUNTER_MECHANIC; **POST:** ARCHITECT_CFO; **PATCH:** ARCHITECT_CFO | Yes (`withTenantTransaction`) |
| `/api/salvage/vehicles` | GET, POST | `GET: AAL1; POST: AAL1 / AAL2` | **GET:** ARCHITECT_CFO; **POST:** ARCHITECT_CFO, HUNTER_MECHANIC | Yes (`withTenantTransaction`) |
| `/api/shared/expenses` | GET, POST, PATCH | `AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH, ONTARIO_STRIPPER, TRINIDAD_VAULT_ADMIN | Yes (`withTenantTransaction`) |
| `/api/shared/labels/sheet` | GET, POST | `AAL1` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH, ONTARIO_STRIPPER | Yes (`withTenantTransaction`) |
| `/api/storage/presign-download` | GET | `AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH, ONTARIO_STRIPPER, TRINIDAD_VAULT_ADMIN | Yes (`withTenantTransaction`) |
| `/api/storage/presign-upload` | POST | `AAL1 / AAL2` | ARCHITECT_CFO, CANNABIS_QAP_COMPLIANCE, HUNTER_MECHANIC, NURSERY_CULTIVATION_TECH, TRINIDAD_VAULT_ADMIN | Yes (`withTenantTransaction`) |
| `/auth/callback` | GET | `PUBLIC` | Public | No |
