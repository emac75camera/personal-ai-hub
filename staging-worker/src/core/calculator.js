// Deterministic, bounded arithmetic evaluator (pure JS, no eval/Function).
const MAX_EXPR_LENGTH = 200;
const MAX_DEPTH = 24;
const MAX_OPS = 64;
const MAX_ABS_VALUE = 1e15;
const MAX_EXPONENT = 12;

export function extractArithmeticExpression(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 500) return null;

  // Reject mixed prose tasks unless clearly a calculation prompt
  const lowered = raw.toLowerCase();
  let candidate = raw;
  const prefixes = [
    "=",
    "calc:",
    "calc ",
    "calculate ",
    "compute ",
    "what is ",
    "what's ",
    "eval ",
    "evaluate ",
    "solve ",
    "math: ",
  ];
  for (const p of prefixes) {
    if (lowered.startsWith(p)) {
      candidate = raw.slice(p.length).trim();
      break;
    }
  }
  candidate = candidate.replace(/[?=!.\s]+$/, "").trim();
  if (!candidate || candidate.length > MAX_EXPR_LENGTH) return null;
  if (!/^[0-9+\-*/%^().\s]+$/.test(candidate)) return null;
  // Must contain at least one digit and one operator to trigger calculator shortcut
  if (!/\d/.test(candidate) || !/[+\-*/%^]/.test(candidate)) return null;
  return candidate;
}

function tokenize(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let dots = 0;
      while (j < expr.length && /[0-9.]/.test(expr[j])) {
        if (expr[j] === ".") dots += 1;
        if (dots > 1) throw new Error("Invalid number format");
        j += 1;
      }
      const numStr = expr.slice(i, j);
      if (numStr === ".") throw new Error("Invalid decimal point");
      const val = Number(numStr);
      if (!Number.isFinite(val)) throw new Error("Number out of range");
      tokens.push({ type: "num", value: val });
      i = j;
      continue;
    }
    if ("+-*/%^()".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`Unsupported character: ${ch}`);
  }
  return tokens;
}

export function evaluateArithmetic(expr) {
  const clean = String(expr || "").trim();
  if (!clean) throw new Error("Empty expression");
  if (clean.length > MAX_EXPR_LENGTH) throw new Error("Expression too long");

  const tokens = tokenize(clean);
  let pos = 0;
  let ops = 0;

  function tickOp() {
    ops += 1;
    if (ops > MAX_OPS) throw new Error("Too many operations");
  }
  function checkBound(v) {
    if (!Number.isFinite(v) || Math.abs(v) > MAX_ABS_VALUE) {
      throw new Error("Result exceeds bounded safe range");
    }
    return v;
  }
  function peek() {
    return tokens[pos] || null;
  }
  function consume() {
    return tokens[pos++];
  }

  function parseExpr(depth) {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    let left = parseTerm(depth + 1);
    while (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      tickOp();
      const op = consume().value;
      const right = parseTerm(depth + 1);
      left = checkBound(op === "+" ? left + right : left - right);
    }
    return left;
  }

  function parseTerm(depth) {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    let left = parsePower(depth + 1);
    while (peek() && peek().type === "op" && (peek().value === "*" || peek().value === "/" || peek().value === "%")) {
      tickOp();
      const op = consume().value;
      const right = parsePower(depth + 1);
      if (op === "*") left = checkBound(left * right);
      else if (op === "/") {
        if (right === 0) throw new Error("Division by zero");
        left = checkBound(left / right);
      } else {
        if (right === 0) throw new Error("Modulo by zero");
        left = checkBound(left % right);
      }
    }
    return left;
  }

  function parsePower(depth) {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    const base = parseUnary(depth + 1);
    if (peek() && peek().type === "op" && peek().value === "^") {
      tickOp();
      consume();
      const exp = parsePower(depth + 1);
      if (Math.abs(exp) > MAX_EXPONENT) throw new Error("Exponent exceeds safe bound");
      return checkBound(Math.pow(base, exp));
    }
    return base;
  }

  function parseUnary(depth) {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    if (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      tickOp();
      const op = consume().value;
      const val = parseUnary(depth + 1);
      return op === "-" ? checkBound(-val) : val;
    }
    return parsePrimary(depth + 1);
  }

  function parsePrimary(depth) {
    if (depth > MAX_DEPTH) throw new Error("Expression nested too deeply");
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression");
    if (tok.type === "num") {
      consume();
      return checkBound(tok.value);
    }
    if (tok.type === "op" && tok.value === "(") {
      consume();
      const val = parseExpr(depth + 1);
      if (!peek() || peek().value !== ")") throw new Error("Missing closing parenthesis");
      consume();
      return val;
    }
    throw new Error(`Unexpected token: ${tok.value}`);
  }

  const value = parseExpr(0);
  if (pos !== tokens.length) throw new Error("Unexpected trailing input");
  const normalized = Object.is(value, -0) ? 0 : value;
  const formatted = Number.isInteger(normalized)
    ? String(normalized)
    : Number(normalized.toPrecision(12)).toString();
  return { expression: clean, value: normalized, formatted };
}

export function tryCalculate(text) {
  const expr = extractArithmeticExpression(text);
  if (!expr) return null;
  try {
    return evaluateArithmetic(expr);
  } catch (err) {
    return { expression: expr, error: err.message };
  }
}
