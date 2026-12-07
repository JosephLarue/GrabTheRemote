import { describe, expect, it } from 'vitest';
import { refreshesMe } from './me';

describe('refreshesMe', () => {
  it('asks /api/me again when a new video plays or the stolen remote moves', () => {
    expect(refreshesMe('nowplaying')).toBe(true);
    expect(refreshesMe('steal')).toBe(true);
  });

  it('leaves /api/me alone when the couch remote changes hands: the live picture says who holds it', () => {
    expect(refreshesMe('remote')).toBe(false);
  });

  it('leaves /api/me alone on everything else the whole room hears', () => {
    for (const type of ['snapshot', 'pool', 'theme', 'viewers', 'skip', 'report', 'react', 'chat', 'twitch', 'room', 'closed'] as const) {
      expect(refreshesMe(type)).toBe(false);
    }
  });
});
