/**
 * The quick editor's text state, kept as pure functions so the save/typing race is testable.
 * `source` is the payload one load (open or reload) produced; only a new load replaces the text.
 */
export interface EditorBuffer<S> {
  source: S
  /** What the textarea shows now. */
  content: string
  /** What the file on disk holds, as far as the editor knows: the loaded or last saved text. */
  saved: string
}

export function loadEditorBuffer<S extends { content: string }>(source: S): EditorBuffer<S> {
  return { source, content: source.content, saved: source.content }
}

/** A new load replaces the text; the same payload again (any re-render) keeps the user's edits. */
export function syncEditorBuffer<S extends { content: string }>(buf: EditorBuffer<S>, source: S): EditorBuffer<S> {
  return buf.source === source ? buf : loadEditorBuffer(source)
}

export function editEditorBuffer<S>(buf: EditorBuffer<S>, content: string): EditorBuffer<S> {
  return content === buf.content ? buf : { ...buf, content }
}

/**
 * A save of `savedText` (the text as it was when the save started) finished. Only the baseline
 * moves: what was typed while the save ran stays, and the buffer stays dirty if it differs. A save
 * that finishes after another load replaced the buffer changes nothing.
 */
export function markEditorBufferSaved<S>(buf: EditorBuffer<S>, source: S, savedText: string): EditorBuffer<S> {
  if (buf.source !== source || buf.saved === savedText) return buf
  return { ...buf, saved: savedText }
}

export function isEditorBufferDirty<S>(buf: EditorBuffer<S>): boolean {
  return buf.content !== buf.saved
}
