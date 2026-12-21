// PURPOSE: Show the current section in the shared sidebar and keep it in view in the mobile horizontal menu.
'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, type ReactNode } from 'react';

export function SectionLink({ href, nested, children, pinned = false }: {
  href: string; nested?: string[]; children: ReactNode; pinned?: boolean;
}) {
  const pathname = usePathname();
  const ref = useRef<HTMLAnchorElement>(null);
  const matches = (url: string) => pathname === url || pathname.startsWith(url + '/');
  const active = matches(href) && !nested?.some(matches);
  useEffect(() => {
    const link = ref.current;
    const nav = link?.closest('nav');
    if (!link || !nav || !active) return;
    const reveal = () => {
      if (nav.scrollWidth <= nav.clientWidth) return;
      const menu = nav.getBoundingClientRect(), rect = link.getBoundingClientRect();
      // Adjust only the strip. scrollIntoView could move the page away from a focused form.
      if (rect.left < menu.left || rect.right > menu.right)
        nav.scrollLeft += rect.left - menu.left - (menu.width - rect.width) / 2;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(nav);
    return () => resize.disconnect();
  }, [active, pathname]);
  return (
    <Link ref={ref} href={href} aria-current={active ? 'page' : undefined}
      className={
        'flex shrink-0 items-center gap-2 rounded-md py-1.5 text-[13px] transition-colors ' +
        (pinned ? 'pl-7 pr-2 ' : 'px-2 ') +
        (active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground/80 hover:bg-accent hover:text-foreground')
      }>
      {children}
    </Link>
  );
}
