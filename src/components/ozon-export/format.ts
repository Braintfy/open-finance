// PURPOSE: Consistent labels, Moscow timestamps, counters and binary byte sizes for exports.
import type { ExportOptions } from '@/lib/ozon-export/types';
export const scopeLabel: Record<ExportOptions['scope'], string> = {
  all: 'Товары и отзывы',
  products: 'Только товары',
  reviews: 'Только отзывы',
};
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
export function sizeLabel(bytes: number) {
  const i = Math.min(3, Math.max(0, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024))));
  return format.format(bytes / 1024 ** i) + ' ' + ['Б', 'КиБ', 'МиБ', 'ГиБ'][i];
}
export const jobTime = (value: string) =>
  new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value));

// Saved versions can span years or be created in the same minute.
const versionDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  dateStyle: 'medium',
  timeStyle: 'medium',
});
export const versionTime = (value: string) => versionDate.format(new Date(value));
// Put the complete date and time first in native mobile selectors, even if the label is truncated.
const compactVersionDate = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  dateStyle: 'short',
  timeStyle: 'medium',
});
export const versionOptionTime = (value: string) => compactVersionDate.format(new Date(value));
