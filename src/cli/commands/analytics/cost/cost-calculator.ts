/**
 * The cost formula lives in src/utils/cost-calculator.ts so the Claude statusline plugin can use it
 * without depending on the CLI command layer. This re-export keeps the report's import path.
 */
export * from '@/utils/cost-calculator.js';
