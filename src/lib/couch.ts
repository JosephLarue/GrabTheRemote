// The parents' couch, client side. The live picture names whoever holds the remote by a tag (never an IP, nor its
// hash), and /api/me tells each viewer their own tag: the remote is theirs when the two match. Comparing tags, not
// the `couchRemote` flag, keeps a remote that just changed hands from flashing at its former holder while /api/me
// is still on its way.

/** Whether this viewer holds the couch remote. `mine` is null until /api/me has answered: nobody is assumed to. */
export const isRemoteMine = (holder: string | null | undefined, mine: string | null): boolean =>
  !!mine && holder === mine;

/**
 * The "you have the remote" popup's memory: the holder it was closed for. It stays closed while the remote stays in
 * the same hands, and is forgotten once it changes hands (to anyone, even back to this viewer: getting it back is
 * news again). `holder` is undefined while the live picture isn't in yet: nothing is known to have changed.
 */
export function remotePopupClosedFor(holder: string | null | undefined, closedFor: string | null): string | null {
  return holder === undefined || holder === closedFor ? closedFor : null;
}

/** The popup shows to the holder only, and not again once they closed it, until the remote changes hands. */
export function showRemotePopup(holder: string | null | undefined, mine: string | null, closedFor: string | null): boolean {
  return isRemoteMine(holder, mine) && remotePopupClosedFor(holder, closedFor) !== holder;
}
