# TK Gesture Experience

Interactive gesture-art project starter for:
- hand tracking (`@mediapipe/hands`)
- real-time neon drawing (`three.js` + React Three Fiber)
- animation choreography (`gsap`)
- sound (`howler`)
- state flow (`zustand`)

## Run locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Current starter

- Full-screen cinematic canvas
- Pointer-driven neon trail (placeholder for hand landmark input)
- Zustand draw store
- Clear control and background atmosphere layer

## Next build steps

1. Add `MediaPipe Hands` camera pipeline.
2. Map index-finger landmark to drawing coordinates.
3. Add gesture state machine (`idle`, `draw`, `grab`, `place`).
4. Add stroke recognition for `TK` / `Tanvi` trigger.
5. Trigger GSAP timeline: glow -> spin -> blossom burst.

## Deploy

### Vercel
1. Push repo to GitHub.
2. Import repo in Vercel.
3. Framework preset: `Next.js` (auto-detected).
4. Deploy.

### Cloudflare Pages
1. Connect GitHub repo.
2. Build command: `npm run build`
3. Build output: `.next`
4. Use Next.js support (Workers adapter flow if prompted).

### Render
1. Create new `Web Service` from GitHub.
2. Build command: `npm run build`
3. Start command: `npm run start`

## Storage fit

This project setup is lightweight and practical for your 2-4 GB cap. Keep media assets compressed and prefer sprite sheets over raw videos.
