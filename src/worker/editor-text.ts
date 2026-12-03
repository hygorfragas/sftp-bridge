import { decodeUtf8, detectLineEnding, looksBinary, normalizeLineEndings } from '../shared/file-utils.ts'
import { t } from '../shared/i18n/index.ts'
import type { LineEnding } from '../shared/types.ts'

/**
 * Turns a file's bytes into what the quick editor shows: LF-only text plus the file's own line
 * ending (restored on save). Text that is not valid UTF-8 (such as Latin-1) is shown read-only,
 * because saving its lossy decoding would replace every invalid byte with U+FFFD.
 */
export function decodeEditorText(
  buf: Uint8Array,
  forceText: boolean
): { content: string; lineEnding: LineEnding; readonly?: boolean } {
  if (!forceText && looksBinary(buf)) {
    throw new Error(t('worker.error.binaryFile'))
  }
  const { text, valid } = decodeUtf8(buf)
  return {
    content: normalizeLineEndings(text),
    lineEnding: detectLineEnding(text),
    ...(valid ? {} : { readonly: true })
  }
}
