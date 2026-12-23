import {
  DuckDBTypeId,
  type DuckDBArrayType,
  type DuckDBDecimalType,
  type DuckDBListType,
  type DuckDBType,
  type DuckDBValue,
  type DuckDBValueConverter,
  type JS,
} from '@duckdb/node-api';
import { assignOwnProperty } from '../own-property.ts';

export type DataChunkLike = {
  rowCount: number;
  columnCount?: number;
  getColumnVector?: (columnIndex: number) => {
    type: DuckDBType;
    getItem: (rowIndex: number) => DuckDBValue;
    getScaledValue?: (rowIndex: number) => number | bigint | null;
  };
  convertRows: <T>(converter: DuckDBValueConverter<T>) => (T | null)[][];
};

// These vectors already produce the same primitive (or null) as the JS
// converter. In particular, keep BIGINT as bigint.
const primitiveTypes = new Set([
  DuckDBTypeId.BOOLEAN,
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.UHUGEINT,
  DuckDBTypeId.FLOAT,
  DuckDBTypeId.DOUBLE,
  DuckDBTypeId.VARCHAR,
]);

/** Indexed results can be walked again without retaining every chunk's vectors. */
export interface ResultChunks {
  rowCount: number;
  chunkCount: number;
  first?: DataChunkLike;
  getChunk(index: number): DataChunkLike;
}

function firstChunk(this: ResultChunks) {
  return this.first!;
}

export function singleChunk(chunk: DataChunkLike): ResultChunks {
  return {
    rowCount: chunk.rowCount,
    chunkCount: 1,
    first: chunk,
    getChunk: firstChunk,
  };
}

// One conversion to base 10 instead of a bigint power, division and remainder
// for every DECIMAL. DuckDB's scale includes trailing zeroes.
export function decimalText(value: bigint | number, scale: number): string {
  const digits = String(value);
  if (scale === 0) return digits;
  const point = digits.length - scale;
  const sign = digits[0] === '-' ? 1 : 0;
  if (point > sign) return digits.slice(0, point) + '.' + digits.slice(point);
  return (sign ? '-0.' : '0.') + digits.slice(sign).padStart(scale, '0');
}

type ChunkVector = ReturnType<NonNullable<DataChunkLike['getColumnVector']>>;

/** Primitive columns can call getItem directly. */
function columnReader(
  vector: ChunkVector,
  converter: DuckDBValueConverter<JS>,
  exact: boolean
) {
  const { type } = vector;
  if (primitiveTypes.has(type.typeId)) return undefined;
  if (exact && type.typeId === DuckDBTypeId.DECIMAL && vector.getScaledValue) {
    const { scale } = type as DuckDBDecimalType;
    return (row: number) => {
      const value = vector.getScaledValue!(row);
      return value === null ? null : decimalText(value, scale);
    };
  }
  if (
    (type.typeId === DuckDBTypeId.LIST || type.typeId === DuckDBTypeId.ARRAY) &&
    primitiveTypes.has(
      (type as DuckDBListType | DuckDBArrayType).valueType.typeId
    )
  ) {
    // The vector built this array for this row, and its items need no work.
    return (row: number) =>
      (vector.getItem(row) as { items: unknown[] } | null)?.items ?? null;
  }
  return (row: number) => converter(vector.getItem(row), type, converter);
}

export function readChunkRows(
  chunks: ResultChunks,
  converter: DuckDBValueConverter<JS>,
  exact: boolean
): unknown[][] {
  const rows = new Array<unknown[]>(chunks.rowCount);
  let offset = 0;
  for (let i = 0; i < chunks.chunkCount; i++) {
    const chunk = chunks.getChunk(i);
    const { rowCount, columnCount } = chunk;
    if (!chunk.getColumnVector || columnCount === undefined) {
      for (const row of chunk.convertRows(converter)) rows[offset++] = row;
      continue;
    }
    for (let row = 0; row < rowCount; row++)
      rows[offset + row] = new Array(columnCount);
    for (let column = 0; column < columnCount; column++) {
      const vector = chunk.getColumnVector(column);
      const read = columnReader(vector, converter, exact);
      for (let row = 0; row < rowCount; row++) {
        rows[offset + row]![column] = read ? read(row) : vector.getItem(row);
      }
    }
    offset += rowCount;
  }
  return rows;
}

/** Raw execute() and object streams need no intermediate positional rows. */
export function readChunkObjects(
  chunks: ResultChunks,
  names: string[],
  converter: DuckDBValueConverter<JS>,
  exact: boolean
): Record<string, unknown>[] {
  const rows = new Array<Record<string, unknown>>(chunks.rowCount);
  let offset = 0;
  for (let i = 0; i < chunks.chunkCount; i++) {
    const chunk = chunks.getChunk(i);
    const { rowCount } = chunk;
    if (!chunk.getColumnVector) {
      for (const values of chunk.convertRows(converter)) {
        const row = {};
        for (let column = 0; column < names.length; column++) {
          assignOwnProperty(row, names[column]!, values[column]);
        }
        rows[offset++] = row;
      }
      continue;
    }
    for (let row = 0; row < rowCount; row++) rows[offset + row] = {};
    for (let column = 0; column < names.length; column++) {
      const name = names[column]!;
      const vector = chunk.getColumnVector(column);
      const read = columnReader(vector, converter, exact);
      if (name === '__proto__') {
        for (let row = 0; row < rowCount; row++) {
          assignOwnProperty(
            rows[offset + row]!,
            name,
            read ? read(row) : vector.getItem(row)
          );
        }
      } else {
        for (let row = 0; row < rowCount; row++) {
          rows[offset + row]![name] = read ? read(row) : vector.getItem(row);
        }
      }
    }
    offset += rowCount;
  }
  return rows;
}

/** Fill the final column arrays directly, including across chunk boundaries. */
export function readChunkColumns(
  chunks: ResultChunks,
  columnCount: number,
  converter: DuckDBValueConverter<JS>,
  exact: boolean
): unknown[][] {
  const columns = Array.from(
    { length: columnCount },
    () => new Array<unknown>(chunks.rowCount)
  );
  let offset = 0;
  for (let i = 0; i < chunks.chunkCount; i++) {
    const chunk = chunks.getChunk(i);
    const { rowCount } = chunk;
    if (chunk.getColumnVector) {
      for (let column = 0; column < columnCount; column++) {
        const values = columns[column]!;
        const vector = chunk.getColumnVector(column);
        const read = columnReader(vector, converter, exact);
        for (let row = 0; row < rowCount; row++)
          values[offset + row] = read ? read(row) : vector.getItem(row);
      }
    } else {
      const rows = chunk.convertRows(converter);
      for (let column = 0; column < columnCount; column++) {
        const values = columns[column]!;
        for (let row = 0; row < rows.length; row++) {
          values[offset + row] = rows[row]![column];
        }
      }
    }
    offset += rowCount;
  }
  return columns;
}
