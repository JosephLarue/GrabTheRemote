import { describe, expect, it } from 'vitest';
import {
  DECORS,
  DECOR_INFO,
  ROOMS,
  ROOM_INFO,
  fitsRoomLanguage,
  isCouchRoom,
  isRoom,
  isTwitchRoom,
  roomFromAcceptLanguage,
} from './rooms';

describe('roomFromAcceptLanguage', () => {
  it('picks the first supported language', () => {
    expect(roomFromAcceptLanguage('fr-FR,fr;q=0.9,en;q=0.8')).toBe('fr');
    expect(roomFromAcceptLanguage('de-DE,es;q=0.7,en;q=0.5')).toBe('es');
  });
  it('honours q values over order', () => expect(roomFromAcceptLanguage('en;q=0.2,it;q=0.9')).toBe('it'));
  it('falls back to English', () => {
    expect(roomFromAcceptLanguage('de-DE,ja;q=0.5')).toBe('en');
    expect(roomFromAcceptLanguage(null)).toBe('en');
    expect(roomFromAcceptLanguage('fr;q=0')).toBe('en');
  });
  it('never auto-picks The Jungle', () => expect(roomFromAcceptLanguage('*')).toBe('en'));
  it("never auto-picks the parents' couch", () => expect(roomFromAcceptLanguage('en-US,en;q=0.9')).toBe('en'));
});

describe('isRoom', () => {
  it('accepts known rooms only', () => {
    expect(isRoom('jungle')).toBe(true);
    expect(isRoom('de')).toBe(false);
    expect(isRoom(undefined)).toBe(false);
  });
});

describe('isCouchRoom', () => {
  it("is the parents' couch only: a YouTube room without a queue", () => {
    expect(ROOMS.filter(isCouchRoom)).toEqual(['parents-couch']);
    expect(ROOM_INFO['parents-couch'].kind).toBe('youtube');
    expect(isTwitchRoom('parents-couch')).toBe(false);
    expect(isCouchRoom('p-abc123')).toBe(false);
    expect(isRoom('parents-couch')).toBe(true);
  });
});

describe('fitsRoomLanguage', () => {
  it('accepts the room language and unknown languages', () => {
    expect(fitsRoomLanguage('fr', 'fr')).toBe(true);
    expect(fitsRoomLanguage('fr', null)).toBe(true);
    expect(fitsRoomLanguage('fr', undefined)).toBe(true);
  });
  it('refuses another declared language', () => {
    expect(fitsRoomLanguage('fr', 'en')).toBe(false);
    expect(fitsRoomLanguage('it', 'es')).toBe(false);
  });
  it('lets anything into The Jungle', () => expect(fitsRoomLanguage('jungle', 'ja')).toBe(true));
});

describe('room looks', () => {
  it('dresses The Jungle in its own decor', () => expect(ROOM_INFO.jungle.decor).toBe('jungle'));
  it('gives every public room a decor of its own', () => {
    for (const room of ROOMS) expect(DECOR_INFO[ROOM_INFO[room].decor]).toBeDefined();
    expect(new Set(ROOMS.map((r) => ROOM_INFO[r].decor)).size).toBe(ROOMS.length);
  });
  it('keeps the Alliance and Horde looks for private rooms', () => {
    expect(DECORS).toContain('alliance');
    expect(DECORS).toContain('horde');
  });
});
