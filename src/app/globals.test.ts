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

  const uris = [...css.matchAll(/url\("data:image\/svg\+xml,([^"]*)"\)/g)].map((m) => m[1]);

  it('inlines its SVG art with every # escaped (a raw # ends a data URI)', () => {
    expect(uris.length).toBeGreaterThanOrEqual(4);
    for (const svg of uris) {
      expect(svg).not.toContain('#');
      expect(svg.startsWith("<svg xmlns='http://www.w3.org/2000/svg'")).toBe(true);
      expect(svg.endsWith('</svg>')).toBe(true);
    }
  });

  // Every page of the site downloads this stylesheet: a picture drawn twice belongs in one image, shown twice.
  it('inlines each picture once', () => {
    expect(new Set(uris).size).toBe(uris.length);
    const canopy = css.slice(css.indexOf('the canopy, hanging'), css.indexOf('@keyframes jungle-fireflies'));
    expect(canopy.match(/url\("data:image/g)).toHaveLength(1);
    // the mirrored copy reuses the branch drawn for the left corner
    expect(canopy).toContain("<use href='%23c' transform='matrix(-1 0 0 1 400 0)'/>");
  });

  // The build's minifier turns a selector list holding :has() into one rule per selector, declarations copied:
  // art shared by several selectors goes in a custom property, declared once.
  it('keeps its art out of selector lists', () => {
    for (const m of css.matchAll(/url\("data:image\/svg\+xml,/g)) {
      const open = css.lastIndexOf('{', m.index);
      const start = Math.max(css.lastIndexOf('}', open), css.lastIndexOf('{', open - 1), css.lastIndexOf('*/', open) + 1);
      const selector = css.slice(start + 1, open).trim();
      expect(selector, selector).not.toContain(',');
    }
  });
});
