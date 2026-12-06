import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as rootBarrel from '../../index';
import * as cannabisBarrel from '../index';

describe('cannabis domain barrel exports & zero-DB/UI boundary audit', () => {
  it('re-exports cannabis calculators from both src/core/domain/cannabis and src/core/domain', () => {
    expect(typeof cannabisBarrel.assertMotherEligibleForPropagation).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.assertCanopyWithinMicroLimit).toBe('function');
    expect(typeof cannabisBarrel.assertProductionRunFinalizable).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.assertMicroProcessingWithinCap).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.assertCannabisDestructionValid).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.assertProductEligibleForRelease).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.projectCtlsMonthlyReconciliation).toBe(
      'function',
    );
    expect(typeof cannabisBarrel.projectCraB300MonthlyReturn).toBe('function');

    expect(rootBarrel.assertMotherEligibleForPropagation).toBe(
      cannabisBarrel.assertMotherEligibleForPropagation,
    );
    expect(rootBarrel.projectCtlsMonthlyReconciliation).toBe(
      cannabisBarrel.projectCtlsMonthlyReconciliation,
    );
    expect(rootBarrel.projectCraB300MonthlyReturn).toBe(
      cannabisBarrel.projectCraB300MonthlyReturn,
    );
  });

  it('maintains zero DB, UI, filesystem, network, or non-deterministic clock dependencies', () => {
    const cannabisDir = join(__dirname, '..');
    const files = readdirSync(cannabisDir).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'b2b-wholesale-order.ts',
      'ctls-and-b300-calculators.ts',
      'destruction-and-release.ts',
      'index.ts',
      'mother-and-canopy.ts',
      'production-mass-balance.ts',
    ]);

    const bannedPatterns = [
      /from\s+['"]@prisma\/client['"]/,
      /policy-loader/,
      /node:fs/,
      /node:http/,
      /src\/infrastructure/,
      /next\//,
      /react/,
      /Date\.now\(/,
      /Math\.random\(/,
    ];

    for (const file of files) {
      const content = readFileSync(join(cannabisDir, file), 'utf8');
      const withoutTypeImports = content.replace(
        /import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"];?/g,
        '',
      );
      for (const pattern of bannedPatterns) {
        expect(
          withoutTypeImports,
          `Boundary violation (${String(pattern)}) in cannabis/${file}`,
        ).not.toMatch(pattern);
      }
    }
  });
});
