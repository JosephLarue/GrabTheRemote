import { describe, expect, it } from 'vitest';
import { isRemoteMine, remotePopupClosedFor, showRemotePopup } from './couch';

const ME = 'tag-me-00000';
const OTHER = 'tag-other-00';

/**
 * One viewer's page through a series of live pictures (`undefined`: not in yet). `close` closes the popup on that
 * step if it shows. Returns whether the popup showed at each step, as the page does it: memory first, then decide.
 */
function watch(mine: string | null, steps: { holder: string | null | undefined; close?: boolean }[], closed: string | null = null) {
  return steps.map(({ holder, close }) => {
    closed = remotePopupClosedFor(holder, closed);
    const shows = showRemotePopup(holder, mine, closed);
    if (shows && close) closed = holder ?? null;
    return shows;
  });
}

describe('isRemoteMine', () => {
  it("is the viewer's when the live picture names their own tag", () => {
    expect(isRemoteMine(ME, ME)).toBe(true);
    expect(isRemoteMine(OTHER, ME)).toBe(false);
    expect(isRemoteMine(null, ME)).toBe(false);
    expect(isRemoteMine(undefined, ME)).toBe(false);
  });

  it('is nobody\'s while /api/me has not answered, even on an empty couch', () => {
    expect(isRemoteMine(null, null)).toBe(false);
    expect(isRemoteMine(OTHER, null)).toBe(false);
  });
});

describe('the "you have the remote" popup', () => {
  it('shows to the new holder only, not to the other viewers', () => {
    expect(showRemotePopup(ME, ME, null)).toBe(true);
    expect(showRemotePopup(ME, OTHER, null)).toBe(false);
    expect(showRemotePopup(null, ME, null)).toBe(false);
    expect(showRemotePopup(ME, null, null)).toBe(false);
  });

  it('stays closed once closed, while the remote stays in the same hands', () => {
    expect(watch(ME, [{ holder: ME, close: true }, { holder: ME }, { holder: ME }])).toEqual([true, false, false]);
  });

  it('stays open until closed', () => {
    expect(watch(ME, [{ holder: ME }, { holder: ME }])).toEqual([true, true]);
  });

  it('shows again once the remote went to someone else and came back', () => {
    expect(watch(ME, [{ holder: ME, close: true }, { holder: OTHER }, { holder: ME }])).toEqual([true, false, true]);
    expect(watch(ME, [{ holder: ME, close: true }, { holder: null }, { holder: ME }])).toEqual([true, false, true]);
  });

  it('goes away from the former holder as soon as the remote changes hands', () => {
    expect(watch(ME, [{ holder: ME }, { holder: OTHER }])).toEqual([true, false]);
  });

  it('never shows at the other viewers, whoever gets the remote', () => {
    expect(watch(OTHER, [{ holder: null }, { holder: ME }, { holder: null }, { holder: ME }])).toEqual([false, false, false, false]);
  });

  it('keeps a popup closed before a reload while the live picture is not in yet, and after if nothing moved', () => {
    expect(watch(ME, [{ holder: undefined }, { holder: ME }], ME)).toEqual([false, false]);
    expect(remotePopupClosedFor(undefined, ME)).toBe(ME);
  });

  it('forgets a popup closed before a reload when the remote moved meanwhile', () => {
    expect(remotePopupClosedFor(OTHER, ME)).toBeNull();
    expect(watch(ME, [{ holder: OTHER }, { holder: ME }], ME)).toEqual([false, true]);
  });
});
