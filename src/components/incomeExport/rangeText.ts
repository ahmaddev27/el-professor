import type { DateRange } from '../../utils/incomeExport/types';
import { formatDate } from '../ui/format';

export const rangeText = (range: DateRange): string => `${formatDate(range.start)} – ${formatDate(range.end)}`;
