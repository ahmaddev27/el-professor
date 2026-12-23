import { useTranslation } from '../../contexts/LanguageContext';
import { deriveColumns, sumFigures, type InvoiceColumns } from '../../utils/incomeInvoice/columns';
import type { InvoiceSegment } from '../../utils/incomeInvoice/types';
import { rangeText } from './rangeText';
import type { TranslationKey } from '../../i18n';
import { DataTable, LtrFigure, formatEuroCents, type DataTableColumn } from '../ui';

const MONEY: { id: keyof InvoiceColumns; label: TranslationKey }[] = [
  { id: 'bar', label: 'inc.invoice.col.cash' },
  { id: 'transferred', label: 'inc.invoice.col.transferred' },
  { id: 'tips', label: 'inc.invoice.col.tips' },
  { id: 'transferTotal', label: 'inc.invoice.col.transferTotal' },
  { id: 'totalExclTips', label: 'inc.invoice.col.totalExclTips' },
];

const money = (cents: number) => <LtrFigure>{formatEuroCents(cents)}</LtrFigure>;

/** The invoice's lines as the database adds them up, with the sum of all of them. */
export default function PreviewTable({ segments }: { segments: InvoiceSegment[] }) {
  const { t } = useTranslation();
  const columns: DataTableColumn<InvoiceSegment>[] = [
    { id: 'period', header: t('inc.invoice.col.period'), cell: row => <LtrFigure>{rangeText(row)}</LtrFigure> },
    ...MONEY.map(({ id, label }) => ({
      id,
      header: t(label),
      kind: 'number' as const,
      cell: (row: InvoiceSegment) => money(deriveColumns(row)[id]),
    })),
  ];
  const sum = deriveColumns(sumFigures(segments));
  const totals = Object.fromEntries([
    ['period', t('inc.invoice.total')],
    ...MONEY.map(({ id }) => [id, money(sum[id])]),
  ]);
  return (
    <DataTable
      caption={t('inc.invoice.preview.title')}
      columns={columns}
      rows={segments}
      getRowId={row => row.start}
      totals={totals}
      density="compact"
    />
  );
}
