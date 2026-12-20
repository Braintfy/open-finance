// PURPOSE: Compact, keyboard-accessible controls and consistent status labels for the transfer workspace.
'use client';
import { useId, useMemo, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  BadgeCheck,
  Boxes,
  Check,
  ChevronDown,
  ImageOff,
  Search,
  X,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import type { WbSubject } from '@/lib/product-transfer/wb-client';
import { articleKey } from '@/lib/product-transfer/compare';
import { isSourceImage } from '@/lib/product-transfer/ozon-fields';

const formatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
export const rubles = (value: number) => formatter.format(value) + ' ₽';
export function Notice({
  children,
  tone = 'warning',
  onClose,
}: {
  children: ReactNode;
  tone?: 'warning' | 'error' | 'good';
  onClose?: () => void;
}) {
  const Icon = tone === 'good' ? BadgeCheck : AlertCircle;
  return (
    <div className={'ot-notice ot-' + tone} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon size={16} className="shrink-0" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {onClose && (
        <button aria-label="Закрыть сообщение" onClick={onClose}>
          <X size={15} />
        </button>
      )}
    </div>
  );
}
export function Modal({
  title,
  description,
  children,
  footer,
  close,
  wide = false,
  busy = false,
}: {
  title: string;
  description: string;
  children: ReactNode;
  footer?: ReactNode;
  close: () => void;
  wide?: boolean;
  busy?: boolean;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        className={
          'ot-modal flex min-w-0 flex-col gap-0 overflow-hidden rounded-2xl p-0 ' +
          (wide ? 'max-w-[1040px]' : 'max-w-[590px]') +
          (busy ? ' [&>button]:hidden' : '')
        }
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12 text-left">
          <DialogTitle className="break-words text-lg">{title}</DialogTitle>
          <DialogDescription className="text-[13px] leading-relaxed">
            {description}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain p-4 sm:p-5">
          {children}
        </div>
        {footer && (
          <DialogFooter className="shrink-0 flex-wrap items-stretch gap-2 border-t bg-card px-4 py-3 sm:items-center sm:px-5">
            {footer}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function Photo({ url, large = false }: { url?: string; large?: boolean }) {
  const [error, setError] = useState('');
  return (
    <div className={'ot-photo ' + (large ? 'h-32 w-full' : 'h-14 w-12')}>
      {url && isSourceImage(url) && error !== url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt=""
          src={url}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setError(url)}
        />
      ) : url ? (
        <ImageOff size={18} />
      ) : (
        <Boxes size={18} />
      )}
    </div>
  );
}

export function Select({
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled = false,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  return (
    <div className="relative min-w-0">
      <select
        className="ot-input w-full cursor-pointer appearance-none truncate pr-8"
        aria-label={label}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown
        size={14}
        className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}

export function SubjectSearch({
  subjects,
  current,
  onSelect,
  hint,
}: {
  subjects: WbSubject[];
  current?: number;
  onSelect: (id: number) => void;
  hint?: WbSubject;
}) {
  const [query, setQuery] = useState('');
  const filterId = useId();
  const filtered = useMemo(() => {
    const words = articleKey(query).replace(/ё/g, 'е').split(/\s+/);
    return subjects.filter((s) => {
      const tokens = articleKey(s.name + ' ' + s.parent + ' ' + s.id).replace(/ё/g, 'е');
      return words.every((w) => tokens.includes(w));
    });
  }, [subjects, query]);
  const picked = subjects.find((s) => s.id === current);
  return (
    <div className="space-y-2">
      {hint && hint.id !== current && (
        <button type="button" className="ot-suggestion" onClick={() => onSelect(hint.id)}>
          <span className="block text-xs text-muted-foreground">
            Совпадение по артикулу или названию категории
          </span>
          {hint.parent} / <strong>{hint.name}</strong>
        </button>
      )}
      {picked && (
        <div className="flex items-center gap-1.5 text-sm font-medium">
          <Check size={15} className="text-emerald-600" /> {picked.parent} / {picked.name}
        </div>
      )}
      <label htmlFor={filterId} className="relative block">
        <Search
          size={15}
          className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <input
          id={filterId}
          type="search"
          className="ot-input w-full pl-9"
          placeholder="Поиск по предмету, категории или коду WB"
          aria-label="Поиск предмета WB"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div className="max-h-56 overflow-y-auto rounded-lg border p-1">
        {filtered.slice(0, 75).map((s) => (
          <button
            type="button"
            key={s.id}
            className="ot-subject"
            aria-pressed={s.id === current}
            onClick={() => onSelect(s.id)}
          >
            <span className="min-w-0 break-words">
              <span className="text-muted-foreground">{s.parent} / </span>
              {s.name}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">№ {s.id}</span>
          </button>
        ))}
        {!filtered.length && (
          <p className="p-3 text-sm text-muted-foreground">
            Ничего не найдено. Попробуйте часть названия.
          </p>
        )}
        {filtered.length > 75 && (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            Показаны первые 75 из {filtered.length}. Уточните поиск.
          </p>
        )}
      </div>
    </div>
  );
}

export function Cancel({ close, disabled = false }: { close: () => void; disabled?: boolean }) {
  return (
    <Button type="button" variant="outline" onClick={close} disabled={disabled}>
      Отмена
    </Button>
  );
}
