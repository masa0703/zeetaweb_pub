/**
 * ツリー編集履歴（GET /api/trees/:tree_id/activity）の読み出し。
 *
 * audit_logs を読むだけでスキーマは持たない。対象はノードの登録・変更・ゴミ箱の出し入れに
 * 当たる13種の action だけで、それ以外（閲覧・画像・親子関係・並び順・node.duplicate など）は出さない。
 * 並び順は id の降順のみ（created_at は秒精度で同秒が並ぶため使わない）。
 * 応答にはメール・IP・User-Agent・内部ノードID・api_key_id を含めない。
 */

export type TreeActivityOperation = 'created' | 'created_batch' | 'edited' | 'restored' | 'trashed'

export const TREE_ACTIVITY_ACTIONS: Readonly<Record<string, TreeActivityOperation>> = Object.freeze({
  'node.create': 'created',
  'mcp.node.create': 'created',
  'mcp.create_node_tree': 'created_batch',
  'node.update': 'edited',
  'node.restore_content': 'edited',
  'mcp.node.update': 'edited',
  'mcp.node.update_title': 'edited',
  'mcp.node.append_content': 'edited',
  'mcp.node.edit_content': 'edited',
  'mcp.node.restore_content': 'edited',
  'node.restore': 'restored',
  'node.delete': 'trashed',
  'mcp.trash_node': 'trashed',
})

export const TREE_ACTIVITY_PAGE_SIZE = 50

export interface TreeActivityItem {
  id: number
  created_at: string
  operation: TreeActivityOperation
  node: { public_id: string | null; title: string | null; deleted: boolean }
  actor: { display_name: string | null; via_mcp: boolean }
}

export interface TreeActivityPage {
  items: TreeActivityItem[]
  next_before: number | null
}

interface AuditRow {
  id: number
  action: string
  target_id: string | null
  user_id: number | null
  source: string | null
  created_at: string
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',')
}

function toPositiveInt(value: unknown): number | null {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * 並び順は (created_at DESC, id DESC)。既存の idx_audit_logs_tree_id (tree_id, created_at DESC) を
 * 先頭から辿り、同じ秒の中だけを id で並べ直す（EXPLAIN: "TEMP B-TREE FOR LAST TERM OF ORDER BY"）。
 * id だけで並べると索引の順に合わず、ツリーの全行（本番最大 約3.9万行）を毎回ソートするため避ける。
 * カーソル before は「前ページ最後の行の id」。その行の created_at を引いて (created_at, id) で続きを取る。
 * 取得中に増えた新しい行は created_at が前ページ以降・id が大きいので、続きのページには混ざらない。
 */
async function fetchAuditRows(db: D1Database, treeId: number, before: number | null): Promise<AuditRow[]> {
  const actions = Object.keys(TREE_ACTIVITY_ACTIONS)
  let cursorClause = ''
  let cursorBinds: (string | number)[] = []
  if (before !== null) {
    const cursor = await db.prepare('SELECT created_at FROM audit_logs WHERE id = ? AND tree_id = ?')
      .bind(before, treeId)
      .first<{ created_at: string }>()
    if (!cursor) return []
    cursorClause = ' AND created_at <= ? AND (created_at < ? OR id < ?)'
    cursorBinds = [cursor.created_at, cursor.created_at, before]
  }
  const binds: (string | number)[] = [treeId, ...actions, ...cursorBinds]
  const { results } = await db.prepare(
    `SELECT id, action, target_id, user_id, source, created_at
     FROM audit_logs
     WHERE tree_id = ? AND action IN (${placeholders(actions.length)})${cursorClause}
     ORDER BY created_at DESC, id DESC
     LIMIT ${TREE_ACTIVITY_PAGE_SIZE + 1}`
  ).bind(...binds).all<AuditRow>()
  return results || []
}

async function fetchNodes(
  db: D1Database,
  treeId: number,
  nodeIds: number[],
): Promise<Map<number, { public_id: string; title: string }>> {
  const map = new Map<number, { public_id: string; title: string }>()
  if (nodeIds.length === 0) return map
  const { results } = await db.prepare(
    `SELECT id, public_id, title FROM nodes WHERE tree_id = ? AND id IN (${placeholders(nodeIds.length)})`
  ).bind(treeId, ...nodeIds).all<{ id: number; public_id: string; title: string }>()
  for (const row of results || []) map.set(Number(row.id), { public_id: row.public_id, title: row.title })
  return map
}

async function fetchDisplayNames(db: D1Database, userIds: number[]): Promise<Map<number, string | null>> {
  const map = new Map<number, string | null>()
  if (userIds.length === 0) return map
  const { results } = await db.prepare(
    `SELECT id, display_name FROM users WHERE id IN (${placeholders(userIds.length)})`
  ).bind(...userIds).all<{ id: number; display_name: string | null }>()
  for (const row of results || []) map.set(Number(row.id), row.display_name)
  return map
}

/**
 * 1ページ分（最大50件）の編集履歴を返す。before を渡すとその id より古い行だけを返す。
 * ノードとユーザーはページ全体でそれぞれ1回のクエリで引く（バインド変数は最大51個）。
 */
export async function readTreeActivity(
  db: D1Database,
  treeId: number,
  before: number | null,
): Promise<TreeActivityPage> {
  const rows = await fetchAuditRows(db, treeId, before)
  const hasMore = rows.length > TREE_ACTIVITY_PAGE_SIZE
  const pageRows = rows.slice(0, TREE_ACTIVITY_PAGE_SIZE)

  const nodeIds = [...new Set(pageRows.map((row) => toPositiveInt(row.target_id)).filter((id): id is number => id !== null))]
  const userIds = [...new Set(pageRows.map((row) => toPositiveInt(row.user_id)).filter((id): id is number => id !== null))]
  const [nodes, displayNames] = await Promise.all([
    fetchNodes(db, treeId, nodeIds),
    fetchDisplayNames(db, userIds),
  ])

  const items = pageRows.map((row): TreeActivityItem => {
    const nodeId = toPositiveInt(row.target_id)
    const node = nodeId === null ? undefined : nodes.get(nodeId)
    const userId = toPositiveInt(row.user_id)
    const displayName = userId === null ? null : displayNames.get(userId) ?? null
    return {
      id: Number(row.id),
      created_at: row.created_at,
      operation: TREE_ACTIVITY_ACTIONS[row.action],
      node: node
        ? { public_id: node.public_id, title: node.title, deleted: false }
        : { public_id: null, title: null, deleted: true },
      actor: { display_name: displayName ? displayName : null, via_mcp: row.source === 'mcp' },
    }
  })

  return {
    items,
    next_before: hasMore ? Number(pageRows[pageRows.length - 1].id) : null,
  }
}
