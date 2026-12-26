"""Deterministic bounded arithmetic evaluator using Python's ast module.

Design rules:
- NO eval(), NO exec(), NO imports, NO function calls, NO attribute access.
- Uses Decimal for exact base-10 arithmetic (e.g. 0.1 + 0.2 == 0.3).
- Strictly bounded expression length, AST node count, nesting depth,
  exponent size, and result magnitude to prevent resource exhaustion.
- Explicit scope: evaluates arithmetic expressions only. Does NOT parse
  arbitrary natural-language word problems.
"""
from __future__ import annotations

import ast
import re
from decimal import Decimal, DivisionByZero, InvalidOperation, Overflow, localcontext

MAX_EXPRESSION_LENGTH = 200
MAX_AST_NODES = 100
MAX_NESTING_DEPTH = 20
MAX_EXPONENT = Decimal("1000")
MAX_RESULT_ABS = Decimal("1e100")
DECIMAL_PRECISION = 28

_COMMA_IN_NUMBER_RE = re.compile(r"(?<=\d),(?=\d{3}(?:\D|$))")
_CALC_PREFIX_RE = re.compile(r"^\s*(?:calc(?:ulate)?\s*:|=)\s*(.+)$", re.IGNORECASE | re.DOTALL)
_PURE_ARITH_RE = re.compile(r"^[\d\s+\-*/%().,^×÷]+$")


class CalculatorError(ValueError):
    """Raised when an expression is unsupported, invalid, or exceeds bounds."""


def _normalize_expression(raw: str) -> str:
    expr = (raw or "").strip()
    if not expr:
        raise CalculatorError("Expression cannot be empty.")
    if len(expr) > MAX_EXPRESSION_LENGTH:
        raise CalculatorError(
            f"Expression is too long ({len(expr)} chars; max {MAX_EXPRESSION_LENGTH})."
        )
    # Friendly math symbol normalization before AST parsing.
    expr = expr.replace("×", "*").replace("÷", "/").replace("−", "-").replace("^", "**")
    # Remove thousands separators inside numbers (e.g. 1,000 -> 1000).
    expr = _COMMA_IN_NUMBER_RE.sub("", expr)
    paren_depth = 0
    for ch in expr:
        if ch == "(":
            paren_depth += 1
            if paren_depth > MAX_NESTING_DEPTH:
                raise CalculatorError(
                    f"Parenthesis nesting is too deep (max {MAX_NESTING_DEPTH})."
                )
        elif ch == ")":
            paren_depth -= 1
            if paren_depth < 0:
                raise CalculatorError("Unmatched closing parenthesis.")
    if paren_depth != 0:
        raise CalculatorError("Unmatched opening parenthesis.")
    return expr


def extract_calculator_expression(text: str) -> str | None:
    """Return an arithmetic expression if the task explicitly asks for calc or is pure math.

    Explicit prefixes: `calc: ...`, `calculate: ...`, or `= ...`.
    Pure math: entire string contains only digits, whitespace, parentheses,
    decimal points, commas, and arithmetic operators (and at least one digit
    and one operator).
    """
    raw = (text or "").strip()
    if not raw or "\n" in raw:
        return None
    m = _CALC_PREFIX_RE.match(raw)
    if m:
        return m.group(1).strip()
    if len(raw) <= MAX_EXPRESSION_LENGTH and _PURE_ARITH_RE.match(raw):
        has_digit = any(ch.isdigit() for ch in raw)
        has_op = any(ch in "+-*/%^×÷" for ch in raw)
        if has_digit and has_op:
            return raw
    return None


def _check_bounds(value: Decimal) -> Decimal:
    if value.is_nan() or value.is_infinite():
        raise CalculatorError("Result is undefined or infinite.")
    if abs(value) > MAX_RESULT_ABS:
        raise CalculatorError("Result exceeds safe magnitude limit (1e100).")
    return value


def _format_decimal(value: Decimal) -> str:
    if value == 0:
        return "0"
    normalized = value.normalize()
    text = format(normalized, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text or "0"


def _eval_node(node: ast.AST, depth: int) -> Decimal:
    if depth > MAX_NESTING_DEPTH:
        raise CalculatorError(f"Expression nesting is too deep (max {MAX_NESTING_DEPTH}).")

    if isinstance(node, ast.Expression):
        return _eval_node(node.body, depth + 1)

    if isinstance(node, ast.Constant):
        # Reject bool (subclass of int in Python), strings, bytes, complex, None.
        if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
            raise CalculatorError("Only numeric literals are allowed.")
        try:
            dec = Decimal(str(node.value))
        except InvalidOperation as exc:
            raise CalculatorError("Invalid numeric literal.") from exc
        return _check_bounds(dec)

    if isinstance(node, ast.UnaryOp):
        operand = _eval_node(node.operand, depth + 1)
        if isinstance(node.op, ast.UAdd):
            return +operand
        if isinstance(node.op, ast.USub):
            return -operand
        raise CalculatorError("Unsupported unary operator.")

    if isinstance(node, ast.BinOp):
        left = _eval_node(node.left, depth + 1)
        right = _eval_node(node.right, depth + 1)
        try:
            if isinstance(node.op, ast.Add):
                return _check_bounds(left + right)
            if isinstance(node.op, ast.Sub):
                return _check_bounds(left - right)
            if isinstance(node.op, ast.Mult):
                return _check_bounds(left * right)
            if isinstance(node.op, ast.Div):
                if right == 0:
                    raise CalculatorError("Division by zero.")
                return _check_bounds(left / right)
            if isinstance(node.op, ast.FloorDiv):
                if right == 0:
                    raise CalculatorError("Division by zero.")
                return _check_bounds(left // right)
            if isinstance(node.op, ast.Mod):
                if right == 0:
                    raise CalculatorError("Modulo by zero.")
                return _check_bounds(left % right)
            if isinstance(node.op, ast.Pow):
                if abs(right) > MAX_EXPONENT:
                    raise CalculatorError(
                        f"Exponent exceeds safe limit (max |exponent| = {int(MAX_EXPONENT)})."
                    )
                if left == 0 and right < 0:
                    raise CalculatorError("Division by zero.")
                if left < 0 and right != right.to_integral_value():
                    raise CalculatorError("Negative base with fractional exponent is not supported.")
                return _check_bounds(left ** right)
        except (DivisionByZero, Overflow, InvalidOperation) as exc:
            raise CalculatorError("Arithmetic overflow or invalid operation.") from exc
        raise CalculatorError("Unsupported binary operator.")

    raise CalculatorError(f"Unsupported syntax element: {type(node).__name__}.")


def calculate(raw_expression: str) -> dict[str, str]:
    """Safely evaluate a bounded arithmetic expression and return formatted result."""
    normalized = _normalize_expression(raw_expression)
    try:
        tree = ast.parse(normalized, mode="eval")
    except SyntaxError as exc:
        raise CalculatorError(f"Invalid arithmetic syntax: {exc.msg}.") from exc

    node_count = sum(1 for _ in ast.walk(tree))
    if node_count > MAX_AST_NODES:
        raise CalculatorError(
            f"Expression is too complex ({node_count} nodes; max {MAX_AST_NODES})."
        )

    with localcontext() as ctx:
        ctx.prec = DECIMAL_PRECISION
        ctx.traps[Overflow] = True
        ctx.traps[DivisionByZero] = True
        value = _eval_node(tree, depth=0)

    return {
        "expression": raw_expression.strip(),
        "normalized": normalized,
        "result": _format_decimal(value),
    }
