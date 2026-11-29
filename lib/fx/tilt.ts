// How far a .tilt card leans toward the cursor.
// The same angle moves the edges of a big card much further than those of a small one (the distance grows with
// the square of the card's size), so a fully expanded answer slid hundreds of pixels away from under the cursor.
// Past FULL_TILT_SIZE the angle shrinks to match, which keeps the edges moving only a few pixels.
const FULL_TILT_SIZE = 600

const damp = (size: number) => Math.min(1, (FULL_TILT_SIZE / size) ** 2)

/** px and py are the cursor's position from the card's centre, from -0.5 to 0.5. Returns degrees. */
export function tiltAngles(px: number, py: number, width: number, height: number) {
  return { rx: -py * 4 * damp(height), ry: px * 5 * damp(width) }
}
