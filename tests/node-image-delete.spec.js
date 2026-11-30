import { TEST_BASE_URL } from './helpers/test-environment.js'
import { test, expect } from './helpers/fixtures.js'
import { waitForAppReady } from './helpers/app.js'

const BASE_URL = TEST_BASE_URL
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

async function clearTestData(page) {
  await page.request.delete(`${BASE_URL}/api/test/clear`)
}

async function testLogin(page, userId = 1) {
  await page.goto(`${BASE_URL}/auth/test-login?user_id=${userId}`, { waitUntil: 'domcontentloaded' })
  await waitForAppReady(page)
}

async function createNodeWithImages(page, imageNames, savedContent) {
  const treeRes = await page.request.post(`${BASE_URL}/api/trees`, { data: { name: 'Image Delete Tree' } })
  const tree = (await treeRes.json()).data
  const rootRes = await page.request.get(`${BASE_URL}/api/trees/${tree.id}/nodes`)
  const rootId = String((await rootRes.json()).root_node_id)
  const nodeRes = await page.request.post(`${BASE_URL}/api/trees/${tree.id}/nodes/with-parent`, {
    data: { title: 'Image node', content: '', author_user_id: 1, parent_node_id: rootId }
  })
  const node = (await nodeRes.json()).data.node

  const images = []
  for (const name of imageNames) {
    const res = await page.request.post(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images`, {
      multipart: { file: { name, mimeType: 'image/png', buffer: PNG } }
    })
    images.push((await res.json()).data)
  }
  if (savedContent) {
    const putRes = await page.request.put(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}`, {
      data: { content: savedContent(images), author_user_id: 1 }
    })
    expect(putRes.ok()).toBeTruthy()
  }
  return { tree, node, images }
}

async function getSavedContent(page, treeId, nodeId) {
  const res = await page.request.get(`${BASE_URL}/api/trees/${treeId}/nodes/${nodeId}`)
  return (await res.json()).data.content
}

test.describe('画像削除時の content の扱い', () => {
  test.beforeEach(async ({ page }) => {
    await clearTestData(page)
    await testLogin(page, 1)
  })

  test('TC-IMGDEL-001: DELETE に現在の content を渡すと、除去後の文字列を editor_content で返し、DBには保存しない', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'], ([a]) => a.markdown)
    const [a, b] = images
    const editorContent = `${a.markdown}\n${b.markdown}\n未保存の追記`

    const res = await page.request.delete(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images/${a.id}`, {
      data: { content: editorContent }
    })
    expect(res.ok()).toBeTruthy()
    const body = (await res.json()).data
    expect(body.editor_content).toBe(`${b.markdown}\n未保存の追記`)
    expect(body.content_updated).toBe(true)
    // DB の content は「保存済みの content」から対象だけを取り除いたもの（渡した content は保存されない）
    expect(await getSavedContent(page, tree.id, node.id)).toBe('')
  })

  test('TC-IMGDEL-002: content を渡さない従来の呼び出しでは editor_content を返さない', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'], ([a]) => a.markdown)

    const res = await page.request.delete(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images/${images[0].id}`)
    expect(res.ok()).toBeTruthy()
    expect((await res.json()).data.editor_content).toBeUndefined()
  })

  test('TC-IMGDEL-003: content が文字列でなければ400（画像は削除されない）', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'], ([a]) => a.markdown)

    const res = await page.request.delete(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images/${images[0].id}`, {
      data: { content: 123 }
    })
    expect(res.status()).toBe(400)
    const listRes = await page.request.get(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images`)
    expect(((await listRes.json()).data || []).length).toBe(1)
  })

  async function openNodeEditor(page, treeId, nodeId, firstImageId) {
    await page.goto(`${BASE_URL}/index.html?tree=${treeId}&node=${nodeId}`)
    await page.waitForFunction(() => window.currentEditor && typeof window.currentEditor.value === 'function', null, { timeout: 15000 })
    await page.waitForSelector(`.node-image-icon-item[data-image-id="${firstImageId}"]`, { timeout: 15000 })
  }

  async function deleteImageFromMenu(page, imageId) {
    page.once('dialog', dialog => dialog.accept())
    await page.locator(`.node-image-icon-item[data-image-id="${imageId}"]`).click({ force: true })
    await page.locator(`.node-image-menu-action[data-action="delete"][data-image-id="${imageId}"]`).click({ force: true })
    await expect(page.locator(`.node-image-icon-item[data-image-id="${imageId}"]`)).toHaveCount(0)
  }

  test('TC-IMGDEL-004: 画像を削除しても、エディタの未保存の編集（別の画像タグ・追記）は消えず、未保存のまま残る', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'], ([a]) => a.markdown)
    const [a, b] = images
    await openNodeEditor(page, tree.id, node.id, a.id)

    // b は画像のみアップロード済みで、タグはエディタ上にだけある（未保存）状態
    const unsaved = `${a.markdown}\n${b.markdown}\n未保存の追記テキスト`
    await page.evaluate((value) => window.currentEditor.value(value), unsaved)

    await deleteImageFromMenu(page, a.id)

    await expect.poll(() => page.evaluate(() => window.currentEditor.value()))
      .toBe(`${b.markdown}\n未保存の追記テキスト`)
    expect(await page.evaluate(() => isDirty)).toBe(true)
    expect(await getSavedContent(page, tree.id, node.id)).toBe('')
    await expect(page.locator(`.node-image-icon-item[data-image-id="${b.id}"]`)).toHaveCount(1)
  })

  test('TC-IMGDEL-005: 未保存の編集が無いときは、エディタが削除後の content になり未保存にならない', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'], ([a, b]) => `${a.markdown}\n${b.markdown}`)
    const [a, b] = images
    await openNodeEditor(page, tree.id, node.id, a.id)

    await deleteImageFromMenu(page, a.id)

    await expect.poll(() => page.evaluate(() => window.currentEditor.value())).toBe(b.markdown)
    expect(await page.evaluate(() => isDirty)).toBe(false)
    expect(await getSavedContent(page, tree.id, node.id)).toBe(b.markdown)
  })
})

const imgHtml = (image, attrs = '') => `<img src="${image.url}"${attrs}>`

test.describe('画像削除で <img> タグも消す', () => {
  test.beforeEach(async ({ page }) => {
    await clearTestData(page)
    await testLogin(page, 1)
  })

  test('TC-IMGDEL-006: 同じ URL を src に持つ <img> も、保存済みの content と editor_content の両方から消え、別の画像の <img> は残る', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'],
      ([a, b]) => `前\n<img width="50%" src="${a.url}" />\n${imgHtml(b, ' width="30%"')}`)
    const [a, b] = images

    const res = await page.request.delete(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images/${a.id}`, {
      data: { content: `${a.markdown} と <img src='${a.url}'>\n${imgHtml(b)}` }
    })
    expect(res.ok()).toBeTruthy()
    expect((await res.json()).data.editor_content).toBe(` と \n${imgHtml(b)}`)
    expect(await getSavedContent(page, tree.id, node.id)).toBe(`前\n${imgHtml(b, ' width="30%"')}`)
  })
})

test.describe('画像メニューのサイズ変更', () => {
  test.beforeEach(async ({ page }) => {
    await clearTestData(page)
    await testLogin(page, 1)
  })

  const resizeUrl = (tree, node, image) => `${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/images/${image.id}/size`

  test('TC-IMGSIZE-001: PUT .../size は保存済みの content の同じ画像を全部そのサイズにして保存し、渡した content は書き換えて返すだけ', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'],
      ([a, b]) => `${a.markdown}\n本文 ${a.markdown}\n${b.markdown}`)
    const [a, b] = images

    const res = await page.request.put(resizeUrl(tree, node, a), {
      data: { percent: 50, content: `${a.markdown}\n未保存` }
    })
    expect(res.ok()).toBeTruthy()
    const body = (await res.json()).data
    const sized = `<img src="${a.url}" alt="a.png" width="50%">`
    expect(body.editor_content).toBe(`${sized}\n未保存`)
    expect(body.content_updated).toBe(true)
    expect(await getSavedContent(page, tree.id, node.id)).toBe(`${sized}\n本文 ${sized}\n${b.markdown}`)

    const back = await page.request.put(resizeUrl(tree, node, a), { data: { percent: 100 } })
    expect((await back.json()).data.editor_content).toBeUndefined()
    expect(await getSavedContent(page, tree.id, node.id)).toBe(`${a.markdown}\n本文 ${a.markdown}\n${b.markdown}`)
  })

  test('TC-IMGSIZE-002: percent が選択肢の値でなければ400で、content は変わらない', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'], ([a]) => a.markdown)
    for (const percent of [55, 0, 110, '50', null]) {
      const res = await page.request.put(resizeUrl(tree, node, images[0]), { data: { percent } })
      expect(res.status()).toBe(400)
    }
    expect(await getSavedContent(page, tree.id, node.id)).toBe(images[0].markdown)
  })

  async function openEditorAndMenu(page, tree, node, image) {
    await page.goto(`${BASE_URL}/index.html?tree=${tree.id}&node=${node.id}`)
    await page.waitForFunction(() => window.currentEditor && typeof window.currentEditor.value === 'function', null, { timeout: 15000 })
    await page.waitForSelector(`.node-image-icon-item[data-image-id="${image.id}"]`, { timeout: 15000 })
  }

  async function openMenu(page, image) {
    await page.locator(`.node-image-icon-item[data-image-id="${image.id}"]`).click({ force: true })
    const menu = page.locator(`.node-image-icon-item[data-image-id="${image.id}"] .node-image-menu`)
    await expect(menu).toHaveClass(/active/)
    return menu
  }

  const sizeSelect = (page, image) => page.locator(`.node-image-menu-size[data-image-id="${image.id}"]`)

  test('TC-IMGSIZE-003: メニューに「サイズ変更」が削除の上にあり、サムネイルの見出しは無い。開くと本文の今のサイズが選ばれ、選ぶと本文が書き換わる', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'],
      ([a]) => `${imgHtml(a, ' alt="a.png" width="40%"')}\n本文\n${imgHtml(a, ' alt="a.png" width="40%"')}`)
    const [a] = images
    await openEditorAndMenu(page, tree, node, a)
    const menu = await openMenu(page, a)

    await expect(menu.locator('.node-image-menu-label')).toHaveCount(1) // ファイル名だけ
    await expect(menu.locator('.node-image-menu-preview')).toHaveCount(1)
    const order = await menu.locator('.node-image-menu-size, .node-image-menu-action[data-action="delete"]')
      .evaluateAll(els => els.map(el => el.className.includes('menu-size') ? 'size' : 'delete'))
    expect(order).toEqual(['size', 'delete'])
    const select = sizeSelect(page, a)
    await expect(select).toHaveValue('40')
    expect(await select.locator('option:not([disabled])').evaluateAll(opts => opts.map(o => o.value)))
      .toEqual(['100', '90', '80', '70', '60', '50', '40', '30', '20', '10'])

    await select.selectOption('100')
    await expect.poll(() => page.evaluate(() => window.currentEditor.value())).toBe(`${a.markdown}\n本文\n${a.markdown}`)
    expect(await page.evaluate(() => isDirty)).toBe(false)
    expect(await getSavedContent(page, tree.id, node.id)).toBe(`${a.markdown}\n本文\n${a.markdown}`)

    const reopened = await openMenu(page, a)
    await expect(reopened.locator('.node-image-menu-size')).toHaveValue('100')
  })

  test('TC-IMGSIZE-004: エディタの未保存の編集は消えず、未保存のまま残る', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'], ([a]) => a.markdown)
    const [a] = images
    await openEditorAndMenu(page, tree, node, a)
    await page.evaluate((value) => window.currentEditor.value(value), `${a.markdown}\n未保存の追記`)

    await openMenu(page, a)
    await sizeSelect(page, a).selectOption('30')

    const sized = `<img src="${a.url}" alt="a.png" width="30%">`
    await expect.poll(() => page.evaluate(() => window.currentEditor.value())).toBe(`${sized}\n未保存の追記`)
    expect(await page.evaluate(() => isDirty)).toBe(true)
    expect(await getSavedContent(page, tree.id, node.id)).toBe(sized)
  })

  test('TC-IMGSIZE-005: 選択肢にない値（px 指定）・タグごとに違うサイズは、選べない項目で表示する', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png', 'b.png'],
      ([a, b]) => `${imgHtml(a, ' width="300"')}\n${b.markdown}\n${imgHtml(b, ' width="20%"')}`)
    const [a, b] = images
    await openEditorAndMenu(page, tree, node, a)

    await openMenu(page, a)
    const selectA = sizeSelect(page, a)
    await expect(selectA.locator('option:checked')).toHaveText('その他（300）')
    await expect(selectA.locator('option:checked')).toHaveAttribute('disabled', '')

    await openMenu(page, b)
    await expect(sizeSelect(page, b).locator('option:checked')).toHaveText('混在')
  })
})

test.describe('画像メニューのキーボード操作', () => {
  test.beforeEach(async ({ page }) => {
    await clearTestData(page)
    await testLogin(page, 1)
  })

  test('TC-IMGSIZE-006: サイズの選択リストでキーを押してもメニューは閉じず、選び直せる', async ({ page }) => {
    const { tree, node, images } = await createNodeWithImages(page, ['a.png'], ([a]) => a.markdown)
    const [a] = images
    await page.goto(`${BASE_URL}/index.html?tree=${tree.id}&node=${node.id}`)
    await page.waitForSelector(`.node-image-icon-item[data-image-id="${a.id}"]`, { timeout: 15000 })
    await page.locator(`.node-image-icon-item[data-image-id="${a.id}"]`).click({ force: true })
    const select = page.locator(`.node-image-menu-size[data-image-id="${a.id}"]`)
    await select.focus()
    await select.press('Enter')
    await expect(page.locator(`.node-image-icon-item[data-image-id="${a.id}"] .node-image-menu`)).toHaveClass(/active/)
  })
})
