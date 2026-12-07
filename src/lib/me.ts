import type { LiveEvent } from './types';

// Every viewer of a room hears the same live event at the same second: one that sends them all to /api/me is a burst
// of requests on the server. Only the events that change something the live picture can't tell a viewer about
// themselves do.

/**
 * Whether a live event may have changed this viewer's own state (`/api/me`): a new video resets the skip/report
 * marks, and the stolen remote is handed to someone the live picture doesn't name. A couch remote changing hands
 * doesn't: the picture names the holder by their tag, and the page compares it with its own (`isRemoteMine`).
 */
export const refreshesMe = (type: LiveEvent['type']): boolean => type === 'nowplaying' || type === 'steal';
