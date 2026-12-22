import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

interface Props {
  analyserRef: RefObject<AnalyserNode | null>;
  playing: boolean;
}

const BAR_COUNT = 42;

/**
 * Bars under the track title. While audio plays it reads the shared
 * AnalyserNode; when idle it shows a slow, gentle wave so the strip keeps
 * its shape without pretending to react to silence.
 */
export default function MusicVisualizer({ analyserRef, playing }: Props) {
  const barsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const wrap = barsRef.current;
    if (!wrap) return;
    const bars = Array.from(wrap.children) as HTMLElement[];
    let data = new Uint8Array(128);
    let raf = 0;

    const tick = (time: number) => {
      const analyser = analyserRef.current;
      if (analyser && playing) {
        if (data.length !== analyser.frequencyBinCount) data = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(data);
        const binHz = analyser.context.sampleRate / 2 / data.length;
        const minHz = 30;
        const maxHz = Math.min(16000, binHz * data.length);
        const spread = maxHz / minHz;
        for (let i = 0; i < bars.length; i += 1) {
          // Log-spaced bands: every bar covers a musical range, so the top
          // bars are not squeezed into a handful of near-silent HF bins.
          const f0 = minHz * Math.pow(spread, i / bars.length);
          const f1 = minHz * Math.pow(spread, (i + 1) / bars.length);
          const start = Math.max(0, Math.floor(f0 / binHz));
          const end = Math.min(data.length - 1, Math.max(start, Math.ceil(f1 / binHz) - 1));
          let peak = 0;
          for (let b = start; b <= end; b += 1) peak = Math.max(peak, data[b]);
          // Gentle treble tilt compensates for music's natural HF rolloff.
          const tilt = 1 + (i / bars.length) * 1.1;
          bars[i].style.setProperty('--v', Math.min(1, (peak / 255) * tilt).toFixed(3));
        }
      } else {
        const phase = time / 700;
        for (let i = 0; i < bars.length; i += 1) {
          const v = 0.14 + 0.18 * (0.5 + 0.5 * Math.sin(phase + i * 0.55));
          bars[i].style.setProperty('--v', v.toFixed(3));
        }
      }
      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [analyserRef, playing]);

  return (
    <div className="music-visualizer" ref={barsRef} aria-hidden="true">
      {Array.from({ length: BAR_COUNT }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}
