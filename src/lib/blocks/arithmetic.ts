// PURPOSE: Bounded arithmetic for blocks and My Store, including when CSP forbids dynamic code.
// The spreadsheet parser still handles A1, ranges, functions and postfix percentages.
export function simpleMathEval(expression: string, vars?: Record<string, number>): number | null {
  if (!expression || expression.length > 65536) return null;
  const tokens = /\s*(\d+(?:\.\d*|,\d+)?(?:[eE][+-]?\d+)?|\.\d+|[a-zA-Z]+|\*\*|[()+\-*/%])/y;
  const input = expression.trimEnd();
  let offset = 0;
  function next() {
    if (offset === input.length) return '';
    tokens.lastIndex = offset;
    const match = tokens.exec(input);
    if (!match) return '?';
    offset = tokens.lastIndex;
    return match[1];
  }

  let token = next();
  function consume(): string {
    const current = token;
    token = next();
    return current;
  }
  function parse(minPrecedence: number, depth: number): number {
    if (depth > 96) return NaN;
    const first = consume();
    let left: number;
    if (first === '(') {
      left = parse(0, depth + 1);
      if (consume() !== ')') return NaN;
    } else if (first === '-' || first === '+') {
      left = (first === '-' ? -1 : 1) * parse(3, depth + 1);
    } else if (/^[a-zA-Z]/.test(first)) {
      if (!vars || !Object.hasOwn(vars, first)) return NaN;
      left = vars[first];
    } else {
      if (!first) return NaN;
      left = Number(first.replace(',', '.'));
    }
    while (Number.isFinite(left)) {
      const precedence = token === '+' || token === '-' ? 1
        : token === '*' || token === '/' || token === '%' ? 2
        : token === '**' ? 4 : -1;
      if (precedence < minPrecedence) return left;
      const op = consume();
      // Powers associate to the right. Products, remainder and sums associate to the left.
      const right = parse(op === '**' ? precedence : precedence + 1, depth + 1);
      if (!Number.isFinite(right)) return NaN;
      switch (op) {
        case '+': left += right; break;
        case '-': left -= right; break;
        case '*': left *= right; break;
        case '/': left /= right; break;
        case '%': left %= right; break;
        case '**': left **= right; break;
      }
    }
    return NaN;
  }
  const result = parse(0, 0);
  return !token && Number.isFinite(result) ? result : null;
}
