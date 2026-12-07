import { describe, expect, it } from 'vitest';
import { ME_REFRESH_JITTER_MS } from '@/config/app';
import { type Me, meAfter, playIdOf, refreshDelay, refreshesMe } from './me';
import type { LiveEvent, LiveSnapshot, NowPlaying } from './types';

const ME: Me = {
  voteCooldownEndsAt: 123,
  skipped: false,
  reported: false,
  remote: false,
  couchTag: null,
  invite: { code: 'abc', friends: 1, need: 3, boostEndsAt: null },
  decided: null,
  picked: null,
  owner: false,
  password: null,
};

const np = (playId: number) => ({ playId }) as NowPlaying;
const nowplaying = (playId: number | null): LiveEvent => ({ type: 'nowplaying', data: playId === null ? null : np(playId) });
const snapshot = (playId: number | null): LiveEvent => ({
  type: 'snapshot',
  data: { nowPlaying: playId === null ? null : np(playId) } as LiveSnapshot,
});

describe('playIdOf', () => {
  it('reads the play a nowplaying event or a snapshot puts on screen, null for a blank screen', () => {
    expect(playIdOf(nowplaying(7))).toBe(7);
    expect(playIdOf(nowplaying(null))).toBeNull();
    expect(playIdOf(snapshot(8))).toBe(8);
    expect(playIdOf(snapshot(null))).toBeNull();
  });

  it('says nothing for events that do not carry the play', () => {
    expect(playIdOf({ type: 'steal', data: null })).toBeUndefined();
    expect(playIdOf({ type: 'viewers', data: 3 })).toBeUndefined();
  });
});

describe('meAfter', () => {
  const marked = { ...ME, skipped: true, reported: true };

  it('wipes the skip/report marks when a new video plays, keeping everything else', () => {
    expect(meAfter(marked, nowplaying(2), 1)).toEqual({ ...ME, skipped: false, reported: false });
  });

  it('wipes them when the screen goes blank, or when a reconnect snapshot shows another play', () => {
    expect(meAfter(marked, nowplaying(null), 1)).toMatchObject({ skipped: false, reported: false });
    expect(meAfter(marked, snapshot(3), 1)).toMatchObject({ skipped: false, reported: false });
  });

  it('keeps them when the same play is announced again (paused, resumed, turned into a reported card)', () => {
    expect(meAfter(marked, nowplaying(1), 1)).toBe(marked);
    expect(meAfter(marked, snapshot(1), 1)).toBe(marked);
  });

  it('keeps them on the first snapshot: /api/me may already have answered for that very play', () => {
    expect(meAfter(marked, snapshot(1), undefined)).toBe(marked);
  });

  it('returns the same object when there is nothing to wipe, so the page does not re-render', () => {
    expect(meAfter(ME, nowplaying(2), 1)).toBe(ME);
  });

  it('drops the stolen remote when its veto is spent, and leaves it alone otherwise', () => {
    const holder = { ...ME, remote: true };
    expect(meAfter(holder, { type: 'steal', data: null }, 1)).toEqual(ME);
    expect(meAfter(holder, { type: 'steal', data: { endsAt: 1 } }, 1)).toBe(holder);
    expect(meAfter(holder, nowplaying(2), 1)).toBe(holder);
  });

  it('changes nothing on the rest of what the room hears', () => {
    const holder = { ...marked, remote: true };
    expect(meAfter(holder, { type: 'viewers', data: 4 }, 1)).toBe(holder);
    expect(meAfter(holder, { type: 'remote', data: { holder: 'tag' } }, 1)).toBe(holder);
  });
});

describe('refreshesMe', () => {
  it('asks /api/me again when the stolen remote is handed to someone the live picture does not name', () => {
    expect(refreshesMe({ type: 'steal', data: { endsAt: 1 } })).toBe(true);
  });

  it('leaves /api/me alone when a new video plays: the page wipes the marks itself', () => {
    expect(refreshesMe(nowplaying(2))).toBe(false);
    expect(refreshesMe(nowplaying(null))).toBe(false);
  });

  it('leaves /api/me alone when the veto is spent: nobody holds the stolen remote any more', () => {
    expect(refreshesMe({ type: 'steal', data: null })).toBe(false);
  });

  it('leaves /api/me alone when the couch remote changes hands: the live picture says who holds it', () => {
    expect(refreshesMe({ type: 'remote', data: { holder: 'tag' } })).toBe(false);
  });

  it('leaves /api/me alone on everything else the whole room hears', () => {
    const events = [
      snapshot(1),
      { type: 'pool', data: [] },
      { type: 'viewers', data: 3 },
      { type: 'skip', data: null },
      { type: 'report', data: null },
      { type: 'closed', data: null },
    ] as LiveEvent[];
    for (const e of events) expect(refreshesMe(e)).toBe(false);
  });
});

describe('refreshDelay', () => {
  it('spreads the calls over the whole jitter window', () => {
    expect(refreshDelay(() => 0)).toBe(0);
    expect(refreshDelay(() => 0.5)).toBe(ME_REFRESH_JITTER_MS / 2);
    expect(refreshDelay(() => 0.9999)).toBeLessThan(ME_REFRESH_JITTER_MS);
  });

  it('waits between nothing and two seconds by default', () => {
    for (let i = 0; i < 50; i++) {
      const d = refreshDelay();
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(2000);
    }
  });
});
