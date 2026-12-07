import { describe, expect, it } from 'vitest';
import { ROOMS } from '@/config/rooms';
import { ROOM_GROUPS, centredScroll, navLinks, roomHref } from './nav';

describe('navLinks', () => {
  it('points at the room and marks the current page', () => {
    expect(navLinks('parents-couch', '')).toEqual([
      { key: 'watch', icon: '📺', href: '/parents-couch', active: true },
      { key: 'hall', icon: '🏆', href: '/parents-couch/hall', active: false },
    ]);
    expect(navLinks('fr', '/hall').map((l) => l.active)).toEqual([false, true]);
  });
  it('marks nothing on a shame card or outside a room', () => {
    expect(navLinks('en', '/shame/42').some((l) => l.active)).toBe(false);
    expect(navLinks(null, '')).toEqual([
      { key: 'watch', icon: '📺', href: '/', active: false },
      { key: 'hall', icon: '🏆', href: '/hall', active: false },
    ]);
  });
  it('has no Hall of Fame in the Twitch room', () => {
    expect(navLinks('twitch', '').map((l) => l.key)).toEqual(['watch']);
  });
  it('works in private rooms', () => {
    expect(navLinks('p-abc123', '/hall').map((l) => l.href)).toEqual(['/p-abc123', '/p-abc123/hall']);
  });
});

describe('ROOM_GROUPS', () => {
  it('lists every public room once: language rooms first, then the rest', () => {
    expect([...ROOM_GROUPS.flat()].sort()).toEqual([...ROOMS].sort());
    expect(ROOM_GROUPS[0]).toEqual(['en', 'fr', 'es', 'it']);
    expect(ROOM_GROUPS[1]).toContain('parents-couch');
    expect(ROOM_GROUPS[1]).toContain('jungle');
  });
});

describe('roomHref', () => {
  it('keeps the Hall of Fame when switching rooms', () => {
    expect(roomHref('parents-couch', '/hall')).toBe('/parents-couch/hall');
    expect(roomHref('es', '/hall')).toBe('/es/hall');
  });
  it('goes to the TV when the other room has no such page', () => {
    expect(roomHref('twitch', '/hall')).toBe('/twitch');
    expect(roomHref('fr', '/shame/42')).toBe('/fr');
    expect(roomHref('fr', '/vote')).toBe('/fr');
    expect(roomHref('jungle', '')).toBe('/jungle');
  });
});

describe('centredScroll', () => {
  it('centres the current room in the rail', () => expect(centredScroll(500, 100, 300, 1000)).toBe(400));
  it('stays at the start or the end of the rail', () => {
    expect(centredScroll(20, 100, 300, 1000)).toBe(0);
    expect(centredScroll(900, 100, 300, 1000)).toBe(700);
  });
  it('does not scroll when everything fits', () => expect(centredScroll(600, 100, 1100, 1000)).toBe(0));
});
