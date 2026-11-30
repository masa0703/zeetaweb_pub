import { execFileSync } from 'node:child_process'
import { TEST_DB_PATH } from './helpers/test-environment.js'
import { test, expect } from './helpers/fixtures.js'
import { testLogin, openTreeEditor } from './helpers/app.js'
import { issueMcpAuth, callMcpWithBearer } from './helpers/mcp-oauth.js'

// ツリー編集履歴の画面（TC-ACTIVITY-UI-001〜006）。API は tests/tree-activity-api.spec.js
test.use({ viewport: { width: 1280, height: 800 }, timezoneId: 'Asia/Tokyo' })

const BUTTON = '#tree-activity-btn'
const MODAL = '#tree-activity-modal'
const ROW = `${MODAL} .tree-activity-row`
const PAGE_SIZE = 50

function sql(statement) {
  return execFileSync('sqlite3', ['-cmd', '.timeout 5000', TEST_DB_PATH, statement], { encoding: 'utf8' })
}

async function createTree(page, name) {
  const res = await page.request.post('/api/trees', { data: { name } })
  expect(res.ok(), await res.text()).toBeTruthy()
  return (await res.json()).data
}

async function child(page, tree, parentId, title) {
  const res = await page.request.post(`/api/trees/${tree.id}/nodes/with-parent`, {
    data: { title, content: `${title} content`, parent_node_id: parentId, author_user_id: 1 }
  })
  expect(res.ok(), await res.text()).toBeTruthy()
  return (await res.json()).data.node
}

async function activity(page, treeId) {
  const res = await page.request.get(`/api/trees/${treeId}/activity`)
  expect(res.ok(), await res.text()).toBeTruthy()
  return (await res.json()).data.items
}

/** 監査ログは waitUntil で書かれるので、API に count 件以上そろうまで待つ */
async function waitForActivity(page, treeId, count) {
  await expect.poll(async () => (await activity(page, treeId)).length, { timeout: 10000 }).toBeGreaterThanOrEqual(count)
}

async function openActivity(page) {
  await page.locator(BUTTON).click()
  await expect(page.locator(MODAL)).toBeVisible()
  await expect(page.locator(`${MODAL} .tree-activity-refresh`)).toBeEnabled()
}

function rowFor(page, title) {
  return page.locator(ROW, { has: page.locator('.tree-activity-node', { hasText: title }) }).first()
}

async function addMember(page, treeId, userId, role) {
  await testLogin(page, userId)
  await testLogin(page, 1)
  const res = await page.request.post(`/api/trees/${treeId}/members`, { data: { user_id: userId, role } })
  expect(res.ok(), await res.text()).toBeTruthy()
}

test.describe('ツリー編集履歴（画面）', () => {
  test('TC-ACTIVITY-UI-001: ボタンはロール表示の右・new ver. の左。オーナー/編集者のみ', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity button')
    await addMember(page, tree.id, 2, 'editor')
    await addMember(page, tree.id, 3, 'viewer')

    await page.addInitScript(() => { window.__VERSION_CHECK_CONFIG__ = { throttleMs: 0 } })
    await page.route('**/api/version', route => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ build: '0101-0000' })
    }))
    await openTreeEditor(page, tree.id)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('#update-badge')).toBeVisible()
    const order = await page.evaluate(() => {
      const left = document.getElementById('tree-header-title').parentElement
      return Array.from(left.children).map(el => el.id || el.className.split(' ')[0] || el.tagName)
    })
    const buttonIndex = order.indexOf('tree-activity-btn')
    expect(buttonIndex).toBeGreaterThan(order.indexOf('tree-header-title') + 1) // ロール表示の後
    expect(order[buttonIndex + 1]).toBe('update-badge-slot')
    await expect(page.locator(`${BUTTON} i.fa-clock-rotate-left`)).toBeVisible()

    await testLogin(page, 2)
    await openTreeEditor(page, tree.id)
    await expect(page.locator(BUTTON)).toBeVisible()

    await testLogin(page, 3)
    await openTreeEditor(page, tree.id)
    await expect(page.locator('#tree-header-title')).toHaveText('Activity button')
    await expect(page.locator(BUTTON)).toHaveCount(0)
  })

  test('TC-ACTIVITY-UI-002: 列・ローカル時刻・英語の操作名・(MCP)・削除済み・不明なユーザー・XSS', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity rows')
    const xssTitle = '<img src=x onerror="window.__activityXss=1">'
    const xss = await child(page, tree, tree.root_node_id, xssTitle)
    const gone = await child(page, tree, tree.root_node_id, 'Gone node')
    const auth = await issueMcpAuth(page, tree.id, 'full_access')
    const rpc = await callMcpWithBearer(page, tree.id, auth.key, {
      jsonrpc: '2.0', id: 'mcp-create', method: 'tools/call',
      params: { name: 'create_node', arguments: { title: 'From MCP', parent_ids: [tree.root_node_id] } }
    })
    expect(rpc.ok(), await rpc.text()).toBeTruthy()
    // 完全削除（ゴミ箱へ → 完全削除）
    expect((await page.request.delete(`/api/trees/${tree.id}/nodes/${gone.id}`)).ok()).toBeTruthy()
    await waitForActivity(page, tree.id, 4)
    const permanent = await page.request.delete(`/api/trees/${tree.id}/nodes/${gone.id}/permanent`)
    expect(permanent.ok(), await permanent.text()).toBeTruthy()
    sql(`UPDATE users SET display_name = NULL WHERE id = 1`)

    await openTreeEditor(page, tree.id)
    await openActivity(page)
    await expect(page.locator(`${MODAL} .tree-activity-columns`)).toContainText('日時')
    await expect(page.locator(`${MODAL} .tree-activity-columns`)).toContainText('操作した人')

    // 日時は UTC の記録を閲覧者のローカル時刻（Asia/Tokyo）で出す
    const items = await activity(page, tree.id)
    const first = items[0]
    const utc = new Date(`${first.created_at.replace(' ', 'T')}Z`)
    const jst = new Date(utc.getTime() + 9 * 3600 * 1000)
    const expected = jst.toISOString().slice(0, 16).replace('T', ' ')
    await expect(page.locator(`${ROW} .tree-activity-date`).first()).toHaveText(expected)

    // 操作名は日本語 UI でも英語のまま。MCP の行は「名前(MCP)」。名前が空なら「不明なユーザー」
    const mcpRow = rowFor(page, 'From MCP')
    await expect(mcpRow.locator('.tree-activity-op')).toHaveText('Created')
    await expect(mcpRow.locator('.tree-activity-actor')).toHaveText('不明なユーザー(MCP)')
    await expect(page.locator(`${ROW} .tree-activity-op`, { hasText: 'Moved to trash' })).toHaveCount(1)

    // 完全削除したノードは「削除済みノード」で「←」は押せない
    const deletedRows = page.locator(ROW, { has: page.locator('.tree-activity-node.is-deleted') })
    await expect(deletedRows.first().locator('.tree-activity-node')).toHaveText('削除済みノード')
    await expect(deletedRows.first().locator('.tree-activity-go')).toBeDisabled()

    // HTML を含む名前は文字のまま
    await expect(rowFor(page, xssTitle).locator('.tree-activity-node')).toHaveText(xssTitle)
    expect(await page.evaluate(() => window.__activityXss)).toBeUndefined()
    expect(xss.id).toBeTruthy()
  })

  test('TC-ACTIVITY-UI-002b: 0件と取得失敗の表示', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity empty')
    await openTreeEditor(page, tree.id)
    await page.route('**/api/trees/*/activity*', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { items: [], next_before: null } })
    }))
    await openActivity(page)
    await expect(page.locator(`${MODAL} .tree-activity-status`)).toHaveText('まだ履歴がありません')
    await page.unroute('**/api/trees/*/activity*')
    await page.route('**/api/trees/*/activity*', route => route.fulfill({ status: 500, body: 'boom' }))
    await page.locator(`${MODAL} .tree-activity-refresh`).click()
    await expect(page.locator(`${MODAL} .tree-activity-status`)).toHaveText('履歴を読み込めませんでした')
  })

  test('TC-ACTIVITY-UI-003: もっと表示・リフレッシュ（先頭に戻る・二重押し・失敗時は残す）', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity paging')
    for (let i = 0; i < PAGE_SIZE + 5; i += 1) await child(page, tree, tree.root_node_id, `Node ${i}`)
    await waitForActivity(page, tree.id, PAGE_SIZE)
    await openTreeEditor(page, tree.id)
    await openActivity(page)
    await expect(page.locator(ROW)).toHaveCount(PAGE_SIZE)
    await page.locator(`${MODAL} .tree-activity-more`).click()
    await expect.poll(() => page.locator(ROW).count()).toBeGreaterThan(PAGE_SIZE)
    const expanded = await page.locator(ROW).count()

    // 開いたまま新しい操作 → リフレッシュで先頭に出て、広げた分は閉じる
    await child(page, tree, tree.root_node_id, 'Brand new')
    await expect.poll(async () => (await activity(page, tree.id))[0]?.node?.title).toBe('Brand new')
    await page.locator(`${MODAL} .tree-activity-body`).evaluate(el => { el.scrollTop = el.scrollHeight })
    const refresh = page.locator(`${MODAL} .tree-activity-refresh`)
    await refresh.dblclick()
    await expect(page.locator(`${ROW} .tree-activity-node`).first()).toHaveText('Brand new')
    await expect(page.locator(ROW)).toHaveCount(PAGE_SIZE)
    expect(expanded).toBeGreaterThan(PAGE_SIZE)
    const ids = await page.locator(ROW).evaluateAll(rows => rows.map(r => r.dataset.activityId))
    expect(new Set(ids).size).toBe(ids.length)
    expect(await page.locator(`${MODAL} .tree-activity-body`).evaluate(el => el.scrollTop)).toBe(0)

    // 失敗してもそれまでの一覧は残る
    await page.route('**/api/trees/*/activity*', route => route.abort())
    await refresh.click()
    await expect(page.locator(`${MODAL} .tree-activity-status`)).toHaveText('履歴を読み込めませんでした')
    await expect(page.locator(ROW)).toHaveCount(PAGE_SIZE)
  })

  test('TC-ACTIVITY-UI-004: 「←」で通常/ゴミ箱/復元済み/逆ツリー/同じノードへ移動する', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity move')
    const parent = await child(page, tree, tree.root_node_id, 'Parent')
    const deep = await child(page, tree, parent.id, 'Deep child')
    const trashed = await child(page, tree, tree.root_node_id, 'Trashed node')
    const restored = await child(page, tree, tree.root_node_id, 'Restored node')
    expect((await page.request.delete(`/api/trees/${tree.id}/nodes/${trashed.id}`)).ok()).toBeTruthy()
    expect((await page.request.delete(`/api/trees/${tree.id}/nodes/${restored.id}`)).ok()).toBeTruthy()
    const restore = await page.request.post(`/api/trees/${tree.id}/nodes/${restored.id}/restore`)
    expect(restore.ok(), await restore.text()).toBeTruthy()
    await waitForActivity(page, tree.id, 7)

    await openTreeEditor(page, tree.id)
    // 通常のツリーにあるノード: 親を開いて選ぶ。ポップアップは閉じない
    await openActivity(page)
    await rowFor(page, 'Deep child').locator('.tree-activity-go').click()
    await expect(page.locator('#node-title')).toHaveValue('Deep child')
    await expect(page.locator(MODAL)).toBeVisible()
    expect(await page.evaluate(() => selectedNodeId)).toBe(deep.id)
    await expect(page.locator(`.tree-item[data-node-id="${deep.id}"]`).first()).toBeInViewport()

    // ゴミ箱にしかないノード: ゴミ箱表示に切り替える
    // 「←」のあともポップアップは開いたまま（2026-11-29 追加要件）
    await expect(page.locator(MODAL)).toBeVisible()
    await rowFor(page, 'Trashed node').locator('.tree-activity-go').click()
    await expect(page.locator('.tree-view-tab[data-view="trash"]')).toHaveClass(/active/)
    await expect(page.locator('#node-title')).toHaveValue('Trashed node')

    // ゴミ箱から戻したノード: 通常表示に戻る
    // 「←」のあともポップアップは開いたまま（2026-11-29 追加要件）
    await expect(page.locator(MODAL)).toBeVisible()
    await rowFor(page, 'Restored node').locator('.tree-activity-go').click()
    await expect(page.locator('.tree-view-tab[data-view="normal"]')).toHaveClass(/active/)
    await expect(page.locator('#node-title')).toHaveValue('Restored node')

    // 逆ツリー表示中でも開ける
    await page.locator('.tree-view-tab[data-view="reverse"]').click()
    // 「←」のあともポップアップは開いたまま（2026-11-29 追加要件）
    await expect(page.locator(MODAL)).toBeVisible()
    await rowFor(page, 'Parent').locator('.tree-activity-go').click()
    await expect(page.locator('#node-title')).toHaveValue('Parent')

    // いま開いているノード: 未保存の編集を残したまま位置だけ示す
    await page.locator('#node-title').fill('Parent (draft)')
    // 「←」のあともポップアップは開いたまま（2026-11-29 追加要件）
    await expect(page.locator(MODAL)).toBeVisible()
    await rowFor(page, 'Parent').locator('.tree-activity-go').click()
    await expect(page.locator(MODAL)).toBeVisible()
    await expect(page.locator('#unsaved-confirm-modal')).toHaveCount(0)
    await expect(page.locator('#node-title')).toHaveValue('Parent (draft)')
  })

  test('TC-ACTIVITY-UI-005: 未保存の編集は既存の確認を経る（保存/破棄/保存失敗）', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity unsaved')
    const a = await child(page, tree, tree.root_node_id, 'Node A')
    await child(page, tree, tree.root_node_id, 'Node B')
    await waitForActivity(page, tree.id, 2)
    await openTreeEditor(page, tree.id, a.id)
    await expect(page.locator('#node-title')).toHaveValue('Node A')
    const confirm = page.locator('#unsaved-confirm-modal')

    // 保存失敗: 移動せず、一覧も残る
    await page.locator('#node-title').fill('Node A (draft 1)')
    await page.route(`**/api/trees/${tree.id}/nodes/${a.id}`, route =>
      route.request().method() === 'PUT' ? route.fulfill({ status: 500, body: '{}' }) : route.continue())
    await openActivity(page)
    await rowFor(page, 'Node B').locator('.tree-activity-go').click()
    await expect(confirm).toBeVisible()
    await confirm.locator('.confirm-yes').click()
    await expect(page.locator(MODAL)).toBeVisible()
    await expect(page.locator('#node-title')).toHaveValue('Node A (draft 1)')
    await expect(rowFor(page, 'Node B').locator('.tree-activity-go')).toBeEnabled()
    await page.unroute(`**/api/trees/${tree.id}/nodes/${a.id}`)

    // 保存して移動
    await rowFor(page, 'Node B').locator('.tree-activity-go').click()
    await expect(confirm).toBeVisible()
    await confirm.locator('.confirm-yes').click()
    await expect(page.locator('#node-title')).toHaveValue('Node B')
    await expect(page.locator(MODAL)).toBeVisible()
    const saved = await (await page.request.get(`/api/trees/${tree.id}/nodes/${a.id}`)).json()
    expect(saved.data.title).toBe('Node A (draft 1)')

    // 破棄して移動
    await page.locator('#node-title').fill('Node B (discard me)')
    // 開いたままの一覧は読み直すまで名前が古い（Node A のまま）
    await rowFor(page, 'Node A').locator('.tree-activity-go').click()
    await expect(confirm).toBeVisible()
    await confirm.locator('.confirm-no').click()
    await expect(page.locator('#node-title')).toHaveValue('Node A (draft 1)')
    const discarded = await (await page.request.get(`/api/trees/${tree.id}/nodes`)).json()
    expect(JSON.stringify(discarded)).not.toContain('Node B (discard me)')
  })

  test('TC-ACTIVITY-UI-006: 閉じる/Escape・ツリー切替・英語/ダーク/375px', async ({ page }) => {
    await testLogin(page, 1)
    const treeA = await createTree(page, 'Activity tree A')
    const treeB = await createTree(page, 'Activity tree B')
    await child(page, treeA, treeA.root_node_id, 'Only in A')
    await child(page, treeB, treeB.root_node_id, 'Only in B')
    await waitForActivity(page, treeA.id, 1)
    await waitForActivity(page, treeB.id, 1)

    await openTreeEditor(page, treeA.id)
    await openActivity(page)
    await page.locator(`${MODAL} .tree-activity-close`).click()
    await expect(page.locator(MODAL)).toBeHidden()
    await openActivity(page)
    await page.keyboard.press('Escape')
    await expect(page.locator(MODAL)).toBeHidden()

    // ツリーの切替はページ遷移なので、切り替えた先では B の履歴だけが出る
    await openTreeEditor(page, treeB.id)
    await expect(page.locator(MODAL)).toHaveCount(0)
    await openActivity(page)
    await expect(rowFor(page, 'Only in B')).toBeVisible()
    await expect(page.locator(ROW, { hasText: 'Only in A' })).toHaveCount(0)

    // 英語・ダーク・375px
    await page.context().addCookies([{ name: 'lang', value: 'en', url: page.url() }])
    await page.addInitScript(() => localStorage.setItem('zeeta-theme', 'dark'))
    await page.setViewportSize({ width: 375, height: 760 })
    await openTreeEditor(page, treeB.id)
    await openActivity(page)
    await expect(page.locator(`${MODAL} .tree-activity-title`)).toHaveText('Tree activity')
    await expect(rowFor(page, 'Only in B').locator('.tree-activity-op')).toHaveText('Created')
    expect(await page.evaluate(() => document.documentElement.classList.contains('theme-dark'))).toBe(true)
    const box = await page.locator(`${MODAL} .tree-activity-dialog`).boundingBox()
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: 'tests/test-results/tree-activity-375-dark-en.png' })
  })

  test('TC-ACTIVITY-UI-007: 見出しでドラッグ移動・右下でサイズ変更・初期の高さは従来の半分', async ({ page }) => {
    await testLogin(page, 1)
    const tree = await createTree(page, 'Activity movable')
    for (let i = 0; i < 30; i += 1) await child(page, tree, tree.root_node_id, `Row ${i}`)
    await waitForActivity(page, tree.id, 30)
    await openTreeEditor(page, tree.id)
    await openActivity(page)
    const dialog = page.locator(`${MODAL} .tree-activity-dialog`)
    const box = async () => dialog.boundingBox()

    // 初期の高さ = (画面の高さ − 120px) / 2（従来の最大高さの半分）。一覧は中でスクロールする
    const viewportHeight = page.viewportSize().height
    const initial = await box()
    expect(Math.abs(initial.height - (viewportHeight - 120) / 2)).toBeLessThanOrEqual(2)
    expect(await page.locator(`${MODAL} .tree-activity-body`).evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)

    // 見出しをつかんで移動
    const title = page.locator(`${MODAL} .tree-activity-title`)
    const titleBox = await title.boundingBox()
    await page.mouse.move(titleBox.x + 5, titleBox.y + 5)
    await page.mouse.down()
    await page.mouse.move(titleBox.x + 205, titleBox.y + 105, { steps: 5 })
    await page.mouse.up()
    const moved = await box()
    expect(Math.round(moved.x - initial.x)).toBe(200)
    expect(Math.round(moved.y - initial.y)).toBe(100)

    // 画面の外へは出ない
    await page.mouse.move(moved.x + 20, moved.y + 15)
    await page.mouse.down()
    await page.mouse.move(moved.x + 3000, moved.y + 3000, { steps: 5 })
    await page.mouse.up()
    const clamped = await box()
    const viewport = page.viewportSize()
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(viewport.width + 1)
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(viewport.height + 1)
    expect(clamped.x).toBeGreaterThanOrEqual(0)

    // ボタンの上からはドラッグを始めない
    const refresh = page.locator(`${MODAL} .tree-activity-refresh`)
    const refreshBox = await refresh.boundingBox()
    await page.mouse.move(refreshBox.x + 5, refreshBox.y + 5)
    await page.mouse.down()
    await page.mouse.move(refreshBox.x - 200, refreshBox.y + 50, { steps: 5 })
    await page.mouse.up()
    expect(await box()).toEqual(clamped)

    // 右下をつかんでサイズ変更（最小 320×200）
    await page.evaluate(() => {
      const el = document.querySelector('#tree-activity-modal .tree-activity-dialog')
      el.style.left = '40px'; el.style.top = '100px'
    })
    expect(await dialog.evaluate(el => getComputedStyle(el).resize)).toBe('both')
    const before = await box()
    await page.mouse.move(before.x + before.width - 3, before.y + before.height - 3)
    await page.mouse.down()
    await page.mouse.move(before.x + before.width + 97, before.y + before.height + 147, { steps: 5 })
    await page.mouse.up()
    const resized = await box()
    expect(resized.width).toBeGreaterThan(before.width + 50)
    expect(resized.height).toBeGreaterThan(before.height + 50)
    await dialog.evaluate(el => { el.style.width = '10px'; el.style.height = '10px' })
    const smallest = await box()
    expect(smallest.width).toBeGreaterThanOrEqual(319)
    expect(smallest.height).toBeGreaterThanOrEqual(199)

    // 閉じて開き直しても位置・大きさは保つ
    await dialog.evaluate(el => { el.style.width = '500px'; el.style.height = '300px' })
    const kept = await box()
    await page.keyboard.press('Escape')
    await openActivity(page)
    expect(await box()).toEqual(kept)
  })
})
