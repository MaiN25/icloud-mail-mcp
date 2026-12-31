/**
 * Token budget gate for the published tool surface. Builds the MCP server in memory (no network),
 * lists its tools through the SDK client, and fails when a description or the whole surface is too big.
 * Estimate: ceil(chars / 3.5), which overcounts for English prose, so the real cost stays under it.
 */
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp.js';

export const DESCRIPTION_MAX_TOKENS = 80;
export const TOTAL_MAX_TOKENS = 1000;

export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

export interface BudgetReport {
  rows: Array<{ name: string; descriptionTokens: number; toolTokens: number }>;
  instructionsTokens: number;
  totalTokens: number;
  failures: string[];
}

export async function measureBudget(): Promise<BudgetReport> {
  const server = buildMcpServer({ host: '127.0.0.1', port: 1, secure: false, user: 'budget', pass: 'budget' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'token-budget', version: '1.0.0' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const listed = await client.listTools();
    const instructions = client.getInstructions() ?? '';
    const rows = listed.tools.map(t => ({
      name: t.name,
      descriptionTokens: estimateTokens(t.description ?? ''),
      toolTokens: estimateTokens(JSON.stringify(t))
    }));
    const instructionsTokens = estimateTokens(instructions);
    const totalTokens = estimateTokens(JSON.stringify(listed) + instructions);
    const failures = rows
      .filter(r => r.descriptionTokens > DESCRIPTION_MAX_TOKENS)
      .map(r => `${r.name}: description is ${r.descriptionTokens} tokens (max ${DESCRIPTION_MAX_TOKENS})`);
    if (totalTokens > TOTAL_MAX_TOKENS) failures.push(`listTools plus instructions is ${totalTokens} tokens (max ${TOTAL_MAX_TOKENS})`);
    return { rows, instructionsTokens, totalTokens, failures };
  } finally {
    await client.close();
    await server.close();
  }
}

export function formatReport(r: BudgetReport): string {
  const line = (a: string, b: string | number, c: string | number) => `${a.padEnd(22)}${String(b).padStart(14)}${String(c).padStart(12)}`;
  return [
    line('tool', 'description', 'whole tool'),
    ...r.rows.map(x => line(x.name, `${x.descriptionTokens}/${DESCRIPTION_MAX_TOKENS}`, x.toolTokens)),
    line('server instructions', '', r.instructionsTokens),
    line('total', '', `${r.totalTokens}/${TOTAL_MAX_TOKENS}`)
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await measureBudget();
  console.log(formatReport(report));
  if (report.failures.length) {
    console.error(`\nToken budget exceeded:\n- ${report.failures.join('\n- ')}`);
    process.exit(1);
  }
  console.log('\nToken budget OK');
}
