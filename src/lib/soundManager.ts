import { Howl } from "howler";

const audioContext = typeof window !== "undefined" && window.AudioContext ? new window.AudioContext() : null;

function createTone(freq: number, duration: number = 0.1, type: "sine" | "square" = "sine"): string {
  if (!audioContext) return "";
  const now = audioContext.currentTime;
  const osc = audioContext.createOscillator();
  const gain = audioContext.createGain();

  osc.connect(gain);
  gain.connect(audioContext.destination);

  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.2, now);
  gain.gain.exponentialRampToValueAtTime(0.01, now + duration);

  osc.start(now);
  osc.stop(now + duration);

  return "";
}

function playTone(freq: number, duration: number = 0.1, type: "sine" | "square" = "sine") {
  if (!audioContext) return;
  const now = audioContext.currentTime;
  const osc = audioContext.createOscillator();
  const gain = audioContext.createGain();

  osc.connect(gain);
  gain.connect(audioContext.destination);

  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.15, now);
  gain.gain.exponentialRampToValueAtTime(0.01, now + duration);

  osc.start(now);
  osc.stop(now + duration);
}

function playToneSequence(freqs: number[], duration: number = 0.08, gap: number = 0.05) {
  if (!audioContext) return;
  let time = audioContext.currentTime;
  for (const freq of freqs) {
    const now = time;
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();

    osc.connect(gain);
    gain.connect(audioContext.destination);

    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.1, now);
    gain.gain.exponentialRampToValueAtTime(0.01, now + duration);

    osc.start(now);
    osc.stop(now + duration);

    time += duration + gap;
  }
}

export const soundManager = {
  playBrushStart: () => playTone(220, 0.05),
  playBrushEnd: () => playTone(440, 0.08),
  playDetect: () => playToneSequence([523, 659], 0.08, 0.03),
  playExplosion: () => {
    if (!audioContext) return;
    playTone(800, 0.1, "square");
    setTimeout(() => playTone(600, 0.15, "square"), 30);
    setTimeout(() => playTone(400, 0.12, "square"), 60);
  },
  playGrab: () => playTone(880, 0.06),
};
