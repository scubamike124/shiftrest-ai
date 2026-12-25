// Stand-in for the WebGL avatar (three.js is not installed for the harness; headless Chromium
// has no GPU). The page falls back to the same portrait it uses when WebGL fails.
export default function Avatar3D() {
  return null;
}
export function Avatar3DSkeleton() {
  return null;
}
export function preloadAvatarModel() {
  /* nothing to preload */
}
