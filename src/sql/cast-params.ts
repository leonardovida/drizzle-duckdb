import { skipQuotedOrComment } from './array-bounds-text.ts';

/**
 * Add a cast after each `$n` parameter that has a type in `types`. DuckDB does
 * not compare a VARCHAR[] parameter with, for example, a DATE[] column.
 */
export function castParams(
  query: string,
  types: readonly (string | undefined)[]
): string {
  if (!types.some((type) => type !== undefined)) return query;
  let text = '';
  for (let i = 0; i < query.length; ) {
    const skipped = skipQuotedOrComment(query, i);
    const match =
      skipped === i && query[i] === '$'
        ? /^\$(\d+)/.exec(query.slice(i, i + 12))
        : null;
    if (match) {
      const type = types[Number(match[1]) - 1];
      text += type ? `${match[0]}::${type}` : match[0];
      i += match[0].length;
    } else {
      const end = skipped === i ? i + 1 : skipped;
      text += query.slice(i, end);
      i = end;
    }
  }
  return text;
}
