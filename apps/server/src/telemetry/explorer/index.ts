// Data explorer: a SELECT-only SQL dialect over telemetry and on-call data. runSqlQuery is the seam
// for other modules (notebooks, dashboards, reports, monitors).
export {
  runSqlQuery,
  explorerErrorBody,
  ExplorerError,
  NIL_UUID,
  type QuerySource,
  type SqlQueryOptions,
  type SqlQueryResult,
  type SqlQueryStats,
  type SqlResultColumn,
} from './execute';
export { compileSql, type CompiledQuery, type CompileOptions } from './compiler';
export { SqlError } from './lexer';
export { TABLES, visibleTables } from './catalog';
export { FUNCTIONS } from './functions';
