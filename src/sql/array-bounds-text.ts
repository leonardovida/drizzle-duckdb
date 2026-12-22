/**
 * Text fallback for array_lower(arr, 1) and array_upper(arr, 1).
 *
 * The AST visitor handles statements node-sql-parser can read and re-print.
 * Drizzle also emits statements it cannot, such as DELETE ... RETURNING
 * without WHERE, INSERT ... SELECT ... RETURNING and WITH ... DELETE. Those
 * reached DuckDB unchanged and failed because it has no array_lower or
 * array_upper. This pass rewrites only the call itself and copies every other
 * character, so literals, parameters and identifiers cannot change.
 */

const IDENTIFIER_CHAR = /[A-Za-z0-9_]/;
// A tag is empty or an identifier, so $1 parameters never match.
const DOLLAR_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

/** The dollar-quote tag at `index`, such as `$$` or `$a1$`. */
export function dollarTagAt(query: string, index: number): string | undefined {
  if (query[index] !== '$') return undefined;
  DOLLAR_TAG.lastIndex = index;
  return DOLLAR_TAG.exec(query)?.[0];
}

/**
 * True when the quote at `index` opens an E'...' string, where a backslash
 * escapes the next character (E'it\'s').
 */
export function isEscapeStringAt(query: string, index: number): boolean {
  const prefix = query[index - 1];
  return (
    query[index] === "'" &&
    (prefix === 'E' || prefix === 'e') &&
    !IDENTIFIER_CHAR.test(query[index - 2] ?? '')
  );
}

/** DuckDB permits nested block comments and CR or LF line endings. */
export function commentEnd(query: string, index: number): number {
  if (query.startsWith('--', index)) {
    for (let i = index + 2; i < query.length; i++) {
      if (query[i] === '\r' || query[i] === '\n') return i + 1;
    }
    return query.length;
  }
  if (!query.startsWith('/*', index)) return index;
  let depth = 1;
  for (let i = index + 2; i < query.length; i++) {
    if (query.startsWith('/*', i)) {
      depth++;
      i++;
    } else if (query.startsWith('*/', i)) {
      if (--depth === 0) return i + 2;
      i++;
    }
  }
  return -1;
}

function skipTrivia(query: string, index: number): number {
  while (index < query.length) {
    const char = query[index]!;
    if (char === '-' || char === '/') {
      const end = commentEnd(query, index);
      if (end === index) break;
      if (end < 0) return query.length;
      index = end;
    } else if ((char <= ' ' || char > '~') && /\s/.test(char)) {
      index++;
    } else {
      break;
    }
  }
  return index;
}

/** Index just past a string, quoted identifier or comment at `index`. */
export function skipQuotedOrComment(query: string, index: number): number {
  const char = query[index];
  if (char === "'" || char === '"') {
    const backslashEscapes = isEscapeStringAt(query, index);
    for (let i = index + 1; i < query.length; i += 1) {
      if (backslashEscapes && query[i] === '\\') {
        i += 1;
        continue;
      }
      if (query[i] === char) {
        if (query[i + 1] === char) {
          i += 1;
          continue;
        }
        return i + 1;
      }
    }
    return query.length;
  }
  if (char === '-' || char === '/') {
    const end = commentEnd(query, index);
    return end < 0 ? query.length : end;
  }
  const tag = dollarTagAt(query, index);
  if (tag) {
    const end = query.indexOf(tag, index + tag.length);
    return end === -1 ? query.length : end + tag.length;
  }
  return index;
}

/**
 * Split the arguments of the call whose `(` is at `open`. Returns undefined
 * when the parentheses do not balance.
 */
function readArguments(
  query: string,
  open: number
): { args: string[]; end: number } | undefined {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < query.length; ) {
    const skipped = skipQuotedOrComment(query, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    const char = query[i];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') depth -= 1;
    else if (char === ')') {
      if (depth === 0) {
        args.push(query.slice(start, i));
        return { args, end: i + 1 };
      }
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      args.push(query.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  return undefined;
}

function arrayBoundsSql(name: string, arr: string): string {
  if (name === 'array_lower') {
    return `CASE WHEN array_length(${arr}) > 0 THEN 1 ELSE NULL END`;
  }
  // NULLIF can evaluate its argument twice. Bind the length once when the
  // expression may be volatile, as the AST visitor does.
  return arr.includes('(')
    ? `list_extract(list_transform(list_value(array_length(${arr})), lambda __drizzle_array_length: nullif(__drizzle_array_length, 0)), 1)`
    : `nullif(array_length(${arr}), 0)`;
}

/**
 * Rewrite first-dimension array_lower and array_upper calls. Returns the
 * query unchanged when there is nothing to rewrite.
 */
export function rewriteArrayBoundsText(query: string): string {
  let output = '';
  let copied = 0;
  let qualified = false;

  for (let i = 0; i < query.length; ) {
    if (query[i] === ' ') {
      i += 1;
      continue;
    }
    i = skipTrivia(query, i);
    if (i === query.length) break;
    const skipped = skipQuotedOrComment(query, i);
    if (skipped !== i) {
      qualified = false;
      i = skipped;
      continue;
    }
    if (!IDENTIFIER_CHAR.test(query[i]!)) {
      qualified = query[i] === '.';
      i += 1;
      continue;
    }

    let end = i;
    while (end < query.length && IDENTIFIER_CHAR.test(query[end]!)) end += 1;
    const word = query.slice(i, end).toLowerCase();
    if (qualified || (word !== 'array_lower' && word !== 'array_upper')) {
      qualified = false;
      i = end;
      continue;
    }

    const open = skipTrivia(query, end);
    if (query[open] !== '(') {
      i = end;
      continue;
    }
    const call = readArguments(query, open);
    // Unbalanced parentheses run to the end of the statement, and so would
    // every later call. Stop here instead of rescanning the rest per call.
    if (!call) break;
    const dimension = call.args[1] ?? '';
    const one = skipTrivia(dimension, 0);
    if (
      call.args.length !== 2 ||
      dimension[one] !== '1' ||
      skipTrivia(dimension, one + 1) !== dimension.length
    ) {
      i = end;
      continue;
    }

    // Keep the newline after a trailing -- comment, or it will swallow the
    // generated closing parenthesis. Preserve comments around the dimension.
    const input = call.args[0]!;
    const arr = rewriteArrayBoundsText(
      input.includes('--') ? input : input.trim()
    );
    const trivia =
      query.slice(end, open) +
      dimension.slice(0, one) +
      dimension.slice(one + 1);
    output +=
      query.slice(copied, i) +
      (trivia.trim() ? ` ${trivia} ` : '') +
      arrayBoundsSql(word, arr);
    copied = call.end;
    i = call.end;
  }

  return copied === 0 ? query : output + query.slice(copied);
}
