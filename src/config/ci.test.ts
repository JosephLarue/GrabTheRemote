import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ROOMS } from './rooms';

// The CI workflow is plain text nobody runs locally: keep the parts the code depends on from drifting.
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(`${root}${file}`, 'utf8');
const ci = read('.github/workflows/ci.yml');
const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts;

/** The `run: |` body of a step, by name. */
function step(name: string): string {
  const start = ci.indexOf(`- name: ${name}\n`);
  expect(start, `step "${name}"`).toBeGreaterThan(-1);
  const next = ci.indexOf('\n      - ', start + 1);
  return ci.slice(start, next === -1 ? undefined : next);
}

describe('CI workflow', () => {
  it('keeps the job name the ruleset requires on dev and main', () => {
    expect(ci).toContain('name: Lint, test, migrate, build, smoke test\n');
  });

  it('smoke-tests the rooms of the ROOMS const, not a list of its own', () => {
    const smoke = step('Smoke test (production server)');
    expect(smoke).toContain('rooms=$(pnpm -s rooms)');
    expect(smoke).toContain('for room in $rooms; do');
    // A hard-coded loop would silently miss the next public room.
    for (const room of ROOMS) expect(smoke).not.toMatch(new RegExp(`for room in [^\\n]*\\b${room}\\b`));
  });

  it('keeps every smoke check', () => {
    const smoke = step('Smoke test (production server)');
    for (const check of [
      `grep -q '"ok":true'`,
      `grep -q '"ticker":"ok"'`,
      `cf -sf -o /dev/null "http://localhost:3000/$room"`,
      `cf -sf "http://localhost:3000/api/state?room=$room" | grep -q '"serverNow"'`,
      'http://localhost:3000/privacy',
      'http://localhost:3000/legal',
      '= "http://localhost:3000/fr"',
      'http://localhost:3000/nope)" = "404"',
      'http://localhost:3000/admin)" = "401"',
      'http://localhost:3000/en)" = "403"',
      `grep -qi '^x-frame-options: DENY'`,
      `! cf -sI http://localhost:3000/en | grep -qi '^x-powered-by'`,
    ]) {
      expect(smoke).toContain(check);
    }
  });

  it('restores the Next build cache before building', () => {
    const cache = step('Next build cache');
    expect(cache).toMatch(/uses: actions\/cache@v\d+/);
    expect(cache).toContain('path: .next/cache');
    expect(cache).toMatch(/key: .*hashFiles\('pnpm-lock\.yaml'\).*hashFiles\('src\/\*\*'/);
    expect(cache).toContain('restore-keys: |');
    expect(ci.indexOf('- name: Next build cache')).toBeLessThan(ci.indexOf('- name: Build\n'));
  });
});

describe('pnpm rooms', () => {
  it('prints the ROOMS const, space-separated', () => {
    expect(scripts.rooms).toBe('tsx scripts/rooms.ts');
    const out = execFileSync(`${root}node_modules/.bin/tsx`, ['scripts/rooms.ts'], { cwd: root, encoding: 'utf8' });
    expect(out).toBe(`${ROOMS.join(' ')}\n`);
  });
});
