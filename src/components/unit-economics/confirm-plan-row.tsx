// PURPOSE: Confirm removal of a single planning row without touching warehouse data.
'use client';

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';

export function ConfirmPlanRow({ row, onCancel, onRemove }: {
  row?: { id: string; article: string; name: string };
  onCancel: () => void;
  onRemove: (id: string) => void;
}) {
  if (!row) return null;
  const label = [row.article, row.name].filter(Boolean).join(' · ');
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <AlertDialogContent className="max-h-[92dvh] w-[min(94vw,420px)] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>Удалить строку расчёта?</AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {label && <strong className="mb-1 block">{label}</strong>}
            Введённые значения и привязки этой строки будут потеряны. Товар на складе и в каталоге сохранится.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Отмена</AlertDialogCancel>
          <AlertDialogAction onClick={() => onRemove(row.id)}>Удалить строку</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
