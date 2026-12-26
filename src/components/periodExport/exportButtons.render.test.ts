import { createElement } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import ExportButtons from './ExportButtons';

vi.mock('../../contexts/LanguageContext', () => {
  const value = { language: 'de', t: (key: string) => key };
  return { useTranslation: () => value };
});

const textIn = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textIn).join('');

describe('ExportButtons when the picture canvas cannot be drawn', () => {
  it('shows the normal failure sentence, frees the PDF button and leaves Excel usable', async () => {
    const makeExcel = vi.fn();
    const makePdf = vi.fn(async () => { throw new Error('picture_not_drawn'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let tree!: ReturnType<typeof create>;
    await act(async () => { tree = create(createElement(ExportButtons, { disabled: false, makePdf, makeExcel })); });
    const [pdf, excel] = tree.root.findAllByType('button');

    await act(async () => { pdf.props.onClick(); });
    expect(textIn(tree.root)).toContain('inc.invoice.download.failed');
    expect(tree.root.findAllByType('button')[0].props.disabled).toBe(false);

    await act(async () => { excel.props.onClick(); });
    expect(makeExcel).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});

describe('ExportButtons makes one file at a time', () => {
  it('ignores a second click while a file is made and reports busy to the dialog around it', async () => {
    let finish!: () => void;
    const makeExcel = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const makePdf = vi.fn(async () => []);
    const onBusyChange = vi.fn();
    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(createElement(ExportButtons, { disabled: false, makePdf, makeExcel, onBusyChange }));
    });
    const [pdf, excel] = tree.root.findAllByType('button');

    await act(async () => { excel.props.onClick(); excel.props.onClick(); pdf.props.onClick(); });
    expect(makeExcel).toHaveBeenCalledTimes(1);
    expect(makePdf).not.toHaveBeenCalled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(tree.root.findAllByType('button').every(b => b.props.disabled)).toBe(true);

    await act(async () => { finish(); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(tree.root.findAllByType('button').every(b => !b.props.disabled)).toBe(true);
  });
});
