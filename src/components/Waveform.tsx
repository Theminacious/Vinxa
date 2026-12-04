import { useEffect, useRef } from 'react';

const BARS = 72;
const STEP_MS = 55;

type Props = {
  you: number;
  guest: number;
  guestActive: boolean;
};

/**
 * Live input levels for both sources, scrolling right to left like a hardware
 * meter. Driven by the AudioWorklet RMS values already coming out of capture.
 */
export function Waveform({ you, guest, guestActive }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const youHistory = useRef<number[]>(new Array(BARS).fill(0));
  const guestHistory = useRef<number[]>(new Array(BARS).fill(0));
  const state = useRef({ you, guest, guestActive });
  state.current = { you, guest, guestActive };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let frame = 0;
    let lastStep = 0;
    let smoothYou = 0;
    let smoothGuest = 0;

    const render = (now: number) => {
      frame = window.requestAnimationFrame(render);

      if (now - lastStep >= STEP_MS) {
        lastStep = now;
        smoothYou = smoothYou * 0.5 + Math.min(1, state.current.you) * 0.5;
        smoothGuest = state.current.guestActive
          ? smoothGuest * 0.5 + Math.min(1, state.current.guest) * 0.5
          : 0;

        youHistory.current = [...youHistory.current.slice(1), smoothYou];
        guestHistory.current = [...guestHistory.current.slice(1), smoothGuest];
      }

      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.floor(rect.width * dpr));
      const height = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      ctx.clearRect(0, 0, width, height);

      const lane = height / 2;
      const gap = 1.5 * dpr;
      const drawLane = (history: number[], top: number, color: string) => {
        const mid = top + (lane - gap) / 2;
        const maxBar = (lane - gap) / 2 - 1 * dpr;
        const step = width / BARS;
        ctx.fillStyle = color;
        for (let index = 0; index < BARS; index++) {
          const value = history[index] ?? 0;
          const bar = Math.max(1 * dpr, value * maxBar);
          ctx.fillRect(index * step, mid - bar, Math.max(1 * dpr, step - 1.4 * dpr), bar * 2);
        }
      };

      drawLane(youHistory.current, 0, '#cdf75a');
      drawLane(guestHistory.current, lane, state.current.guestActive ? '#9db4ff' : '#2a2e37');
    };

    frame = window.requestAnimationFrame(render);
    return () => window.cancelAnimationFrame(frame);
  }, []);

  return (
    <div className="wave" aria-hidden="true">
      <div className="wave-tags">
        <span className="you">MIC</span>
        <span className="guest">{guestActive ? 'TAB' : '·'}</span>
      </div>
      <canvas ref={canvasRef} className="wave-canvas" />
    </div>
  );
}
