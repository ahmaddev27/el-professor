/**
 * The browser's copy of the contract against the service's own.
 *
 * `deploy/export-service/export_service/contract.json` is what the service
 * validates against. The number formats and limits are held in both places, so
 * this fails the build when they part: a format the browser sends and the
 * service refuses would turn every export of a screen into a 422.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COLUMN_KINDS,
  CONTRACT_LIMITS,
  CONTRACT_VERSION,
  NUMBER_FORMATS,
  STYLED_CONTRACT_VERSION,
  STYLED_LIMITS,
  isNumberFormat,
} from './workbookContract';

const service = JSON.parse(
  readFileSync(new URL('../../deploy/export-service/export_service/contract.json', import.meta.url), 'utf8'),
) as {
  version: number;
  creator: string;
  numberFormats: string[];
  limits: Record<string, number>;
  styled: {
    version: number;
    kinds: Record<string, unknown>;
    limits: Record<string, number>;
    palette: Record<string, string>;
  };
};

const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');

/** `--name: r g b;` of the light theme (the first definition in the file) as #RRGGBB. */
function token(name: string): string {
  const found = new RegExp(`--${name}:\\s+(\\d+) (\\d+) (\\d+);`).exec(css);
  if (!found) throw new Error(`no token --${name}`);
  return `#${found.slice(1).map(part => Number(part).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

describe('workbookContract', () => {
  it('speaks the version the service reads', () => {
    expect(CONTRACT_VERSION).toBe(service.version);
  });

  it('lists exactly the number formats the service accepts, in the same order', () => {
    expect([...NUMBER_FORMATS]).toEqual(service.numberFormats);
  });

  it('holds the same limits', () => {
    expect({ ...CONTRACT_LIMITS }).toEqual(service.limits);
  });

  it('recognises a listed format and nothing else', () => {
    expect(isNumberFormat('#,##0.000')).toBe(true);
    expect(isNumberFormat('0;[Red]0')).toBe(false);
    expect(isNumberFormat(undefined)).toBe(false);
    expect(isNumberFormat(5)).toBe(false);
  });

  it('names openpyxl as the creator, the one fact the whole change is for', () => {
    expect(service.creator).toBe('openpyxl');
  });
});

describe('workbookContract, version 2', () => {
  it('speaks the styled version the service reads, and leaves version 1 where it was', () => {
    expect(STYLED_CONTRACT_VERSION).toBe(service.styled.version);
    expect(CONTRACT_VERSION).toBe(1);
  });

  it('knows the same column kinds, formats, alignments and widths', () => {
    expect({ ...COLUMN_KINDS }).toEqual(service.styled.kinds);
  });

  it('holds the same limits', () => {
    expect({ ...STYLED_LIMITS }).toEqual(service.styled.limits);
  });

  it("draws with the product's own light-theme tokens", () => {
    expect(service.styled.palette).toEqual({
      ink: token('fg'),
      inkMuted: token('fg-muted'),
      brand: token('blue-500'),
      brandDeep: token('blue-700'),
      brandSoft: token('blue-100'),
      rule: token('neutral-dot'),
      onBrand: '#FFFFFF',
    });
  });
});
