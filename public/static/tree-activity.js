/**
 * ツリーの編集履歴ポップアップ（オーナー・編集者のみ）。
 *
 * GET /api/trees/:tree_id/activity を読んで「← / 日時 / 操作 / ノード名 / 操作した人」を
 * 新しい順に並べる。50件ずつ「もっと表示」で続きを読み、リフレッシュで最新から読み直す。
 * 「←」は呼び出し側（app.js）から受け取る navigate(publicNodeId) に任せる。移動しても閉じない
 * （続けて別の行を辿れるように）。未保存の確認・表示モードの切替・選択は app.js 側の責務。
 *
 * 操作名は英語固定（翻訳しない。2026-11-29 決定）。
 * ノード名・操作した人は textContent で描画する（利用者の入力なので HTML として扱わない）。
 */
;(function () {
  'use strict'

  const MODAL_ID = 'tree-activity-modal'
  const BUTTON_ID = 'tree-activity-btn'
  const OPERATION_LABELS = Object.freeze({
    created: 'Created',
    created_batch: 'Created (batch)',
    edited: 'Edited',
    restored: 'Restored from trash',
    trashed: 'Moved to trash'
  })
  const MCP_SUFFIX = '(MCP)'

  const tr = (key) => (typeof window.t === 'function' ? window.t(key) : key)

  let options = null // { getTreeId, navigate }
  let state = null // { treeId, items, nextBefore, loading, navigating, error }
  let requestSeq = 0

  const pad = (n) => String(n).padStart(2, '0')

  /** audit_logs.created_at（UTC・タイムゾーン表記なし）を閲覧者のローカル時刻で表す */
  function formatLocalDateTime(raw) {
    if (typeof raw !== 'string') return ''
    const date = new Date(`${raw.replace(' ', 'T')}Z`)
    if (Number.isNaN(date.getTime())) return raw
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}`
  }

  function actorLabel(actor) {
    const name = actor && typeof actor.display_name === 'string' && actor.display_name.trim()
      ? actor.display_name
      : tr('activity.unknownUser')
    return actor && actor.via_mcp ? `${name}${MCP_SUFFIX}` : name
  }

  function buttonHtml() {
    const label = tr('activity.open')
    return `<button id="${BUTTON_ID}" type="button" class="tree-activity-btn" aria-label="${label}" title="${label}">` +
      '<i class="fas fa-clock-rotate-left" aria-hidden="true"></i></button>'
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function ensureModal() {
    let modal = document.getElementById(MODAL_ID)
    if (modal) return modal
    modal = el('div')
    modal.id = MODAL_ID
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'false')
    modal.setAttribute('aria-labelledby', 'tree-activity-title')
    modal.hidden = true
    modal.innerHTML = `
      <div class="tree-activity-dialog">
        <div class="tree-activity-header">
          <span id="tree-activity-title" class="tree-activity-title"></span>
          <div class="tree-activity-header-actions">
            <button type="button" class="tree-activity-refresh"><i class="fas fa-rotate-right" aria-hidden="true"></i></button>
            <button type="button" class="tree-activity-close"><i class="fas fa-times" aria-hidden="true"></i></button>
          </div>
        </div>
        <div class="tree-activity-columns" aria-hidden="true">
          <span></span><span class="col-date"></span><span class="col-op"></span><span class="col-node"></span><span class="col-actor"></span>
        </div>
        <div class="tree-activity-body">
          <ol class="tree-activity-list"></ol>
          <p class="tree-activity-status" role="status"></p>
          <button type="button" class="tree-activity-more"></button>
        </div>
      </div>`
    modal.querySelector('.tree-activity-title').textContent = tr('activity.title')
    const refreshBtn = modal.querySelector('.tree-activity-refresh')
    refreshBtn.setAttribute('aria-label', tr('activity.refresh'))
    refreshBtn.title = tr('activity.refresh')
    refreshBtn.addEventListener('click', () => loadFirstPage())
    const closeBtn = modal.querySelector('.tree-activity-close')
    closeBtn.setAttribute('aria-label', tr('activity.close'))
    closeBtn.title = tr('activity.close')
    closeBtn.addEventListener('click', () => close())
    const columns = modal.querySelector('.tree-activity-columns')
    columns.querySelector('.col-date').textContent = tr('activity.colDate')
    columns.querySelector('.col-op').textContent = tr('activity.colOperation')
    columns.querySelector('.col-node').textContent = tr('activity.colNode')
    columns.querySelector('.col-actor').textContent = tr('activity.colActor')
    const moreBtn = modal.querySelector('.tree-activity-more')
    moreBtn.textContent = tr('activity.loadMore')
    moreBtn.addEventListener('click', () => loadNextPage())
    document.body.appendChild(modal)
    enableDrag(modal.querySelector('.tree-activity-dialog'), modal.querySelector('.tree-activity-header'))
    return modal
  }

  /** ダイアログを画面内に収める（移動後・開き直し時・画面サイズ変更時） */
  function clampIntoViewport(dialog) {
    const rect = dialog.getBoundingClientRect()
    const maxLeft = Math.max(0, window.innerWidth - rect.width)
    const maxTop = Math.max(0, window.innerHeight - rect.height)
    const left = Math.min(Math.max(0, rect.left), maxLeft)
    const top = Math.min(Math.max(0, rect.top), maxTop)
    if (left !== rect.left || top !== rect.top) {
      dialog.style.left = `${left}px`
      dialog.style.top = `${top}px`
    }
  }

  /**
   * 見出しをつかんで移動する。マウス・タッチ共通（pointer events）。
   * ボタンの上から始めた操作は移動にしない（クリックを優先する）
   */
  function enableDrag(dialog, handle) {
    let drag = null
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('button')) return
      const rect = dialog.getBoundingClientRect()
      drag = { pointerId: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top }
      handle.setPointerCapture(event.pointerId)
      event.preventDefault()
    })
    handle.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      const rect = dialog.getBoundingClientRect()
      const left = Math.min(Math.max(0, event.clientX - drag.dx), Math.max(0, window.innerWidth - rect.width))
      const top = Math.min(Math.max(0, event.clientY - drag.dy), Math.max(0, window.innerHeight - rect.height))
      dialog.style.left = `${left}px`
      dialog.style.top = `${top}px`
    })
    const end = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return
      drag = null
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
    }
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  function renderRow(item) {
    const li = el('li', 'tree-activity-row')
    li.dataset.activityId = String(item.id)
    const node = item.node || {}
    const canMove = !node.deleted && typeof node.public_id === 'string' && node.public_id !== ''

    const goBtn = el('button', 'tree-activity-go')
    goBtn.type = 'button'
    goBtn.innerHTML = '<i class="fas fa-arrow-left" aria-hidden="true"></i>'
    goBtn.setAttribute('aria-label', tr('activity.showInTree'))
    goBtn.title = tr('activity.showInTree')
    if (canMove) {
      goBtn.dataset.nodeId = node.public_id
      goBtn.addEventListener('click', () => navigateTo(node.public_id))
    } else {
      goBtn.disabled = true
    }

    const time = el('time', 'tree-activity-date', formatLocalDateTime(item.created_at))
    time.dateTime = typeof item.created_at === 'string' ? `${item.created_at.replace(' ', 'T')}Z` : ''
    const op = el('span', 'tree-activity-op', OPERATION_LABELS[item.operation] || String(item.operation || ''))
    const nodeName = el('span', 'tree-activity-node',
      canMove ? (node.title || '') : tr('activity.deletedNode'))
    if (!canMove) nodeName.classList.add('is-deleted')
    const actor = el('span', 'tree-activity-actor', actorLabel(item.actor))

    li.append(goBtn, time, op, nodeName, actor)
    return li
  }

  function render() {
    const modal = document.getElementById(MODAL_ID)
    if (!modal || !state) return
    const list = modal.querySelector('.tree-activity-list')
    list.replaceChildren(...state.items.map(renderRow))
    const status = modal.querySelector('.tree-activity-status')
    if (state.error) {
      status.textContent = state.error
      status.className = 'tree-activity-status is-error'
    } else if (state.loading && state.items.length === 0) {
      status.textContent = tr('activity.loading')
      status.className = 'tree-activity-status'
    } else if (!state.loading && state.items.length === 0) {
      status.textContent = tr('activity.empty')
      status.className = 'tree-activity-status'
    } else {
      status.textContent = ''
      status.className = 'tree-activity-status'
    }
    const moreBtn = modal.querySelector('.tree-activity-more')
    moreBtn.hidden = !state.nextBefore
    moreBtn.disabled = state.loading
    modal.querySelector('.tree-activity-refresh').disabled = state.loading
    modal.querySelectorAll('.tree-activity-go').forEach((btn) => {
      if (btn.dataset.nodeId) btn.disabled = state.navigating
    })
  }

  async function fetchPage(treeId, before) {
    const query = before ? `?before=${encodeURIComponent(before)}` : ''
    const res = await fetch(`/api/trees/${encodeURIComponent(treeId)}/activity${query}`, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    })
    if (!res.ok) {
      const error = new Error(`HTTP ${res.status}`)
      error.status = res.status
      throw error
    }
    const body = await res.json()
    if (!body || !body.success || !body.data || !Array.isArray(body.data.items)) {
      throw new Error('Invalid response')
    }
    return body.data
  }

  function errorMessage(error) {
    return error && error.status === 403 ? tr('activity.forbidden') : tr('activity.loadFailed')
  }

  /** 最新から読み直す（初回表示・リフレッシュ）。失敗時はそれまでの一覧を残す */
  async function loadFirstPage() {
    if (!state || state.loading) return
    const seq = ++requestSeq
    const treeId = state.treeId
    state = { ...state, loading: true, error: null }
    render()
    try {
      const data = await fetchPage(treeId, null)
      if (seq !== requestSeq || !state || state.treeId !== treeId) return
      state = { ...state, items: data.items, nextBefore: data.next_before || null, loading: false }
      render()
      const body = document.querySelector(`#${MODAL_ID} .tree-activity-body`)
      if (body) body.scrollTop = 0
    } catch (error) {
      if (seq !== requestSeq || !state || state.treeId !== treeId) return
      state = { ...state, loading: false, error: errorMessage(error) }
      render()
    }
  }

  async function loadNextPage() {
    if (!state || state.loading || !state.nextBefore) return
    const seq = ++requestSeq
    const treeId = state.treeId
    const before = state.nextBefore
    state = { ...state, loading: true, error: null }
    render()
    try {
      const data = await fetchPage(treeId, before)
      if (seq !== requestSeq || !state || state.treeId !== treeId) return
      const known = new Set(state.items.map((item) => item.id))
      const added = data.items.filter((item) => !known.has(item.id))
      state = { ...state, items: [...state.items, ...added], nextBefore: data.next_before || null, loading: false }
      render()
    } catch (error) {
      if (seq !== requestSeq || !state || state.treeId !== treeId) return
      state = { ...state, loading: false, error: errorMessage(error) }
      render()
    }
  }

  async function navigateTo(publicNodeId) {
    if (!state || state.navigating || !options) return
    state = { ...state, navigating: true }
    render()
    try {
      await options.navigate(publicNodeId)
    } catch (error) {
      console.error('Failed to open node from activity:', error)
    }
    if (!state) return
    // 移動できてもポップアップは閉じない（続けて別の行を辿れるように。2026-11-29 改善1）
    state = { ...state, navigating: false }
    render()
  }

  function onKeydown(event) {
    if (event.key === 'Escape' && isOpen()) close()
  }

  function onHeaderRendered() {
    // ツリーを切り替えたら古いツリーの履歴は閉じる
    if (isOpen() && options && options.getTreeId() !== state.treeId) close({ restoreFocus: false })
  }

  function open(openOptions) {
    options = openOptions
    const treeId = options.getTreeId()
    if (!treeId) return
    const modal = ensureModal()
    requestSeq += 1
    state = { treeId, items: [], nextBefore: null, loading: false, navigating: false, error: null }
    modal.hidden = false
    // 同じページ内では直前の位置・大きさを保つ。画面が小さくなっていたら収め直す
    clampIntoViewport(modal.querySelector('.tree-activity-dialog'))
    render()
    modal.querySelector('.tree-activity-close').focus()
    loadFirstPage()
  }

  function close({ restoreFocus = true } = {}) {
    requestSeq += 1
    state = null
    const modal = document.getElementById(MODAL_ID)
    if (modal) {
      modal.hidden = true
      modal.querySelector('.tree-activity-list')?.replaceChildren()
    }
    if (restoreFocus) document.getElementById(BUTTON_ID)?.focus()
  }

  function isOpen() {
    return state !== null
  }

  document.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', () => {
    const dialog = document.querySelector(`#${MODAL_ID} .tree-activity-dialog`)
    if (dialog && isOpen()) clampIntoViewport(dialog)
  })
  document.addEventListener('zeeta:tree-header-rendered', onHeaderRendered)

  window.ZeetaTreeActivity = Object.freeze({ buttonHtml, open, close, isOpen, BUTTON_ID })
})()
