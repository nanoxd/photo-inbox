/**
 * The photo screen's photo for photo `id`: the image already on screen when it shows that photo,
 * else a new one from `create`. The full preview is never cached, so a new image of the same photo
 * downloads it again and blanks the screen meanwhile; keeping it means a redraw, such as after
 * marking the photo, leaves it in place, and only switching photos loads one.
 */
export function heroFor(onScreen, id, create) {
  if (onScreen?.dataset.photo === id) return onScreen;
  const node = create();
  node.dataset.photo = id;
  return node;
}
