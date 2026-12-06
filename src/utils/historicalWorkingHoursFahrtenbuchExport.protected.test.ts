/**
 * Protected trips (geschützte Fahrten) through the original-file Fahrtenbuch
 * export (`exportHistoricalWorkingHoursFahrtenbuch`), on a small XLSX built
 * here, from both row models it accepts (the row-level engine's rows and the
 * clean engine's snapshot).
 *
 * Rule preserved (owner, 06.12.2026, PR 2 default 8): a protected trip's row is
 * written exactly as imported, cell for cell. It is never patched; a plan that
 * moved one writes no file; and two assertions of the export's own stand
 * before the patch (no patch reaches such a row) and after it (every cell of
 * such a row equals the original). Other rows change as before.
 *
 * Mutation controls (each was run by hand; the named test fails, and the
 * export's answer names the layer that refused):
 *  - drop the protected-row filter of section 8a ("the driver patch covers
 *    the row") → "the snapshot path writes the protected row as imported",
 *    refused with `engine.hwh.export.protectedRowPatched` (9a)
 *  - the same, with 9a's condition `false` → the same test, refused with
 *    `engine.hwh.export.protectedRowChanged` (11a)
 *  - the same, with 11a's condition `false` too → the file is written and
 *    the byte comparison fails
 *  - drop the `moved` refusal of section 8a → "a plan that moved a protected
 *    trip writes no file"
 *  - skip a protected trip with no source row again (the old `continue`) →
 *    "refuses a protected trip the file cannot locate" (the file is written)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { protectedTestTarget as target, protectedTestTrip as trip, withoutStamps } from '../test-utils/historicalProtectedTrips';
import {
  assignRegularDriversToVehicleBlocks,
  assignSurplusBlocksToInhaberWithoutTimeChange,
  buildFinalBlockAssignmentSnapshot,
  buildVehicleBlocksForHistoricalWorkingHours,
  shiftOverlappingInhaberBlocks,
  validateHistoricalWorkingHoursExportReadiness,
} from './historicalWorkingHoursCleanEngine';
import { runHistoricalArbeitsstundenRowLevelEngine } from './historicalRowLevelEngine';
import { exportHistoricalWorkingHoursFahrtenbuch, protectedRowCellChanges } from './historicalWorkingHoursFahrtenbuchExport';

const MONTH = 3;
const YEAR = 2026;
const OWNER = { driverId: 'own', driverName: 'Inhaber' };

// ── A stored (uncompressed) XLSX, built and read here ────────────────────────

const enc = new TextEncoder();
const dec = new TextDecoder();

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function storedZip(files: Array<[string, string]>): Uint8Array {
  const parts: number[] = [];
  const central: number[] = [];
  const u16 = (out: number[], v: number) => out.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (out: number[], v: number) => out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  for (const [name, text] of files) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(text);
    const crc = crc32(data);
    const offset = parts.length;
    u32(parts, 0x04034b50); u16(parts, 20); u16(parts, 0x800); u16(parts, 0); u16(parts, 0); u16(parts, 0x21);
    u32(parts, crc); u32(parts, data.length); u32(parts, data.length); u16(parts, nameBytes.length); u16(parts, 0);
    parts.push(...nameBytes, ...data);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, 0x800); u16(central, 0); u16(central, 0); u16(central, 0x21);
    u32(central, crc); u32(central, data.length); u32(central, data.length); u16(central, nameBytes.length); u16(central, 0); u16(central, 0);
    u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...nameBytes);
  }
  const cdOffset = parts.length;
  const eocd: number[] = [];
  u32(eocd, 0x06054b50); u16(eocd, 0); u16(eocd, 0); u16(eocd, files.length); u16(eocd, files.length);
  u32(eocd, central.length); u32(eocd, cdOffset); u16(eocd, 0);
  return new Uint8Array([...parts, ...central, ...eocd]);
}

async function zipEntryText(zip: Uint8Array, wanted: string): Promise<string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
  let pos = view.getUint32(eocd + 16, true);
  for (let i = 0; i < view.getUint16(eocd + 10, true); i++) {
    const method = view.getUint16(pos + 10, true);
    const size = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const local = view.getUint32(pos + 42, true);
    const name = dec.decode(zip.slice(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
    if (name !== wanted) continue;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = zip.slice(start, start + size);
    if (method === 0) return dec.decode(data);
    const inflated = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return dec.decode(new Uint8Array(await new Response(inflated).arrayBuffer()));
  }
  throw new Error(`no ${wanted} in the written file`);
}

const SHEET = 'xl/worksheets/sheet1.xml';
const HEADERS = ['Fahrername', 'Kennzeichen', 'Uhrzeit des Fahrtbeginns', 'Uhrzeit des Fahrtendes', 'Fahrtstatus'];
const COLUMNS = ['A', 'B', 'C', 'D', 'E'];

// `xml:space` on every text, as a writer may store it; a patched cell drops it,
// so a patch of a cell to its own value is still a visible change.
const textCell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;

function fahrtenbuchXlsx(trips: FahrtenbuchTrip[]): Uint8Array {
  const rows = [`<row r="1">${HEADERS.map((h, i) => textCell(`${COLUMNS[i]}1`, h)).join('')}</row>`];
  for (const t of [...trips].sort((a, b) => (a.source_row_index ?? 0) - (b.source_row_index ?? 0))) {
    const r = 2 + (t.source_row_index ?? 0);
    const values = [t.original_driver_name ?? '', t.car_identifier ?? '', `${t.trip_date} ${t.start_time}.000`, `${t.trip_date} ${t.end_time}.000`, 'abgeschlossen'];
    rows.push(`<row r="${r}">${values.map((v, i) => textCell(`${COLUMNS[i]}${r}`, v)).join('')}</row>`);
  }
  return storedZip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    [SHEET, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows.join('')}</sheetData></worksheet>`],
  ]);
}

function cellsOf(sheetXml: string): Map<string, string> {
  return new Map([...sheetXml.matchAll(/<c r="([A-Z]+\d+)"[^>]*>[\s\S]*?<\/c>/g)].map(m => [m[1], m[0]]));
}
const rowCells = (cells: Map<string, string>, row: number) => COLUMNS.map(c => cells.get(`${c}${row}`));

// ── The month ────────────────────────────────────────────────────────────────

const trips = [
  // Row 2: protected for d9, who is not selected. Unstamped, it is planned like t1.
  trip('t0', 'V-1', '2026-03-10', '08:00:00', '10:00:00', 'd9', 'd9'),
  // Rows 3–5: ordinary rides at the same time, planned to d1 and the Inhaber.
  trip('t1', 'V-2', '2026-03-10', '08:00:00', '10:00:00', 'd9'),
  trip('t2', 'V-3', '2026-03-10', '08:00:00', '10:00:00', 'd5'),
  trip('t3', 'V-4', '2026-03-10', '08:00:00', '10:00:00', 'd5'),
];
const source = fahrtenbuchXlsx(trips);
const options = { month: MONTH, year: YEAR, sourceXlsx: { bytes: source, name: 'fahrtenbuch.xlsx' } };
const config = { month: MONTH, year: YEAR, regularTargets: [target('d1', 40)], inhaber: OWNER };

function snapshotOf(month: FahrtenbuchTrip[]) {
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours(month);
  const regular = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 40)], 'hours_first', undefined, { ownerDriverId: OWNER.driverId });
  const inhaber = assignSurplusBlocksToInhaberWithoutTimeChange(regular, OWNER, phase1);
  const shift = shiftOverlappingInhaberBlocks(phase1, regular, inhaber, { month: MONTH, year: YEAR });
  return buildFinalBlockAssignmentSnapshot(phase1, regular, inhaber, shift, { month: MONTH, year: YEAR });
}

let written: Blob | null = null;
beforeEach(() => {
  written = null;
  vi.stubGlobal('document', { createElement: () => ({ click: () => {} }) });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => { written = blob as Blob; return 'blob:test'; });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function writtenCells(): Promise<Map<string, string>> {
  expect(written).not.toBeNull();
  return cellsOf(await zipEntryText(new Uint8Array(await written!.arrayBuffer()), SHEET));
}

describe('the export writes a protected trip’s row as imported', () => {
  const original = cellsOf(dec.decode(source).match(/<worksheet[\s\S]*<\/worksheet>/)![0]);

  it('the row-level path writes the protected row as imported and changes the others', async () => {
    const engine = runHistoricalArbeitsstundenRowLevelEngine(trips, config);
    const result = await exportHistoricalWorkingHoursFahrtenbuch(trips, snapshotOf(trips), true, options, engine.finalRows);
    expect(result).toMatchObject({ success: true });
    const out = await writtenCells();
    expect(rowCells(out, 2)).toEqual(rowCells(original, 2));
    for (const row of [3, 4, 5]) expect(out.get(`A${row}`)).not.toBe(original.get(`A${row}`));
  });

  it('the snapshot path writes the protected row as imported', async () => {
    const snapshot = snapshotOf(trips);
    const ready = validateHistoricalWorkingHoursExportReadiness(snapshot, ['d1', OWNER.driverId]).isExportReady;
    expect(ready).toBe(true);
    const result = await exportHistoricalWorkingHoursFahrtenbuch(trips, snapshot, ready, options);
    expect(result).toMatchObject({ success: true });
    const out = await writtenCells();
    expect(rowCells(out, 2)).toEqual(rowCells(original, 2));
    expect(out.get('A3')).not.toBe(original.get('A3'));
  });

  it('control: unstamped, the same ride is planned and its row changes', async () => {
    const plain = withoutStamps(trips);
    const engine = runHistoricalArbeitsstundenRowLevelEngine(plain, config);
    const result = await exportHistoricalWorkingHoursFahrtenbuch(plain, snapshotOf(plain), true, options, engine.finalRows);
    expect(result).toMatchObject({ success: true });
    const out = await writtenCells();
    expect(out.get('A2')).not.toBe(original.get('A2'));
  });
});

describe('a plan that moved a protected trip writes no file', () => {
  // A driver nobody else holds at that hour, so the overlap guards that run
  // first have nothing to say and the refusal is the protected one.
  it('refuses a row-level plan that exports a protected row', async () => {
    const engine = runHistoricalArbeitsstundenRowLevelEngine(trips, config);
    const moved = engine.finalRows.map(r => (r.originalTripId === 't0'
      ? { ...r, isExportable: true, finalFahrername: 'Fahrer d7', assignmentType: 'regular' as const }
      : r));
    const result = await exportHistoricalWorkingHoursFahrtenbuch(trips, snapshotOf(trips), true, options, moved);
    expect(result).toMatchObject({ success: false, errorKey: 'engine.hwh.protected.planRefused', errorVars: { count: 1 } });
    expect(written).toBeNull();
  });

  it('refuses a snapshot that gives a protected row another driver', async () => {
    const snapshot = snapshotOf(trips);
    const handed = { ...snapshot, rows: snapshot.rows.map(r => (r.tripId === 't0' ? { ...r, finalDriverId: 'd7', finalDriverName: 'Fahrer d7' } : r)) };
    const result = await exportHistoricalWorkingHoursFahrtenbuch(trips, handed, true, options);
    expect(result).toMatchObject({ success: false, errorKey: 'engine.hwh.protected.planRefused', errorVars: { count: 1 } });
    expect(written).toBeNull();
  });
});

describe('a protected trip the file cannot locate', () => {
  // Review F4 of PR #459: no assertion can see the row of a trip without a
  // source row, so the export refuses rather than writing around it.
  it('refuses a protected trip the file cannot locate', async () => {
    const unlocated = trips.map(t => (t.id === 't0' ? { ...t, source_row_index: null } : t));
    const engine = runHistoricalArbeitsstundenRowLevelEngine(unlocated, config);
    const result = await exportHistoricalWorkingHoursFahrtenbuch(unlocated, snapshotOf(unlocated), true, options, engine.finalRows);
    expect(result).toMatchObject({ success: false, errorKey: 'engine.hwh.export.protectedRowUnlocated', errorVars: { count: 1 } });
    expect(written).toBeNull();
  });

  it('control: the same trip without the stamp is exported', async () => {
    const unlocated = withoutStamps(trips).map(t => (t.id === 't0' ? { ...t, source_row_index: null } : t));
    const engine = runHistoricalArbeitsstundenRowLevelEngine(unlocated, config);
    const result = await exportHistoricalWorkingHoursFahrtenbuch(unlocated, snapshotOf(unlocated), true, options, engine.finalRows);
    expect(result).toMatchObject({ success: true });
  });
});

describe('protectedRowCellChanges', () => {
  const before = '<row r="2"><c r="A2" t="inlineStr"><is><t>x</t></is></c><c r="B2"><v>1</v></c></row><row r="3"><c r="A3"><v>2</v></c></row>';

  it('names nothing for an unchanged row', () => {
    expect(protectedRowCellChanges(before, before, new Set([2]))).toEqual([]);
  });

  it('names a changed, a removed and an added cell of a protected row, and nothing of another row', () => {
    const after = '<row r="2"><c r="A2" t="inlineStr"><is><t>y</t></is></c><c r="C2"><v>3</v></c></row><row r="3"><c r="A3"><v>9</v></c></row>';
    expect(protectedRowCellChanges(before, after, new Set([2])).sort()).toEqual(['A2', 'B2', 'C2']);
  });
});
