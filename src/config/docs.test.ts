import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ROOMS } from './rooms';

// The docs are what agents and contributors read first: keep them in step with the code they describe.
const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const readme = read('README.md');
const claude = read('CLAUDE.md');
const envExample = read('.env.example');
const nextVersion: string = JSON.parse(read('package.json')).dependencies.next;

describe('README and CLAUDE.md', () => {
  it('name the Next.js major in package.json', () => {
    const major = nextVersion.match(/\d+/)?.[0];
    for (const doc of [readme, claude]) {
      const named = [...doc.matchAll(/Next\.js (\d+)/g)].map((m) => m[1]);
      expect(named.length).toBeGreaterThan(0);
      expect(new Set(named)).toEqual(new Set([major]));
    }
  });

  it('call the request hook the proxy, not the middleware', () => {
    for (const doc of [readme, claude, envExample]) expect(doc).not.toMatch(/middleware/i);
  });

  it('README lists every public room, and the count matches', () => {
    for (const room of ROOMS) expect(readme).toContain(`(\`/${room}\``);
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    const count = words[ROOMS.length];
    expect(readme).toMatch(new RegExp(`${count} screens, ${count} crowds`, 'i'));
  });

  it('CLAUDE.md lists exactly the ROOMS const', () => {
    const list = claude.match(/Public rooms are the `ROOMS` const \(([^)]*)\)/)?.[1];
    expect(list?.split(', ').map((r) => r.replace(/`/g, ''))).toEqual([...ROOMS]);
  });
});
