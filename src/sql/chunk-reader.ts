import {
  DuckDBTypeId,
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
  };
  convertRows: <T>(converter: DuckDBValueConverter<T>) => (T | null)[][];
};

// These vectors already produce the same primitive (or null) as the JS
// converter. In particular, keep BIGINT as bigint and DECIMAL on the codec path.
const primitiveTypes = new Set([
  DuckDBTypeId.BOOLEAN,
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.FLOAT,
  DuckDBTypeId.DOUBLE,
  DuckDBTypeId.VARCHAR,
]);

/** Look up each vector once per chunk, instead of once per cell. */
export function readChunkRows(
  chunk: DataChunkLike,
  converter: DuckDBValueConverter<JS>
): unknown[][] {
  const { rowCount, columnCount } = chunk;
  if (!chunk.getColumnVector || columnCount === undefined || rowCount < 2) {
    return chunk.convertRows(converter);
  }
  const rows = new Array<unknown[]>(rowCount);
  for (let row = 0; row < rowCount; row++) rows[row] = new Array(columnCount);
  for (let column = 0; column < columnCount; column++) {
    const vector = chunk.getColumnVector(column);
    const { type } = vector;
    const primitive = primitiveTypes.has(type.typeId);
    for (let row = 0; row < rowCount; row++) {
      const value = vector.getItem(row);
      rows[row]![column] = primitive
        ? value
        : converter(value, type, converter);
    }
  }
  return rows;
}

/** Raw execute() needs objects only. Avoid allocating an array for every row. */
export function readChunkObjects(
  chunks: DataChunkLike[],
  names: string[],
  converter: DuckDBValueConverter<JS>
): Record<string, unknown>[] {
  const count = chunks.reduce((sum, chunk) => sum + chunk.rowCount, 0);
  const rows = new Array<Record<string, unknown>>(count);
  let offset = 0;
  for (const chunk of chunks) {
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
      const { type } = vector;
      const primitive = primitiveTypes.has(type.typeId);
      for (let row = 0; row < rowCount; row++) {
        const value = vector.getItem(row);
        assignOwnProperty(
          rows[offset + row]!,
          name,
          primitive ? value : converter(value, type, converter)
        );
      }
    }
    offset += rowCount;
  }
  return rows;
}

/** Fill the final column arrays directly, including across chunk boundaries. */
export function readChunkColumns(
  chunks: DataChunkLike[],
  columnCount: number,
  converter: DuckDBValueConverter<JS>
): unknown[][] {
  const count = chunks.reduce((sum, chunk) => sum + chunk.rowCount, 0);
  const columns = Array.from(
    { length: columnCount },
    () => new Array<unknown>(count)
  );
  let offset = 0;
  for (const chunk of chunks) {
    const { rowCount } = chunk;
    if (chunk.getColumnVector) {
      for (let column = 0; column < columnCount; column++) {
        const values = columns[column]!;
        const vector = chunk.getColumnVector(column);
        const { type } = vector;
        const primitive = primitiveTypes.has(type.typeId);
        for (let row = 0; row < rowCount; row++) {
          const value = vector.getItem(row);
          values[offset + row] = primitive
            ? value
            : converter(value, type, converter);
        }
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
