"use client";

import { useEffect, useMemo, useRef, useState } from "react";
// Defer importing heavy browser-only modules to runtime inside useEffect
// Keep these as `any` to avoid complicated cross-file type resolution during dev
let soundManager: any = null;
let createEffectTimeline: any = null;
let createRingAnimation: any = null;

type LandmarkPoint = { x: number; y: number };
type NormalizedLandmark = { x: number; y: number; z?: number };
type NormalizedLandmarkList = Array<NormalizedLandmark>;
type HandsResults = { multiHandLandmarks?: NormalizedLandmarkList[] };
type HandsLike = {
  setOptions: (opts: Record<string, unknown>) => void;
  onResults: (cb: (results: HandsResults) => void) => void;
  send: (input: { image: HTMLVideoElement }) => Promise<void>;
  close: () => void;
};

type HandState = {
  points: LandmarkPoint[];
  trail: LandmarkPoint[];
  drawing: LandmarkPoint[];
  drawPoseActive: boolean;
  grabPoseActive: boolean;
};

type SolidStroke = {
  id: number;
  points: LandmarkPoint[];
  offsetX?: number;
  offsetY?: number;
};

type BurstParticle = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  size: number;
  color: string;
  kind: "spark" | "petal";
};

type EffectState = {
  active: boolean;
  startedAt: number;
  text: string;
  exploded: boolean;
};

type Template = {
  name: "TK" | "TANVI";
  points: LandmarkPoint[];
};

declare global {
  interface Window {
    Hands?: new (config: { locateFile: (file: string) => string }) => HandsLike;
  }
}

const TRAIL_LIMIT = 96;
const DRAW_LIMIT = 380;
const MAX_SOLID_STROKES = 100;
const RESAMPLE_POINTS = 48;
const MATCH_THRESHOLD = 0.25; // Stricter matching - requires more precise letter sequences
const DRAW_POSE_STABLE_FRAMES = 3;
const DRAW_POSE_OFF_STABLE_FRAMES = 6; // Longer stability when releasing to prevent ghost drawing
const GRAB_POSE_STABLE_FRAMES = 4;
const MIN_STROKE_POINTS = 15;
const GRAB_RADIUS = 90;
const LOST_HAND_GRACE_FRAMES = 30;
const DETECTION_INTERVAL_MS = 16;
const HARD_RESET_LOST_FRAMES = 90;
const MAX_PARTICLES = 420;
const PINCH_GRAB_ON_RATIO = 0.35;
const PINCH_GRAB_OFF_RATIO = 0.50;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

const HAND_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`) as HTMLScriptElement | null;
    if (existing) {
      if (existing.dataset.loaded === "true") {
        resolve();
      } else {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error(`Failed loading ${src}`)), { once: true });
      }
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.onload = () => {
      script.dataset.loaded = "true";
      resolve();
    };
    script.onerror = () => reject(new Error(`Failed loading ${src}`));
    document.body.appendChild(script);
  });
}

function toScreenPoint(lm: { x: number; y: number }, width: number, height: number): LandmarkPoint {
  return { x: lm.x * width, y: lm.y * height };
}

function smoothPoint(prev: LandmarkPoint | null, next: LandmarkPoint, alpha: number): LandmarkPoint {
  if (!prev) return next;
  return {
    x: prev.x + (next.x - prev.x) * alpha,
    y: prev.y + (next.y - prev.y) * alpha,
  };
}

// Chaikin's Curve Smoothing Algorithm (Beautifies imperfect squiggly hand-drawn lines)
function smoothCurve(points: LandmarkPoint[], iterations = 3): LandmarkPoint[] {
  if (points.length < 3) return points;
  let current = points;
  for (let k = 0; k < iterations; k += 1) {
    const next: LandmarkPoint[] = [current[0]];
    for (let i = 0; i < current.length - 1; i += 1) {
      const p0 = current[i];
      const p1 = current[i + 1];
      next.push({ x: 0.75 * p0.x + 0.25 * p1.x, y: 0.75 * p0.y + 0.25 * p1.y });
      next.push({ x: 0.25 * p0.x + 0.75 * p1.x, y: 0.25 * p0.y + 0.75 * p1.y });
    }
    next.push(current[current.length - 1]);
    current = next;
  }
  return current;
}

function filterLandmarks(landmarks: NormalizedLandmarkList): NormalizedLandmarkList | null {
  return landmarks;
}

function getPinchAnchor(points: LandmarkPoint[]): LandmarkPoint | null {
  const thumbTip = points[4];
  const indexTip = points[8];
  if (!thumbTip || !indexTip) return null;
  return { x: (thumbTip.x + indexTip.x) * 0.5, y: (thumbTip.y + indexTip.y) * 0.5 };
}

function isPinchGrabPose(lm: NormalizedLandmarkList, wasActive: boolean): boolean {
  const thumbTip = lm[4];
  const indexTip = lm[8];
  const wrist = lm[0];
  const middleMcp = lm[9];
  if (!thumbTip || !indexTip || !wrist || !middleMcp) return false;
  const palmSize = Math.max(distance(wrist, middleMcp), 0.0001);
  const pinchRatio = distance(thumbTip, indexTip) / palmSize;
  return wasActive ? pinchRatio <= PINCH_GRAB_OFF_RATIO : pinchRatio <= PINCH_GRAB_ON_RATIO;
}

function distance(a: NormalizedLandmark, b: NormalizedLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function jointAngle(a: NormalizedLandmark, b: NormalizedLandmark, c: NormalizedLandmark): number {
  const abx = a.x - b.x;
  const aby = a.y - b.y;
  const cbx = c.x - b.x;
  const cby = c.y - b.y;
  const denom = Math.hypot(abx, aby) * Math.hypot(cbx, cby);
  if (denom === 0) return 0;
  const cosine = Math.min(1, Math.max(-1, (abx * cbx + aby * cby) / denom));
  return (Math.acos(cosine) * 180) / Math.PI;
}

function fingerExtensionScore(lm: NormalizedLandmarkList, mcp: number, pip: number, tip: number): number {
  const mcpPoint = lm[mcp];
  const pipPoint = lm[pip];
  const tipPoint = lm[tip];
  const wrist = lm[0];
  if (!mcpPoint || !pipPoint || !tipPoint || !wrist) return 0;
  const angle = jointAngle(mcpPoint, pipPoint, tipPoint);
  const angleScore = clamp((angle - 120) / 45, 0, 1);
  const tipSpread = distance(tipPoint, wrist) / Math.max(distance(mcpPoint, wrist), 0.0001);
  const spreadScore = clamp((tipSpread - 1.0) / 0.45, 0, 1);
  const extensionBias = distance(tipPoint, mcpPoint) / Math.max(distance(pipPoint, mcpPoint), 0.0001);
  const biasScore = clamp((extensionBias - 1.0) / 0.8, 0, 1);
  return angleScore * 0.5 + spreadScore * 0.3 + biasScore * 0.2;
}

// Ultra-strict check to make sure a finger is physically bent towards the palm base
function isFingerDeeplyCurled(lm: NormalizedLandmarkList, mcp: number, tip: number): boolean {
  const wrist = lm[0];
  if (!wrist || !lm[mcp] || !lm[tip]) return false;
  const tipToWrist = distance(lm[tip], wrist);
  const mcpToWrist = distance(lm[mcp], wrist);
  // The tip must be closer to the wrist than the knuckle is (or very nearly so)
  return tipToWrist < mcpToWrist * 1.15;
}

function isThumbExtended(lm: NormalizedLandmarkList): boolean {
  const wrist = lm[0];
  const thumbMcp = lm[2];
  const thumbIp = lm[3];
  const thumbTip = lm[4];
  if (!wrist || !thumbMcp || !thumbIp || !thumbTip) return false;
  const angle = jointAngle(thumbMcp, thumbIp, thumbTip);
  const angleScore = clamp((angle - 110) / 45, 0, 1);
  const reachScore = clamp((distance(thumbTip, wrist) / Math.max(distance(thumbMcp, wrist), 0.0001) - 0.8) / 0.6, 0, 1);
  return angleScore * 0.65 + reachScore * 0.35 >= 0.45;
}

function isDrawPose(lm: NormalizedLandmarkList): boolean {
  const indexScore = fingerExtensionScore(lm, 5, 6, 8);
  // Ensure middle, ring, and pinky are intensely curled shut (stops false positives)
  const middleCurled = isFingerDeeplyCurled(lm, 9, 12);
  const ringCurled = isFingerDeeplyCurled(lm, 13, 16);
  const pinkyCurled = isFingerDeeplyCurled(lm, 17, 20);
  
  return indexScore >= 0.70 && middleCurled && ringCurled && pinkyCurled;
}

function isOpenHandPose(lm: NormalizedLandmarkList): boolean {
  const indexOpen = fingerExtensionScore(lm, 5, 6, 8) >= 0.55;
  const middleOpen = fingerExtensionScore(lm, 9, 10, 12) >= 0.55;
  const ringOpen = fingerExtensionScore(lm, 13, 14, 16) >= 0.5;
  const pinkyOpen = fingerExtensionScore(lm, 17, 18, 20) >= 0.5;
  return indexOpen && middleOpen && ringOpen && pinkyOpen;
}

function pathLength(points: LandmarkPoint[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}

function normalizeStroke(points: LandmarkPoint[], samples = RESAMPLE_POINTS): LandmarkPoint[] {
  if (points.length < 2) return points;
  const length = pathLength(points);
  if (length === 0) return points;
  const step = length / (samples - 1);
  const resampled: LandmarkPoint[] = [points[0]];
  let d = 0;
  let i = 1;
  let prev = points[0];
  while (i < points.length) {
    const curr = points[i];
    const seg = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    if (d + seg >= step) {
      const t = (step - d) / seg;
      const point = { x: prev.x + t * (curr.x - prev.x), y: prev.y + t * (curr.y - prev.y) };
      resampled.push(point);
      prev = point;
      d = 0;
    } else {
      d += seg;
      prev = curr;
      i += 1;
    }
  }
  while (resampled.length < samples) resampled.push(points[points.length - 1]);

  const minX = Math.min(...resampled.map((p) => p.x));
  const maxX = Math.max(...resampled.map((p) => p.x));
  const minY = Math.min(...resampled.map((p) => p.y));
  const maxY = Math.max(...resampled.map((p) => p.y));
  const scale = Math.max(1, maxX - minX, maxY - minY);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;

  return resampled.map((p) => ({ x: (p.x - cx) / scale, y: (p.y - cy) / scale }));
}

function strokeDistance(a: LandmarkPoint[], b: LandmarkPoint[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 1;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
  }
  return sum / n;
}

const TEMPLATES: Template[] = [
  {
    name: "TK",
    points: normalizeStroke([
      { x: 0.1, y: 0.15 }, { x: 0.9, y: 0.15 }, { x: 0.5, y: 0.15 }, { x: 0.5, y: 0.9 },
      { x: 0.58, y: 0.55 }, { x: 0.88, y: 0.3 }, { x: 0.58, y: 0.55 }, { x: 0.88, y: 0.85 },
    ]),
  },
  {
    name: "TANVI",
    points: normalizeStroke([
      { x: 0.08, y: 0.15 }, { x: 0.32, y: 0.15 }, { x: 0.2, y: 0.15 }, { x: 0.2, y: 0.88 },
      { x: 0.33, y: 0.88 }, { x: 0.42, y: 0.15 }, { x: 0.5, y: 0.88 },
      { x: 0.56, y: 0.15 }, { x: 0.56, y: 0.88 }, { x: 0.7, y: 0.15 }, { x: 0.84, y: 0.88 }, { x: 0.94, y: 0.15 },
      { x: 0.98, y: 0.15 }, { x: 0.98, y: 0.88 },
    ]),
  },
];

function detectWord(points: LandmarkPoint[]): "TK" | "TANVI" | null {
  if (points.length < 30) return null; // lowered constraint since smooth curves have fewer points originally
  const normalized = normalizeStroke(points);
  let best: { name: "TK" | "TANVI"; score: number } | null = null;
  for (const tpl of TEMPLATES) {
    const score = strokeDistance(normalized, tpl.points);
    if (!best || score < best.score) best = { name: tpl.name, score };
  }
  return best && best.score <= MATCH_THRESHOLD ? best.name : null;
}

function drawPalmShape(ctx: CanvasRenderingContext2D, points: LandmarkPoint[]) {
  const palmIndices = [0, 1, 5, 9, 13, 17];
  const palmPoints = palmIndices.map((idx) => points[idx]).filter(Boolean);
  if (palmPoints.length < 4) return;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(palmPoints[0].x, palmPoints[0].y);
  for (let i = 1; i < palmPoints.length; i += 1) {
    ctx.lineTo(palmPoints[i].x, palmPoints[i].y);
  }
  ctx.closePath();
  ctx.fillStyle = "rgba(70, 244, 255, 0.08)";
  ctx.shadowColor = "#39ecff";
  ctx.shadowBlur = 20;
  ctx.fill();
  ctx.restore();
}

export default function GestureExperience() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawPoseUi, setDrawPoseUi] = useState(false);
  const [grabPoseUi, setGrabPoseUi] = useState(false);
  const [fpsUi, setFpsUi] = useState(0);

  const handStateRef = useRef<HandState>({ points: [], trail: [], drawing: [], drawPoseActive: false, grabPoseActive: false });
  const effectRef = useRef<EffectState>({ active: false, startedAt: 0, text: "Tanvi", exploded: false });
  const particlesRef = useRef<BurstParticle[]>([]);
  const solidStrokesRef = useRef<SolidStroke[]>([]);
  const recentStrokesRef = useRef<LandmarkPoint[][]>([]);
  const smoothPointsRef = useRef<LandmarkPoint[] | null>(null);
  const frameRateRef = useRef({ frames: 0, lastTs: 0, fps: 0 });
  const gestureStableRef = useRef({ drawOn: 0, drawOff: 0, grabOn: 0, grabOff: 0 });
  const lostHandFramesRef = useRef(0);
  const strokeIdRef = useRef(1);
  const grabStateRef = useRef<{ strokeId: number | null; lastPoint: LandmarkPoint | null }>({ strokeId: null, lastPoint: null });
  const prevDrawPoseRef = useRef(false);
  const prevGrabPoseRef = useRef(false);
  const textAnimationRef = useRef<any>(null);
  const ringAnimationRef = useRef<any>(null);

  const connections = useMemo(() => HAND_CONNECTIONS, []);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let stopped = false;
    let rafId = 0;
    let hands: HandsLike | null = null;
    let stream: MediaStream | null = null;
    let isProcessing = false;
    let lastDetectionTs = 0;

    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    frameRateRef.current.lastTs = performance.now();
    resize();
    window.addEventListener("resize", resize);

    const spawnExplosion = (x: number, y: number, type: "celebrate" | "trash" = "celebrate") => {
      const sparkColor1 = type === "trash" ? "#ff4444" : "#ffffff";
      const sparkColor2 = type === "trash" ? "#ff8800" : "#ffc8df";
      const petalColor1 = type === "trash" ? "#ff2222" : "#ffd3e8";
      const petalColor2 = type === "trash" ? "#ff5555" : "#ffe9f4";
      const sparkCount = type === "trash" ? 60 : 180;
      const petalCount = type === "trash" ? 20 : 90;

      for (let i = 0; i < sparkCount && particlesRef.current.length < MAX_PARTICLES; i += 1) {
        const angle = Math.random() * Math.PI * 2;
        const speed = (type === "trash" ? 1.5 : 2.5) + Math.random() * 7;
        particlesRef.current.push({
          x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          life: 40 + Math.random() * 28,
          size: 2 + Math.random() * 4,
          color: Math.random() > 0.5 ? sparkColor1 : sparkColor2,
          kind: "spark",
        });
      }
      for (let i = 0; i < petalCount && particlesRef.current.length < MAX_PARTICLES; i += 1) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 1.2 + Math.random() * 4.5;
        particlesRef.current.push({
          x, y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 1,
          life: 140 + Math.random() * 140,
          size: 4 + Math.random() * 6,
          color: Math.random() > 0.45 ? petalColor1 : petalColor2,
          kind: "petal",
        });
      }
    };

    // Dynamically import browser-only modules to avoid running them during SSR
    (async () => {
      if (!soundManager) {
        const mod = await import("@/lib/soundManager");
        // eslint-disable-next-line prefer-destructuring
        soundManager = mod.soundManager;
      }
      if (!createEffectTimeline || !createRingAnimation) {
        const mod2 = await import("@/lib/effectsTimeline");
        createEffectTimeline = mod2.createEffectTimeline;
        createRingAnimation = mod2.createRingAnimation;
      }
      // initialize any animation refs lazily if required later
    })().catch((e) => {
      // non-fatal in client runtime; surfaces in console if needed
      // keep function quiet on failure
      // eslint-disable-next-line no-console
      console.warn("Deferred module load failed:", e);
    });

    const updateParticles = () => {
      const kept: BurstParticle[] = [];
      for (const p of particlesRef.current) {
        if (p.kind === "spark") {
          p.x += p.vx;
          p.y += p.vy;
          p.vx *= 0.97;
          p.vy *= 0.97;
          p.life -= 1;
        } else {
          p.x += p.vx;
          p.y += p.vy;
          p.vx *= 0.997;
          p.vy += 0.025;
          p.life -= 1;
        }
        if (p.life > 0 && kept.length < MAX_PARTICLES) kept.push(p);
      }
      particlesRef.current = kept;
    };

    const drawFrame = () => {
      const hand = handStateRef.current;
      const effect = effectRef.current;

      frameRateRef.current.frames += 1;
      const now = performance.now();
      if (now - frameRateRef.current.lastTs > 500) {
        frameRateRef.current.fps = Math.round((frameRateRef.current.frames * 1000) / (now - frameRateRef.current.lastTs));
        setFpsUi(frameRateRef.current.fps);
        frameRateRef.current.frames = 0;
        frameRateRef.current.lastTs = now;
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      if (hand.trail.length > 1) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.shadowColor = "#43eefe";
        ctx.shadowBlur = 8;
        for (let i = 1; i < hand.trail.length; i += 1) {
          const a = hand.trail[i - 1];
          const b = hand.trail[i];
          const t = i / hand.trail.length;
          ctx.beginPath();
          ctx.strokeStyle = `rgba(73, 240, 255, ${0.2 + t * 0.85})`;
          ctx.lineWidth = 1.5 + t * 3;
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (solidStrokesRef.current.length > 0) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.shadowBlur = 12;
        for (const stroke of solidStrokesRef.current) {
          if (stroke.points.length < 2) continue;
          const isGrabbed = grabStateRef.current.strokeId === stroke.id;
          const ox = stroke.offsetX ?? 0;
          const oy = stroke.offsetY ?? 0;
          
          ctx.beginPath();
          if (isGrabbed) {
            ctx.strokeStyle = "rgba(255, 235, 100, 0.98)";
            ctx.lineWidth = 8;
            ctx.shadowColor = "#ffeb64";
          } else {
            ctx.strokeStyle = "rgba(255, 178, 204, 0.95)";
            ctx.lineWidth = 5.5;
            ctx.shadowColor = "#ffc3de";
          }
          
          ctx.moveTo(stroke.points[0].x + ox, stroke.points[0].y + oy);
          for (let i = 1; i < stroke.points.length; i += 1) {
            ctx.lineTo(stroke.points[i].x + ox, stroke.points[i].y + oy);
          }
          ctx.stroke();
        }
        ctx.restore();
      }

      if (hand.drawing.length > 1) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.shadowColor = "#ff8cb0";
        ctx.shadowBlur = 6;
        for (let i = 1; i < hand.drawing.length; i += 1) {
          const a = hand.drawing[i - 1];
          const b = hand.drawing[i];
          const t = i / hand.drawing.length;
          ctx.beginPath();
          ctx.strokeStyle = `rgba(255, 140, 176, ${0.25 + t * 0.75})`;
          ctx.lineWidth = 2 + t * 3.2;
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      // --- Recycle Bin Render Logic ---
      const binX = canvas.width / 2;
      const binY = canvas.height - 80;
      const binRadius = 50;
      let isOverBin = false;

      if (hand.grabPoseActive && grabStateRef.current.strokeId !== null && grabStateRef.current.lastPoint) {
        const dist = Math.hypot(grabStateRef.current.lastPoint.x - binX, grabStateRef.current.lastPoint.y - binY);
        if (dist < binRadius + 30) isOverBin = true;
      }

      ctx.save();
      ctx.translate(binX, binY);
      ctx.beginPath();
      ctx.arc(0, 0, isOverBin ? 55 : 45, 0, Math.PI * 2);
      ctx.fillStyle = isOverBin ? "rgba(255, 50, 80, 0.3)" : "rgba(100, 100, 100, 0.15)";
      ctx.strokeStyle = isOverBin ? "rgba(255, 100, 120, 0.9)" : "rgba(200, 200, 200, 0.3)";
      ctx.lineWidth = 3;
      if (isOverBin) {
        ctx.shadowColor = "#ff3366";
        ctx.shadowBlur = 15;
      }
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isOverBin ? "#ffffff" : "rgba(200, 200, 200, 0.5)";
      ctx.font = isOverBin ? "28px Arial" : "24px Arial";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("🗑️", 0, 2);
      ctx.restore();
      // --------------------------------

      if (hand.points.length > 0) {
        drawPalmShape(ctx, hand.points);

        ctx.save();
        ctx.strokeStyle = "#43eefe";
        ctx.lineWidth = 2.5;
        ctx.shadowColor = "#43eefe";
        ctx.shadowBlur = 8;
        for (const [a, b] of connections) {
          const p1 = hand.points[a];
          const p2 = hand.points[b];
          if (!p1 || !p2) continue;
          ctx.beginPath();
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
        }
        ctx.restore();

        ctx.save();
        for (let i = 0; i < hand.points.length; i += 1) {
          const p = hand.points[i];
          const r = i === 8 ? 4.2 : 2.7;
          ctx.beginPath();
          ctx.fillStyle = i === 8 ? "#d6fbff" : "#7ff4ff";
          ctx.shadowColor = "#7ff4ff";
          ctx.shadowBlur = i === 8 ? 12 : 6;
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      if (effect.active) {
        const elapsed = performance.now() - effect.startedAt;
        const cx = canvas.width * 0.5;
        const cy = canvas.height * 0.42;

        if (elapsed < 620) {
          if (!textAnimationRef.current) {
            textAnimationRef.current = createEffectTimeline(canvas.width, canvas.height);
            textAnimationRef.current.timeline.play();
          }
          const t = textAnimationRef.current.state.scale;
          const rot = textAnimationRef.current.state.rotation;
          const blur = textAnimationRef.current.state.shadowBlur;

          ctx.save();
          ctx.translate(cx, cy);
          ctx.scale(t, t);
          ctx.rotate((rot * Math.PI) / 180);
          ctx.font = "700 88px Georgia, serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = "#fff4fa";
          ctx.shadowColor = "#ff97c9";
          ctx.shadowBlur = blur;
          ctx.globalAlpha = textAnimationRef.current.state.opacity;
          ctx.fillText(effect.text, 0, 0);
          ctx.restore();
        }

        if (!effect.exploded && elapsed > 620) {
          effect.exploded = true;
          ringAnimationRef.current = createRingAnimation(cx, cy, Math.max(canvas.width, canvas.height));
          ringAnimationRef.current.timeline.play();
          spawnExplosion(cx, cy, "celebrate");
        }

        if (elapsed >= 620 && elapsed < 900) {
          if (ringAnimationRef.current) {
            const r = ringAnimationRef.current.state.radius;
            const ringOpacity = ringAnimationRef.current.state.opacity;
            ctx.save();
            ctx.beginPath();
            ctx.strokeStyle = `rgba(255, 196, 224, ${Math.max(0.18, ringOpacity)})`;
            ctx.lineWidth = 8;
            ctx.shadowColor = "#ffd5eb";
            ctx.shadowBlur = 28;
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();

            const flashAlpha = Math.max(0, 1 - ringAnimationRef.current.state.opacity * 2);
            if (flashAlpha > 0) {
              ctx.save();
              ctx.fillStyle = `rgba(255, 235, 246, ${flashAlpha * 0.85})`;
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.restore();
            }
          }
        }

        if (elapsed > 900 && elapsed < 6200 && frameRateRef.current.fps > 22 && particlesRef.current.length < MAX_PARTICLES && Math.random() < 0.22) {
          particlesRef.current.push({
            x: Math.random() * canvas.width,
            y: -20,
            vx: -0.6 + Math.random() * 1.2,
            vy: 0.8 + Math.random() * 1.4,
            life: 260 + Math.random() * 220,
            size: 4 + Math.random() * 5,
            color: Math.random() > 0.4 ? "#ffd5ea" : "#ffeef8",
            kind: "petal",
          });
        }

        if (elapsed > 6500) {
          effect.active = false;
          effect.exploded = false;
          textAnimationRef.current = null;
          ringAnimationRef.current = null;
        }
      }

      updateParticles();
      for (const p of particlesRef.current) {
        ctx.save();
        const alpha = Math.max(0.05, p.life / (p.kind === "spark" ? 40 : 260));
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = p.kind === "spark" ? 4 : 3;
        ctx.beginPath();
        if (p.kind === "spark") {
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        } else {
          ctx.ellipse(p.x, p.y, p.size, p.size * 0.64, Math.PI / 6, 0, Math.PI * 2);
        }
        ctx.fill();
        ctx.restore();
      }

      rafId = window.requestAnimationFrame(drawFrame);
    };

    const onResults = (results: HandsResults) => {
      const landmarks = results.multiHandLandmarks?.[0];
      if (!landmarks) {
        lostHandFramesRef.current += 1;
        if (lostHandFramesRef.current <= LOST_HAND_GRACE_FRAMES) {
          const stable = gestureStableRef.current;
          stable.drawOn = 0;
          stable.grabOn = 0;
          stable.drawOff = Math.min(stable.drawOff + 1, DRAW_POSE_STABLE_FRAMES + 2);
          stable.grabOff = Math.min(stable.grabOff + 1, GRAB_POSE_STABLE_FRAMES + 2);
          
          let nextTrail = handStateRef.current.trail;
          if (nextTrail.length > 0) nextTrail = nextTrail.slice(2);

          handStateRef.current = {
            ...handStateRef.current,
            drawPoseActive: false,
            grabPoseActive: false,
            trail: nextTrail,
          };
          prevDrawPoseRef.current = false;
          prevGrabPoseRef.current = false;
          setDrawPoseUi(false);
          setGrabPoseUi(false);
          return;
        }

        if (lostHandFramesRef.current <= HARD_RESET_LOST_FRAMES) {
          handStateRef.current = {
            ...handStateRef.current,
            drawPoseActive: false,
            grabPoseActive: false,
          };
          prevDrawPoseRef.current = false;
          prevGrabPoseRef.current = false;
          setDrawPoseUi(false);
          setGrabPoseUi(false);
          return;
        }

        handStateRef.current = {
          points: [],
          trail: [],
          drawing: handStateRef.current.drawing,
          drawPoseActive: false,
          grabPoseActive: false,
        };
        smoothPointsRef.current = null;
        gestureStableRef.current = { drawOn: 0, drawOff: 0, grabOn: 0, grabOff: 0 };
        grabStateRef.current = { strokeId: null, lastPoint: null };
        setDrawPoseUi(false);
        setGrabPoseUi(false);
        return;
      }

      lostHandFramesRef.current = 0;
      const filteredLandmarks = filterLandmarks(landmarks);
      if (!filteredLandmarks) return;

      const rawPoints = filteredLandmarks.map((lm) => toScreenPoint(lm, canvas.width, canvas.height));
      const prevPoints = smoothPointsRef.current;
      
      const points = rawPoints.map((p, idx) => smoothPoint(prevPoints?.[idx] ?? null, p, 0.7));
      smoothPointsRef.current = points;

      const fingertip = points[8];
      const pinchAnchor = getPinchAnchor(points);
      const openHandPose = isOpenHandPose(landmarks);
      const rawDrawPose = !openHandPose && isDrawPose(landmarks);
      const rawGrabPose = isPinchGrabPose(landmarks, handStateRef.current.grabPoseActive);
      const prevDrawPose = handStateRef.current.drawPoseActive;
      const prevGrabPose = handStateRef.current.grabPoseActive;
      const stable = gestureStableRef.current;

      stable.drawOn = rawDrawPose ? stable.drawOn + 1 : 0;
      stable.drawOff = rawDrawPose ? 0 : stable.drawOff + 1;
      stable.grabOn = rawGrabPose ? stable.grabOn + 1 : 0;
      stable.grabOff = rawGrabPose ? 0 : stable.grabOff + 1;

      const drawPoseActive = prevDrawPose
        ? stable.drawOff < DRAW_POSE_OFF_STABLE_FRAMES
        : stable.drawOn >= DRAW_POSE_STABLE_FRAMES;
      const grabPoseActive = prevGrabPose
        ? stable.grabOff < GRAB_POSE_STABLE_FRAMES
        : stable.grabOn >= GRAB_POSE_STABLE_FRAMES;
      const drawing = [...handStateRef.current.drawing];

      if (!prevDrawPoseRef.current && drawPoseActive) {
        soundManager.playBrushStart();
      } else if (prevDrawPoseRef.current && !drawPoseActive) {
        soundManager.playBrushEnd();
      }

      if (!prevGrabPoseRef.current && grabPoseActive) {
        soundManager.playGrab();
      }

      if (grabPoseActive && drawing.length > 0) {
        drawing.length = 0;
        recentStrokesRef.current = []; // Reset stroke sequence when grabbing
      }

      let nextTrail = handStateRef.current.trail;
      if (fingertip && drawPoseActive && !grabPoseActive) {
        const prev = drawing[drawing.length - 1];
        if (!prev || Math.hypot(fingertip.x - prev.x, fingertip.y - prev.y) > 2.4) {
          drawing.push(fingertip);
        }
        nextTrail = [...nextTrail, fingertip].slice(-TRAIL_LIMIT);
      } else if (nextTrail.length > 0) {
        nextTrail = nextTrail.slice(2);
      }

      // SAVE STROKE BEFORE CLEARING (critical order!)
      const justReleasedDrawPose = prevDrawPose && !drawPoseActive;
      if (justReleasedDrawPose && drawing.length >= MIN_STROKE_POINTS) {
        // SMOOTHING MAGIC: Process Chaikin's algorithm to convert rough drawings into beautiful lines
        // Fewer iterations = faster finish time with still-smooth results
        const beautifiedStroke = smoothCurve(drawing, 2);
        
        solidStrokesRef.current = [
          ...solidStrokesRef.current,
          { id: strokeIdRef.current, points: beautifiedStroke },
        ].slice(-MAX_SOLID_STROKES);
        strokeIdRef.current += 1;

        // Add to recent strokes buffer (keep last 5 for pattern matching)
        recentStrokesRef.current = [
          ...recentStrokesRef.current,
          beautifiedStroke,
        ].slice(-5);

        // MULTI-STROKE DETECTION: Only detect words from complete sequences
        let detected: "TK" | "TANVI" | null = null;
        
        // Check if last 2 strokes form "TK" (need at least 2 strokes - strict count!)
        if (recentStrokesRef.current.length === 2) {
          const combinedPoints = recentStrokesRef.current.flat();
          detected = detectWord(combinedPoints);
          if (detected === "TK") {
            soundManager.playDetect();
            soundManager.playExplosion();
            effectRef.current = {
              active: true,
              startedAt: performance.now(),
              exploded: false,
              text: "TK",
            };
            particlesRef.current = [];
            recentStrokesRef.current = []; // Clear buffer after detection
          }
        }
        
        // Check if last 5 strokes form "TANVI" (need exactly 5 strokes - strict count!)
        if (recentStrokesRef.current.length === 5 && !detected) {
          const combinedPoints = recentStrokesRef.current.flat();
          detected = detectWord(combinedPoints);
          if (detected === "TANVI") {
            soundManager.playDetect();
            soundManager.playExplosion();
            effectRef.current = {
              active: true,
              startedAt: performance.now(),
              exploded: false,
              text: "Tanvi",
            };
            particlesRef.current = [];
            recentStrokesRef.current = []; // Clear buffer after detection
          }
        }
        
        drawing.length = 0;
      } else if (!drawPoseActive && drawing.length > 0) {
        // Clear drawing only if we're NOT releasing a stroke (prevents ghost drawing)
        drawing.length = 0;
      }

      if (pinchAnchor && grabPoseActive) {
        if (!prevGrabPose) {
          let bestStrokeId: number | null = null;
          let bestDistance = Number.POSITIVE_INFINITY;
          
          for (const stroke of solidStrokesRef.current) {
            const ox = stroke.offsetX ?? 0;
            const oy = stroke.offsetY ?? 0;
            // Quick test: check against a few points, not all
            const testPoints = stroke.points.length > 20 
              ? [stroke.points[0], stroke.points[Math.floor(stroke.points.length / 2)], stroke.points[stroke.points.length - 1]]
              : stroke.points;
            
            for (const p of testPoints) {
              const d = Math.hypot(pinchAnchor.x - (p.x + ox), pinchAnchor.y - (p.y + oy));
              if (d < bestDistance) {
                bestDistance = d;
                bestStrokeId = stroke.id;
              }
            }
          }
          
          grabStateRef.current = {
            strokeId: bestDistance <= GRAB_RADIUS ? bestStrokeId : null,
            lastPoint: pinchAnchor,
          };
        } else if (grabStateRef.current.strokeId !== null && grabStateRef.current.lastPoint) {
          const dx = pinchAnchor.x - grabStateRef.current.lastPoint.x;
          const dy = pinchAnchor.y - grabStateRef.current.lastPoint.y;
          
          solidStrokesRef.current = solidStrokesRef.current.map((stroke) =>
            stroke.id === grabStateRef.current.strokeId
              ? { 
                  ...stroke, 
                  offsetX: (stroke.offsetX ?? 0) + dx,
                  offsetY: (stroke.offsetY ?? 0) + dy,
                }
              : stroke
          );
          
          grabStateRef.current.lastPoint = pinchAnchor;
        }
      } else {
        // RECYCLE BIN DELETE LOGIC
        if (prevGrabPose && !grabPoseActive && grabStateRef.current.strokeId !== null && grabStateRef.current.lastPoint) {
          const binX = canvas.width / 2;
          const binY = canvas.height - 80;
          const distToBin = Math.hypot(grabStateRef.current.lastPoint.x - binX, grabStateRef.current.lastPoint.y - binY);
          
          if (distToBin < 80) { // Trash threshold radius
            solidStrokesRef.current = solidStrokesRef.current.filter(s => s.id !== grabStateRef.current.strokeId);
            spawnExplosion(binX, binY, "trash");
            // Optional: soundManager.playTrash?.();
          }
        }
        grabStateRef.current = { strokeId: null, lastPoint: null };
      }

      handStateRef.current = {
        points,
        trail: nextTrail,
        drawing: drawing.slice(-DRAW_LIMIT),
        drawPoseActive,
        grabPoseActive,
      };
      prevDrawPoseRef.current = drawPoseActive;
      prevGrabPoseRef.current = grabPoseActive;
      setDrawPoseUi(drawPoseActive);
      setGrabPoseUi(grabPoseActive);
    };

    const start = async () => {
      try {
        await loadScript("https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js");
        if (!window.Hands) throw new Error("MediaPipe Hands failed to initialize.");

        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60, max: 60 } },
          audio: false,
        });
        video.srcObject = stream;
        await video.play();

        hands = new window.Hands({
          locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
        });
        
        hands.setOptions({
          maxNumHands: 1,
          modelComplexity: 1, 
          selfieMode: true,
          minDetectionConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
        hands.onResults(onResults);

        const detectLoop = (ts: number) => {
          if (stopped) return;
          if (hands && video.readyState >= 2 && !isProcessing && ts - lastDetectionTs >= DETECTION_INTERVAL_MS) {
            lastDetectionTs = ts;
            isProcessing = true;
            void hands.send({ image: video }).finally(() => {
              isProcessing = false;
            });
          }
          window.requestAnimationFrame(detectLoop);
        };

        setReady(true);
        drawFrame();
        window.requestAnimationFrame(detectLoop);
      } catch {
        setError("Camera permission is required for hand tracking.");
      }
    };

    void start();

    return () => {
      stopped = true;
      window.removeEventListener("resize", resize);
      window.cancelAnimationFrame(rafId);
      if (hands) hands.close();
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (video.srcObject) video.srcObject = null;
    };
  }, [connections]);

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-black">
      <video ref={videoRef} className="hidden" playsInline muted />
      <canvas ref={canvasRef} className="absolute inset-0" />

      <div className="pointer-events-none absolute inset-x-0 top-0 p-4">
        <p className="text-xs tracking-[0.18em] text-white/70 uppercase">Canvas</p>
        <p className="mt-1 text-[11px] text-white/45">
          {error ?? (ready ? "Hand tracking active (Ultra-Strict Accuracy)" : "Starting webcam hand tracking...")}
        </p>
        <p className="mt-1 text-[11px] text-white/45">Draw pose: {drawPoseUi ? "ON ✓" : "OFF"} (index extended + 3 fingers deeply curled)</p>
        <p className="mt-1 text-[11px] text-white/45">Grab pose: {grabPoseUi ? "ON ✓" : "OFF"} (pinch thumb + index to grab & trash)</p>
        <p className="mt-1 text-[11px] text-white/35">Tracking fps: {fpsUi}</p>
      </div>
    </main>
  );
}