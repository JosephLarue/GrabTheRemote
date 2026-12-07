'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useEffect, useRef } from 'react';
import { APP_NAME } from '@/config/app';
import { ROOM_INFO, type RoomId, isPublicRoom } from '@/config/rooms';
import { dict } from '@/i18n';
import { ROOM_GROUPS, centredScroll, navLinks, roomHref } from '@/lib/nav';
import { useRoom } from '@/lib/use-room';

const ON = 'bg-[var(--glow)] text-[var(--ink)]';
const OFF = 'bg-[var(--remote)] text-[var(--cream)] hover:bg-[var(--remote-hi)]';

/**
 * Two rows: the logo and the room's pages, then the rooms as a rail of labelled channels. The rail scrolls
 * sideways when it doesn't fit (phones, tablets) and keeps the current room in view, instead of wrapping into rows
 * of bare emojis that pushed the TV down the screen.
 */
export function Header({ lastRoom }: { lastRoom: RoomId }) {
  const path = usePathname();
  // Outside a room (/privacy, /legal…), links go through / and the proxy picks the room.
  const { room, ui } = useRoom(lastRoom);
  const sub = room ? path.slice(room.length + 1) : '';
  const t = dict(ui);
  const inPrivate = path === '/private' || (room !== null && !isPublicRoom(room));

  const rail = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rail.current;
    const current = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (el && current) el.scrollLeft = centredScroll(current.offsetLeft, current.offsetWidth, el.clientWidth, el.scrollWidth);
  }, [room, inPrivate]);

  return (
    <header className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-6 sm:pt-[calc(1.5rem+env(safe-area-inset-top))] sm:pb-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href={room ? `/${room}` : '/'} className="flex min-w-0 items-center gap-2">
          <Image src="/logo.png" alt="" width={56} height={56} priority className="h-9 w-9 shrink-0 max-[419px]:hidden sm:h-14 sm:w-14" />
          <span className="font-display -rotate-2 rounded-2xl border-[3px] border-[var(--edge)] bg-[var(--report)] px-3 py-1 text-lg whitespace-nowrap text-[var(--ink)] shadow-[var(--pop)] sm:px-4 sm:text-3xl">
            {APP_NAME}
          </span>
        </Link>
        <nav aria-label={t.nav.main} className="ml-auto flex gap-2">
          {navLinks(room, sub).map((n) => (
            <Link
              key={n.key}
              href={n.href}
              title={t.nav[n.key]}
              aria-current={n.active ? 'page' : undefined}
              className={`btn px-2.5 py-1.5 text-sm whitespace-nowrap sm:px-4 sm:py-2 sm:text-base ${n.active ? ON : OFF}`}
            >
              <span aria-hidden>{n.icon}</span>
              {/* Icons only on phones, where the logo needs the room: the name stays for screen readers. */}
              <span className="max-sm:sr-only">{t.nav[n.key]}</span>
            </Link>
          ))}
        </nav>
      </div>
      <nav aria-label={t.nav.rooms}>
        <div ref={rail} className="room-rail -mx-4 flex items-center gap-2 overflow-x-auto px-4 pt-1 pb-2 lg:mx-0 lg:px-1">
          {ROOM_GROUPS.map((group, i) => (
            <Fragment key={i}>
              {i > 0 && <Divider />}
              {group.map((r) => (
                <Link
                  key={r}
                  href={roomHref(r, sub)}
                  aria-current={r === room ? 'page' : undefined}
                  className={`btn shrink-0 gap-1.5 px-3 py-1.5 text-sm whitespace-nowrap ${r === room ? ON : OFF}`}
                >
                  <span aria-hidden>{ROOM_INFO[r].emoji}</span>
                  {ROOM_INFO[r].name}
                </Link>
              ))}
            </Fragment>
          ))}
          <Divider />
          <Link
            href="/private"
            aria-current={inPrivate ? 'page' : undefined}
            className={`btn shrink-0 gap-1.5 px-3 py-1.5 text-sm whitespace-nowrap ${inPrivate ? ON : OFF}`}
          >
            <span aria-hidden>🔒</span>
            {t.private.nav}
          </Link>
        </div>
      </nav>
    </header>
  );
}

function Divider() {
  return <span aria-hidden className="h-6 w-[3px] shrink-0 rounded-full bg-[var(--muted)] opacity-40" />;
}
