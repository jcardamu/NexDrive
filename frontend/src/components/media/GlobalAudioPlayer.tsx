import React, { useEffect, useRef } from 'react';
import {
  Music,
  Pause,
  Play,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useStreamTicketUrl } from '@/lib/authenticatedMedia';
import { useAudioPlayerStore } from '@/stores/audioPlayerStore';

function formatTime(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return '0:00';
  const total = Math.floor(secs);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const GlobalAudioPlayer: React.FC = () => {
  const track = useAudioPlayerStore((s) => s.track);
  const playing = useAudioPlayerStore((s) => s.playing);
  const currentTime = useAudioPlayerStore((s) => s.currentTime);
  const duration = useAudioPlayerStore((s) => s.duration);
  const volume = useAudioPlayerStore((s) => s.volume);
  const muted = useAudioPlayerStore((s) => s.muted);
  const togglePlay = useAudioPlayerStore((s) => s.togglePlay);
  const setPlaying = useAudioPlayerStore((s) => s.setPlaying);
  const setProgress = useAudioPlayerStore((s) => s.setProgress);
  const setVolume = useAudioPlayerStore((s) => s.setVolume);
  const toggleMute = useAudioPlayerStore((s) => s.toggleMute);
  const close = useAudioPlayerStore((s) => s.close);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const { src: resolvedSrc } = useStreamTicketUrl(track?.url ?? null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !resolvedSrc) return;
    el.volume = muted ? 0 : volume;
  }, [volume, muted, resolvedSrc]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !resolvedSrc) return;
    if (playing) {
      el.play().catch(() => {
        setPlaying(false);
      });
    } else {
      el.pause();
    }
  }, [playing, resolvedSrc, setPlaying]);

  if (!track) return null;

  const handleSeek = (val: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(val)) return;
    el.currentTime = val;
    setProgress(val, duration);
  };

  return (
    <div
      role="region"
      aria-label="Reproductor de audio persistente"
      className="fixed bottom-3 left-1/2 -translate-x-1/2 z-40 w-[calc(100vw-1.5rem)] max-w-2xl rounded-2xl border bg-card/95 backdrop-blur-md shadow-2xl px-3.5 py-2.5 flex items-center gap-3 text-xs"
    >
      {resolvedSrc && (
        <audio
          ref={audioRef}
          src={resolvedSrc}
          preload="metadata"
          autoPlay
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => {
            const el = e.currentTarget;
            setProgress(el.currentTime, el.duration || 0);
          }}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            setProgress(el.currentTime, el.duration || 0);
          }}
          onEnded={() => setPlaying(false)}
        />
      )}

      <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-500 flex items-center justify-center shrink-0">
        <Music className="w-4 h-4" />
      </div>

      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex items-center justify-between gap-2">
          <p className="font-semibold truncate" title={track.node.name}>
            {track.node.name}
          </p>
          <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
            {formatTime(currentTime)} / {formatTime(duration)}
          </span>
        </div>
        <input
          type="range"
          min={0}
          max={duration > 0 ? duration : 1}
          step={0.1}
          value={Math.min(currentTime, duration > 0 ? duration : 1)}
          onChange={(e) => handleSeek(Number(e.target.value))}
          aria-label="Posición de reproducción"
          className="w-full h-1.5 accent-primary cursor-pointer"
        />
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={playing ? 'Pausar' : 'Reproducir'}
          className="w-8 h-8 rounded-xl bg-primary text-primary-foreground flex items-center justify-center hover:opacity-95"
        >
          {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
        </button>

        <div className="hidden sm:flex items-center gap-1">
          <button
            type="button"
            onClick={toggleMute}
            aria-label={muted ? 'Activar sonido' : 'Silenciar'}
            className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground"
          >
            {muted || volume === 0 ? (
              <VolumeX className="w-4 h-4" />
            ) : (
              <Volume2 className="w-4 h-4" />
            )}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            aria-label="Volumen"
            className="w-16 accent-primary cursor-pointer"
          />
        </div>

        <button
          type="button"
          onClick={close}
          aria-label="Cerrar reproductor"
          className="p-1.5 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
