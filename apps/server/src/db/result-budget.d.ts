export const DB_RESULT_LIMIT: string;
export function databaseMemory(): number;
export function databaseResultBudget(): number;
export function rowBytes(value: unknown, remaining?: number, depth?: number): number;
export function queryName(sql: string, name?: string): string;
export function resultLimitError(): Error & { code: string; statusCode: number };
export function checkResult(rows: unknown[], sql: string, limit?: number, report?: (query: string, rows: number, bytes: number, limit: number) => void): void;
