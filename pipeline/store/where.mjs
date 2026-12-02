// The ArcGIS `where` clauses the Worker handlers send, evaluated on stored attributes
// (docs/explore-index.md "Local data store"). A small SQL-92 subset, with SQL's three-valued
// logic for NULL:
//   literals      'text' ('' escapes a quote), numbers, NULL
//   comparisons   = <> != < <= > >=, [NOT] IN (...), IS [NOT] NULL, [NOT] LIKE 'pat' (% and _)
//   logic         AND, OR, NOT, parentheses; 1=1 and similar constant tests
//   functions     UPPER(field), LOWER(field)
// Field names match case-insensitively (as ArcGIS does). String comparison is exact (case
// sensitive): the handlers compare against codes spelled as the layers store them.
// parseWhere() throws WhereUnsupported for anything else (functions, BETWEEN, dates, ...); the
// interceptor then sends the query to the live service instead.
export class WhereUnsupported extends Error {}

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE']);

function tokenize(sql) {
  const tokens = [];
  let i = 0;
  const s = String(sql ?? '');
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let j = i + 1, text = '';
      for (;;) {
        if (j >= s.length) throw new WhereUnsupported('unterminated string');
        if (s[j] === "'") { if (s[j + 1] === "'") { text += "'"; j += 2; continue; } break; }
        text += s[j++];
      }
      tokens.push({ t: 'str', v: text });
      i = j + 1;
      continue;
    }
    const num = s.slice(i).match(/^-?\d+(\.\d+)?/);
    if (num && !(tokens.length && ['num', 'str', 'id', ')'].includes(tokens[tokens.length - 1].t) && c === '-')) { tokens.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const op = s.slice(i).match(/^(<>|!=|<=|>=|=|<|>)/);
    if (op) { tokens.push({ t: 'op', v: op[0] === '!=' ? '<>' : op[0] }); i += op[0].length; continue; }
    if (c === '(' || c === ')' || c === ',') { tokens.push({ t: c }); i++; continue; }
    const id = s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_.]*/);
    if (id) {
      const up = id[0].toUpperCase();
      tokens.push(KEYWORDS.has(up) ? { t: 'kw', v: up } : { t: 'id', v: id[0] });
      i += id[0].length;
      continue;
    }
    throw new WhereUnsupported(`unsupported character ${c}`);
  }
  return tokens;
}

// AST nodes: { k: 'and'|'or', a, b } { k: 'not', a } { k: 'cmp', op, l, r } { k: 'in', l, list, not }
// { k: 'null', l, not } { k: 'like', l, pattern, not }; values { k: 'lit', v } | { k: 'field', name }.
export function parseWhere(sql) {
  const tokens = tokenize(sql);
  let p = 0;
  const peek = () => tokens[p];
  const isKw = v => peek()?.t === 'kw' && peek().v === v;
  const expect = t => { const tok = tokens[p]; if (!tok || tok.t !== t) throw new WhereUnsupported(`expected ${t}`); p++; return tok; };

  const value = () => {
    const tok = tokens[p++];
    if (!tok) throw new WhereUnsupported('unexpected end');
    if (tok.t === 'str' || tok.t === 'num') return { k: 'lit', v: tok.v };
    if (tok.t === 'kw' && tok.v === 'NULL') return { k: 'lit', v: null };
    if (tok.t === 'id') {
      if (peek()?.t === '(') {
        const fn = tok.v.toUpperCase();
        if (fn !== 'UPPER' && fn !== 'LOWER') throw new WhereUnsupported(`function ${tok.v}`);
        p++;
        const arg = value();
        if (arg.k !== 'field') throw new WhereUnsupported(`${fn} of a literal`);
        expect(')');
        return { k: 'fn', fn, arg };
      }
      return { k: 'field', name: tok.v };
    }
    throw new WhereUnsupported(`unexpected ${tok.t} ${tok.v ?? ''}`);
  };

  const predicate = () => {
    if (peek()?.t === '(') { p++; const e = orExpr(); expect(')'); return e; }
    if (isKw('NOT')) { p++; return { k: 'not', a: predicate() }; }
    const l = value();
    if (isKw('IS')) {
      p++;
      let not = false;
      if (isKw('NOT')) { p++; not = true; }
      if (!isKw('NULL')) throw new WhereUnsupported('IS without NULL');
      p++;
      return { k: 'null', l, not };
    }
    let not = false;
    if (isKw('NOT')) { p++; not = true; }
    if (isKw('IN')) {
      p++; expect('(');
      const list = [value()];
      while (peek()?.t === ',') { p++; list.push(value()); }
      expect(')');
      if (list.some(v => v.k !== 'lit')) throw new WhereUnsupported('IN with a field');
      return { k: 'in', l, list: list.map(v => v.v), not };
    }
    if (isKw('LIKE')) {
      p++;
      const pat = value();
      if (pat.k !== 'lit' || typeof pat.v !== 'string') throw new WhereUnsupported('LIKE without a string');
      return { k: 'like', l, pattern: pat.v, not };
    }
    if (not) throw new WhereUnsupported('NOT before an operator');
    const op = tokens[p];
    if (op?.t !== 'op') throw new WhereUnsupported('expected a comparison');
    p++;
    return { k: 'cmp', op: op.v, l, r: value() };
  };
  const andExpr = () => { let a = predicate(); while (isKw('AND')) { p++; a = { k: 'and', a, b: predicate() }; } return a; };
  const orExpr = () => { let a = andExpr(); while (isKw('OR')) { p++; a = { k: 'or', a, b: andExpr() }; } return a; };

  if (!tokens.length) return { k: 'lit-true' };
  const ast = orExpr();
  if (p !== tokens.length) throw new WhereUnsupported('trailing tokens');
  return ast;
}

// Field names the clause reads.
export function whereFields(ast, out = new Set()) {
  if (!ast || typeof ast !== 'object') return out;
  if (ast.k === 'field') out.add(ast.name);
  for (const key of ['a', 'b', 'l', 'r', 'arg']) if (ast[key]) whereFields(ast[key], out);
  return out;
}

const fieldValue = (attrs, name, lookup) => {
  const key = lookup.get(name.toUpperCase());
  if (key === undefined) throw new WhereUnsupported(`unknown field ${name}`);
  const v = attrs[key];
  return v === undefined ? null : v;
};

// SQL comparison of two non-null values: numbers numerically, otherwise as strings.
function compare(a, b) {
  if (typeof a === 'number' || typeof b === 'number') {
    const x = Number(a), y = Number(b);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new WhereUnsupported('number compared with text');
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x = String(a), y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

const likeRegex = pattern => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')}$`, 's');

// true | false | null (unknown).
function evaluate(ast, attrs, lookup) {
  const val = v => {
    if (v.k === 'lit') return v.v;
    if (v.k === 'fn') { const x = fieldValue(attrs, v.arg.name, lookup); return x === null ? null : v.fn === 'UPPER' ? String(x).toUpperCase() : String(x).toLowerCase(); }
    return fieldValue(attrs, v.name, lookup);
  };
  switch (ast.k) {
    case 'lit-true': return true;
    case 'and': { const a = evaluate(ast.a, attrs, lookup), b = evaluate(ast.b, attrs, lookup); return a === false || b === false ? false : a === null || b === null ? null : true; }
    case 'or': { const a = evaluate(ast.a, attrs, lookup), b = evaluate(ast.b, attrs, lookup); return a === true || b === true ? true : a === null || b === null ? null : false; }
    case 'not': { const a = evaluate(ast.a, attrs, lookup); return a === null ? null : !a; }
    case 'null': { const isNull = val(ast.l) === null; return ast.not ? !isNull : isNull; }
    case 'cmp': {
      const l = val(ast.l), r = val(ast.r);
      if (l === null || r === null) return null;
      const c = compare(l, r);
      return { '=': c === 0, '<>': c !== 0, '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0 }[ast.op];
    }
    case 'in': {
      const l = val(ast.l);
      if (l === null) return null;
      let hit = false, unknown = false;
      for (const v of ast.list) { if (v === null) unknown = true; else if (compare(l, v) === 0) hit = true; }
      const r = hit ? true : unknown ? null : false;
      return ast.not ? (r === null ? null : !r) : r;
    }
    case 'like': {
      const l = val(ast.l);
      if (l === null) return null;
      const m = likeRegex(ast.pattern).test(String(l));
      return ast.not ? !m : m;
    }
    default: throw new WhereUnsupported(`node ${ast.k}`);
  }
}

// A predicate over attribute objects; fieldNames: the stored field names (any case in the clause).
export function compileWhere(sql, fieldNames) {
  const ast = parseWhere(sql);
  const lookup = new Map(fieldNames.map(f => [String(f).toUpperCase(), f]));
  for (const f of whereFields(ast)) if (!lookup.has(f.toUpperCase())) throw new WhereUnsupported(`unknown field ${f}`);
  return attrs => evaluate(ast, attrs, lookup) === true;
}
