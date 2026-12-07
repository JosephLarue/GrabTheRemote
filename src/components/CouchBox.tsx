'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { errorText } from '@/i18n';
import { post } from '@/lib/api';
import { isRemoteMine, remotePopupClosedFor, showRemotePopup } from '@/lib/couch';
import { beam } from '@/lib/fx';
import { formatClock, useLive } from '@/lib/live';
import { play } from '@/lib/sfx';
import { useTurnstile } from '@/lib/turnstile';
import type { VideoCard } from '@/lib/types';
import { parseYouTubeId } from '@/lib/youtube-id';
import { openVote } from './VoteBox';

// The parents' couch has no queue: the link box puts a video on screen right away (POST /api/couch/play), and only
// works for whoever holds the remote. Everyone else sees that someone has it, never who they are. Like the vote box,
// the phone's box under the TV and the drawer's share one provider (one captcha).

type CouchCtx = {
  /** This viewer holds the remote. */
  mine: boolean;
  /** A YouTube link or id. Resolves true once it's on screen. */
  putOn: (target: string) => Promise<boolean>;
  busy: boolean;
  msg: { ok: boolean; text: string } | null;
};

/** Pause before putting a link on again after a `busy` refusal: the server already waited ~2s for the room. */
const COUCH_BUSY_RETRY_MS = 500;

const Ctx = createContext<CouchCtx | null>(null);

function useCouch() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useCouch outside CouchProvider');
  return ctx;
}

export function CouchProvider({ children }: { children: React.ReactNode }) {
  const { room, t, settings, state, me, refreshMe } = useLive();
  const rules = settings.rules;
  const mine = isRemoteMine(state?.remote?.holder, me.couchTag);
  const { ref: captchaRef, getToken } = useTurnstile();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<CouchCtx['msg']>(null);

  const putOn = useCallback(
    async (target: string) => {
      play('click');
      setBusy(true);
      setMsg(null);
      try {
        const attempt = async () =>
          post<{ videoId: string }>('/api/couch/play', { room, url: target, token: await getToken() });
        let res = await attempt();
        // The room was busy changing the picture (the ticker, another click): nothing happened, so try once more,
        // with a fresh captcha token since the first one was spent.
        if (!res.ok && res.err.error === 'busy') {
          await new Promise((r) => setTimeout(r, COUCH_BUSY_RETRY_MS));
          res = await attempt();
        }
        if (res.ok) {
          setMsg({ ok: true, text: t.couch.played });
          return true;
        }
        setMsg({ ok: false, text: errorText(t, res.err, { room, rules }) });
        if (res.err.error === 'busy') return false;
        // Refused as not the holder: the remote may have moved, or this viewer's tag with their connection.
        refreshMe();
        return false;
      } catch {
        setMsg({ ok: false, text: t.errors.captcha });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [getToken, room, t, rules, refreshMe],
  );

  const value = useMemo(() => ({ mine, putOn, busy, msg }), [mine, putOn, busy, msg]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {/* Turnstile only shows up when it wants a click: float it above everything, the remote may be closed. */}
      <div ref={captchaRef} className="fixed right-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-[70]" />
    </Ctx.Provider>
  );
}

/**
 * Who holds the remote, in plain words: you, someone else on the couch (never who), or nobody yet. `pick`: the
 * holder gets a button to the link box (the page's copy, while the remote drawer is closed).
 */
export function CouchHolder({ compact = false, pick = false }: { compact?: boolean; pick?: boolean }) {
  const { t, state } = useLive();
  const { mine } = useCouch();
  const holder = state?.remote?.holder ?? null;
  const [title, hint] = mine
    ? [t.couch.you, t.couch.youHint]
    : holder
      ? [t.couch.someone, t.couch.someoneHint]
      : [t.couch.nobody, t.couch.nobodyHint];
  return (
    <div
      role="status"
      className={`panel flex flex-wrap items-center justify-between gap-3 ${compact ? 'px-3 py-2' : 'p-3'} ${mine ? 'bg-[var(--mint)] text-[var(--ink)]' : ''}`}
    >
      <div className="min-w-0">
        <p className={`font-display ${compact ? 'text-base' : 'text-lg'}`}>{title}</p>
        {!compact && <p className="text-xs font-bold opacity-85">{hint}</p>}
      </div>
      {pick && mine && (
        <button type="button" onClick={openVote} className="btn shrink-0 bg-[var(--skip)] px-3 py-1 text-sm text-[var(--ink)]">
          {t.couch.popupPick}
        </button>
      )}
    </div>
  );
}

type PreviewRes = { video: VideoCard; problem: string | null; problemCode: string | null };
type PreviewState = { status: 'idle' | 'loading' } | { status: 'ok'; data: PreviewRes } | { status: 'error'; message: string };
/** What the server said about one id; anything else being typed means "loading". */
type PreviewResult = { id: string; state: PreviewState };

/**
 * The couch's link box, in place of the vote box. Full: in the remote drawer. Compact: one row under the TV on phones.
 * It keeps the vote box's input ids, so "Pick a video" anywhere (and links to /<room>#vote) land on it.
 */
export function CouchForm({ compact = false }: { compact?: boolean }) {
  const { room, t, settings, state } = useLive();
  const { rules } = settings;
  const { mine, putOn, busy, msg } = useCouch();
  const inputId = compact ? 'vote-url-compact' : 'vote-url';
  const [url, setUrl] = useState('');
  const [result, setResult] = useState<PreviewResult | null>(null);
  const id = mine ? parseYouTubeId(url) : null;
  const onScreen = !!id && state?.nowPlaying?.video.id === id;
  const fail = useCallback(
    (err: { error: string; message: string }) => errorText(t, err, { room, rules }),
    [t, room, rules],
  );

  // Preview 400 ms after typing stops, for the holder only. Never costs YouTube quota (cache or oEmbed).
  useEffect(() => {
    if (!id || onScreen) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/preview?room=${room}&url=${encodeURIComponent(id)}`, { signal: ctrl.signal });
        const data = await res.json();
        setResult({ id, state: res.ok ? { status: 'ok', data } : { status: 'error', message: fail(data) } });
      } catch {
        if (!ctrl.signal.aborted) setResult({ id, state: { status: 'error', message: t.errors.network } });
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [id, onScreen, room, t, fail]);

  // Derived, not stored. Themes and the queue don't apply here: the holder's pick skips both.
  const preview: PreviewState = !mine
    ? { status: 'idle' }
    : !id
      ? url.trim()
        ? { status: 'error', message: t.errors.bad_url }
        : { status: 'idle' }
      : onScreen
        ? { status: 'error', message: t.errors.now_playing }
        : result?.id === id
          ? result.state
          : { status: 'loading' };
  const p = preview.status === 'ok' ? preview.data : null;

  return (
    <section
      aria-label={compact ? t.couch.title : undefined}
      aria-labelledby={compact ? undefined : 'couch-title'}
      className="flex flex-col gap-3"
    >
      {!compact && (
        <h2 id="couch-title" className="font-display text-xl">
          {t.couch.title}
        </h2>
      )}
      <CouchHolder compact={compact} />
      {!compact && mine && <p className="text-xs font-semibold opacity-85">{t.couch.intro}</p>}

      <form
        className={compact ? 'flex gap-2' : 'flex flex-col gap-2'}
        onSubmit={async (e) => {
          e.preventDefault();
          beam(e.currentTarget.querySelector('button'));
          if (id && (await putOn(url))) setUrl('');
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          {t.vote.linkLabel}
        </label>
        <input
          id={inputId}
          type="url"
          inputMode="url"
          autoComplete="off"
          placeholder="https://youtu.be/…"
          value={url}
          disabled={!mine}
          onChange={(e) => setUrl(e.target.value)}
          className={compact ? 'field min-w-0 flex-1' : 'field'}
        />
        <button
          type="submit"
          className={`btn font-display bg-[var(--skip)] text-[var(--ink)] ${compact ? 'shrink-0 px-4 text-base' : 'text-lg'}`}
          disabled={!mine || !id || busy || onScreen || !!p?.problem}
        >
          {busy ? t.couch.playing : compact ? t.couch.playShort : t.couch.play}
        </button>
      </form>

      <div aria-live="polite" className="empty:hidden">
        {preview.status === 'loading' && <p className="text-sm font-bold opacity-70">{t.vote.tuning}</p>}
        {preview.status === 'error' && <p className="text-sm font-extrabold text-[var(--danger-ink)]">{preview.message}</p>}
        {p && (
          <div className="flex items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={p.video.thumbnailUrl}
              alt=""
              width={96}
              height={54}
              className="h-[54px] w-[96px] shrink-0 rounded-xl border-[3px] border-[var(--edge)] object-cover"
            />
            <div className="min-w-0 text-sm">
              <p className="line-clamp-2 font-extrabold">{p.video.title}</p>
              <p className="truncate text-xs font-semibold opacity-75">
                {p.video.channelTitle}
                {p.video.durationS > 0 && `, ${formatClock(p.video.durationS * 1000)}`}
              </p>
              <p className="mt-0.5 text-xs font-extrabold">
                {p.problem ? (
                  <span className="text-[var(--danger-ink)]">
                    {p.problemCode ? fail({ error: p.problemCode, message: p.problem }) : p.problem}
                  </span>
                ) : (
                  t.couch.looksGood
                )}
              </p>
            </div>
          </div>
        )}
      </div>

      {msg && (
        <p role="status" className={`text-sm font-extrabold ${msg.ok ? 'text-[var(--mint)]' : 'text-[var(--danger-ink)]'}`}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

const CLOSED_KEY = (room: string) => `gtr:couch-popup:${room}`;

/** The holder the popup was closed for, kept for the tab: a reload doesn't bring back a popup already closed. */
function readClosed(room: string): string | null {
  try {
    return sessionStorage.getItem(CLOSED_KEY(room));
  } catch {
    return null;
  }
}

/**
 * "You have the remote!": shows to whoever the remote just went to, and to nobody else. Once closed, it stays closed
 * until the remote changes hands (lib/couch decides).
 */
export function CouchRemotePopup() {
  const { room, t, state, me } = useLive();
  const dialog = useRef<HTMLDialogElement>(null);
  // Undefined until the live picture is in: nothing is known to have changed hands yet.
  const holder = state ? (state.remote?.holder ?? null) : undefined;
  const [closedFor, setClosedFor] = useState<string | null>(() => readClosed(room));
  // The remote changed hands: forget the closed popup now, while this render still sees the move.
  const kept = remotePopupClosedFor(holder, closedFor);
  if (kept !== closedFor) setClosedFor(kept);
  const open = showRemotePopup(holder, me.couchTag, kept);

  useEffect(() => {
    try {
      if (closedFor) sessionStorage.setItem(CLOSED_KEY(room), closedFor);
      else sessionStorage.removeItem(CLOSED_KEY(room));
    } catch {}
  }, [room, closedFor]);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      play('chime');
    }
    if (!open && el.open) el.close();
  }, [open]);

  // Escape, the ✕, the backdrop and "Pick a video" all land here (the dialog's close event).
  const close = () => setClosedFor(holder ?? null);

  return (
    <dialog
      ref={dialog}
      onClose={close}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
      aria-labelledby="couch-popup-title"
      className="invite-dialog panel m-auto w-[min(26rem,calc(100vw-2rem))] p-0 backdrop:bg-black/50"
    >
      <div className="flex flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-3">
          <h2 id="couch-popup-title" className="font-display text-2xl">
            {t.couch.popupTitle}
          </h2>
          <button
            type="button"
            onClick={() => dialog.current?.close()}
            className="btn bg-[var(--remote)] px-3 py-1 text-sm text-[var(--cream)]"
            aria-label={t.couch.close}
          >
            ✕
          </button>
        </div>
        <p className="text-sm font-semibold">{t.couch.popupBody}</p>
        <button
          type="button"
          onClick={() => {
            dialog.current?.close();
            openVote();
          }}
          className="btn font-display bg-[var(--skip)] px-4 py-2 text-lg text-[var(--ink)]"
        >
          {t.couch.popupPick}
        </button>
      </div>
    </dialog>
  );
}
