// The two focus recipes of the panel (DESIGN.md, "Shape and space"). Both read the `ring` token, which is the
// accent, and both show for the keyboard only (`focus-visible`).

/**
 * For something people click: a button, a link, a tab. A 2 px outline of the accent, 2 px away from the element.
 * `outline-none` must never sit beside it, because it would turn this outline off.
 */
export const FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/**
 * For something people type into: an input, a textarea, a select trigger. The edge turns to the accent and a 1 px ring
 * of the accent joins it, so the field does not grow. `outline-hidden` takes the browser's own outline away, which would
 * double the ring, and unlike `outline-none` it keeps a transparent outline that Windows forced-colours mode still shows.
 */
export const FIELD_FOCUS = "focus-visible:outline-hidden focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring";
