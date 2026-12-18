import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, formatDuration } from '../api';
import { attachHls } from '../video';

// The server-paced player for a prescribed video. The server decides
// everything that matters (how much of the video is released, attention
// checks, completion); this component plays what it's given and reports
// what the player is doing every few seconds:
//
//  * a heartbeat every `heartbeatIntervalMs` with the position, whether it's
//    playing and whether the page is visible;
//  * the "Are you still watching?" prompt when the server issues one, with
//    playback paused until it's answered;
//  * playback pauses when the page goes into the background;
//  * no scrubbing forward: the only controls are play/pause and back 10 s,
//    and any forward jump (keyboard, native controls) is undone and reported.

export interface PrescribedVideo {
  id: string;
  title: string;
  order_index: number;
  duration_seconds: number;
  poster?: string | null;
  captions?: string | null;  // WebVTT captions, when the video has them
  question_count?: number;  // questions to answer after this video
  complete?: boolean;       // already watched and understood (a rewatch)
}

interface CheckInfo { id: string; prompt: string; expiresAt: string }

interface PlaybackState {
  playbackId: string;
  totalMs: number;
  allowedMs: number;
  releasedThrough: number;
  nextSeq: number;
  completed: boolean;
  attentionCheck: CheckInfo | null;
  heartbeatIntervalMs?: number;
  playlist?: string;
  resumed?: boolean;
}

type Phase = 'starting' | 'ready' | 'complete' | 'error';

// A forward jump bigger than this (seconds) past the furthest point reached
// is treated as a skip attempt.
const SKIP_TOLERANCE_S = 2;

export function PacedPlayer({ token, video, total, nextTitle, onComplete, onDone, onNext, onCertificate, onBack }: {
  token: string;
  video: PrescribedVideo;
  total: number;              // videos in the set
  nextTitle?: string;         // the video that unlocks when this one is done
  onComplete: () => void;     // the server confirmed this video is done
  onDone: () => void;         // back to the list
  onNext: () => void;         // play the next video
  onCertificate: () => void;  // after the last video
  onBack: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>('starting');
  // Refresh the list (green check, next video unlocked) as soon as the
  // server confirms completion, behind the "complete" screen.
  const completeRef = useRef(onComplete);
  completeRef.current = onComplete;
  useEffect(() => {
    if (phase === 'complete') completeRef.current();
  }, [phase]);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  // Captions: off by default, remembered on this device.
  const [ccOn, setCcOn] = useState(() => {
    try { return localStorage.getItem('aurelius-captions') === 'on'; } catch { return false; }
  });
  useEffect(() => {
    const track = videoRef.current?.textTracks?.[0];
    if (track) track.mode = ccOn ? 'showing' : 'hidden';
    try { localStorage.setItem('aurelius-captions', ccOn ? 'on' : 'off'); } catch {}
  }, [ccOn, video.captions]);
  const [buffering, setBuffering] = useState(false);
  const [position, setPosition] = useState(0);
  const [check, setCheck] = useState<CheckInfo | null>(null);
  const [checkNote, setCheckNote] = useState('');
  const [awayPaused, setAwayPaused] = useState(false);
  const [connectionTrouble, setConnectionTrouble] = useState(false);
  const [skipNotice, setSkipNotice] = useState(false);
  const [skipsBlocked, setSkipsBlocked] = useState(0);
  const [blockedFlash, setBlockedFlash] = useState(false);
  // The player reached the end and is waiting for the server to confirm the
  // video is complete (usually a second or two). Nothing to press meanwhile:
  // playing an ended video would start it over.
  const [ended, setEnded] = useState(false);
  const [slowFinish, setSlowFinish] = useState(false);

  const base = `/api/watch/${encodeURIComponent(token)}`;
  const stateRef = useRef<PlaybackState | null>(null);
  const seqRef = useRef(1);
  const inFlight = useRef(false);
  const maxReached = useRef(0);
  const lastSkipReport = useRef(0);
  const checkRef = useRef<CheckInfo | null>(null);
  checkRef.current = check;

  const applyState = useCallback((st: PlaybackState) => {
    stateRef.current = { ...stateRef.current, ...st };
    if (st.completed) {
      setPhase('complete');
      videoRef.current?.pause();
      return;
    }
    if (st.attentionCheck && st.attentionCheck.id !== checkRef.current?.id) {
      videoRef.current?.pause();
      setCheck(st.attentionCheck);
    } else if (!st.attentionCheck && checkRef.current) {
      setCheck(null);
    }
  }, []);

  // ---- start (or resume) the playback, then attach the stream
  useEffect(() => {
    let detach = () => {};
    let cancelled = false;
    (async () => {
      try {
        const st = await api<PlaybackState>(`${base}/video/${video.id}/playback`, { method: 'POST' });
        if (cancelled) return;
        stateRef.current = st;
        seqRef.current = st.nextSeq;
        if (st.completed) {
          setPhase('complete');
          return;
        }
        // Resume where the server says the patient had got to.
        const resumeAt = st.resumed ? Math.max(0, st.allowedMs / 1000 - 1) : 0;
        maxReached.current = resumeAt;
        setPosition(resumeAt);
        detach = attachHls(videoRef.current!, `${base}/${st.playlist}`, {
          startSeconds: resumeAt,
          onFatal: (message) => {
            setError(message);
            setPhase('error');
          },
        });
        applyState(st);
        setPhase('ready');
        // The patient chose this video, so start it. Browsers that won't
        // start sound without a tap leave the big Play button showing.
        if (!st.attentionCheck) {
          videoRef.current?.play().then(() => setTimeout(() => sendHeartbeatRef.current(), 300)).catch(() => {});
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof ApiError ? err.message : 'Something went wrong starting the video.');
        setPhase('error');
      }
    })();
    return () => {
      cancelled = true;
      detach();
    };
  }, [base, video.id, applyState]);

  // ---- heartbeats
  const sendHeartbeat = useCallback(async () => {
    const st = stateRef.current;
    const v = videoRef.current;
    if (!st || !v || inFlight.current || st.completed) return;
    inFlight.current = true;
    // "Playing" means the patient means it to be playing (so a moment of
    // buffering doesn't count against them). Once the video has ended, keep
    // saying so until the server confirms completion.
    const isPlaying = (!v.paused && !v.ended) || v.ended;
    try {
      const next = await api<PlaybackState>(`${base}/playback/${st.playbackId}/heartbeat`, {
        json: {
          seq: seqRef.current,
          position_ms: Math.max(0, Math.floor(v.currentTime * 1000)),
          playing: isPlaying && !checkRef.current,
          visible: document.visibilityState === 'visible',
          rate: v.playbackRate || 1,
        },
      });
      seqRef.current += 1;
      setConnectionTrouble(false);
      applyState(next);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && typeof err.body?.expectedSeq === 'number') {
        seqRef.current = err.body.expectedSeq;
      } else if (err instanceof ApiError && (err.status === 401 || err.status === 410)) {
        v.pause();
        setError(err.status === 401
          ? 'Your session has ended. Reload the page and verify again to continue.'
          : 'This link has expired.');
        setPhase('error');
      } else {
        setConnectionTrouble(true);
      }
    } finally {
      inFlight.current = false;
    }
  }, [base, applyState]);
  // For callers set up before sendHeartbeat exists (the start effect).
  const sendHeartbeatRef = useRef(sendHeartbeat);
  sendHeartbeatRef.current = sendHeartbeat;
  // Leaving the video saves how far the patient got, so they pick up there.
  // Waits briefly for it, so the list shows the saved spot.
  const leave = async () => {
    await Promise.race([sendHeartbeat(), new Promise((r) => setTimeout(r, 1500))]);
    onBack();
  };

  useEffect(() => {
    if (phase !== 'ready') return;
    const every = stateRef.current?.heartbeatIntervalMs ?? 5000;
    const id = setInterval(sendHeartbeat, every);
    return () => clearInterval(id);
  }, [phase, sendHeartbeat]);

  // ---- player events
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlay = () => {
      setPlaying(true);
      setAwayPaused(false); // however playback resumed, the "away" prompt is done
    };
    const onPause = () => setPlaying(false);
    const onWaiting = () => setBuffering(true);
    const onPlaying = () => setBuffering(false);
    const onRate = () => {
      if (v.playbackRate !== 1) v.playbackRate = 1;
    };
    const onTime = () => {
      setPosition(v.currentTime);
      if (!v.seeking && v.currentTime > maxReached.current && v.currentTime <= maxReached.current + SKIP_TOLERANCE_S) {
        maxReached.current = v.currentTime;
      }
    };
    const onSeeking = () => {
      if (v.currentTime <= maxReached.current + SKIP_TOLERANCE_S) return;
      const attempted = v.currentTime;
      v.currentTime = maxReached.current;
      setSkipNotice(true);
      setSkipsBlocked((n) => n + 1);
      setBlockedFlash(true);
      const now = Date.now();
      if (now - lastSkipReport.current > 3000) {
        lastSkipReport.current = now;
        api(`${base}/video/${video.id}/seek-attempt`, {
          json: { from: Math.round(maxReached.current * 1000), to: Math.round(attempted * 1000) },
        }).catch(() => {});
      }
    };
    const onEnded = () => {
      setPlaying(false);
      setEnded(true);
      sendHeartbeat();
    };
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('ratechange', onRate);
    v.addEventListener('timeupdate', onTime);
    v.addEventListener('seeking', onSeeking);
    v.addEventListener('ended', onEnded);
    return () => {
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('ratechange', onRate);
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('seeking', onSeeking);
      v.removeEventListener('ended', onEnded);
    };
  }, [base, video.id, sendHeartbeat]);

  // Once the video has ended, check in every second until the server
  // confirms completion, instead of waiting for the next 5 s heartbeat.
  useEffect(() => {
    if (!ended || phase !== 'ready') return;
    const id = setInterval(sendHeartbeat, 1000);
    const slow = setTimeout(() => setSlowFinish(true), 15000);
    return () => {
      clearInterval(id);
      clearTimeout(slow);
    };
  }, [ended, phase, sendHeartbeat]);

  // ---- pause when the page goes into the background
  useEffect(() => {
    const onVisibility = () => {
      const v = videoRef.current;
      if (document.visibilityState === 'hidden' && v && !v.paused) {
        v.pause();
        setAwayPaused(true);
      }
      // Tell the server promptly either way.
      sendHeartbeat();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [sendHeartbeat]);

  useEffect(() => {
    if (!skipNotice) return;
    const id = setTimeout(() => setSkipNotice(false), 4000);
    return () => clearTimeout(id);
  }, [skipNotice]);

  const play = () => {
    const v = videoRef.current;
    if (!v || checkRef.current || v.ended) return;
    setAwayPaused(false);
    v.play().catch(() => {});
    // Report the change now rather than at the next tick.
    setTimeout(sendHeartbeat, 300);
  };
  const pause = () => {
    videoRef.current?.pause();
    setTimeout(sendHeartbeat, 300);
  };
  const back10 = () => {
    const v = videoRef.current;
    if (v) v.currentTime = Math.max(0, v.currentTime - 10);
  };
  const fullscreen = () => {
    const el = shellRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen?.().catch(() => {});
  };
  const canFullscreen = typeof document !== 'undefined' && !!document.documentElement.requestFullscreen;

  const answerCheck = async () => {
    const st = stateRef.current;
    const c = checkRef.current;
    if (!st || !c) return;
    try {
      const next = await api<PlaybackState>(`${base}/playback/${st.playbackId}/attention`, { json: { checkId: c.id } });
      setCheck(null);
      setCheckNote('');
      applyState(next);
      videoRef.current?.play().catch(() => {});
      setTimeout(sendHeartbeat, 300);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.body?.attentionCheck) {
        setCheckNote('That took longer than 60 seconds, so it was recorded as missed. Please confirm again to continue.');
        setCheck(err.body.attentionCheck);
      } else if (err instanceof ApiError) {
        setCheckNote(err.message);
      }
    }
  };

  const totalS = video.duration_seconds || (stateRef.current ? stateRef.current.totalMs / 1000 : 0);
  const pct = totalS > 0 ? Math.min(100, (position / totalS) * 100) : 0;

  return (
    <div className="player-page">
      <button className="link-button back-to-list" onClick={leave}>← Back to all my videos <span className="muted">(your place is saved)</span></button>
      <h1 className="player-title">
        <span className="muted">Video {video.order_index}.</span> {video.title}
      </h1>

      <div className="player-shell" ref={shellRef}>
        <video
          ref={videoRef}
          playsInline
          preload="auto"
          className="player-video"
          poster={video.poster ? `${base}/${video.poster}` : undefined}
          onClick={() => (playing ? pause() : play())}
        >
          {video.captions && (
            <track
              kind="captions"
              src={`${base}/${video.captions}`}
              srcLang="en"
              label="English"
              default={ccOn}
              onLoad={(e) => { e.currentTarget.track.mode = ccOn ? 'showing' : 'hidden'; }}
            />
          )}
        </video>

        {phase === 'starting' && <div className="overlay"><div className="spinner" aria-label="Loading" /></div>}
        {phase === 'ready' && !playing && !check && !awayPaused && !ended && (
          <button className="overlay overlay-button" onClick={play} aria-label="Play">
            <span className="big-play">▶</span>
          </button>
        )}
        {phase === 'ready' && playing && buffering && <div className="overlay passive"><div className="spinner" aria-label="Loading" /></div>}
        {phase === 'ready' && !playing && !buffering && !awayPaused && !check && !ended && (
          <button className="big-play" onClick={play} aria-label="Play the video">
            <span aria-hidden="true">▶</span> {position > 1 ? 'Continue' : 'Play'}
          </button>
        )}
        {phase === 'ready' && ended && !check && (
          <div className="overlay modal" role="status">
            <div className="overlay-card">
              <div className="spinner" aria-hidden="true" />
              <p>Saving your progress…</p>
              {slowFinish && (
                <>
                  <p className="note">This is taking longer than usual. Your progress is saved once the video is confirmed.</p>
                  <button className="link-button" onClick={leave}>Back to your videos</button>
                </>
              )}
            </div>
          </div>
        )}
        {awayPaused && !check && !ended && phase !== 'complete' && (
          <div className="overlay modal">
            <div className="overlay-card">
              <p>Paused while you were away.</p>
              <button className="button" onClick={play}>Continue watching</button>
              <p className="note">Your place is saved. If you close this page, open the link in your email again to continue from here.</p>
            </div>
          </div>
        )}
        {check && (
          <div className="overlay modal" role="dialog" aria-modal="true" aria-labelledby="check-title">
            <div className="overlay-card">
              <p id="check-title" className="check-title">{check.prompt}</p>
              {checkNote && <p className="note">{checkNote}</p>}
              <Countdown until={check.expiresAt} />
              <button className="button" onClick={answerCheck} autoFocus>I'm still watching</button>
            </div>
          </div>
        )}
        {phase === 'complete' && (
          <div className="overlay modal" role="dialog" aria-modal="true" aria-labelledby="done-title">
            <div className="overlay-card done-card">
              <p className="done-mark" aria-hidden="true">✓</p>
              <p id="done-title" className="done-title">Video {video.order_index} of {total} complete</p>
              <p className="done-sub">{video.title}</p>
              {(video.question_count ?? 0) > 0 && !video.complete ? (
                <>
                  <p className="done-next">
                    <span className="done-next-label">Before the next video</span>
                    <strong>{video.question_count} short question{video.question_count === 1 ? '' : 's'} about this video</strong>
                  </p>
                  <button className="button" onClick={onNext} autoFocus>Answer the questions</button>
                  <button className="link-button" onClick={onDone}>Back to your videos</button>
                </>
              ) : nextTitle ? (
                <>
                  <p className="done-next">
                    <span className="done-next-label">Up next, now unlocked</span>
                    <strong>{nextTitle}</strong>
                  </p>
                  <button className="button" onClick={onNext} autoFocus>▶ Play next video</button>
                  <button className="link-button" onClick={onDone}>Back to your videos</button>
                </>
              ) : (
                <>
                  <p className="done-next"><strong>That was the last video.</strong> One last step: confirm you understand, and your certificate is issued.</p>
                  <button className="button" onClick={onCertificate} autoFocus>Continue</button>
                  <button className="link-button" onClick={onDone}>Back to your videos</button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="progress-meta">
        <span className="time">{formatDuration(position)} / {formatDuration(totalS)}</span>
        <span className="lock-label">🔒 Locked — no skipping</span>
      </div>
      <div
        className={`progress ${blockedFlash ? 'blocked' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-label="Progress"
        onAnimationEnd={() => setBlockedFlash(false)}
      >
        <div className="progress-fill" style={{ width: `${pct}%` }} />
        <span className="progress-handle" style={{ left: `${pct}%` }} aria-hidden="true" />
      </div>
      <div className="controls">
        <button className="button" onClick={() => (playing ? pause() : play())} disabled={phase !== 'ready' || !!check}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <button className="button secondary" onClick={back10} disabled={phase !== 'ready'}>Back 10 s</button>
        {video.captions && (
          <button className={`button secondary cc-toggle ${ccOn ? 'on' : ''}`} onClick={() => setCcOn(!ccOn)} aria-pressed={ccOn}>
            <span className="cc-badge" aria-hidden="true">CC</span> {ccOn ? 'Captions on' : 'Captions off'}
          </button>
        )}
        {canFullscreen && <button className="button secondary" onClick={fullscreen}>Full screen</button>}
      </div>

      {skipNotice && (
        <div className="stack">
          <p className="note">Skipping ahead isn't available. The video continues from where you were.</p>
          <span className="skips-blocked">Skips blocked: {skipsBlocked}</span>
        </div>
      )}
      {connectionTrouble && <p className="note">Having trouble reaching Aurelius. Retrying…</p>}
      {phase === 'error' && <p className="error">{error}</p>}
      <p className="cert-required" role="note">
        <strong>You must receive your certificate before your surgery.</strong> It's issued once you've watched every video
        and answered its short questions.
      </p>
      <p className="hint">
        Watch the whole video to continue. It pauses if you switch away, and you'll be asked now and then to confirm you're still watching.
      </p>
      <p className="place-saved">
        <strong>Need a break? Your place is saved.</strong> You can stop at any time. To continue, open the link in your
        email again, on any phone or computer, and you'll pick up right where you left off.
      </p>
    </div>
  );
}

function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.ceil((Date.parse(until) - now) / 1000));
  return <p className="muted">{left > 0 ? `${left} seconds to respond` : 'Time is up. Please confirm to continue.'}</p>;
}
