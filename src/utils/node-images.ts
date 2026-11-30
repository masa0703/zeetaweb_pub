export const MAX_NODE_IMAGE_SIZE_BYTES = 5 * 1024 * 1024

// image/svg+xml は意図的に許可しない。SVGはブラウザで直接開いた際にスクリプトが実行される
// （同一オリジンXSS）ため、アップロードを禁止し既存分は attachment 配信する
export const NODE_IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}
export const NODE_IMAGE_ALLOWED_MIMES = new Set(Object.keys(NODE_IMAGE_MIME_TO_EXT))

export function validateImageMagicBytes(bytes: Uint8Array, mimeType: string): boolean {
  const starts = (prefix: number[]) => prefix.every((value, index) => bytes[index] === value)
  switch (mimeType.toLowerCase()) {
    case 'image/png': return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'image/jpeg': return starts([0xff, 0xd8, 0xff])
    case 'image/gif': return starts([0x47, 0x49, 0x46, 0x38])
    case 'image/webp': return starts([0x52, 0x49, 0x46, 0x46]) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    default: return false
  }
}

export function resolveImageExt(fileNameRaw: string, mimeTypeRaw: string): string {
  const fileName = String(fileNameRaw || '').trim()
  const mimeType = String(mimeTypeRaw || '').toLowerCase()
  const byMime = NODE_IMAGE_MIME_TO_EXT[mimeType]
  if (byMime) return byMime

  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex >= 0) {
    const ext = fileName.slice(dotIndex + 1).toLowerCase()
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
      return ext === 'jpeg' ? 'jpg' : ext
    }
  }

  return ''
}

export function splitFileNameAndExt(fileNameRaw: string): { baseName: string; ext: string } {
  const input = String(fileNameRaw || '').trim()
  if (!input) return { baseName: 'image', ext: '' }

  const lastDot = input.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === input.length - 1) {
    return { baseName: input, ext: '' }
  }
  return {
    baseName: input.slice(0, lastDot),
    ext: input.slice(lastDot + 1).toLowerCase(),
  }
}

export function normalizeImageBaseName(rawBaseName: string): string {
  const cleaned = String(rawBaseName || '')
    .replace(/[\/\\]/g, ' ')
    .replace(/["<>\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || 'image'
}

export function buildStoredImageFileName(baseName: string, ext: string, serial: number): string {
  if (serial <= 1) return `${baseName}.${ext}`
  return `${baseName} (${serial}).${ext}`
}

export function buildNodeImageFileUrl(treeId: number, nodePublicId: string, imageId: number): string {
  return `/api/trees/${treeId}/nodes/${nodePublicId}/images/${imageId}/file`
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const NODE_IMAGE_SIZE_PERCENTS = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10] as const

type NodeImageReference = {
  start: number
  length: number
  alt: string | null
  title: string | null
  width: string | null
}

export type NodeImageSize =
  | { kind: 'none' }
  | { kind: 'percent'; percent: number }
  | { kind: 'custom'; value: string }
  | { kind: 'mixed' }

// <img ...>。属性値の中の > でタグが切れないよう、引用符の中は丸ごと読み飛ばす
const IMG_TAG_PATTERN = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
const HTML_ATTRIBUTE_PATTERN = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function parseImgAttributes(tag: string): Map<string, string> {
  const inner = tag.replace(/^<img\b/i, '').replace(/\/?>$/, '')
  const attributes = new Map<string, string>()
  for (const match of inner.matchAll(HTML_ATTRIBUTE_PATTERN)) {
    const name = match[1].toLowerCase()
    if (attributes.has(name)) continue
    attributes.set(name, decodeHtmlAttribute(match[2] ?? match[3] ?? match[4] ?? ''))
  }
  return attributes
}

/**
 * content の中で、指定した画像URLを指すタグ（`![alt](url)` と `<img src="url" …>`）を、出現順にすべて返す。
 * - `![…]` の alt は `](` と `![` と改行を含まない範囲に限る。alt を lazy な `.*?` にすると、
 *   `![a](他の画像)![b](対象)` で他の画像のタグまで巻き込んでしまう
 * - `<img>` は属性の順番・引用符（" ' なし）・`/>` の有無・大文字小文字を問わず、src が URL と一致するものだけ
 */
function findNodeImageReferences(content: string, imageUrl: string): NodeImageReference[] {
  const markdownPattern = new RegExp(
    `!\\[((?:(?!\\]\\(|!\\[)[^\\n])*)\\]\\(${escapeRegexLiteral(imageUrl)}(?:\\s+"([^"]*)")?\\)`,
    'g'
  )
  const markdownRefs = [...content.matchAll(markdownPattern)].map(match => ({
    start: match.index ?? 0,
    length: match[0].length,
    alt: match[1],
    title: match[2] ?? null,
    width: null,
  }))

  const htmlRefs = [...content.matchAll(IMG_TAG_PATTERN)].flatMap(match => {
    const attributes = parseImgAttributes(match[0])
    if ((attributes.get('src') ?? '').trim() !== imageUrl) return []
    return [{
      start: match.index ?? 0,
      length: match[0].length,
      alt: attributes.has('alt') ? attributes.get('alt') ?? '' : null,
      title: attributes.get('title') ?? null,
      width: attributes.has('width') ? (attributes.get('width') ?? '').trim() : null,
    }]
  })

  return [...markdownRefs, ...htmlRefs].sort((a, b) => a.start - b.start)
}

function referenceSizeValue(ref: NodeImageReference): string {
  return ref.width === null || ref.width === '' ? '100%' : ref.width
}

/**
 * 本文の中の、指定した画像のタグから今のサイズを読む。
 * - `![…](url)`・width の無い `<img>` は 100%、`<img width="N%">`（N は選択肢の値）は N%
 * - 選択肢にない値（px 指定や 55% など）は custom、タグごとにサイズが違えば mixed、タグが無ければ none
 */
export function readNodeImageSize(contentRaw: string | null | undefined, imageUrl: string): NodeImageSize {
  const refs = findNodeImageReferences(String(contentRaw || ''), imageUrl)
  if (refs.length === 0) return { kind: 'none' }
  const values = [...new Set(refs.map(referenceSizeValue))]
  if (values.length > 1) return { kind: 'mixed' }
  const percentMatch = /^(\d+)%$/.exec(values[0])
  const percent = percentMatch ? Number(percentMatch[1]) : NaN
  if ((NODE_IMAGE_SIZE_PERCENTS as readonly number[]).includes(percent)) return { kind: 'percent', percent }
  return { kind: 'custom', value: values[0] }
}

export function isNodeImageSizePercent(value: unknown): value is number {
  return typeof value === 'number' && (NODE_IMAGE_SIZE_PERCENTS as readonly number[]).includes(value)
}

function buildSizedImageTag(imageUrl: string, alt: string, title: string | null, percent: number): string {
  if (percent === 100) {
    const titlePart = title === null ? '' : ` "${title.replace(/"/g, '')}"`
    return `![${alt.replace(/\n/g, ' ')}](${imageUrl}${titlePart})`
  }
  const titleAttribute = title === null ? '' : ` title="${escapeHtmlAttribute(title)}"`
  return `<img src="${imageUrl}" alt="${escapeHtmlAttribute(alt)}"${titleAttribute} width="${percent}%">`
}

/**
 * content の中で、指定した画像を指すタグをすべて同じサイズにする。
 * - 100% は `![alt](url)`、それ以外は `<img src="url" alt="alt" width="N%">`
 * - alt は元のタグのもの（`![…]` の文字／`<img alt>`）を引き継ぎ、無ければ fallbackAlt（ファイル名）
 * - タグの外の文字は書き換えない
 */
export function resizeNodeImageReferences(
  contentRaw: string | null | undefined,
  imageUrl: string,
  percent: number,
  fallbackAlt: string
): string {
  const content = String(contentRaw || '')
  if (!content) return content
  // 後ろのタグから置き換えれば、前のタグの位置はずれない
  return findNodeImageReferences(content, imageUrl).reverse().reduce((current, ref) => {
    const replacement = buildSizedImageTag(imageUrl, ref.alt ?? fallbackAlt, ref.title, percent)
    return current.slice(0, ref.start) + replacement + current.slice(ref.start + ref.length)
  }, content)
}

/**
 * content から、指定した画像URLを指す画像タグ（`![alt](url)` と `<img src="url" …>`）だけを取り除く。
 * - タグだけの行は行ごと取り除く。それ以外（同じ行の他の文字・他の行）は書き換えない
 */
export function stripNodeImageMarkdownReferences(contentRaw: string | null | undefined, imageUrl: string): string {
  const content = String(contentRaw || '')
  if (!content) return content

  // 後ろのタグから取り除けば、前のタグの位置はずれない
  return findNodeImageReferences(content, imageUrl)
    .reverse()
    .reduce((current, ref) => removeTagAt(current, ref.start, ref.length), content)
}

function removeTagAt(content: string, tagStart: number, tagLength: number): string {
  const tagEnd = tagStart + tagLength
  const lineStart = content.lastIndexOf('\n', tagStart - 1) + 1
  const newlineIndex = content.indexOf('\n', tagEnd)
  const lineEnd = newlineIndex === -1 ? content.length : newlineIndex

  const isTagOnlyLine = content.slice(lineStart, tagStart).trim() === '' && content.slice(tagEnd, lineEnd).trim() === ''
  if (!isTagOnlyLine) return content.slice(0, tagStart) + content.slice(tagEnd)

  if (newlineIndex !== -1) return content.slice(0, lineStart) + content.slice(newlineIndex + 1)
  // 最終行: 直前の改行（CRLF なら \r も）ごと取り除く
  const cutIndex = content[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1
  return content.slice(0, Math.max(cutIndex, 0))
}
