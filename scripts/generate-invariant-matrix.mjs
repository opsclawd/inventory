import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const REVIEW_PACK_DIR = path.join(ROOT_DIR, 'review-pack');

const INVARIANT_SPECS = [
  {
    id: 'RULE-CAN-001',
    description: 'Cannabis domain calculators, 800 m² canopy cap, HLVd/pathogen & mass-balance guards',
    unitPatterns: [
      /src\/core\/domain\/cannabis\/__tests__\//,
      /propagation\.unit\.test\.ts$/,
      /production-and-destruction\.unit\.test\.ts$/,
    ],
    rlsPatterns: [/11\. verifies dormant cannabis\.ProductionRun|12\. proves two-connection FOR UPDATE/i],
  },
  {
    id: 'RULE-ZONE-001',
    description: 'Storage location zoning, QR custody scans & yard/room containment',
    unitPatterns: [/locations-qr\/__tests__\//, /part-strip\/__tests__\//],
    rlsPatterns: [/3\. enforces strict cross-tenant isolation|9\. enforces append-only immutability/i],
  },
  {
    id: 'RULE-TAX-HST-01',
    description: 'Jurisdiction-aware CRA GST/HST, marketplace facilitator & zero-rated export rules',
    unitPatterns: [
      /domestic-checkout/,
      /fiu-and-salvage-compliance\.test\.ts$/,
      /wholesale-orders\.unit\.test\.ts$/,
    ],
    rlsPatterns: [/10\. enforces RULE-TAX-HST-01/i],
  },
  {
    id: 'FR-CAN-01',
    description: '3-tap mother/clone propagation, HLVd quarantine, QR labels & 800 m² canopy',
    unitPatterns: [/modules\/cannabis-compliance\/propagation\/__tests__\//],
    rlsPatterns: [/3\. enforces strict cross-tenant isolation/i],
  },
  {
    id: 'FR-CAN-02',
    description: 'M:N production runs (wet-to-dry & processing) and 2.0% variance lock',
    unitPatterns: [/production-and-destruction\/__tests__\//, /production-mass-balance\.test\.ts$/],
    rlsPatterns: [/11\. verifies dormant cannabis\.ProductionRun|12\. proves two-connection/i],
  },
  {
    id: 'FR-CAN-03',
    description: 'Post-2025 3-stream witnessed destruction & mass-balance reconciliation',
    unitPatterns: [/destruction-and-release\.test\.ts$/, /production-and-destruction\/__tests__\//],
    rlsPatterns: [/11\. verifies dormant cannabis\.ProductionRun/i],
  },
  {
    id: 'FR-CAN-04',
    description: 'Health Canada 14-class CTLS CSV, CRA Form B300, Lab CoA & NNCP/PCP gates',
    unitPatterns: [
      /compliance-reporting\/__tests__\//,
      /ctls-and-b300-calculators\.test\.ts$/,
    ],
    rlsPatterns: [/3\. enforces strict cross-tenant isolation/i],
  },
  {
    id: 'ADR-0006',
    description: 'Multi-tenant FORCE RLS, erp_app_user NOBYPASSRLS, composite FKs & revocation denial',
    unitPatterns: [
      /src\/infrastructure\/db\/__tests__\/seed-and-constraints\.test\.ts$/,
      /src\/infrastructure\/db\/__tests__\/prisma\.test\.ts$/,
      /auth-and-workspace-switcher\.test\.ts$/,
    ],
    rlsPatterns: [
      /1\. connects strictly as least-privilege erp_app_user/i,
      /2\. fails closed on missing/i,
      /4\. immediately denies seeded revoked memberships/i,
      /5\. enforces shared\.User RLS firewall/i,
      /8\. isolates pooled connections/i,
    ],
  },
  {
    id: 'SPRINT2-R2',
    description: 'Cloudflare R2 region:auto / WHEN_REQUIRED checksums, org-scoped key prefix & ContentType lock',
    unitPatterns: [/storage\/__tests__\//, /commercial-scoreboard\/__tests__\//],
    rlsPatterns: [/16\. Issue #38:/i],
  },
  {
    id: 'SPRINT2-MFA-ADMIN',
    description: 'TOTP aal2 enroll/step-up, non-blocking aal1 floor techs, /admin/users onboarding & revocation',
    unitPatterns: [/mfa-and-admin-users\.test\.ts$/, /mfa-security-and-admin-users-ui\.test\.tsx$/],
    rlsPatterns: [/Issue #39:/i],
  },
  {
    id: 'SPRINT2-EDGE',
    description: 'EDGE_GATEWAY isolation, SHA-256 FacilityEdgeToken mint/rotate/revoke & incident ack',
    unitPatterns: [/facility-os\/__tests__\//, /vpd-and-safety-envelope\.test\.ts$/],
    rlsPatterns: [/13\. Issue #27:|Issue #40:/i],
  },
  {
    id: 'SPRINT2-B2B-ORDERS',
    description: 'Bulk B2B flower/clone orders, atomic BigInt deduction + CTLS event, HST & pre-tax scoreboard',
    unitPatterns: [/wholesale-orders\/__tests__\//, /commercial-scoreboard\/__tests__\//],
    rlsPatterns: [/Issue #41:/i],
  },
];

function runCommand(cmd, args, envOverrides = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function toPosixRel(filePath) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function summarizeSuiteMatches(report, patterns, matchOnTitle = false) {
  if (!report || !Array.isArray(report.testResults)) {
    return { status: 'NOT_RUN', passed: 0, failed: 0, files: [] };
  }

  let passed = 0;
  let failed = 0;
  const matchedFiles = new Set();

  for (const suite of report.testResults) {
    const relFile = toPosixRel(suite.name ?? '');
    if (!matchOnTitle) {
      const fileMatched = patterns.some((re) => re.test(relFile));
      if (!fileMatched) continue;
      matchedFiles.add(relFile);
      for (const assertion of suite.assertionResults ?? []) {
        if (assertion.status === 'passed') passed += 1;
        else if (assertion.status === 'failed') failed += 1;
      }
    } else {
      for (const assertion of suite.assertionResults ?? []) {
        const title = assertion.fullName ?? assertion.title ?? '';
        if (patterns.some((re) => re.test(title))) {
          matchedFiles.add(relFile);
          if (assertion.status === 'passed') passed += 1;
          else if (assertion.status === 'failed') failed += 1;
        }
      }
    }
  }

  if (passed === 0 && failed === 0) {
    return { status: 'NO_MATCH', passed: 0, failed: 0, files: [] };
  }
  return {
    status: failed === 0 ? 'PASS' : 'FAIL',
    passed,
    failed,
    files: [...matchedFiles].sort(),
  };
}

async function main() {
  await fs.mkdir(REVIEW_PACK_DIR, { recursive: true });

  const unitJsonPath = path.join(REVIEW_PACK_DIR, 'unit-results.json');
  const rlsJsonPath = path.join(REVIEW_PACK_DIR, 'rls-results.json');

  // 1. No-stubs gate
  const noStubs = runCommand('pnpm', ['verify:no-stubs']);

  // 2. Unit test suite (JSON reporter)
  // Default to local erp_app_user test DB if caller hasn't provided TEST_DATABASE_URL
  const localTestDbUrl =
    process.env.TEST_DATABASE_URL ||
    'postgresql://erp_app_user:erp_app_test_pw@localhost:5432/salvage_erp_test?pgbouncer=true';
  const localDirectUrl =
    process.env.DIRECT_URL && process.env.DIRECT_URL.includes('localhost')
      ? process.env.DIRECT_URL
      : 'postgresql://postgres:postgres@localhost:5432/salvage_erp_test';

  const testEnv = {
    DATABASE_URL: localTestDbUrl,
    TEST_DATABASE_URL: localTestDbUrl,
    DIRECT_URL: localDirectUrl,
  };

  const unitRun = runCommand(
    'pnpm',
    [
      'exec',
      'vitest',
      'run',
      'src',
      '--exclude',
      '**/.ai-worktrees/**',
      '--testTimeout=30000',
      '--reporter=json',
      `--outputFile=${unitJsonPath}`,
    ],
    testEnv,
  );

  // 3. Live erp_app_user RLS suite (JSON reporter)
  const rlsRun = runCommand(
    'pnpm',
    [
      'exec',
      'vitest',
      'run',
      'src/infrastructure/db/__tests__/rls.integration.test.ts',
      '--exclude',
      '**/.ai-worktrees/**',
      '--reporter=json',
      `--outputFile=${rlsJsonPath}`,
    ],
    { ...testEnv, VITEST_INCLUDE_RLS: '1' },
  );

  const [unitReport, rlsReport] = await Promise.all([
    readJsonSafe(unitJsonPath),
    readJsonSafe(rlsJsonPath),
  ]);

  const unitTotals = unitReport
    ? `${unitReport.numPassedTests}/${unitReport.numTotalTests} passed (${unitReport.numFailedTests} failed)`
    : `exit=${unitRun.status}`;
  const rlsTotals = rlsReport
    ? `${rlsReport.numPassedTests}/${rlsReport.numTotalTests} passed (${rlsReport.numFailedTests} failed)`
    : `exit=${rlsRun.status}`;

  const rows = [];
  for (const spec of INVARIANT_SPECS) {
    const unitMatch = summarizeSuiteMatches(unitReport, spec.unitPatterns, false);
    const rlsMatch = summarizeSuiteMatches(rlsReport, spec.rlsPatterns, true);
    const fileList = [...new Set([...unitMatch.files, ...rlsMatch.files])].map((f) => `\`${path.basename(f)}\``);

    const fmt = (m) =>
      m.status === 'PASS'
        ? `PASS (${m.passed})`
        : m.status === 'FAIL'
          ? `FAIL (${m.passed}/${m.passed + m.failed})`
          : m.status;

    rows.push(
      `| \`${spec.id}\` | ${spec.description} | ${fmt(unitMatch)} | ${fmt(rlsMatch)} | ${
        noStubs.ok ? 'PASS' : 'FAIL'
      } | ${fileList.join(', ') || '—'} |`,
    );
  }

  const matrixMd = [
    '# Behavioral Invariant Matrix',
    '',
    '> Generated by `scripts/generate-invariant-matrix.mjs` (`pnpm review:matrix`).',
    '',
    `- **\`pnpm verify:no-stubs\`:** ${noStubs.ok ? 'PASS' : 'FAIL'}`,
    `- **\`pnpm test:unit\`:** ${unitRun.ok ? 'PASS' : 'FAIL'} — ${unitTotals}`,
    `- **\`pnpm test:db-rls\` (\`erp_app_user\` \`NOBYPASSRLS\`):** ${rlsRun.ok ? 'PASS' : 'FAIL'} — ${rlsTotals}`,
    '',
    '| Invariant / Requirement | Scope | Unit Suite | Live RLS (`erp_app_user`) | No-Stubs | Test Files |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');

  const outPath = path.join(REVIEW_PACK_DIR, 'INVARIANT-MATRIX.md');
  await fs.writeFile(outPath, matrixMd, 'utf8');

  // Append Route Security Matrix + Invariant Matrix to $GITHUB_STEP_SUMMARY when running in GitHub Actions
  if (process.env.GITHUB_STEP_SUMMARY) {
    let routeMatrixSection = '';
    try {
      routeMatrixSection = await fs.readFile(
        path.join(REVIEW_PACK_DIR, 'route-security-matrix.md'),
        'utf8',
      );
    } catch {
      // Optional if review:system-map wasn't run before review:matrix
    }
    const summaryPayload = [routeMatrixSection, '', matrixMd, ''].filter(Boolean).join('\n');
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summaryPayload, 'utf8');
  }

  console.log(
    `[review:matrix] Wrote review-pack/INVARIANT-MATRIX.md (no-stubs=${noStubs.ok ? 'PASS' : 'FAIL'}, unit=${unitTotals}, rls=${rlsTotals}).`,
  );

  if (!noStubs.ok || !unitRun.ok || !rlsRun.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[review:matrix] Fatal error:', err);
  process.exit(1);
});
