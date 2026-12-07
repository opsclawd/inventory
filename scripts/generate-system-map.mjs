import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function walkFiles(dir, predicate, results = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.next' ||
      entry.name === 'dist' ||
      entry.name === '.git'
    ) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(fullPath, predicate, results);
    } else if (predicate(fullPath, entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function toPosixRel(filePath) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
}

/**
 * (a) Generate Mermaid module dependency graph via dependency-cruiser and check cross-domain leaks.
 */
function generateDependencyGraph() {
  const depcruiseBin = path.join(ROOT_DIR, 'node_modules', '.bin', 'depcruise');
  const commonArgs = [
    'src/core',
    'src/infrastructure',
    'src/modules',
    '--no-config',
    '--include-only',
    '^src/(core|infrastructure|modules)',
    '--exclude',
    '(__tests__|\\.test\\.|\\.spec\\.)',
    '--ts-config',
    'tsconfig.json',
    '--collapse',
    '^src/(core/[^/]+|infrastructure/[^/]+|modules/[^/]+)',
  ];

  const mermaidRaw = execFileSync(
    depcruiseBin,
    [...commonArgs, '--output-type', 'mermaid'],
    { cwd: ROOT_DIR, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  ).trim();

  const jsonRaw = execFileSync(
    depcruiseBin,
    [...commonArgs, '--output-type', 'json'],
    { cwd: ROOT_DIR, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const parsed = JSON.parse(jsonRaw);

  const DOMAIN_MAP = new Map([
    ['src/modules/dismantling', 'salvage'],
    ['src/modules/logistics-vault', 'salvage'],
    ['src/modules/marketplace', 'salvage'],
    ['src/modules/cannabis-compliance', 'cannabis'],
    ['src/modules/facility-os', 'facility'],
  ]);

  const crossDomainLeaks = [];
  for (const mod of parsed.modules ?? []) {
    const srcDomain = DOMAIN_MAP.get(mod.source);
    if (!srcDomain) continue;
    for (const dep of mod.dependencies ?? []) {
      const dstDomain = DOMAIN_MAP.get(dep.resolved);
      if (dstDomain && dstDomain !== srcDomain) {
        crossDomainLeaks.push(`${mod.source} (${srcDomain}) -> ${dep.resolved} (${dstDomain})`);
      }
    }
  }

  return { mermaid: mermaidRaw, crossDomainLeaks };
}

/**
 * (b) Parse prisma/schema.prisma for schemas, models, Float count, and composite [organizationId, id] coverage.
 */
async function parsePrismaInventory() {
  const schemaPath = path.join(ROOT_DIR, 'prisma', 'schema.prisma');
  const content = await fs.readFile(schemaPath, 'utf8');

  const models = [];
  const modelRegex = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  let match;
  let totalFloatFields = 0;

  while ((match = modelRegex.exec(content)) !== null) {
    const name = match[1];
    const body = match[2];
    const schemaMatch = body.match(/@@schema\(\s*"([^"]+)"\s*\)/);
    const schema = schemaMatch ? schemaMatch[1] : 'public';

    const lines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//') && !l.startsWith('@@'));

    let floatCount = 0;
    let hasOrgId = false;
    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        const fieldName = parts[0];
        const fieldType = parts[1].replace(/[?\[\]]/g, '');
        if (fieldName === 'organizationId') hasOrgId = true;
        if (fieldType === 'Float') {
          floatCount += 1;
          totalFloatFields += 1;
        }
      }
    }

    const hasCompositeOrgId = /@@unique\(\s*\[\s*organizationId\s*,\s*id\s*\]\s*\)/.test(body);
    models.push({
      schema,
      name,
      hasOrgId,
      hasCompositeOrgId,
      floatCount,
    });
  }

  const schemas = [...new Set(models.map((m) => m.schema))].sort();
  return { schemas, models, totalFloatFields };
}

/**
 * Parse rbac-matrix.ts to map capability IDs to allowed roles and requiresAal2.
 */
async function parseRbacMetadata() {
  const rbacPath = path.join(ROOT_DIR, 'src', 'modules', 'shared-ops', 'auth', 'rbac-matrix.ts');
  const content = await fs.readFile(rbacPath, 'utf8');

  const capAal2 = new Map();
  const capMetaBlock = content.match(/export const CAPABILITY_METADATA[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  if (capMetaBlock) {
    const entryRegex = /'([A-Za-z0-9_:-]+)':\s*\{([\s\S]*?)\}/g;
    let m;
    while ((m = entryRegex.exec(capMetaBlock[1])) !== null) {
      const capId = m[1];
      const requiresAal2 = /requiresAal2:\s*true/.test(m[2]);
      capAal2.set(capId, requiresAal2);
    }
  }

  const capRoles = new Map();
  const roleMatrixBlock = content.match(/export const ROLE_CAPABILITY_MATRIX[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  if (roleMatrixBlock) {
    const roleRegex = /\[UserRole\.([A-Z0-9_]+)\]:\s*(?:freezeSet\()?\[([\s\S]*?)\]/g;
    let m;
    while ((m = roleRegex.exec(roleMatrixBlock[1])) !== null) {
      const role = m[1];
      const caps = [...m[2].matchAll(/'([A-Za-z0-9_:-]+)'/g)].map((c) => c[1]);
      for (const cap of caps) {
        if (!capRoles.has(cap)) capRoles.set(cap, new Set());
        capRoles.get(cap).add(role);
      }
    }
  }

  return { capAal2, capRoles };
}

async function resolveImportFile(fromFile, specifier) {
  let base;
  if (specifier.startsWith('@/')) {
    base = path.join(ROOT_DIR, 'src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const cand of candidates) {
    try {
      const stat = await fs.stat(cand);
      if (stat.isFile()) return cand;
    } catch {
      // continue
    }
  }
  return null;
}

async function collectTransitiveSource(entryFile, maxDepth = 4) {
  const visited = new Set();
  const queue = [{ file: entryFile, depth: 0 }];
  const combined = [];

  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    if (visited.has(file) || depth > maxDepth) continue;
    visited.add(file);

    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    combined.push({ file: toPosixRel(file), text });

    if (depth === maxDepth) continue;
    const importRegex = /(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRegex.exec(text)) !== null) {
      const spec = m[1];
      if (!spec.startsWith('@/') && !spec.startsWith('.')) continue;
      // Avoid traversing into generic auth-context/rbac-matrix implementation files that mention all capabilities
      if (
        spec.includes('rbac-matrix') ||
        spec.includes('auth-context') ||
        spec.includes('auth.contracts') ||
        spec.includes('tenant-transaction')
      ) {
        continue;
      }
      const resolved = await resolveImportFile(file, spec);
      if (resolved && !visited.has(resolved)) {
        queue.push({ file: resolved, depth: depth + 1 });
      }
    }
  }
  return combined;
}

/**
 * (c) Parse API Route Security Matrix from src/app/api/<...>/route.ts (+ src/app/auth/callback/route.ts).
 */
async function parseRouteSecurityMatrix(rbac) {
  const apiDir = path.join(ROOT_DIR, 'src', 'app', 'api');
  const routeFiles = await walkFiles(apiDir, (_, name) => name === 'route.ts');

  const callbackRoute = path.join(ROOT_DIR, 'src', 'app', 'auth', 'callback', 'route.ts');
  try {
    await fs.access(callbackRoute);
    routeFiles.push(callbackRoute);
  } catch {
    // ignore
  }
  routeFiles.sort();

  const rows = [];

  for (const file of routeFiles) {
    const rel = toPosixRel(file);
    const routePath =
      '/' +
      rel
        .replace(/^src\/app\//, '')
        .replace(/\/route\.ts$/, '');

    const routeContent = await fs.readFile(file, 'utf8');
    const methods = [];
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      if (
        new RegExp(`export\\s+(?:async\\s+)?function\\s+${method}\\b`).test(routeContent) ||
        new RegExp(`export\\s+const\\s+${method}\\b`).test(routeContent)
      ) {
        methods.push(method);
      }
    }

    const sources = await collectTransitiveSource(file, 4);
    const allText = sources.map((s) => s.text).join('\n');

    const usesTenantTx =
      /\bwithTenantTransaction\b/.test(allText) ||
      /\brunWithTenantTx\b/.test(allText) ||
      /\bwithEdgeGatewayTransaction\b/.test(allText) ||
      (/\bcreatePrismaAuthRepository\b/.test(allText) && routePath.startsWith('/api/admin/'));
    const usesBootstrapTx =
      /\bwithAuthBootstrapTransaction\b/.test(allText) ||
      (/\bcreatePrismaAuthRepository\b/.test(allText) && routePath === '/api/auth/mfa/sync');
    const usesEdgeToken =
      /\bauthenticateEdgeToken\b/.test(allText) ||
      /\bEDGE_GATEWAY\b/.test(routeContent) ||
      routePath.startsWith('/api/edge/');
    const usesSessionAuth =
      /\bresolveAuthSessionContext\b/.test(allText) &&
      routePath !== '/auth/callback' &&
      routePath !== '/api/auth/logout';
    const usesBareSelect1 = /SELECT\s+1\b/i.test(allText) && routePath === '/api/health';

    // Extract capabilities checked via assertCapability(..., 'CAP_ID')
    const capabilities = new Set();
    const capCallRegex = /\bassertCapability\s*\(\s*[^,]+,\s*['"]([A-Za-z0-9_:-]+)['"]/g;
    let m;
    while ((m = capCallRegex.exec(allText)) !== null) {
      capabilities.add(m[1]);
    }
    // Also detect explicit role checks like session.role !== UserRole.ARCHITECT_CFO
    const explicitRoles = new Set();
    if (usesEdgeToken) {
      explicitRoles.add('EDGE_GATEWAY');
    }
    for (const cap of capabilities) {
      const rolesForCap = rbac.capRoles.get(cap);
      if (rolesForCap) {
        for (const r of rolesForCap) explicitRoles.add(r);
      }
    }
    if (/\bUserRole\.ARCHITECT_CFO\b/.test(allText) && explicitRoles.size === 0 && !usesEdgeToken) {
      explicitRoles.add('ARCHITECT_CFO');
    }

    let authBoundary = 'PUBLIC';
    if (usesEdgeToken) {
      authBoundary = 'EDGE_GATEWAY';
    } else if (routePath === '/api/auth/mfa/sync') {
      authBoundary = 'AAL1';
    } else if (usesSessionAuth) {
      const aal2Caps = [...capabilities].filter((c) => rbac.capAal2.get(c) === true);
      const aal1Caps = [...capabilities].filter((c) => rbac.capAal2.get(c) === false);
      const explicitAal2 = /\brequiresAal2\b|\bsession\.aal\s*!==\s*['"]aal2['"]/.test(allText);
      if ((aal2Caps.length > 0 && aal1Caps.length === 0) || (explicitAal2 && aal1Caps.length === 0)) {
        authBoundary = 'AAL2';
      } else if (aal2Caps.length > 0 && aal1Caps.length > 0) {
        authBoundary = 'AAL1 / AAL2';
      } else {
        authBoundary = 'AAL1';
      }
    }

    let tenantTxLabel = 'No';
    if (usesTenantTx) {
      tenantTxLabel = 'Yes (`withTenantTransaction`)';
    } else if (usesBootstrapTx) {
      tenantTxLabel = 'Bootstrap (`withAuthBootstrapTransaction`)';
    } else if (usesBareSelect1) {
      tenantTxLabel = 'No (bare `SELECT 1`)';
    }

    const rolesLabel =
      authBoundary === 'PUBLIC'
        ? 'Public'
        : explicitRoles.size > 0
          ? [...explicitRoles].sort().join(', ')
          : 'Authenticated org member';

    rows.push({
      routePath,
      methods: methods.join(', ') || '—',
      authBoundary,
      rolesLabel,
      tenantTxLabel,
    });
  }

  return rows;
}

export function formatRouteSecurityMatrixMarkdown(rows) {
  const lines = [
    '| Route | Methods | Auth Boundary | Required Roles | `withTenantTransaction` |',
    '|---|---|---|---|---|',
  ];
  for (const row of rows) {
    lines.push(
      `| \`${row.routePath}\` | ${row.methods} | \`${row.authBoundary}\` | ${row.rolesLabel} | ${row.tenantTxLabel} |`,
    );
  }
  return lines.join('\n');
}

async function main() {
  const [{ mermaid, crossDomainLeaks }, prismaInv, rbac] = await Promise.all([
    Promise.resolve(generateDependencyGraph()),
    parsePrismaInventory(),
    parseRbacMetadata(),
  ]);
  const routeRows = await parseRouteSecurityMatrix(rbac);

  const tenantModels = prismaInv.models.filter((m) => m.hasOrgId);
  const compositeCovered = tenantModels.filter((m) => m.hasCompositeOrgId);

  const schemaSummaryLines = [
    `- **Schemas (${prismaInv.schemas.length}):** ${prismaInv.schemas.map((s) => `\`${s}\``).join(', ')}`,
    `- **Models:** ${prismaInv.models.length} total (${tenantModels.length} tenant-scoped; ${compositeCovered.length}/${tenantModels.length} with composite \`@@unique([organizationId, id])\`)`,
    `- **\`Float\` fields check:** ${prismaInv.totalFloatFields} (${prismaInv.totalFloatFields === 0 ? 'PASS' : 'FAIL'})`,
    '',
    '| Schema | Model | Tenant-Scoped (`organizationId`) | Composite `[organizationId, id]` | `Float` Fields |',
    '|---|---|---|---|---|',
    ...prismaInv.models.map(
      (m) =>
        `| \`${m.schema}\` | \`${m.name}\` | ${m.hasOrgId ? 'Yes' : 'No'} | ${
          m.hasOrgId ? (m.hasCompositeOrgId ? 'Yes' : 'No') : 'N/A'
        } | ${m.floatCount} |`,
    ),
  ];

  const routeMatrixMd = formatRouteSecurityMatrixMarkdown(routeRows);

  const doc = [
    '# System Map (Code-Derived)',
    '',
    '> Generated deterministically by `scripts/generate-system-map.mjs` (`pnpm review:system-map`). Do not edit manually.',
    '',
    '## 1. Module Dependency Graph',
    '',
    `- **Cross-domain boundary check (\`salvage\` / \`cannabis\` / \`facility\`):** ${
      crossDomainLeaks.length === 0
        ? 'PASS (0 cross-domain leaks)'
        : `FAIL (${crossDomainLeaks.length} leak(s): ${crossDomainLeaks.join('; ')})`
    }`,
    '',
    '```mermaid',
    mermaid,
    '```',
    '',
    '## 2. Prisma Schema Inventory',
    '',
    ...schemaSummaryLines,
    '',
    '## 3. API Route Security Matrix',
    '',
    routeMatrixMd,
    '',
  ].join('\n');

  await fs.mkdir(path.join(ROOT_DIR, 'docs'), { recursive: true });
  await fs.mkdir(path.join(ROOT_DIR, 'review-pack'), { recursive: true });
  await fs.writeFile(path.join(ROOT_DIR, 'docs', 'SYSTEM-MAP.md'), doc, 'utf8');
  await fs.writeFile(
    path.join(ROOT_DIR, 'review-pack', 'route-security-matrix.md'),
    `## API Route Security Matrix\n\n${routeMatrixMd}\n`,
    'utf8',
  );

  console.log(
    `[review:system-map] Wrote docs/SYSTEM-MAP.md (${prismaInv.models.length} models, ${prismaInv.totalFloatFields} Float fields, ${routeRows.length} routes, ${crossDomainLeaks.length} cross-domain leaks).`,
  );

  if (prismaInv.totalFloatFields > 0) {
    console.error('[review:system-map] ERROR: Found Float fields in prisma/schema.prisma.');
    process.exitCode = 1;
  }
  if (crossDomainLeaks.length > 0) {
    console.error('[review:system-map] ERROR: Cross-domain leaks detected:', crossDomainLeaks);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('[review:system-map] Fatal error:', err);
    process.exit(1);
  });
}
