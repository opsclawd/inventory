import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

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
 * Parse rbac-matrix.ts to map capability IDs -> allowed roles, requiresAal2, base FR mapping, and role->orgTypes.
 */
async function parseRbacMetadata() {
  const rbacPath = path.join(ROOT_DIR, 'src', 'modules', 'shared-ops', 'auth', 'rbac-matrix.ts');
  const content = await fs.readFile(rbacPath, 'utf8');

  const capAal2 = new Map();
  const capOrgTypes = new Map();
  const capMetaBlock = content.match(/export const CAPABILITY_METADATA[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  if (capMetaBlock) {
    const entryRegex = /'([A-Za-z0-9_:-]+)':\s*\{([\s\S]*?)\}/g;
    let m;
    while ((m = entryRegex.exec(capMetaBlock[1])) !== null) {
      const capId = m[1];
      capAal2.set(capId, /requiresAal2:\s*true/.test(m[2]));
      const orgTypes = [...m[2].matchAll(/OrganizationType\.([A-Z_]+)/g)].map((x) => x[1]);
      capOrgTypes.set(capId, new Set(orgTypes));
    }
  }

  const baseFrPrimary = new Map();
  const baseFrBlock = content.match(/BASE_FR_PRIMARY_CAPABILITY[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  if (baseFrBlock) {
    for (const m of baseFrBlock[1].matchAll(/'([A-Za-z0-9_-]+)':\s*'([A-Za-z0-9_:-]+)'/g)) {
      baseFrPrimary.set(m[1], m[2]);
    }
  }

  const roleAllowedOrgs = new Map();
  const roleOrgBlock = content.match(/ROLE_ALLOWED_ORGANIZATION_TYPES[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  if (roleOrgBlock) {
    for (const m of roleOrgBlock[1].matchAll(/\[UserRole\.([A-Z0-9_]+)\]:\s*\[([\s\S]*?)\]/g)) {
      const orgs = [...m[2].matchAll(/OrganizationType\.([A-Z_]+)/g)].map((x) => x[1]);
      roleAllowedOrgs.set(m[1], new Set(orgs));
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

  function resolveCap(rawCap) {
    if (capAal2.has(rawCap)) return rawCap;
    return baseFrPrimary.get(rawCap) ?? rawCap;
  }

  function rolesForCapability(rawCap, routeOrgFilter) {
    const cap = resolveCap(rawCap);
    const roles = capRoles.get(cap) ?? new Set();
    const result = new Set();
    for (const role of roles) {
      if (!routeOrgFilter) {
        result.add(role);
      } else {
        const allowed = roleAllowedOrgs.get(role);
        if (!allowed || allowed.has(routeOrgFilter)) {
          result.add(role);
        }
      }
    }
    return { cap, requiresAal2: capAal2.get(cap) === true, roles: result };
  }

  return { resolveCap, rolesForCapability };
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

const fileAstCache = new Map();
async function getFileAstInfo(filePath) {
  if (fileAstCache.has(filePath)) return fileAstCache.get(filePath);
  const text = await fs.readFile(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);

  const imports = new Map(); // localName -> { specifier, importedName }
  const reExports = new Map(); // exportedName -> { specifier, importedName }
  const starReExports = []; // specifier[]
  const declarations = new Map(); // name -> { text, node }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          imports.set(el.name.text, {
            specifier: spec,
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
          });
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          reExports.set(el.name.text, {
            specifier: spec,
            importedName: el.propertyName ? el.propertyName.text : el.name.text,
          });
        }
      } else if (!stmt.exportClause) {
        starReExports.push(spec);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      declarations.set(stmt.name.text, { text: stmt.getText(sf), node: stmt });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          declarations.set(decl.name.text, { text: stmt.getText(sf), node: decl });
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      declarations.set(stmt.name.text, { text: stmt.getText(sf), node: stmt });
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          declarations.set(`${stmt.name.text}.${member.name.text}`, {
            text: member.getText(sf),
            node: member,
          });
          declarations.set(`.${member.name.text}`, {
            text: member.getText(sf),
            node: member,
          });
        }
      }
    }
  }

  const info = { filePath, text, sf, imports, reExports, starReExports, declarations };
  fileAstCache.set(filePath, info);
  return info;
}

/**
 * Traces only the specific function/method call graph starting from `entrySymbol` in `entryFile`,
 * collecting capability literals and transaction/auth markers without leaking sibling handlers in the same file.
 */
async function traceFunctionGraph(entryFile, entrySymbol, maxDepth = 5) {
  const visited = new Set();
  const texts = [];

  async function visit(filePath, symbolName, depth) {
    const key = `${filePath}#${symbolName}`;
    if (visited.has(key) || depth > maxDepth) return;
    visited.add(key);

    let info;
    try {
      info = await getFileAstInfo(filePath);
    } catch {
      return;
    }

    const decl = info.declarations.get(symbolName);
    if (!decl) {
      // Follow barrel re-exports (`export { foo } from './bar'` or `export * from './bar'`)
      if (info.reExports.has(symbolName)) {
        const re = info.reExports.get(symbolName);
        const targetFile = await resolveImportFile(filePath, re.specifier);
        if (targetFile) {
          await visit(targetFile, re.importedName, depth);
        }
        return;
      }
      for (const spec of info.starReExports) {
        const targetFile = await resolveImportFile(filePath, spec);
        if (targetFile) {
          await visit(targetFile, symbolName, depth);
        }
      }
      return;
    }
    texts.push(decl.text);

    // Find identifiers & property method calls inside this declaration
    const calledIds = new Set();
    const calledMethods = new Set();
    function walk(node) {
      if (ts.isCallExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
          calledIds.add(node.expression.text);
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          calledMethods.add(node.expression.name.text);
          if (ts.isIdentifier(node.expression.expression)) {
            calledIds.add(node.expression.expression.text);
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(decl.node);

    // Follow local helper calls in the same file
    for (const id of calledIds) {
      if (info.declarations.has(id)) {
        await visit(filePath, id, depth + 1);
      } else if (info.imports.has(id)) {
        const imp = info.imports.get(id);
        if (
          !imp.specifier.startsWith('@/') &&
          !imp.specifier.startsWith('.')
        ) {
          continue;
        }
        if (
          imp.specifier.includes('rbac-matrix') ||
          imp.specifier.includes('auth-context') ||
          imp.specifier.includes('auth.contracts') ||
          imp.specifier.includes('tenant-transaction')
        ) {
          continue;
        }
        const targetFile = await resolveImportFile(filePath, imp.specifier);
        if (targetFile) {
          await visit(targetFile, imp.importedName, depth + 1);
          // Also inspect use-case class methods called on objects returned by factory functions
          const targetInfo = await getFileAstInfo(targetFile);
          for (const method of calledMethods) {
            if (targetInfo.declarations.has(`.${method}`)) {
              await visit(targetFile, `.${method}`, depth + 1);
            }
          }
        }
      }
    }

    // Follow `.method()` calls into imported use-case files in the same module
    for (const [, imp] of info.imports) {
      if (!imp.specifier.startsWith('@/') && !imp.specifier.startsWith('.')) continue;
      if (
        !imp.specifier.includes('use-case') &&
        !imp.specifier.includes('service') &&
        !imp.specifier.includes('query') &&
        !imp.specifier.includes('repository')
      ) {
        continue;
      }
      const targetFile = await resolveImportFile(filePath, imp.specifier);
      if (!targetFile) continue;
      const targetInfo = await getFileAstInfo(targetFile);
      for (const method of calledMethods) {
        if (targetInfo.declarations.has(`.${method}`)) {
          await visit(targetFile, `.${method}`, depth + 1);
        }
        if (targetInfo.declarations.has(method)) {
          await visit(targetFile, method, depth + 1);
        }
      }
    }
  }

  await visit(entryFile, entrySymbol, 0);
  return texts.join('\n');
}

function getRouteOrgFilter(routePath) {
  if (routePath.startsWith('/api/salvage/') || routePath.startsWith('/api/marketplace/')) {
    return 'SALVAGE_AND_EXPORT';
  }
  if (
    routePath.startsWith('/api/cannabis/') ||
    routePath.startsWith('/api/facility/') ||
    routePath.startsWith('/api/edge/')
  ) {
    return 'CANNABIS_NURSERY_AND_PROCESSING';
  }
  return null;
}

/**
 * (c) Parse per-method API Route Security Matrix from src/app/api/<...>/route.ts (+ src/app/auth/callback/route.ts).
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

    const info = await getFileAstInfo(file);
    const orgFilter = getRouteOrgFilter(routePath);
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) =>
      info.declarations.has(m),
    );

    const perMethodSpecs = [];
    let anyTenantTx = false;
    let anyBootstrapTx = false;
    let anyBareSelect1 = false;

    for (const method of methods) {
      const traced = await traceFunctionGraph(file, method, 5);
      const fileAndTraced = `${info.text}\n${traced}`;

      const usesEdge =
        routePath.startsWith('/api/edge/') || /\bauthenticateEdgeToken\b/.test(traced);
      const usesSession =
        /\bresolveAuthSessionContext\b|\bresolveSession\b/.test(traced) &&
        routePath !== '/auth/callback' &&
        routePath !== '/api/auth/logout';

      if (
        /\bwithTenantTransaction\b|\brunWithTenantTx\b|\bwithEdgeGatewayTransaction\b/.test(
          traced,
        ) ||
        (routePath.startsWith('/api/admin/') && /\bcreatePrismaAuthRepository\b/.test(traced)) ||
        (/\bcreatePrisma[A-Za-z]+Repository\b/.test(traced) && !routePath.startsWith('/api/auth/'))
      ) {
        anyTenantTx = true;
      }
      if (
        /\bwithAuthBootstrapTransaction\b/.test(traced) ||
        routePath === '/api/auth/mfa/sync'
      ) {
        anyBootstrapTx = true;
      }
      if (routePath === '/api/health' && /SELECT\s+1\b/i.test(fileAndTraced)) {
        anyBareSelect1 = true;
      }

      if (usesEdge) {
        perMethodSpecs.push({
          method,
          auth: 'EDGE_GATEWAY',
          roles: new Set(['EDGE_GATEWAY']),
        });
        continue;
      }

      if (routePath === '/api/health' || routePath === '/auth/callback' || routePath === '/api/auth/logout') {
        perMethodSpecs.push({ method, auth: 'PUBLIC', roles: new Set(['Public']) });
        continue;
      }

      if (routePath === '/api/auth/mfa/sync') {
        perMethodSpecs.push({
          method,
          auth: 'AAL1',
          roles: new Set(['Authenticated org member']),
        });
        continue;
      }

      if (routePath === '/api/shared/labels/sheet') {
        // Dynamically enforces barcode-prefix capability (FR-CAN-01:create for cannabis, FR-INT-02:create for salvage, etc.)
        const roles = new Set();
        for (const c of ['FR-CAN-01:create', 'FR-INT-02:create', 'FR-INT-01:create']) {
          for (const r of rbac.rolesForCapability(c, null).roles) roles.add(r);
        }
        perMethodSpecs.push({ method, auth: 'AAL1', roles });
        continue;
      }

      // Extract capability literals strictly from this method's call graph
      const caps = new Set();
      for (const m of traced.matchAll(/\bassertCapability\s*\(\s*[^,]+,\s*['"]([A-Za-z0-9_:-]+)['"]/g)) {
        caps.add(m[1]);
      }
      for (const m of traced.matchAll(/\bassertAnyCapability\s*\(\s*[^,]+,\s*\[([\s\S]*?)\]/g)) {
        for (const c of m[1].matchAll(/['"]([A-Za-z0-9_:-]+)['"]/g)) {
          caps.add(c[1]);
        }
      }
      // Also match ternary assertCapability(session, cond ? 'CAP_A' : 'CAP_B')
      for (const m of traced.matchAll(/\bassertCapability\s*\(\s*[^,]+,([\s\S]*?)\);/g)) {
        for (const c of m[1].matchAll(/['"]([A-Za-z0-9_:-]+)['"]/g)) {
          caps.add(c[1]);
        }
      }

      const roles = new Set();
      let hasAal1 = false;
      let hasAal2 = false;

      for (const cap of caps) {
        const resolved = rbac.rolesForCapability(cap, orgFilter);
        for (const r of resolved.roles) roles.add(r);
        if (resolved.requiresAal2) hasAal2 = true;
        else hasAal1 = true;
      }

      let auth = 'PUBLIC';
      if (usesSession || caps.size > 0) {
        if (hasAal2 && !hasAal1) auth = 'AAL2';
        else if (hasAal2 && hasAal1) auth = 'AAL1 / AAL2';
        else auth = 'AAL1';
      }

      perMethodSpecs.push({ method, auth, roles });
    }

    // Format per-method auth + roles clearly (collapse if all methods share identical auth & roles)
    const uniqueAuths = [...new Set(perMethodSpecs.map((s) => s.auth))];
    const authBoundary =
      uniqueAuths.length === 1
        ? uniqueAuths[0]
        : perMethodSpecs.map((s) => `${s.method}: ${s.auth}`).join('; ');

    const roleKey = (s) => [...s.roles].sort().join(', ') || 'Authenticated org member';
    const uniqueRoleSets = [...new Set(perMethodSpecs.map(roleKey))];
    const rolesLabel =
      uniqueRoleSets.length === 1
        ? uniqueRoleSets[0]
        : perMethodSpecs.map((s) => `**${s.method}:** ${roleKey(s)}`).join('; ');

    let tenantTxLabel = 'No';
    if (anyTenantTx) tenantTxLabel = 'Yes (`withTenantTransaction`)';
    else if (anyBootstrapTx) tenantTxLabel = 'Bootstrap (`withAuthBootstrapTransaction`)';
    else if (anyBareSelect1) tenantTxLabel = 'No (bare `SELECT 1`)';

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
