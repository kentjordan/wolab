// Shared state for <video>/<audio> viewers: metadata, errors, file size,
// playback options, and keeping the playback position across reloads.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ipc } from "../../../lib/ipc";

export interface MediaMeta {
  duration: number;
  width: number;
  height: number;
}

export function mediaErrorMessage(err: MediaError | null, kind: "video" | "audio"): string {
  switch (err?.code) {
    case 1:
      return "Playback was aborted.";
    case 2:
      return "The file could not be read.";
    case 3:
      return `The ${kind} could not be decoded. The file may be damaged or use an unsupported codec.`;
    case 4:
      return `This ${kind} format or codec is not supported by the system player.`;
    default:
      return err?.message || `The ${kind} could not be played.`;
  }
}

export function useMediaFile<T extends HTMLMediaElement>(path: string, url: string, version: number, kind: "video" | "audio") {
  const ref = useRef<T>(null);
  const [meta, setMeta] = useState<MediaMeta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [loop, setLoop] = useState(false);
  const [rate, setRate] = useState(1);
  const [playing, setPlaying] = useState(false);
  const resume = useRef<{ time: number; playing: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    ipc
      .stat(path)
      .then((s) => !cancelled && setSize(s.size))
      .catch(() => !cancelled && setSize(null));
    return () => {
      cancelled = true;
    };
  }, [path, version]);

  // Remember where playback was before the source changes on disk.
  const lastUrl = useRef(url);
  if (lastUrl.current !== url) {
    const el = ref.current;
    if (el && el.currentTime > 0) resume.current = { time: el.currentTime, playing: !el.paused };
    lastUrl.current = url;
  }

  useEffect(() => {
    setError(null);
  }, [url]);

  useEffect(() => {
    if (ref.current) ref.current.playbackRate = rate;
  }, [rate, meta]);

  const onLoadedMetadata = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const v = el as unknown as HTMLVideoElement;
    setMeta({ duration: el.duration, width: v.videoWidth ?? 0, height: v.videoHeight ?? 0 });
    el.playbackRate = rate;
    const r = resume.current;
    if (r) {
      resume.current = null;
      if (Number.isFinite(el.duration)) el.currentTime = Math.min(r.time, el.duration);
      if (r.playing) void el.play().catch(() => undefined);
    }
  }, [rate]);

  const onError = useCallback(() => {
    setError(mediaErrorMessage(ref.current?.error ?? null, kind));
  }, [kind]);

  // Metadata may already be available (e.g. cached) before listeners attach.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.readyState >= 1) onLoadedMetadata();
    else if (el.error) onError();
    // Only when the source changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const handlers = {
    onLoadedMetadata,
    onDurationChange: onLoadedMetadata,
    onCanPlay: () => {
      if (!meta) onLoadedMetadata();
    },
    onError,
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onEnded: () => setPlaying(false),
  };

  /** Space toggles playback, arrows seek (when focus is not on the native controls). */
  const onKeyDown = (e: KeyboardEvent) => {
    const el = ref.current;
    if (!el || e.metaKey || e.ctrlKey || e.altKey || e.target === el) return;
    if (e.target instanceof HTMLElement && e.target.closest("button, select, input, textarea, a")) return;
    if (e.key === " " || e.key === "k") {
      if (el.paused) void el.play().catch(() => undefined);
      else el.pause();
    } else if (e.key === "ArrowLeft" || e.key === "j") {
      el.currentTime = Math.max(0, el.currentTime - (e.shiftKey ? 15 : 5));
    } else if (e.key === "ArrowRight" || e.key === "l") {
      el.currentTime = Math.min(el.duration || Infinity, el.currentTime + (e.shiftKey ? 15 : 5));
    } else if (e.key === "m") {
      el.muted = !el.muted;
    } else return;
    e.preventDefault();
  };

  return { ref, meta, error, size, loop, setLoop, rate, setRate, playing, handlers, onKeyDown };
}

export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
