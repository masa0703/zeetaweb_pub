import { TEST_BASE_URL, TEST_DB_PATH } from './helpers/test-environment.js'
import { test, expect } from './helpers/fixtures.js'
import { execFileSync } from 'node:child_process'
import { issueMcpAuth, callMcpWithBearer } from './helpers/mcp-oauth.js'

const BASE_URL = TEST_BASE_URL
const OWNER = 1
const EDITOR = 2
const VIEWER = 3
const OUTSIDER = 4

// 履歴に出す13種（src/services/tree-activity.ts と一致させる）
const TARGET_ACTIONS = [
  'node.create', 'mcp.node.create', 'mcp.create_node_tree',
  'node.update', 'node.restore_content', 'mcp.node.update', 'mcp.node.update_title',
  'mcp.node.append_content', 'mcp.node.edit_content', 'mcp.node.restore_content',
  'node.restore', 'node.delete', 'mcp.trash_node',
]
const TARGET_ACTIONS_SQL = TARGET_ACTIONS.map((a) => `'${a}'`).join(',')

function localD1(sql) {
  const out = execFileSync('sqlite3', ['-json', '-cmd', '.timeout 5000', TEST_DB_PATH, sql], { encoding: 'utf8' })
  return JSON.parse(out.trim() || '[]')
}

function targetAuditIds(treeId) {
  return localD1(`SELECT id FROM audit_logs WHERE tree_id = ${Number(treeId)} AND action IN (${TARGET_ACTIONS_SQL}) ORDER BY created_at DESC, id DESC`)
    .map((row) => row.id)
}

function internalNodeId(publicId) {
  const rows = localD1(`SELECT id FROM nodes WHERE public_id = '${publicId}'`)
  return rows[0]?.id
}

async function login(page, userId) {
  const res = await page.request.get(`${BASE_URL}/auth/test-login?user_id=${userId}`, { maxRedirects: 0 })
  expect(res.status()).toBe(302)
}

async function createTree(page, name) {
  const res = await page.request.post(`${BASE_URL}/api/trees`, { data: { name } })
  expect(res.ok()).toBe(true)
  return (await res.json()).data
}

async function createNode(page, treeId, parentId, title, content = '', authorId = OWNER) {
  const res = await page.request.post(`${BASE_URL}/api/trees/${treeId}/nodes/with-parent`, {
    data: { title, content, author_user_id: authorId, parent_node_id: parentId },
  })
  expect(res.status(), await res.text()).toBe(201)
  return (await res.json()).data.node
}

async function getNode(page, treeId, nodeId) {
  const res = await page.request.get(`${BASE_URL}/api/trees/${treeId}/nodes/${nodeId}`)
  expect(res.ok()).toBe(true)
  return (await res.json()).data
}

async function updateNode(page, treeId, nodeId, fields) {
  const current = await getNode(page, treeId, nodeId)
  const res = await page.request.put(`${BASE_URL}/api/trees/${treeId}/nodes/${nodeId}`, {
    data: { ...fields, version: current.version },
  })
  expect(res.ok(), await res.text()).toBe(true)
}

async function trashNode(page, treeId, nodeId) {
  const res = await page.request.delete(`${BASE_URL}/api/trees/${treeId}/nodes/${nodeId}`)
  expect(res.ok(), await res.text()).toBe(true)
}

async function addMember(page, treeId, userId, role) {
  const res = await page.request.post(`${BASE_URL}/api/trees/${treeId}/members`, { data: { user_id: userId, role } })
  expect(res.status(), await res.text()).toBe(200)
}

async function fetchActivity(page, treeId, before) {
  const query = before === undefined ? '' : `?before=${encodeURIComponent(before)}`
  return page.request.get(`${BASE_URL}/api/trees/${treeId}/activity${query}`)
}

async function activityItems(page, treeId, before) {
  const res = await fetchActivity(page, treeId, before)
  expect(res.status()).toBe(200)
  return (await res.json()).data
}

/** 監査ログは waitUntil で書かれるため、期待件数に届くまで待つ */
async function waitForTargetLogs(treeId, count) {
  await expect.poll(() => targetAuditIds(treeId).length, { timeout: 15000 }).toBeGreaterThanOrEqual(count)
}

async function mcpTool(page, treeId, auth, name, args) {
  const res = await callMcpWithBearer(page, treeId, auth.key, {
    jsonrpc: '2.0', id: `${name}-${Date.now()}`, method: 'tools/call', params: { name, arguments: args },
  })
  const text = await res.text()
  expect(res.ok(), text).toBe(true)
  const body = JSON.parse(text)
  expect(body.result?.isError, text).toBeFalsy()
  return body.result.structuredContent
}

function collectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => collectKeys(v, keys))
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { keys.add(k); collectKeys(v, keys) }
  }
  return keys
}

test.describe('Tree activity API', () => {
  test('TC-ACTIVITY-API-001: オーナーと編集者だけが取得でき、別ツリーの行は返らない', async ({ page, request }) => {
    for (const id of [EDITOR, VIEWER, OUTSIDER]) await login(page, id)

    // 別ツリー（OUTSIDER所有）の操作
    const otherTree = await createTree(page, 'activity other tree')
    const otherNode = await createNode(page, otherTree.id, otherTree.root_node_id, 'other node', '', OUTSIDER)

    await login(page, OWNER)
    const tree = await createTree(page, 'activity permission tree')
    const node = await createNode(page, tree.id, tree.root_node_id, 'owner node')
    await addMember(page, tree.id, EDITOR, 'editor')
    await addMember(page, tree.id, VIEWER, 'viewer')
    await waitForTargetLogs(tree.id, 1)
    await waitForTargetLogs(otherTree.id, 1)

    const ownerData = await activityItems(page, tree.id)
    expect(ownerData.items.map((i) => i.node.public_id)).toEqual([node.id])
    expect(ownerData.items.some((i) => i.node.public_id === otherNode.id)).toBe(false)
    expect(ownerData.next_before).toBeNull()

    await login(page, EDITOR)
    expect((await fetchActivity(page, tree.id)).status()).toBe(200)

    await login(page, VIEWER)
    const viewerRes = await fetchActivity(page, tree.id)
    expect(viewerRes.status()).toBe(403)
    const viewerBody = await viewerRes.json()
    expect(viewerBody.success).toBe(false)
    expect(typeof viewerBody.error).toBe('string')

    await login(page, OUTSIDER)
    expect((await fetchActivity(page, tree.id)).status()).toBe(403)
    // 自分のツリーには自分のツリーの行だけ
    const outsiderData = await activityItems(page, otherTree.id)
    expect(outsiderData.items.map((i) => i.node.public_id)).toEqual([otherNode.id])

    // 未ログイン（cookie を持たない request コンテキスト）
    expect((await request.get(`${BASE_URL}/api/trees/${tree.id}/activity`)).status()).toBe(401)

    // tree_id が整数でない
    expect((await page.request.get(`${BASE_URL}/api/trees/abc/activity`)).status()).toBe(400)
  })

  test('TC-ACTIVITY-API-002: 対象の操作だけが operation 付きで返り、対象外は返らない', async ({ page }) => {
    await login(page, OWNER)
    const tree = await createTree(page, 'activity operations tree')
    const root = tree.root_node_id

    // REST: 登録・変更・本文の版の復元・ゴミ箱へ移動・ゴミ箱から復元
    const restNode = await createNode(page, tree.id, root, 'REST node', 'v1')
    await updateNode(page, tree.id, restNode.id, { content: 'v2' })
    const afterUpdate = await getNode(page, tree.id, restNode.id)
    const restoreContent = await page.request.post(
      `${BASE_URL}/api/trees/${tree.id}/nodes/${restNode.id}/history/1/restore`,
      { data: { if_version: afterUpdate.version } },
    )
    expect(restoreContent.ok(), await restoreContent.text()).toBe(true)
    const trashTarget = await createNode(page, tree.id, root, 'REST trash node')
    await trashNode(page, tree.id, trashTarget.id)
    const restore = await page.request.post(`${BASE_URL}/api/trees/${tree.id}/nodes/${trashTarget.id}/restore`, { data: {} })
    expect(restore.ok(), await restore.text()).toBe(true)

    // 対象外: 閲覧・親子関係・並び順
    await getNode(page, tree.id, restNode.id)
    const link = await page.request.post(`${BASE_URL}/api/trees/${tree.id}/relations`, {
      data: { parent_node_id: restNode.id, child_node_id: trashTarget.id },
    })
    expect(link.ok(), await link.text()).toBe(true)
    const reorder = await page.request.patch(
      `${BASE_URL}/api/trees/${tree.id}/relations/${restNode.id}/${trashTarget.id}/position`,
      { data: { position: 0 } },
    )
    expect(reorder.status()).toBeLessThan(500)

    // MCP: 登録・変更5種・ゴミ箱へ移動・一括登録
    const auth = await issueMcpAuth(page, tree.id)
    const mcpNode = await mcpTool(page, tree.id, auth, 'create_node', { title: 'MCP node', content: 'a', parent_ids: [root] })
    const mcpId = mcpNode.id
    let version = (await getNode(page, tree.id, mcpId)).version
    await mcpTool(page, tree.id, auth, 'update_node', { node_id: mcpId, content: 'b', if_version: version })
    await mcpTool(page, tree.id, auth, 'update_node_title', { node_id: mcpId, title: 'MCP node renamed' })
    await mcpTool(page, tree.id, auth, 'append_node_content', { node_id: mcpId, content: 'c' })
    await mcpTool(page, tree.id, auth, 'edit_node_content', { node_id: mcpId, old_str: 'c', new_str: 'd' })
    version = (await getNode(page, tree.id, mcpId)).version
    await mcpTool(page, tree.id, auth, 'restore_node_version', { node_id: mcpId, node_version: 1, if_version: version })
    await mcpTool(page, tree.id, auth, 'read_node', { node_id: mcpId })
    const batch = await mcpTool(page, tree.id, auth, 'create_node_tree', {
      parent_node_id: root, nodes: [{ title: 'Batch top', children: [{ title: 'Batch child' }] }],
    })
    const batchTop = batch.created_nodes.find((n) => n.title === 'Batch top')
    await mcpTool(page, tree.id, auth, 'trash_node', { node_id: mcpId })

    // 対象外の操作を SQL で直接入れる（13種以外は返さないこと）
    const restInternal = internalNodeId(restNode.id)
    const excluded = ['node.duplicate', 'read.node', 'relation.create', 'node.image_upload', 'node.permanent_delete', 'mcp.read.node', 'relation.reorder']
    for (const action of excluded) {
      localD1(`INSERT INTO audit_logs (user_id, action, target_type, target_id, tree_id, source)
               VALUES (${OWNER}, '${action}', 'node', '${restInternal}', ${tree.id}, 'api')`)
    }

    const expected = [
      ['created', restNode.id], ['edited', restNode.id], ['edited', restNode.id],
      ['created', trashTarget.id], ['trashed', trashTarget.id], ['restored', trashTarget.id],
      ['created', mcpId], ['edited', mcpId], ['edited', mcpId], ['edited', mcpId], ['edited', mcpId], ['edited', mcpId],
      ['created_batch', batchTop.id], ['trashed', mcpId],
    ]
    await waitForTargetLogs(tree.id, expected.length)
    // 対象外の実操作（閲覧・リレーション）のログも書かれ終わってから比べる
    await expect.poll(() => localD1(`SELECT COUNT(*) AS n FROM audit_logs WHERE tree_id = ${tree.id} AND action IN ('read.node', 'relation.create') AND source = 'api' AND user_agent IS NOT NULL`)[0].n).toBeGreaterThanOrEqual(2)

    const data = await activityItems(page, tree.id)
    const sortPairs = (pairs) => pairs.map((p) => p.join(' ')).sort()
    expect(sortPairs(data.items.map((i) => [i.operation, i.node.public_id]))).toEqual(sortPairs(expected))
    // 返った id は DB 上の13種の行と完全に一致し、それ以外の行は1つも含まない
    expect(data.items.map((i) => i.id)).toEqual(targetAuditIds(tree.id))
    const excludedIds = localD1(`SELECT id FROM audit_logs WHERE tree_id = ${tree.id} AND action NOT IN (${TARGET_ACTIONS_SQL})`).map((r) => r.id)
    expect(excludedIds.length).toBeGreaterThanOrEqual(excluded.length)
    expect(data.items.filter((i) => excludedIds.includes(i.id))).toEqual([])
    // MCP 経由の行だけ via_mcp
    for (const item of data.items) {
      const isMcp = item.node.public_id === mcpId || item.operation === 'created_batch'
      expect(item.actor.via_mcp).toBe(isMcp)
    }
  })

  test('TC-ACTIVITY-API-003: 日時の降順（同じ秒は id の降順）で50件ずつ、next_before で重複・欠落なく続きが取れる', async ({ page }) => {
    await login(page, OWNER)
    const tree = await createTree(page, 'activity paging tree')
    const node = await createNode(page, tree.id, tree.root_node_id, 'paging node')
    await waitForTargetLogs(tree.id, 1)
    const internal = internalNodeId(node.id)

    // 同じ秒を含む120件（対象外の行も混ぜる）。created_at はわざと id と逆順・同秒にする（いずれも現在より過去）
    localD1(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 120)
             INSERT INTO audit_logs (user_id, action, target_type, target_id, tree_id, source, created_at)
             SELECT ${OWNER}, CASE WHEN n % 10 = 0 THEN 'read.node' ELSE 'node.update' END, 'node', '${internal}', ${tree.id},
                    'api', CASE WHEN n % 3 = 0 THEN datetime('now', '-2 days') ELSE datetime('now', '-1 day', '-' || n || ' seconds') END
             FROM seq`)
    const allBefore = targetAuditIds(tree.id)
    expect(allBefore.length).toBe(1 + 108)

    const page1 = await activityItems(page, tree.id)
    expect(page1.items.length).toBe(50)
    expect(page1.items.map((i) => i.id)).toEqual(allBefore.slice(0, 50))
    expect(page1.next_before).toBe(page1.items[49].id)

    // 取得の合間に新しい操作を記録する
    await updateNode(page, tree.id, node.id, { content: 'new during paging' })
    await waitForTargetLogs(tree.id, allBefore.length + 1)
    const newLogId = targetAuditIds(tree.id)[0]
    expect(allBefore).not.toContain(newLogId)

    const page2 = await activityItems(page, tree.id, page1.next_before)
    expect(page2.items.length).toBe(50)
    expect(page2.next_before).toBe(page2.items[49].id)
    const page3 = await activityItems(page, tree.id, page2.next_before)
    expect(page3.items.length).toBe(allBefore.length - 100)
    expect(page3.next_before).toBeNull()

    const paged = [...page1.items, ...page2.items, ...page3.items].map((i) => i.id)
    expect(paged).toEqual(allBefore)
    expect(new Set(paged).size).toBe(paged.length)
    expect(paged).not.toContain(newLogId)

    // 先頭から取り直すと新しい操作が先頭に出る
    const refreshed = await activityItems(page, tree.id)
    expect(refreshed.items[0].id).toBe(newLogId)

    // before に正の整数以外は 400
    for (const bad of ['0', '-1', 'abc', '1.5', '', '1e3', ' 5', '99999999999999999999']) {
      const res = await fetchActivity(page, tree.id, bad)
      expect(res.status(), `before=${JSON.stringify(bad)}`).toBe(400)
      expect((await res.json()).success).toBe(false)
    }
  })

  test('TC-ACTIVITY-API-004: 過去の行も現在のタイトル、ゴミ箱内は移動可能、完全削除は deleted', async ({ page }) => {
    await login(page, OWNER)
    const tree = await createTree(page, 'activity title tree')
    const node = await createNode(page, tree.id, tree.root_node_id, 'Old title')
    await updateNode(page, tree.id, node.id, { title: 'New title' })
    await waitForTargetLogs(tree.id, 2)

    let data = await activityItems(page, tree.id)
    expect(data.items.length).toBe(2)
    for (const item of data.items) {
      expect(item.node).toEqual({ public_id: node.id, title: 'New title', deleted: false })
    }

    await trashNode(page, tree.id, node.id)
    await waitForTargetLogs(tree.id, 3)
    data = await activityItems(page, tree.id)
    expect(data.items.map((i) => i.operation)).toEqual(['trashed', 'edited', 'created'])
    for (const item of data.items) {
      expect(item.node).toEqual({ public_id: node.id, title: 'New title', deleted: false })
    }

    const purge = await page.request.delete(`${BASE_URL}/api/trees/${tree.id}/nodes/${node.id}/permanent`)
    expect(purge.ok(), await purge.text()).toBe(true)
    expect(localD1(`SELECT COUNT(*) AS n FROM nodes WHERE public_id = '${node.id}'`)[0].n).toBe(0)
    data = await activityItems(page, tree.id)
    expect(data.items.length).toBe(3)
    for (const item of data.items) {
      expect(item.node).toEqual({ public_id: null, title: null, deleted: true })
    }
  })

  test('TC-ACTIVITY-API-005: 実行ユーザーの現在の表示名と MCP の区別、個人情報を含まない', async ({ page }) => {
    await login(page, EDITOR)
    await login(page, VIEWER)
    await login(page, OWNER)
    const tree = await createTree(page, 'activity actor tree')
    await addMember(page, tree.id, EDITOR, 'editor')
    await addMember(page, tree.id, VIEWER, 'editor')
    const ownerNode = await createNode(page, tree.id, tree.root_node_id, 'by owner')
    const auth = await issueMcpAuth(page, tree.id)
    const mcpNode = await mcpTool(page, tree.id, auth, 'create_node', { title: 'by mcp', parent_ids: [tree.root_node_id] })

    await login(page, EDITOR)
    const editorNode = await createNode(page, tree.id, tree.root_node_id, 'by editor')
    await login(page, VIEWER) // 3番は編集者として参加
    const blankNode = await createNode(page, tree.id, tree.root_node_id, 'by blank user')
    await waitForTargetLogs(tree.id, 4)

    // 現在の表示名を反映する／空なら null
    localD1(`UPDATE users SET display_name = 'Renamed Owner' WHERE id = ${OWNER}`)
    localD1(`UPDATE users SET display_name = NULL WHERE id = ${VIEWER}`)
    // 存在しないユーザーの行も null
    localD1(`INSERT INTO audit_logs (user_id, action, target_type, target_id, tree_id, source)
             VALUES (99999, 'node.update', 'node', '${internalNodeId(ownerNode.id)}', ${tree.id}, 'api')`)

    await login(page, OWNER)
    let res = await fetchActivity(page, tree.id)
    let body = await res.json()
    const byNode = (id) => body.data.items.filter((i) => i.node.public_id === id)
    expect(byNode(mcpNode.id).map((i) => i.actor)).toEqual([{ display_name: 'Renamed Owner', via_mcp: true }])
    expect(byNode(editorNode.id).map((i) => i.actor)).toEqual([{ display_name: 'Test User 2', via_mcp: false }])
    expect(byNode(blankNode.id).map((i) => i.actor)).toEqual([{ display_name: null, via_mcp: false }])
    expect(byNode(ownerNode.id).map((i) => i.actor)).toEqual([
      { display_name: null, via_mcp: false },
      { display_name: 'Renamed Owner', via_mcp: false },
    ])

    localD1(`UPDATE users SET display_name = '' WHERE id = ${VIEWER}`)
    res = await fetchActivity(page, tree.id)
    body = await res.json()
    expect(byNode(blankNode.id)[0].actor.display_name).toBeNull()

    // メール・IP・User-Agent・内部ID を含まない（DB 側には UA が記録されている）
    const stored = localD1(`SELECT user_agent, target_id FROM audit_logs WHERE tree_id = ${tree.id} AND user_agent IS NOT NULL LIMIT 1`)
    expect(stored.length).toBe(1)
    const text = JSON.stringify(body)
    const keys = collectKeys(body)
    for (const forbidden of ['email', 'ip_address', 'user_agent', 'target_id', 'user_id', 'api_key_id', 'source', 'action']) {
      expect(keys.has(forbidden), forbidden).toBe(false)
    }
    expect(text).not.toContain('@example.com')
    expect(text).not.toContain(stored[0].user_agent)
    for (const item of body.data.items) {
      expect(Object.keys(item).sort()).toEqual(['actor', 'created_at', 'id', 'node', 'operation'])
      expect(Object.keys(item.node).sort()).toEqual(['deleted', 'public_id', 'title'])
      expect(Object.keys(item.actor).sort()).toEqual(['display_name', 'via_mcp'])
      expect(item.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    }
  })

  test('TC-ACTIVITY-API-006: 複製は複製先の created が1行、一括登録は最上位の created_batch が1行', async ({ page }) => {
    await login(page, OWNER)
    const tree = await createTree(page, 'activity duplicate tree')
    const source = await createNode(page, tree.id, tree.root_node_id, 'Source', 'body')
    const dup = await page.request.post(`${BASE_URL}/api/trees/${tree.id}/nodes/${source.id}/duplicate`, {
      data: { parent_node_id: tree.root_node_id },
    })
    expect(dup.ok(), await dup.text()).toBe(true)
    const duplicated = (await dup.json()).data.node

    const auth = await issueMcpAuth(page, tree.id)
    const batch = await mcpTool(page, tree.id, auth, 'create_node_tree', {
      parent_node_id: tree.root_node_id,
      nodes: [{ title: 'Level 1', children: [{ title: 'Level 2', children: [{ title: 'Level 3' }] }] }],
    })
    expect(batch.created_count).toBe(3)
    const top = batch.created_nodes.find((n) => n.title === 'Level 1')

    await waitForTargetLogs(tree.id, 3)
    // node.duplicate（複製元）も従来どおり記録されている
    await expect.poll(() => localD1(`SELECT target_id FROM audit_logs WHERE tree_id = ${tree.id} AND action = 'node.duplicate'`).map((r) => r.target_id))
      .toEqual([String(internalNodeId(source.id))])

    const data = await activityItems(page, tree.id)
    const pairs = data.items.map((i) => [i.operation, i.node.public_id])
    expect(pairs).toHaveLength(3)
    expect(pairs).toContainEqual(['created', source.id])
    expect(pairs).toContainEqual(['created', duplicated.id])
    expect(pairs).toContainEqual(['created_batch', top.id])
    // 複製元を指す行は自身の登録の1行だけ。一括登録の子孫は出ない
    expect(pairs.filter(([, id]) => id === source.id)).toHaveLength(1)
    const childIds = batch.created_nodes.filter((n) => n.title !== 'Level 1').map((n) => n.id)
    expect(pairs.filter(([, id]) => childIds.includes(id))).toEqual([])
  })
})
