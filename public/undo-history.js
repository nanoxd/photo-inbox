// iPhones offer "Undo Typing" when shaken while the page has typing to undo. WebKit keeps one
// undo history for the whole page, until the page reloads: blurring, emptying, or removing a
// field leaves its typing in it. In a single-page app, typing a note once meant every later
// shake, such as moving the phone to take a photo, offered to undo it. WebKit clears the page's
// undo history whenever one of its frames unloads, so adding and removing an empty frame clears it.

const TEXT_FIELD = "textarea, input:not([type=checkbox], [type=radio], [type=file])";

/** Clears the page's undo history. Text already typed stays; only undoing it is no longer offered. */
export function clearUndoHistory(doc = document) {
  const frame = doc.createElement("iframe");
  frame.hidden = true;
  doc.body.append(frame);
  frame.remove();
}

/**
 * Clears the undo history once focus has left the text fields, so only the field being typed in
 * can be undone. Moving between fields or redrawing the focused one keeps it, and so does the
 * page losing focus to another app while a field is still focused.
 */
export function clearUndoAfterTyping(doc = document) {
  doc.addEventListener("focusout", (event) => {
    if (!event.target.matches?.(TEXT_FIELD)) return;
    // Focus has not moved yet during focusout; check where it went.
    setTimeout(() => {
      if (!doc.activeElement?.matches(TEXT_FIELD)) clearUndoHistory(doc);
    });
  });
}
