import gsap from "gsap";

interface TextAnimationState {
  scale: number;
  rotation: number;
  shadowBlur: number;
  opacity: number;
}

export function createEffectTimeline(canvasWidth: number, canvasHeight: number) {
  const state: TextAnimationState = {
    scale: 0,
    rotation: 0,
    shadowBlur: 20,
    opacity: 1,
  };

  const timeline = gsap.timeline({ paused: true });

  timeline
    .to(
      state,
      {
        scale: 1,
        duration: 0.3,
        ease: "back.out",
      },
      0
    )
    .to(
      state,
      {
        rotation: 12,
        duration: 0.15,
        ease: "sine.inOut",
      },
      0.15
    )
    .to(
      state,
      {
        rotation: -12,
        duration: 0.15,
        ease: "sine.inOut",
      },
      0.3
    )
    .to(
      state,
      {
        rotation: 8,
        duration: 0.12,
        ease: "sine.inOut",
      },
      0.45
    )
    .to(
      state,
      {
        rotation: -8,
        duration: 0.1,
        ease: "sine.inOut",
      },
      0.57
    )
    .to(
      state,
      {
        rotation: 0,
        duration: 0.08,
        ease: "sine.inOut",
      },
      0.67
    )
    .to(
      state,
      {
        shadowBlur: 50,
        duration: 0.3,
        ease: "power2.inOut",
      },
      0,
      "text-glow"
    )
    .to(
      state,
      {
        scale: 0,
        opacity: 0,
        duration: 0.28,
        ease: "power2.in",
      },
      0.6
    );

  return { state, timeline };
}

export function createRingAnimation(cx: number, cy: number, canvasSize: number) {
  const state = { radius: 0, opacity: 1 };

  const timeline = gsap.timeline({ paused: true });

  timeline.to(state, {
    radius: Math.max(canvasSize * 0.5, canvasSize),
    opacity: 0,
    duration: 0.28,
    ease: "power2.out",
  });

  return { state, timeline };
}
