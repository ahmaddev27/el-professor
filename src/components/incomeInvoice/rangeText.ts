import type { DateRange } from '../../utils/incomeInvoice/types';
import { formatDate } from '../ui/format';

export const rangeText = (range: DateRange): string => `${formatDate(range.start)} – ${formatDate(range.end)}`;
