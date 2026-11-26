import ExcelJS from 'exceljs';
import { parseCsv } from './csv.js';

export interface Table { header: string[]; records: Record<string, string>[] }

const normaliseHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

export function rowsToTable(rows: string[][]): Table {
  const [head, ...rest] = rows;
  if (!head) return { header: [], records: [] };
  const header = head.map(normaliseHeader);
  return { header, records: rest.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']))) };
}

export class SpreadsheetError extends Error {}

/** Turn one Excel cell into text. Numbers lose float noise (0.30000000000000004 → 0.3); no floats leak into money. */
function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(Number(v.toPrecision(15))) : '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v) return cellText(v.result as ExcelJS.CellValue);          // formula
    if ('richText' in v) return v.richText.map((t) => t.text).join('').trim();
    if ('text' in v) return String(v.text).trim();                             // hyperlink
    if ('error' in v) return '';
  }
  return String(v).trim();
}

async function readXlsx(buf: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw new SpreadsheetError('could not read the Excel file; save it as .xlsx or .csv and try again');
  }
  const sheet = wb.worksheets[0];
  if (!sheet) throw new SpreadsheetError('the Excel file has no sheets');
  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    for (let c = 1; c <= row.cellCount; c++) cells.push(cellText(row.getCell(c).value));
    if (cells.some((x) => x !== '')) rows.push(cells);
  });
  return rows;
}

const isZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

/** Read the first sheet of an .xlsx file, or CSV text, into header + records. Old .xls files are refused. */
export async function readTable(input: string | Buffer): Promise<Table> {
  if (typeof input === 'string') return rowsToTable(parseCsv(input));
  if (isZip(input)) return rowsToTable(await readXlsx(input));
  if (input[0] === 0xd0 && input[1] === 0xcf) throw new SpreadsheetError('old .xls format is not supported; save as .xlsx');
  return rowsToTable(parseCsv(input.toString('utf8')));
}
