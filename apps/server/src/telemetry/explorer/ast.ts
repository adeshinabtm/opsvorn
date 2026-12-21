// AST of the Data explorer SQL dialect. Every node keeps `pos`, the offset of its first token, so
// that the compiler can report errors at the right place.

export type Expr =
  | { k: 'lit'; pos: number; value: string | number | boolean | null; raw?: string }
  | { k: 'param'; pos: number; name: string }
  | { k: 'col'; pos: number; table?: string; name: string }
  | { k: 'star'; pos: number; table?: string }
  | { k: 'unary'; pos: number; op: '-' | '+' | 'not'; e: Expr }
  | { k: 'bin'; pos: number; op: BinOp; l: Expr; r: Expr }
  | { k: 'is'; pos: number; e: Expr; not: boolean; what: 'null' | 'true' | 'false' }
  | { k: 'distinctfrom'; pos: number; l: Expr; r: Expr; not: boolean }
  | { k: 'in'; pos: number; e: Expr; not: boolean; list?: Expr[]; sub?: Query }
  | { k: 'between'; pos: number; e: Expr; not: boolean; lo: Expr; hi: Expr }
  | { k: 'like'; pos: number; e: Expr; not: boolean; op: 'like' | 'ilike'; pattern: Expr }
  | { k: 'case'; pos: number; operand?: Expr; whens: Array<{ when: Expr; then: Expr }>; else?: Expr }
  | { k: 'cast'; pos: number; e: Expr; type: TypeName }
  | { k: 'fn'; pos: number; name: string; args: Expr[]; distinct: boolean; star: boolean; filter?: Expr; over?: WindowSpec; withinGroup?: OrderItem[] }
  | { k: 'extract'; pos: number; field: string; fieldPos: number; e: Expr }
  | { k: 'subscript'; pos: number; e: Expr; key: Expr }
  | { k: 'typed'; pos: number; type: 'interval' | 'timestamp' | 'date'; value: string }
  | { k: 'now'; pos: number; what: 'now' | 'date' };

export type BinOp = 'or' | 'and' | '=' | '<>' | '<' | '<=' | '>' | '>=' | '+' | '-' | '*' | '/' | '%' | '||';

export type TypeName = 'number' | 'integer' | 'text' | 'boolean' | 'timestamp' | 'date' | 'interval' | 'json';

export interface OrderItem {
  e: Expr;
  desc: boolean;
  nulls?: 'first' | 'last';
}

export interface WindowSpec {
  pos: number;
  partitionBy: Expr[];
  orderBy: OrderItem[];
  frame?: { unit: 'rows' | 'range'; start: FrameBound; end: FrameBound };
}

export type FrameBound = { kind: 'unbounded_preceding' | 'unbounded_following' | 'current_row' } | { kind: 'preceding' | 'following'; n: number };

export interface SelectItem {
  e: Expr;
  alias?: string;
  aliasPos?: number;
}

export type FromItem =
  | { k: 'table'; pos: number; schema?: string; name: string; alias?: string }
  | { k: 'subquery'; pos: number; query: Query; alias: string };

export interface Join {
  pos: number;
  kind: 'inner' | 'left';
  item: FromItem;
  on: Expr;
}

export interface SelectCore {
  k: 'select';
  pos: number;
  distinct: boolean;
  items: SelectItem[];
  from?: FromItem;
  joins: Join[];
  where?: Expr;
  groupBy: Expr[];
  having?: Expr;
}

export interface Cte {
  pos: number;
  name: string;
  columns?: string[];
  query: Query;
}

export interface Query {
  k: 'query';
  pos: number;
  ctes: Cte[];
  /** Members of the UNION ALL chain (one for a plain SELECT). */
  members: Array<SelectCore | Query>;
  orderBy: OrderItem[];
  limit?: Expr;
  offset?: Expr;
}
