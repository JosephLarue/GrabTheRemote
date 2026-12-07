import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DECORS, type Decor } from '@/config/rooms';

// The room looks live in globals.css, where no type checks them: these read the stylesheet itself.
const css = readFileSync(new URL('./globals.css', import.meta.url), 'utf8');

/** The body of the first rule whose selector line is exactly `selector {`. */
function block(selector: string): string {
  const start = css.indexOf(`${selector} {\n`);
  if (start < 0) throw new Error(`no rule for ${selector}`);
  return css.slice(start, css.indexOf('\n}', start));
}

const varsOf = (body: string) => new Set([...body.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]));
const decorRule = (decor: Decor) => `:root:has([data-room="${decor}"])`;

describe('room looks (globals.css)', () => {
  it('styles every decor', () => {
    for (const decor of [...DECORS, 'twitch'] as Decor[]) expect(varsOf(block(decorRule(decor))).size).toBeGreaterThan(5);
  });

  // The dark scheme rewrites these on :root. A night look sets them all itself, or the lights-off palette bleeds in.
  const dark = varsOf(block('@media (prefers-color-scheme: dark) {\n  :root').replace(/^[^{]*\{/, ''));
  it.each(['jungle', 'alliance', 'horde'] as const)('pins %s by day and by night', (decor) => {
    expect(dark.size).toBeGreaterThan(5);
    const own = varsOf(block(decorRule(decor)));
    expect([...dark].filter((v) => !own.has(v))).toEqual([]);
  });

  it('lets The Jungle stand still for people who asked for less motion', () => {
    const still = /@media \(prefers-reduced-motion: reduce\) \{\s*:root:has\(\[data-room="jungle"\]\) body::before,\s*:root:has\(\[data-room="jungle"\]\) body::after \{\s*animation: none;/;
    expect(css).toMatch(still);
  });

  it('inlines its SVG art with every # escaped (a raw # ends a data URI)', () => {
    const uris = [...css.matchAll(/url\("data:image\/svg\+xml,([^"]*)"\)/g)].map((m) => m[1]);
    expect(uris.length).toBeGreaterThanOrEqual(5);
    for (const svg of uris) {
      expect(svg).not.toContain('#');
      expect(svg.startsWith("<svg xmlns='http://www.w3.org/2000/svg'")).toBe(true);
      expect(svg.endsWith('</svg>')).toBe(true);
    }
  });
});
