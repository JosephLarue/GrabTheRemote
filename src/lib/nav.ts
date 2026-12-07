import { ROOMS, ROOM_INFO, type PublicRoomId, type RoomId, isTwitchRoom } from '@/config/rooms';

/** The header's main links: a room's TV, and its Hall of Fame. There's no vote page: voting is in the remote. */
export const NAV = [
  { key: 'watch', href: '', icon: '📺' },
  { key: 'hall', href: '/hall', icon: '🏆' },
] as const;

export type NavLink = { key: (typeof NAV)[number]['key']; icon: string; href: string; active: boolean };

/**
 * The main links for `room` (null outside one: the proxy then picks the room from `/` and `/hall`), `sub` being
 * the path after the room ('' on the TV, '/hall', '/shame/42'…). A Twitch room is one page: no Hall of Fame.
 */
export function navLinks(room: RoomId | null, sub: string): NavLink[] {
  return NAV.filter((n) => !(room && isTwitchRoom(room)) || n.href === '').map((n) => ({
    key: n.key,
    icon: n.icon,
    href: room ? `/${room}${n.href}` : n.href || '/',
    active: room !== null && (n.href === '' ? sub === '' : sub.startsWith(n.href)),
  }));
}

/**
 * The room rail, in two groups: the language rooms, then the rooms that take any language (The Jungle, Twitch,
 * the parents' couch). Private rooms get their own button after them.
 */
export const ROOM_GROUPS: readonly (readonly PublicRoomId[])[] = [
  ROOMS.filter((r) => ROOM_INFO[r].lang !== null),
  ROOMS.filter((r) => ROOM_INFO[r].lang === null),
];

/**
 * Where a room button leads from the page at `sub`: the same page in the other room when it has one (the Hall of
 * Fame, except in the Twitch room), else its TV. A shame card or the vote page belong to one room: back to the TV.
 */
export function roomHref(target: PublicRoomId, sub: string): string {
  return sub.startsWith('/hall') && !isTwitchRoom(target) ? `/${target}/hall` : `/${target}`;
}

/**
 * The rail's scroll position that centres the current room's button (offset `left`, `width`) in a rail `rail`
 * wide showing `scroll` pixels of content, clamped to what the rail can scroll. 0 when everything fits.
 */
export function centredScroll(left: number, width: number, rail: number, scroll: number): number {
  const max = Math.max(0, scroll - rail);
  return Math.round(Math.min(max, Math.max(0, left + width / 2 - rail / 2)));
}
