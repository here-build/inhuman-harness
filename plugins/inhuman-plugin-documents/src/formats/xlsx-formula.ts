export type FormulaScalar = string | number | boolean | null;

export class FormulaErrorValue {
  readonly code: string;
  constructor(code: string) {
    this.code = code;
  }
}

export type FormulaEvalValue = FormulaScalar | FormulaErrorValue;

export type FormulaWorkbookContext = {
  readonly resolveCell: (sheetName: string, row: number, col: number, depth?: number) => FormulaEvalValue;
};

const MAX_FORMULA_DEPTH = 64;
const MAX_RANGE_CELLS = 200_000;
const activeDepthByCtx = new WeakMap<FormulaWorkbookContext, number>();

function resolveWithDepth(
  ctx: FormulaWorkbookContext,
  sheetName: string,
  row: number,
  col: number,
  nextDepth: number,
): FormulaEvalValue {
  if (nextDepth > MAX_FORMULA_DEPTH) {
    return new FormulaErrorValue("#REF!");
  }
  const prev = activeDepthByCtx.get(ctx);
  activeDepthByCtx.set(ctx, nextDepth);
  try {
    return ctx.resolveCell(sheetName, row, col, nextDepth);
  } finally {
    if (prev === undefined) {
      activeDepthByCtx.delete(ctx);
    } else {
      activeDepthByCtx.set(ctx, prev);
    }
  }
}

export function parseCellRefCoords(ref: string): { readonly col: number; readonly row: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim());
  if (!m) return null;
  const colLetters = m[1]!.toUpperCase();
  const row = Number(m[2]);
  if (!Number.isInteger(row) || row < 1 || row > 1_048_576) return null;
  let col = 0;
  for (let i = 0; i < colLetters.length; i += 1) {
    col = col * 26 + (colLetters.charCodeAt(i) - 64);
  }
  if (col < 1 || col > 16_384) return null;
  return { col, row };
}

export function formatCellRefCoords(row: number, col: number): string {
  let c = col;
  let letters = "";
  while (c > 0) {
    const rem = (c - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    c = Math.floor((c - 1) / 26);
  }
  return `${letters}${row}`;
}

type Token =
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "error"; readonly value: string }
  | { readonly type: "ident"; readonly value: string }
  | { readonly type: "sheet"; readonly value: string }
  | { readonly type: "op"; readonly value: string }
  | { readonly type: "punct"; readonly value: "(" | ")" | "," | ";" | ":" | "%" };

const ERROR_LIT_RE = /#(?:DIV\/0!|N\/A|VALUE!|REF!|NUM!|NAME\?|NULL!)/iy;
const NUMBER_LIT_RE = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENT_RE = /[$A-Za-z_\p{L}][$A-Za-z0-9_.\p{L}]*/uy;

function tokenizeFormula(formula: string): Token[] {
  const src = formula.trim().startsWith("=") ? formula.trim().slice(1) : formula.trim();
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // String literal "..." with "" escape
    if (ch === '"') {
      i += 1;
      let str = "";
      while (i < n) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
            str += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          str += src[i];
          i += 1;
        }
      }
      tokens.push({ type: "string", value: str });
      continue;
    }

    // Quoted sheet name 'Sheet ''Name'''!
    if (ch === "'") {
      i += 1;
      let sheet = "";
      while (i < n) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            sheet += "'";
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          sheet += src[i];
          i += 1;
        }
      }
      if (src[i] === "!") {
        i += 1;
        tokens.push({ type: "sheet", value: sheet });
        continue;
      }
      tokens.push({ type: "ident", value: sheet });
      continue;
    }

    // Error literal #DIV/0!, #VALUE!, #NAME?, #N/A, #REF!, #NUM!, #NULL!
    if (ch === "#") {
      ERROR_LIT_RE.lastIndex = i;
      const m = ERROR_LIT_RE.exec(src);
      if (m) {
        tokens.push({ type: "error", value: m[0].toUpperCase() });
        i += m[0].length;
        continue;
      }
    }

    // Two-char comparison operators
    const two = src.slice(i, i + 2);
    if (two === "<>" || two === "<=" || two === ">=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    // Single-char punctuation & operators
    if (ch === "(" || ch === ")" || ch === "," || ch === ";" || ch === ":" || ch === "%") {
      tokens.push({ type: "punct", value: ch });
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^" || ch === "&" || ch === "=" || ch === "<" || ch === ">") {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(src[i + 1]!))) {
      NUMBER_LIT_RE.lastIndex = i;
      const m = NUMBER_LIT_RE.exec(src);
      if (m) {
        tokens.push({ type: "number", value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
    }

    // Identifier / cell ref / unquoted sheet prefix (Sheet!...)
    IDENT_RE.lastIndex = i;
    const identMatch = IDENT_RE.exec(src);
    if (identMatch) {
      const word = identMatch[0];
      i += word.length;
      if (src[i] === "!") {
        i += 1;
        tokens.push({ type: "sheet", value: word });
      } else {
        tokens.push({ type: "ident", value: word });
      }
      continue;
    }

    // Unrecognized character: fail safely as #VALUE!
    tokens.push({ type: "error", value: "#VALUE!" });
    i += 1;
  }

  return tokens;
}

type AstNode =
  | { readonly kind: "literal"; readonly value: FormulaEvalValue }
  | { readonly kind: "cell"; readonly sheet: string | null; readonly ref: string }
  | { readonly kind: "range"; readonly sheet: string | null; readonly startRef: string; readonly endRef: string }
  | { readonly kind: "unary"; readonly op: "+" | "-" | "%"; readonly operand: AstNode }
  | { readonly kind: "binary"; readonly op: string; readonly left: AstNode; readonly right: AstNode }
  | { readonly kind: "call"; readonly name: string; readonly args: readonly AstNode[] };

class FormulaParser {
  private readonly tokens: readonly Token[];
  private pos = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token | undefined {
    const t = this.tokens[this.pos];
    this.pos += 1;
    return t;
  }

  parse(): AstNode {
    if (this.tokens.length === 0) return { kind: "literal", value: null };
    return this.parseComparison();
  }

  private parseComparison(): AstNode {
    let left = this.parseConcat();
    while (true) {
      const t = this.peek();
      if (t?.type === "op" && (t.value === "=" || t.value === "<>" || t.value === "<" || t.value === "<=" || t.value === ">" || t.value === ">=")) {
        this.consume();
        const right = this.parseConcat();
        left = { kind: "binary", op: t.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseConcat(): AstNode {
    let left = this.parseAdditive();
    while (true) {
      const t = this.peek();
      if (t?.type === "op" && t.value === "&") {
        this.consume();
        const right = this.parseAdditive();
        left = { kind: "binary", op: "&", left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative();
    while (true) {
      const t = this.peek();
      if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
        this.consume();
        const right = this.parseMultiplicative();
        left = { kind: "binary", op: t.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): AstNode {
    let left = this.parsePower();
    while (true) {
      const t = this.peek();
      if (t?.type === "op" && (t.value === "*" || t.value === "/")) {
        this.consume();
        const right = this.parsePower();
        left = { kind: "binary", op: t.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parsePower(): AstNode {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (t?.type === "op" && t.value === "^") {
        this.consume();
        const right = this.parseUnary();
        left = { kind: "binary", op: "^", left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): AstNode {
    const t = this.peek();
    if (t?.type === "op" && (t.value === "+" || t.value === "-")) {
      this.consume();
      return { kind: "unary", op: t.value, operand: this.parseUnary() };
    }
    let node = this.parsePrimary();
    while (this.peek()?.type === "punct" && this.peek()?.value === "%") {
      this.consume();
      node = { kind: "unary", op: "%", operand: node };
    }
    return node;
  }

  private parsePrimary(): AstNode {
    const t = this.consume();
    if (!t) return { kind: "literal", value: new FormulaErrorValue("#VALUE!") };

    if (t.type === "number") return { kind: "literal", value: t.value };
    if (t.type === "string") return { kind: "literal", value: t.value };
    if (t.type === "error") return { kind: "literal", value: new FormulaErrorValue(t.value) };

    if (t.type === "punct" && t.value === "(") {
      const inner = this.parseComparison();
      if (this.peek()?.type === "punct" && this.peek()?.value === ")") this.consume();
      return inner;
    }

    if (t.type === "sheet") {
      const next = this.consume();
      if (next?.type !== "ident") return { kind: "literal", value: new FormulaErrorValue("#REF!") };
      if (this.peek()?.type === "punct" && this.peek()?.value === ":") {
        this.consume();
        const endTok = this.consume();
        if (endTok?.type === "ident") {
          return { kind: "range", sheet: t.value, startRef: next.value, endRef: endTok.value };
        }
        if (endTok?.type === "sheet") {
          if (endTok.value.toLowerCase() !== t.value.toLowerCase()) {
            return { kind: "literal", value: new FormulaErrorValue("#REF!") };
          }
          const endRefTok = this.consume();
          if (endRefTok?.type === "ident") {
            return { kind: "range", sheet: t.value, startRef: next.value, endRef: endRefTok.value };
          }
        }
        return { kind: "literal", value: new FormulaErrorValue("#REF!") };
      }
      return { kind: "cell", sheet: t.value, ref: next.value };
    }

    if (t.type === "ident") {
      if (this.peek()?.type === "punct" && this.peek()?.value === "(") {
        this.consume(); // (
        const args: AstNode[] = [];
        if (!(this.peek()?.type === "punct" && this.peek()?.value === ")")) {
          while (true) {
            const p = this.peek();
            if (!p) break;
            if (p.type === "punct" && (p.value === "," || p.value === ";")) {
              args.push({ kind: "literal", value: null });
              this.consume();
              continue;
            }
            if (p.type === "punct" && p.value === ")") break;
            args.push(this.parseComparison());
            const sep = this.peek();
            if (sep?.type === "punct" && (sep.value === "," || sep.value === ";")) {
              this.consume();
              if (this.peek()?.type === "punct" && this.peek()?.value === ")") {
                args.push({ kind: "literal", value: null });
                break;
              }
            } else {
              break;
            }
          }
        }
        if (this.peek()?.type === "punct" && this.peek()?.value === ")") this.consume();
        return { kind: "call", name: t.value.toUpperCase(), args };
      }

      if (this.peek()?.type === "punct" && this.peek()?.value === ":") {
        this.consume();
        const endTok = this.consume();
        if (endTok?.type === "ident") {
          return { kind: "range", sheet: null, startRef: t.value, endRef: endTok.value };
        }
        return { kind: "literal", value: new FormulaErrorValue("#REF!") };
      }

      const upper = t.value.toUpperCase();
      if (upper === "TRUE") return { kind: "literal", value: true };
      if (upper === "FALSE") return { kind: "literal", value: false };
      if (parseCellRefCoords(t.value) !== null) {
        return { kind: "cell", sheet: null, ref: t.value };
      }
      return { kind: "literal", value: new FormulaErrorValue("#NAME?") };
    }

    return { kind: "literal", value: new FormulaErrorValue("#VALUE!") };
  }
}

function isErr(val: unknown): val is FormulaErrorValue {
  return val instanceof FormulaErrorValue;
}

function toNumber(val: FormulaEvalValue): number | FormulaErrorValue {
  if (isErr(val)) return val;
  if (val === null) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : new FormulaErrorValue("#NUM!");
  if (typeof val === "boolean") return val ? 1 : 0;
  const trimmed = val.trim();
  if (trimmed === "") return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : new FormulaErrorValue("#VALUE!");
}

function toText(val: FormulaEvalValue): string | FormulaErrorValue {
  if (isErr(val)) return val;
  if (val === null) return "";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "number") return String(val);
  return val;
}

function toBool(val: FormulaEvalValue): boolean | FormulaErrorValue {
  if (isErr(val)) return val;
  if (val === null) return false;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const upper = val.trim().toUpperCase();
  if (upper === "TRUE") return true;
  if (upper === "FALSE") return false;
  return new FormulaErrorValue("#VALUE!");
}

function compareScalars(a: FormulaScalar, b: FormulaScalar): number {
  if (a === null && b === null) return 0;
  const na = a === null ? 0 : a;
  const nb = b === null ? 0 : b;
  if (typeof na === "number" && typeof nb === "number") {
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (typeof na === "string" && typeof nb === "string") {
    const la = na.toLowerCase();
    const lb = nb.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  }
  if (typeof na === "boolean" && typeof nb === "boolean") {
    return na === nb ? 0 : na ? 1 : -1;
  }
  // Excel type ordering: number < string < boolean
  const rank = (v: string | number | boolean): number => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2);
  return rank(na) - rank(nb);
}

function getRangeBounds(
  sheet: string | null,
  currentSheet: string,
  startRef: string,
  endRef: string,
): { readonly sheetName: string; readonly r1: number; readonly c1: number; readonly r2: number; readonly c2: number } | null {
  const start = parseCellRefCoords(startRef);
  const end = parseCellRefCoords(endRef);
  if (!start || !end) return null;
  const r1 = Math.min(start.row, end.row);
  const r2 = Math.max(start.row, end.row);
  const c1 = Math.min(start.col, end.col);
  const c2 = Math.max(start.col, end.col);
  if ((r2 - r1 + 1) * (c2 - c1 + 1) > MAX_RANGE_CELLS) return null;
  return { sheetName: sheet ?? currentSheet, r1, c1, r2, c2 };
}

function collectRangeValues(
  node: AstNode,
  currentSheet: string,
  ctx: FormulaWorkbookContext,
  depth: number,
): FormulaEvalValue[] {
  if (node.kind === "range") {
    const bounds = getRangeBounds(node.sheet, currentSheet, node.startRef, node.endRef);
    if (!bounds) return [new FormulaErrorValue("#REF!")];
    const out: FormulaEvalValue[] = [];
    for (let r = bounds.r1; r <= bounds.r2; r += 1) {
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        out.push(resolveWithDepth(ctx, bounds.sheetName, r, c, depth + 1));
      }
    }
    return out;
  }
  return [evalAst(node, currentSheet, ctx, depth + 1)];
}

function collectRangeMatrix(
  node: AstNode,
  currentSheet: string,
  ctx: FormulaWorkbookContext,
  depth: number,
): FormulaEvalValue[][] {
  if (node.kind === "range") {
    const bounds = getRangeBounds(node.sheet, currentSheet, node.startRef, node.endRef);
    if (!bounds) return [[new FormulaErrorValue("#REF!")]];
    const rows: FormulaEvalValue[][] = [];
    for (let r = bounds.r1; r <= bounds.r2; r += 1) {
      const row: FormulaEvalValue[] = [];
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        row.push(resolveWithDepth(ctx, bounds.sheetName, r, c, depth + 1));
      }
      rows.push(row);
    }
    return rows;
  }
  return [[evalAst(node, currentSheet, ctx, depth + 1)]];
}

function collectNumericArgs(
  args: readonly AstNode[],
  currentSheet: string,
  ctx: FormulaWorkbookContext,
  depth: number,
  options: { readonly includeTextAndBoolInCells?: boolean } = {},
): number[] | FormulaErrorValue {
  const nums: number[] = [];
  for (const arg of args) {
    if (arg.kind === "range") {
      for (const val of collectRangeValues(arg, currentSheet, ctx, depth)) {
        if (isErr(val)) return val;
        if (typeof val === "number") {
          nums.push(val);
        } else if (options.includeTextAndBoolInCells && val !== null) {
          if (typeof val === "boolean") nums.push(val ? 1 : 0);
          else if (typeof val === "string") nums.push(0);
        }
      }
    } else {
      const val = evalAst(arg, currentSheet, ctx, depth + 1);
      if (isErr(val)) return val;
      if (typeof val === "number") {
        nums.push(val);
      } else if (arg.kind === "cell") {
        if (options.includeTextAndBoolInCells && val !== null) {
          if (typeof val === "boolean") nums.push(val ? 1 : 0);
          else if (typeof val === "string") nums.push(0);
        }
      } else if (val !== null) {
        const coerced = toNumber(val);
        if (isErr(coerced)) return coerced;
        nums.push(coerced);
      }
    }
  }
  return nums;
}

function matchesCriteria(value: FormulaEvalValue, criteria: FormulaEvalValue): boolean {
  if (isErr(value) || isErr(criteria)) return false;
  if (typeof criteria === "string") {
    const m = /^(<=|>=|<>|=|<|>)(.*)$/.exec(criteria);
    if (m) {
      const op = m[1]!;
      const rawTarget = m[2]!;
      const numTarget = rawTarget.trim() !== "" ? Number(rawTarget) : Number.NaN;
      const target: FormulaScalar =
        Number.isFinite(numTarget) && rawTarget.trim() !== ""
          ? numTarget
          : rawTarget.toUpperCase() === "TRUE"
            ? true
            : rawTarget.toUpperCase() === "FALSE"
              ? false
              : rawTarget;
      if (value === null && target === "") return op === "=" || op === "<=" || op === ">=";
      const cmp = compareScalars(value, target);
      if (op === "=") return cmp === 0;
      if (op === "<>") return cmp !== 0;
      if (op === "<") return cmp < 0;
      if (op === "<=") return cmp <= 0;
      if (op === ">") return cmp > 0;
      return cmp >= 0;
    }
    if (criteria.includes("*") || criteria.includes("?")) {
      const escaped = criteria.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return new RegExp(`^${escaped}$`, "i").test(value === null ? "" : String(value));
    }
    if (value === null && criteria === "") return true;
  }
  return compareScalars(value, criteria) === 0;
}

function evalAst(node: AstNode, currentSheet: string, ctx: FormulaWorkbookContext, depth: number): FormulaEvalValue {
  if (depth > MAX_FORMULA_DEPTH) return new FormulaErrorValue("#REF!");

  switch (node.kind) {
    case "literal":
      return node.value;

    case "cell": {
      const coords = parseCellRefCoords(node.ref);
      if (!coords) return new FormulaErrorValue("#REF!");
      return resolveWithDepth(ctx, node.sheet ?? currentSheet, coords.row, coords.col, depth + 1);
    }

    case "range": {
      const vals = collectRangeValues(node, currentSheet, ctx, depth);
      return vals[0] ?? null;
    }

    case "unary": {
      const v = toNumber(evalAst(node.operand, currentSheet, ctx, depth + 1));
      if (isErr(v)) return v;
      if (node.op === "-") return -v;
      if (node.op === "%") return v / 100;
      return v;
    }

    case "binary": {
      const leftRaw = evalAst(node.left, currentSheet, ctx, depth + 1);
      if (isErr(leftRaw)) return leftRaw;
      const rightRaw = evalAst(node.right, currentSheet, ctx, depth + 1);
      if (isErr(rightRaw)) return rightRaw;

      if (node.op === "&") {
        const ls = toText(leftRaw);
        if (isErr(ls)) return ls;
        const rs = toText(rightRaw);
        if (isErr(rs)) return rs;
        return ls + rs;
      }

      if (node.op === "=" || node.op === "<>" || node.op === "<" || node.op === "<=" || node.op === ">" || node.op === ">=") {
        const cmp = compareScalars(leftRaw, rightRaw);
        if (node.op === "=") return cmp === 0;
        if (node.op === "<>") return cmp !== 0;
        if (node.op === "<") return cmp < 0;
        if (node.op === "<=") return cmp <= 0;
        if (node.op === ">") return cmp > 0;
        return cmp >= 0;
      }

      const ln = toNumber(leftRaw);
      if (isErr(ln)) return ln;
      const rn = toNumber(rightRaw);
      if (isErr(rn)) return rn;
      if (node.op === "+") return ln + rn;
      if (node.op === "-") return ln - rn;
      if (node.op === "*") return ln * rn;
      if (node.op === "/") return rn === 0 ? new FormulaErrorValue("#DIV/0!") : ln / rn;
      if (node.op === "^") {
        const res = ln ** rn;
        return Number.isFinite(res) ? res : new FormulaErrorValue("#NUM!");
      }
      return new FormulaErrorValue("#VALUE!");
    }

    case "call":
      return evalCall(node.name, node.args, currentSheet, ctx, depth + 1);
  }
}

function evalCall(
  name: string,
  args: readonly AstNode[],
  currentSheet: string,
  ctx: FormulaWorkbookContext,
  depth: number,
): FormulaEvalValue {
  const evalArg = (idx: number): FormulaEvalValue =>
    idx < args.length ? evalAst(args[idx]!, currentSheet, ctx, depth + 1) : null;

  switch (name) {
    case "TRUE":
      return true;
    case "FALSE":
      return false;
    case "PI":
      return Math.PI;
    case "NA":
      return new FormulaErrorValue("#N/A");

    case "IF": {
      const cond = toBool(evalArg(0));
      if (isErr(cond)) return cond;
      return cond ? evalArg(1) : args.length >= 3 ? evalArg(2) : false;
    }

    case "IFS": {
      for (let i = 0; i + 1 < args.length; i += 2) {
        const cond = toBool(evalArg(i));
        if (isErr(cond)) return cond;
        if (cond) return evalArg(i + 1);
      }
      return new FormulaErrorValue("#N/A");
    }

    case "IFERROR": {
      const v = evalArg(0);
      return isErr(v) ? evalArg(1) : v;
    }

    case "IFNA": {
      const v = evalArg(0);
      return isErr(v) && v.code === "#N/A" ? evalArg(1) : v;
    }

    case "NOT": {
      const b = toBool(evalArg(0));
      return isErr(b) ? b : !b;
    }

    case "AND": {
      let hasAny = false;
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          if (isErr(v)) return v;
          if (v === null) continue;
          const b = toBool(v);
          if (isErr(b)) return b;
          hasAny = true;
          if (!b) return false;
        }
      }
      return hasAny ? true : new FormulaErrorValue("#VALUE!");
    }

    case "OR": {
      let hasAny = false;
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          if (isErr(v)) return v;
          if (v === null) continue;
          const b = toBool(v);
          if (isErr(b)) return b;
          hasAny = true;
          if (b) return true;
        }
      }
      return hasAny ? false : new FormulaErrorValue("#VALUE!");
    }

    case "ISBLANK":
      return evalArg(0) === null;
    case "ISNUMBER":
      return typeof evalArg(0) === "number";
    case "ISTEXT":
      return typeof evalArg(0) === "string";
    case "ISNONTEXT":
      return typeof evalArg(0) !== "string";
    case "ISLOGICAL":
      return typeof evalArg(0) === "boolean";
    case "ISERROR":
      return isErr(evalArg(0));
    case "ISNA": {
      const v = evalArg(0);
      return isErr(v) && v.code === "#N/A";
    }
    case "N": {
      const v = evalArg(0);
      if (isErr(v)) return v;
      if (typeof v === "number") return v;
      if (typeof v === "boolean") return v ? 1 : 0;
      return 0;
    }
    case "T": {
      const v = evalArg(0);
      if (isErr(v)) return v;
      return typeof v === "string" ? v : "";
    }

    case "SUM": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      return nums.reduce((a, b) => a + b, 0);
    }

    case "SUMSQ": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      return nums.reduce((a, b) => a + b * b, 0);
    }

    case "PRODUCT": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      if (nums.length === 0) return 0;
      return nums.reduce((a, b) => a * b, 1);
    }

    case "SUMPRODUCT": {
      if (args.length === 0) return new FormulaErrorValue("#VALUE!");
      const arrays = args.map((arg) => collectRangeValues(arg, currentSheet, ctx, depth));
      const len = arrays[0]!.length;
      if (arrays.some((a) => a.length !== len)) return new FormulaErrorValue("#VALUE!");
      let sum = 0;
      for (let i = 0; i < len; i += 1) {
        let prod = 1;
        for (const arr of arrays) {
          const val = arr[i]!;
          if (isErr(val)) return val;
          prod *= typeof val === "number" ? val : 0;
        }
        sum += prod;
      }
      return sum;
    }

    case "AVERAGE":
    case "AVERAGEA": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth, {
        includeTextAndBoolInCells: name === "AVERAGEA",
      });
      if (isErr(nums)) return nums;
      if (nums.length === 0) return new FormulaErrorValue("#DIV/0!");
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    }

    case "MIN":
    case "MINA": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth, {
        includeTextAndBoolInCells: name === "MINA",
      });
      if (isErr(nums)) return nums;
      return nums.length === 0 ? 0 : Math.min(...nums);
    }

    case "MAX":
    case "MAXA": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth, {
        includeTextAndBoolInCells: name === "MAXA",
      });
      if (isErr(nums)) return nums;
      return nums.length === 0 ? 0 : Math.max(...nums);
    }

    case "COUNT": {
      let count = 0;
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          if (typeof v === "number") count += 1;
        }
      }
      return count;
    }

    case "COUNTA": {
      let count = 0;
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          if (v !== null) count += 1;
        }
      }
      return count;
    }

    case "COUNTBLANK": {
      let count = 0;
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          if (v === null || v === "") count += 1;
        }
      }
      return count;
    }

    case "COUNTIF": {
      const rangeVals = args[0] ? collectRangeValues(args[0], currentSheet, ctx, depth) : [];
      const criteria = evalArg(1);
      if (isErr(criteria)) return criteria;
      return rangeVals.filter((v) => matchesCriteria(v, criteria)).length;
    }

    case "SUMIF": {
      const rangeVals = args[0] ? collectRangeValues(args[0], currentSheet, ctx, depth) : [];
      const criteria = evalArg(1);
      if (isErr(criteria)) return criteria;
      const sumVals = args[2] ? collectRangeValues(args[2], currentSheet, ctx, depth) : rangeVals;
      let total = 0;
      for (let i = 0; i < rangeVals.length; i += 1) {
        if (matchesCriteria(rangeVals[i] ?? null, criteria)) {
          const val = sumVals[i];
          if (typeof val === "number") total += val;
        }
      }
      return total;
    }

    case "SUBTOTAL": {
      const fnCode = toNumber(evalArg(0));
      if (isErr(fnCode)) return fnCode;
      const code = Math.trunc(fnCode) % 100;
      const subArgs = args.slice(1);
      if (code === 1) return evalCall("AVERAGE", subArgs, currentSheet, ctx, depth + 1);
      if (code === 2) return evalCall("COUNT", subArgs, currentSheet, ctx, depth + 1);
      if (code === 3) return evalCall("COUNTA", subArgs, currentSheet, ctx, depth + 1);
      if (code === 4) return evalCall("MAX", subArgs, currentSheet, ctx, depth + 1);
      if (code === 5) return evalCall("MIN", subArgs, currentSheet, ctx, depth + 1);
      if (code === 6) return evalCall("PRODUCT", subArgs, currentSheet, ctx, depth + 1);
      if (code === 7) return evalCall("STDEV", subArgs, currentSheet, ctx, depth + 1);
      if (code === 8) return evalCall("STDEVP", subArgs, currentSheet, ctx, depth + 1);
      if (code === 9) return evalCall("SUM", subArgs, currentSheet, ctx, depth + 1);
      if (code === 10) return evalCall("VAR", subArgs, currentSheet, ctx, depth + 1);
      if (code === 11) return evalCall("VARP", subArgs, currentSheet, ctx, depth + 1);
      return new FormulaErrorValue("#VALUE!");
    }

    case "MEDIAN": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      if (nums.length === 0) return new FormulaErrorValue("#NUM!");
      const sorted = [...nums].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    }

    case "AVEDEV": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      if (nums.length === 0) return new FormulaErrorValue("#NUM!");
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      return nums.reduce((a, b) => a + Math.abs(b - mean), 0) / nums.length;
    }

    case "DEVSQ": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      if (nums.length === 0) return 0;
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      return nums.reduce((a, b) => a + (b - mean) ** 2, 0);
    }

    case "VAR":
    case "VAR.S":
    case "VARP":
    case "VAR.P":
    case "STDEV":
    case "STDEV.S":
    case "STDEVP":
    case "STDEV.P": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      const isPop = name.endsWith("P");
      if (nums.length === 0 || (!isPop && nums.length < 2)) return new FormulaErrorValue("#DIV/0!");
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      const sumSq = nums.reduce((a, b) => a + (b - mean) ** 2, 0);
      const variance = sumSq / (isPop ? nums.length : nums.length - 1);
      return name.startsWith("VAR") ? variance : Math.sqrt(variance);
    }

    case "LARGE":
    case "SMALL": {
      const vals = args[0] ? collectRangeValues(args[0], currentSheet, ctx, depth) : [];
      const k = toNumber(evalArg(1));
      if (isErr(k)) return k;
      const nums: number[] = [];
      for (const v of vals) {
        if (isErr(v)) return v;
        if (typeof v === "number") nums.push(v);
      }
      const idx = Math.trunc(k) - 1;
      if (idx < 0 || idx >= nums.length) return new FormulaErrorValue("#NUM!");
      const sorted = [...nums].sort((a, b) => (name === "LARGE" ? b - a : a - b));
      return sorted[idx]!;
    }

    case "MODE":
    case "MODE.SNGL": {
      const nums = collectNumericArgs(args, currentSheet, ctx, depth);
      if (isErr(nums)) return nums;
      const counts = new Map<number, number>();
      let bestNum: number | null = null;
      let bestCount = 1;
      for (const num of nums) {
        const next = (counts.get(num) ?? 0) + 1;
        counts.set(num, next);
        if (next > bestCount) {
          bestCount = next;
          bestNum = num;
        }
      }
      return bestNum ?? new FormulaErrorValue("#N/A");
    }

    case "ABS": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : Math.abs(n);
    }
    case "SIGN": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : n > 0 ? 1 : n < 0 ? -1 : 0;
    }
    case "INT": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : Math.floor(n);
    }
    case "TRUNC": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const digits = args.length >= 2 ? toNumber(evalArg(1)) : 0;
      if (isErr(digits)) return digits;
      const factor = 10 ** Math.trunc(digits);
      return Math.trunc(n * factor) / factor;
    }
    case "ROUND":
    case "ROUNDUP":
    case "ROUNDDOWN": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const digits = args.length >= 2 ? toNumber(evalArg(1)) : 0;
      if (isErr(digits)) return digits;
      const factor = 10 ** Math.trunc(digits);
      const scaled = n * factor;
      if (name === "ROUND") {
        const res = (n >= 0 ? Math.round(scaled) : -Math.round(-scaled)) / factor;
        return Object.is(res, -0) ? 0 : res;
      }
      if (name === "ROUNDUP") {
        return (n >= 0 ? Math.ceil(scaled) : -Math.ceil(-scaled)) / factor;
      }
      return Math.trunc(scaled) / factor;
    }
    case "CEILING": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const sig = args.length >= 2 ? toNumber(evalArg(1)) : 1;
      if (isErr(sig)) return sig;
      if (sig === 0) return 0;
      if (n > 0 && sig < 0) return new FormulaErrorValue("#NUM!");
      return Math.ceil(n / sig) * sig;
    }
    case "FLOOR": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const sig = args.length >= 2 ? toNumber(evalArg(1)) : 1;
      if (isErr(sig)) return sig;
      if (sig === 0) return new FormulaErrorValue("#DIV/0!");
      if (n > 0 && sig < 0) return new FormulaErrorValue("#NUM!");
      return Math.floor(n / sig) * sig;
    }
    case "MOD": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const d = toNumber(evalArg(1));
      if (isErr(d)) return d;
      if (d === 0) return new FormulaErrorValue("#DIV/0!");
      return n - d * Math.floor(n / d);
    }
    case "POWER": {
      const a = toNumber(evalArg(0));
      if (isErr(a)) return a;
      const b = toNumber(evalArg(1));
      if (isErr(b)) return b;
      const res = a ** b;
      return Number.isFinite(res) ? res : new FormulaErrorValue("#NUM!");
    }
    case "SQRT": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      return n < 0 ? new FormulaErrorValue("#NUM!") : Math.sqrt(n);
    }
    case "EVEN": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      if (n === 0) return 0;
      const s = n >= 0 ? 1 : -1;
      return s * Math.ceil(Math.abs(n) / 2) * 2;
    }
    case "ODD": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      if (n === 0) return 1;
      const s = n >= 0 ? 1 : -1;
      let v = Math.ceil(Math.abs(n));
      if (v % 2 === 0) v += 1;
      return s * v;
    }
    case "LN": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      return n <= 0 ? new FormulaErrorValue("#NUM!") : Math.log(n);
    }
    case "LOG10": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      return n <= 0 ? new FormulaErrorValue("#NUM!") : Math.log10(n);
    }
    case "LOG": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const base = args.length >= 2 ? toNumber(evalArg(1)) : 10;
      if (isErr(base)) return base;
      if (n <= 0 || base <= 0 || base === 1) return new FormulaErrorValue("#NUM!");
      return Math.log(n) / Math.log(base);
    }
    case "EXP": {
      const n = toNumber(evalArg(0));
      if (isErr(n)) return n;
      const res = Math.exp(n);
      return Number.isFinite(res) ? res : new FormulaErrorValue("#NUM!");
    }
    case "SIN": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : Math.sin(n);
    }
    case "COS": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : Math.cos(n);
    }
    case "TAN": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : Math.tan(n);
    }
    case "DEGREES": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : (n * 180) / Math.PI;
    }
    case "RADIANS": {
      const n = toNumber(evalArg(0));
      return isErr(n) ? n : (n * Math.PI) / 180;
    }

    case "CONCATENATE":
    case "CONCAT": {
      let out = "";
      for (const arg of args) {
        for (const v of collectRangeValues(arg, currentSheet, ctx, depth)) {
          const s = toText(v);
          if (isErr(s)) return s;
          out += s;
        }
      }
      return out;
    }
    case "LEN": {
      const s = toText(evalArg(0));
      return isErr(s) ? s : s.length;
    }
    case "LEFT": {
      const s = toText(evalArg(0));
      if (isErr(s)) return s;
      const count = args.length >= 2 ? toNumber(evalArg(1)) : 1;
      if (isErr(count)) return count;
      return count < 0 ? new FormulaErrorValue("#VALUE!") : s.slice(0, Math.trunc(count));
    }
    case "RIGHT": {
      const s = toText(evalArg(0));
      if (isErr(s)) return s;
      const count = args.length >= 2 ? toNumber(evalArg(1)) : 1;
      if (isErr(count)) return count;
      if (count < 0) return new FormulaErrorValue("#VALUE!");
      const c = Math.trunc(count);
      return c === 0 ? "" : s.slice(-c);
    }
    case "MID": {
      const s = toText(evalArg(0));
      if (isErr(s)) return s;
      const start = toNumber(evalArg(1));
      if (isErr(start)) return start;
      const count = toNumber(evalArg(2));
      if (isErr(count)) return count;
      if (start < 1 || count < 0) return new FormulaErrorValue("#VALUE!");
      return s.slice(Math.trunc(start) - 1, Math.trunc(start) - 1 + Math.trunc(count));
    }
    case "TRIM": {
      const s = toText(evalArg(0));
      return isErr(s) ? s : s.trim().replace(/ +/g, " ");
    }
    case "UPPER": {
      const s = toText(evalArg(0));
      return isErr(s) ? s : s.toUpperCase();
    }
    case "LOWER": {
      const s = toText(evalArg(0));
      return isErr(s) ? s : s.toLowerCase();
    }
    case "EXACT": {
      const a = toText(evalArg(0));
      if (isErr(a)) return a;
      const b = toText(evalArg(1));
      if (isErr(b)) return b;
      return a === b;
    }
    case "FIND":
    case "SEARCH": {
      const needle = toText(evalArg(0));
      if (isErr(needle)) return needle;
      const haystack = toText(evalArg(1));
      if (isErr(haystack)) return haystack;
      const start = args.length >= 3 ? toNumber(evalArg(2)) : 1;
      if (isErr(start)) return start;
      const offset = Math.trunc(start) - 1;
      if (offset < 0 || offset > haystack.length) return new FormulaErrorValue("#VALUE!");
      const idx =
        name === "FIND"
          ? haystack.indexOf(needle, offset)
          : haystack.toLowerCase().indexOf(needle.toLowerCase(), offset);
      return idx === -1 ? new FormulaErrorValue("#VALUE!") : idx + 1;
    }
    case "SUBSTITUTE": {
      const text = toText(evalArg(0));
      if (isErr(text)) return text;
      const oldText = toText(evalArg(1));
      if (isErr(oldText)) return oldText;
      const newText = toText(evalArg(2));
      if (isErr(newText)) return newText;
      if (!oldText) return text;
      if (args.length >= 4) {
        const instance = toNumber(evalArg(3));
        if (isErr(instance)) return instance;
        const target = Math.trunc(instance);
        if (target < 1) return new FormulaErrorValue("#VALUE!");
        let count = 0;
        let idx = 0;
        while (idx <= text.length) {
          const found = text.indexOf(oldText, idx);
          if (found === -1) break;
          count += 1;
          if (count === target) {
            return text.slice(0, found) + newText + text.slice(found + oldText.length);
          }
          idx = found + oldText.length;
        }
        return text;
      }
      return text.split(oldText).join(newText);
    }
    case "REPLACE": {
      const oldText = toText(evalArg(0));
      if (isErr(oldText)) return oldText;
      const start = toNumber(evalArg(1));
      if (isErr(start)) return start;
      const numChars = toNumber(evalArg(2));
      if (isErr(numChars)) return numChars;
      const newText = toText(evalArg(3));
      if (isErr(newText)) return newText;
      if (start < 1 || numChars < 0) return new FormulaErrorValue("#VALUE!");
      const s = Math.trunc(start) - 1;
      const c = Math.trunc(numChars);
      return oldText.slice(0, s) + newText + oldText.slice(s + c);
    }
    case "CLEAN": {
      const s = toText(evalArg(0));
      return isErr(s) ? s : s.replace(/[\u0000-\u001F]/g, "");
    }
    case "VALUE": {
      const v = evalArg(0);
      if (isErr(v)) return v;
      if (typeof v === "number") return v;
      const s = toText(v);
      if (isErr(s)) return s;
      const parsed = Number(s.trim().replace(/\s+/g, ""));
      return Number.isFinite(parsed) ? parsed : new FormulaErrorValue("#VALUE!");
    }
    case "TEXT": {
      const v = evalArg(0);
      if (isErr(v)) return v;
      return toText(v);
    }

    case "CHOOSE": {
      const idx = toNumber(evalArg(0));
      if (isErr(idx)) return idx;
      const n = Math.trunc(idx);
      if (n < 1 || n >= args.length) return new FormulaErrorValue("#VALUE!");
      return evalArg(n);
    }

    case "INDEX": {
      const matrix = args[0] ? collectRangeMatrix(args[0], currentSheet, ctx, depth) : [];
      const rowNum = args.length >= 2 ? toNumber(evalArg(1)) : 1;
      if (isErr(rowNum)) return rowNum;
      const colNum = args.length >= 3 ? toNumber(evalArg(2)) : 1;
      if (isErr(colNum)) return colNum;
      const r = Math.trunc(rowNum) - 1;
      const c = Math.trunc(colNum) - 1;
      if (r < 0 || r >= matrix.length || c < 0 || c >= (matrix[r]?.length ?? 0)) {
        return new FormulaErrorValue("#REF!");
      }
      return matrix[r]![c] ?? null;
    }

    case "MATCH": {
      const lookup = evalArg(0);
      if (isErr(lookup)) return lookup;
      const vals = args[1] ? collectRangeValues(args[1], currentSheet, ctx, depth) : [];
      const matchType = args.length >= 3 ? toNumber(evalArg(2)) : 1;
      if (isErr(matchType)) return matchType;
      const mt = Math.trunc(matchType);
      if (mt === 0) {
        const idx = vals.findIndex((v) => !isErr(v) && compareScalars(v, lookup) === 0);
        return idx === -1 ? new FormulaErrorValue("#N/A") : idx + 1;
      }
      let bestIdx = -1;
      for (let i = 0; i < vals.length; i += 1) {
        const v = vals[i]!;
        if (isErr(v) || v === null) continue;
        const cmp = compareScalars(v, lookup);
        if (mt > 0 ? cmp <= 0 : cmp >= 0) bestIdx = i;
        else break;
      }
      return bestIdx === -1 ? new FormulaErrorValue("#N/A") : bestIdx + 1;
    }

    case "VLOOKUP":
    case "HLOOKUP": {
      const lookup = evalArg(0);
      if (isErr(lookup)) return lookup;
      const matrix = args[1] ? collectRangeMatrix(args[1], currentSheet, ctx, depth) : [];
      const indexNum = toNumber(evalArg(2));
      if (isErr(indexNum)) return indexNum;
      const idx = Math.trunc(indexNum) - 1;
      const approx = args.length >= 4 ? toBool(evalArg(3)) : true;
      if (isErr(approx)) return approx;

      if (name === "VLOOKUP") {
        if (idx < 0 || idx >= (matrix[0]?.length ?? 0)) return new FormulaErrorValue("#REF!");
        let matchedRow = -1;
        for (let r = 0; r < matrix.length; r += 1) {
          const key = matrix[r]?.[0] ?? null;
          if (isErr(key)) continue;
          const cmp = compareScalars(key, lookup);
          if (!approx) {
            if (cmp === 0) {
              matchedRow = r;
              break;
            }
          } else if (cmp <= 0) {
            matchedRow = r;
          } else {
            break;
          }
        }
        return matchedRow === -1 ? new FormulaErrorValue("#N/A") : (matrix[matchedRow]?.[idx] ?? null);
      }

      if (idx < 0 || idx >= matrix.length) return new FormulaErrorValue("#REF!");
      let matchedCol = -1;
      const headerRow = matrix[0] ?? [];
      for (let c = 0; c < headerRow.length; c += 1) {
        const key = headerRow[c] ?? null;
        if (isErr(key)) continue;
        const cmp = compareScalars(key, lookup);
        if (!approx) {
          if (cmp === 0) {
            matchedCol = c;
            break;
          }
        } else if (cmp <= 0) {
          matchedCol = c;
        } else {
          break;
        }
      }
      return matchedCol === -1 ? new FormulaErrorValue("#N/A") : (matrix[idx]?.[matchedCol] ?? null);
    }

    case "FV": {
      const rate = toNumber(evalArg(0));
      if (isErr(rate)) return rate;
      const nper = toNumber(evalArg(1));
      if (isErr(nper)) return nper;
      const pmt = toNumber(evalArg(2));
      if (isErr(pmt)) return pmt;
      const pv = args.length >= 4 ? toNumber(evalArg(3)) : 0;
      if (isErr(pv)) return pv;
      const type = args.length >= 5 ? toNumber(evalArg(4)) : 0;
      if (isErr(type)) return type;
      if (rate === 0) return -(pv + pmt * nper);
      const factor = (1 + rate) ** nper;
      return -(pv * factor + pmt * (1 + rate * type) * ((factor - 1) / rate));
    }

    case "PV": {
      const rate = toNumber(evalArg(0));
      if (isErr(rate)) return rate;
      const nper = toNumber(evalArg(1));
      if (isErr(nper)) return nper;
      const pmt = toNumber(evalArg(2));
      if (isErr(pmt)) return pmt;
      const fv = args.length >= 4 ? toNumber(evalArg(3)) : 0;
      if (isErr(fv)) return fv;
      const type = args.length >= 5 ? toNumber(evalArg(4)) : 0;
      if (isErr(type)) return type;
      if (rate === 0) return -(fv + pmt * nper);
      const factor = (1 + rate) ** nper;
      return -(fv + pmt * (1 + rate * type) * ((factor - 1) / rate)) / factor;
    }

    default:
      return new FormulaErrorValue("#NAME?");
  }
}

export function evaluateExcelFormula(
  formula: string,
  sheetName: string,
  ctx: FormulaWorkbookContext,
  initialDepth = 0,
): FormulaEvalValue {
  const startDepth = Math.max(initialDepth, activeDepthByCtx.get(ctx) ?? 0);
  if (startDepth > MAX_FORMULA_DEPTH) {
    return new FormulaErrorValue("#REF!");
  }
  const tokens = tokenizeFormula(formula);
  const ast = new FormulaParser(tokens).parse();
  return evalAst(ast, sheetName, ctx, startDepth);
}
