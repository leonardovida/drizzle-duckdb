/**
 * File scans for any DuckDB connection, local or MotherDuck. Pass DuckDB's
 * reader options in `named`, for example
 * `readCsv('./a.csv', { named: { delim: ';' } })`. Use the result as a table
 * source inside a sql template.
 */
export {
  motherDuckReadAvro as readAvro,
  motherDuckReadCsvAuto as readCsv,
  motherDuckReadJsonAuto as readJson,
  motherDuckReadParquet as readParquet,
} from './motherduck.ts';
