import { describe, expect, it } from 'vitest';
import { DESCRIPTION_MAX_TOKENS, estimateTokens, formatReport, measureBudget, TOTAL_MAX_TOKENS } from '../scripts/token-budget.js';

describe('token budget', () => {
  it('estimates conservatively at 3.5 characters a token, rounding up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('a'.repeat(7))).toBe(2);
    expect(estimateTokens('a'.repeat(8))).toBe(3);
  });

  it('keeps every description and the whole tool list within budget', async () => {
    const report = await measureBudget();
    expect(report.failures).toEqual([]);
    expect(report.rows.map(r => r.name).sort()).toEqual(['get_message', 'list_folders', 'search_messages']);
    for (const r of report.rows) expect(r.descriptionTokens).toBeLessThanOrEqual(DESCRIPTION_MAX_TOKENS);
    expect(report.instructionsTokens).toBeGreaterThan(0);
    expect(report.totalTokens).toBeLessThanOrEqual(TOTAL_MAX_TOKENS);
    expect(report.totalTokens).toBeGreaterThan(report.rows.reduce((n, r) => n + r.toolTokens, 0));
    const table = formatReport(report);
    expect(table).toContain('search_messages');
    expect(table).toContain(`${report.totalTokens}/${TOTAL_MAX_TOKENS}`);
  });
});
