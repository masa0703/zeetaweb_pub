import { test, expect } from '@playwright/test'
import {
  normalizeImageBaseName,
  readNodeImageSize,
  resizeNodeImageReferences,
  stripNodeImageMarkdownReferences,
  validateImageMagicBytes,
} from '../src/utils/node-images'
import { validateNodeImage } from '../src/services/node-images'

const url = (id: number) => `/api/trees/1/nodes/Abc123/images/${id}/file`
const tag = (alt: string, id: number) => `![${alt}](${url(id)})`

test('画像ファイル名のベース名から属性注入に使える文字と制御文字を除去する', () => {
  expect(normalizeImageBaseName('x"< >\u0000\n y')).toBe('x y')
})

test.describe('stripNodeImageMarkdownReferences: 対象の画像タグだけを取り除く', () => {
  test('隣接した画像タグ（区切りなし）でも対象だけが消える', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('a', 5)}${tag('b', 6)}`, url(5))).toBe(tag('b', 6))
    expect(stripNodeImageMarkdownReferences(`${tag('a', 6)}${tag('b', 5)}`, url(5))).toBe(tag('a', 6))
  })

  test('改行で近接した画像タグ: 対象の行だけが消え、空行は残らない', () => {
    const content = `${tag('a', 6)}\n${tag('b', 5)}\n${tag('c', 7)}`
    expect(stripNodeImageMarkdownReferences(content, url(5))).toBe(`${tag('a', 6)}\n${tag('c', 7)}`)
  })

  test('画像IDの前方一致（5 と 55）で巻き込まない', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('a', 55)}${tag('b', 5)}`, url(5))).toBe(tag('a', 55))
    expect(stripNodeImageMarkdownReferences(`${tag('a', 5)}${tag('b', 55)}`, url(5))).toBe(tag('b', 55))
  })

  test('altにタイトルがあっても、前後のタグを巻き込まない', () => {
    expect(stripNodeImageMarkdownReferences(`![a](${url(5)} "title")${tag('b', 6)}`, url(5))).toBe(tag('b', 6))
  })

  test('直前のaltに [ や ! を含んでも巻き込まない', () => {
    expect(stripNodeImageMarkdownReferences(`![a [x ! y](${url(6)})${tag('b', 5)}`, url(5)))
      .toBe(`![a [x ! y](${url(6)})`)
  })

  test('同じ行の前に閉じていない ![ があっても、無関係なテキストを消さない', () => {
    expect(stripNodeImageMarkdownReferences(`前文 ![書きかけ ${tag('b', 5)} 後文`, url(5)))
      .toBe('前文 ![書きかけ  後文')
  })

  test('対象のファイル名に ] を含んでいても取り除ける', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('img [1].png', 5)}\n${tag('b', 6)}`, url(5))).toBe(tag('b', 6))
  })

  test('文中のタグは、そのタグだけを取り除き前後の文字は触らない', () => {
    expect(stripNodeImageMarkdownReferences(`前 ${tag('a', 5)} 後`, url(5))).toBe('前  後')
  })

  test('同じ画像のタグが複数あれば、すべて取り除く', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('a', 5)}\n本文\n${tag('a2', 5)}`, url(5))).toBe('本文')
  })

  test('画像だけの content は空文字になる', () => {
    expect(stripNodeImageMarkdownReferences(tag('a', 5), url(5))).toBe('')
  })

  test('最終行のタグを消しても、他の行（強制改行・連続する空行）は書き換えない', () => {
    const content = `行1  \n行2\n\n\n\n行3\n${tag('b', 5)}`
    expect(stripNodeImageMarkdownReferences(content, url(5))).toBe('行1  \n行2\n\n\n\n行3')
  })

  test('CRLF の content でもタグの行だけを消す', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('a', 5)}\r\n${tag('b', 6)}`, url(5))).toBe(tag('b', 6))
  })

  test('対象のタグを含まない content は一切変更しない（行末空白・連続する空行も保持）', () => {
    const content = `abc  \n\n\n\ndef  \n${tag('b', 6)}  `
    expect(stripNodeImageMarkdownReferences(content, url(5))).toBe(content)
  })

  test('空・null・undefined は空文字を返す', () => {
    expect(stripNodeImageMarkdownReferences('', url(5))).toBe('')
    expect(stripNodeImageMarkdownReferences(null, url(5))).toBe('')
    expect(stripNodeImageMarkdownReferences(undefined, url(5))).toBe('')
  })
})

const imgTag = (id: number, attrs = '') => `<img src="${url(id)}"${attrs}>`

test.describe('stripNodeImageMarkdownReferences: <img> タグも取り除く', () => {
  test('<img> だけの行は行ごと取り除く', () => {
    expect(stripNodeImageMarkdownReferences(`前\n${imgTag(5, ' width="50%"')}\n後`, url(5))).toBe('前\n後')
  })

  test('同じ行に他の文字があれば、タグだけを取り除く', () => {
    expect(stripNodeImageMarkdownReferences(`前 ${imgTag(5)} 後`, url(5))).toBe('前  後')
  })

  test('別の画像の <img>（IDの前方一致を含む）は残す', () => {
    const content = `${imgTag(55, ' width="50%"')}\n${imgTag(6)}\n${imgTag(5)}`
    expect(stripNodeImageMarkdownReferences(content, url(5))).toBe(`${imgTag(55, ' width="50%"')}\n${imgTag(6)}`)
  })

  test('属性の順番・引用符・/> の有無・大文字の IMG に対応する', () => {
    const variants = [
      `<img width="50%" src="${url(5)}" alt="a">`,
      `<img src='${url(5)}' width='50%'>`,
      `<img src="${url(5)}" />`,
      `<img src=${url(5)}>`,
      `<IMG SRC="${url(5)}" WIDTH="50%">`,
      `<img\n  src="${url(5)}"\n  width="50%"\n>`,
      `<img alt="a > b" src="${url(5)}">`,
    ]
    for (const variant of variants) {
      expect(stripNodeImageMarkdownReferences(`${variant}\n残す`, url(5))).toBe('残す')
    }
  })

  test('![…](url) と <img> が混在していても両方取り除く', () => {
    expect(stripNodeImageMarkdownReferences(`${tag('a', 5)}\n本文\n${imgTag(5, ' width="30%"')}`, url(5))).toBe('本文')
  })

  test('src が無い <img>・別の属性に URL を持つ <img> は残す', () => {
    const content = `<img alt="${url(5)}">\n<img data-src="${url(5)}" src="${url(6)}">`
    expect(stripNodeImageMarkdownReferences(content, url(5))).toBe(content)
  })
})

test.describe('readNodeImageSize: 本文から今のサイズを読む', () => {
  test('![…](url) は 100、<img width="N%"> は N', () => {
    expect(readNodeImageSize(tag('a', 5), url(5))).toEqual({ kind: 'percent', percent: 100 })
    expect(readNodeImageSize(imgTag(5, ' width="40%"'), url(5))).toEqual({ kind: 'percent', percent: 40 })
    expect(readNodeImageSize(imgTag(5), url(5))).toEqual({ kind: 'percent', percent: 100 })
  })

  test('タグが無いときは none', () => {
    expect(readNodeImageSize(`本文 ${tag('a', 6)}`, url(5))).toEqual({ kind: 'none' })
  })

  test('選択肢にない値（px・10刻みでない%）は custom で、元の値を返す', () => {
    expect(readNodeImageSize(imgTag(5, ' width="300"'), url(5))).toEqual({ kind: 'custom', value: '300' })
    expect(readNodeImageSize(imgTag(5, ' width="55%"'), url(5))).toEqual({ kind: 'custom', value: '55%' })
  })

  test('複数のタグのサイズがそろっていれば その値、違えば mixed', () => {
    expect(readNodeImageSize(`${imgTag(5, ' width="40%"')}\n${imgTag(5, " width='40%'")}`, url(5))).toEqual({ kind: 'percent', percent: 40 })
    expect(readNodeImageSize(`${tag('a', 5)}\n${imgTag(5, ' width="40%"')}`, url(5))).toEqual({ kind: 'mixed' })
  })
})

test.describe('resizeNodeImageReferences: 本文の画像のサイズを変える', () => {
  test('90% 以下は <img src alt width> にする（alt は元の ![…] の文字）', () => {
    expect(resizeNodeImageReferences(`前\n${tag('a.png', 5)}\n後`, url(5), 50, 'file.png'))
      .toBe(`前\n<img src="${url(5)}" alt="a.png" width="50%">\n後`)
  })

  test('100% は ![alt](url) に戻す（alt は <img> の alt）', () => {
    expect(resizeNodeImageReferences(`<img width='30%' alt="a.png" src="${url(5)}" />`, url(5), 100, 'file.png'))
      .toBe(tag('a.png', 5))
  })

  test('alt が無い <img> はファイル名を使う', () => {
    expect(resizeNodeImageReferences(imgTag(5, ' width="30%"'), url(5), 100, 'file.png')).toBe(tag('file.png', 5))
  })

  test('同じ画像のタグはすべて同じサイズにし、別の画像は触らない', () => {
    const content = `${tag('a', 5)} と ${imgTag(5, ' width="300"')}\n${tag('b', 6)}\n${imgTag(55, ' width="20%"')}`
    expect(resizeNodeImageReferences(content, url(5), 70, 'f.png')).toBe(
      `<img src="${url(5)}" alt="a" width="70%"> と <img src="${url(5)}" alt="f.png" width="70%">\n${tag('b', 6)}\n${imgTag(55, ' width="20%"')}`
    )
  })

  test('alt の " < > & は属性用にエスケープし、100% に戻すと元の文字に戻る', () => {
    const resized = resizeNodeImageReferences(tag('a "x" <y> & z', 5), url(5), 40, 'f.png')
    expect(resized).toBe(`<img src="${url(5)}" alt="a &quot;x&quot; &lt;y&gt; &amp; z" width="40%">`)
    expect(resizeNodeImageReferences(resized, url(5), 100, 'f.png')).toBe(tag('a "x" <y> & z', 5))
  })

  test('![…](url "title") の title は <img title> と相互に引き継ぐ', () => {
    const resized = resizeNodeImageReferences(`![a](${url(5)} "t")`, url(5), 40, 'f.png')
    expect(resized).toBe(`<img src="${url(5)}" alt="a" title="t" width="40%">`)
    expect(resizeNodeImageReferences(resized, url(5), 100, 'f.png')).toBe(`![a](${url(5)} "t")`)
  })

  test('対象のタグが無ければ content をそのまま返す', () => {
    const content = `abc  \n\n${tag('b', 6)}`
    expect(resizeNodeImageReferences(content, url(5), 50, 'f.png')).toBe(content)
    expect(resizeNodeImageReferences(null, url(5), 50, 'f.png')).toBe('')
  })
})

test.describe('画像の実体検査', () => {
  test('PNG のマジックバイトが申告 MIME と一致する', () => {
    expect(validateImageMagicBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png')).toBe(true)
    expect(validateImageMagicBytes(new Uint8Array([0x3c, 0x68, 0x74, 0x6d]), 'image/png')).toBe(false)
    expect(validateNodeImage(4, 'image/png', 'x.html', new Uint8Array([0x3c, 0x68, 0x74, 0x6d]))).toEqual({ ok: false, reason: 'invalid_content' })
  })
})
