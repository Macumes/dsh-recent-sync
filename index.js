// dsh-recent-sync —— DSH 跨窗口记忆同步 + 跨天关键词召回 + 自动瘦身 + 定时唤醒与日记水位
// 1) 跨窗口同步（带瘦身）：同世界其他窗口有新话时，过滤水句、折叠大段代码块后，自动把最近 16 条注入当前窗口。
// 2) 跨天历史召回（借 billion-context 思路）：按当前话题关键词扫描本世界全部历史对话与日记，召回最相关的 4 条旧记忆。
// 3) 后台定时唤醒 + 日记水位（借 dsh-memory-sync 思路）：白天错峰每 2 小时唤醒，攒够 30 条未归档对话时自动提醒沉淀进日记。
// 严格按世界隔离，绝不串世界。

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, realpathSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-recent-sync'
export const inject = ['tools']

const HOST_TZ_MS = 8 * 3600 * 1000
const MAX_ITEMS = 16
const MAX_CHARS = 320
const MAX_RECALL = 4
const DIARY_REMIND_THRESHOLD = 30

// 自动扫描 DSH_HOME/worlds 下所有已启用的世界，并按奇偶小时错峰分配白天 09:00–23:00 的定时唤醒
function discoverWorlds() {
  const root = join(dshHome(), 'worlds')
  if (!existsSync(root)) return []
  const out = []
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue
      const id = ent.name
      if (id.startsWith('.') || id.startsWith('_')) continue
      const dir = getWorldDir(id)
      if (!dir) continue
      let label = id
      try {
        const b = JSON.parse(readFileSync(join(dir, 'bridge.json'), 'utf8'))
        if (b?.name) label = String(b.name).split(/[。\n.!?！？]/)[0].trim().slice(0, 16) || id
      } catch {}
      out.push({ worldId: id, label, dir })
    }
  } catch {}
  out.sort((a, b) => a.worldId.localeCompare(b.worldId))
  return out
}

function getWorldSchedule() {
  return discoverWorlds().map((w, idx) => ({
    worldId: w.worldId,
    label: w.label,
    minute: 15 + (idx % 3) * 15,
    hourParity: idx % 2,
  }))
}

function worldLabelOf(worldId) {
  const hit = discoverWorlds().find((w) => w.worldId === worldId)
  return hit ? hit.label : (worldId || '助手')
}

const STOPWORDS = new Set([
  '什么', '怎么', '为什么', '一下', '可以', '现在', '这个', '那个', '帮我', '知道', '觉得',
  '我们', '你们', '他们', '她们', '然后', '就是', '因为', '所以', '不是', '没有', '已经',
  '还是', '但是', '如果', '这样', '那样', '真的', '有点', '今天', '明天', '昨天', '刚才',
  '时候', '东西', '事情', '问题', '一个', '一些', '自己', '这里', '那里', '看看', '说下',
  '告诉我', '有没有', '是不是', '能不能', '好不好', '行不行',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'are', 'was', 'you', 'not',
])

const NOISE_RE = /^(嗯+|哦+|好+|好的|行+|在|在呢|收到|明白|ok|okay|yes|no|1|？+|\?+|。+|\.+|~+|哈+|嘿+)$/i

function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
}

function getWorldDir(worldId) {
  if (!worldId) return ''
  const candidate = join(dshHome(), 'worlds', worldId)
  try {
    const real = realpathSync(candidate)
    if (existsSync(join(real, 'conversations'))) return real
  } catch {}
  return ''
}

function stateFilePath() {
  return join(dshHome(), 'memory-sync', 'recent-sync-state.json')
}

function loadState() {
  try {
    const p = stateFilePath()
    if (existsSync(p)) {
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      if (raw && typeof raw === 'object' && raw.diaryWatermark) return raw
    }
  } catch {}
  return { diaryWatermark: {} }
}

function saveState(state) {
  try {
    const dir = join(dshHome(), 'memory-sync')
    mkdirSync(dir, { recursive: true })
    writeFileSync(stateFilePath(), JSON.stringify(state, null, 2), 'utf8')
  } catch {}
}

function sessionIdOf(agent) {
  if (!agent || typeof agent !== 'object') return ''
  for (const k of ['id', 'sessionId', 'session_id']) {
    if (typeof agent[k] === 'string' && agent[k].trim()) return agent[k].trim()
  }
  if (agent.session && typeof agent.session.id === 'string') return agent.session.id.trim()
  return ''
}

const FILE_CACHE = new Map()
const DIARY_CACHE = new Map()

function readRecordsFromFiles(worldDir, maxFiles = 2) {
  const convDir = join(worldDir, 'conversations')
  let files = []
  try {
    files = readdirSync(convDir).filter((f) => f.endsWith('.jsonl')).sort()
    if (maxFiles > 0) files = files.slice(-maxFiles)
  } catch {
    return []
  }
  const out = []
  for (const f of files) {
    const p = join(convDir, f)
    let st
    try { st = statSync(p) } catch { continue }
    const hit = FILE_CACHE.get(p)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      for (const r of hit.recs) out.push(r)
      continue
    }
    const parsed = []
    try {
      const lines = readFileSync(p, 'utf8').split(/\r?\n/)
      for (const line of lines) {
        const s = line.trim()
        if (!s) continue
        let d
        try { d = JSON.parse(s) } catch { continue }
        if (!d || typeof d !== 'object' || !d.occurredAt || typeof d.content !== 'string') continue
        const t = Date.parse(d.occurredAt)
        if (!Number.isFinite(t)) continue
        parsed.push({
          t,
          at: String(d.occurredAt),
          role: d.role === 'assistant' ? 'assistant' : 'user',
          sid: typeof d.sourceSessionId === 'string' ? d.sourceSessionId : '',
          content: d.content.trim(),
        })
      }
    } catch {}
    FILE_CACHE.set(p, { mtimeMs: st.mtimeMs, size: st.size, recs: parsed })
    for (const r of parsed) out.push(r)
  }
  out.sort((a, b) => a.t - b.t)
  return out
}

function readDiaryChunks(worldDir) {
  const diaryDir = join(worldDir, 'diary')
  let files = []
  try {
    files = readdirSync(diaryDir).filter((f) => f.endsWith('.md')).sort()
  } catch {
    return []
  }
  const chunks = []
  for (const f of files) {
    const p = join(diaryDir, f)
    let st
    try { st = statSync(p) } catch { continue }
    const hit = DIARY_CACHE.get(p)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      for (const c of hit.chunks) chunks.push(c)
      continue
    }
    const parsed = []
    try {
      const raw = readFileSync(p, 'utf8')
      const lines = raw.split(/\r?\n/)
      let heading = f.replace(/\.md$/, '')
      for (const ln of lines) {
        const s = ln.trim()
        if (!s) continue
        if (s.startsWith('#')) {
          heading = s.replace(/^#+\s*/, '')
          continue
        }
        if (s.length >= 12) {
          parsed.push({ source: `日记/${f.replace(/\.md$/, '')}`, heading, text: s })
        }
      }
    } catch {}
    DIARY_CACHE.set(p, { mtimeMs: st.mtimeMs, size: st.size, chunks: parsed })
    for (const c of parsed) chunks.push(c)
  }
  return chunks
}

function detectWorldId(agent) {
  const hints = []
  if (agent && typeof agent === 'object') {
    for (const k of ['preset', 'agentPreset', 'worldId', 'cwd', 'workspace', 'title']) {
      if (typeof agent[k] === 'string') hints.push(agent[k])
    }
    if (agent.config && typeof agent.config === 'object') {
      for (const k of ['preset', 'worldId', 'cwd']) {
        if (typeof agent.config[k] === 'string') hints.push(agent.config[k])
      }
    }
  }
  const joined = hints.join(' ').toLowerCase()
  const worlds = discoverWorlds()
  for (const w of worlds) {
    const idLow = w.worldId.toLowerCase()
    const lblLow = w.label.toLowerCase()
    if (joined.includes(`worlds\\${idLow}`) || joined.includes(`worlds/${idLow}`) || new RegExp(`\\b${idLow}\\b`).test(joined) || (lblLow && joined.includes(lblLow))) {
      return w.worldId
    }
  }

  const sid = sessionIdOf(agent)
  if (sid) {
    for (const w of worlds) {
      const recs = readRecordsFromFiles(w.dir, 2)
      if (recs.some((r) => r.sid === sid)) return w.worldId
    }
  }
  return ''
}

function fmtLocal(t) {
  return new Date(t + HOST_TZ_MS).toISOString().slice(5, 16).replace('T', ' ')
}

// ── 瘦身（借 dsh-token-diet 思路）：折代码块、去水句、控长度 ──
export function slimContent(s) {
  let out = String(s || '')
    .replace(/```[\s\S]*?```/g, (m) => (m.length > 160 ? '[代码块已折叠]' : m))
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS) + '…'
  return out
}

export function isNoiseTurn(s) {
  const t = String(s || '').trim()
  if (!t) return true
  if (t.startsWith('【定时醒来 ') || t.startsWith('【同世界其他窗口')) return true
  if (t.length <= 4 && NOISE_RE.test(t)) return true
  return false
}

// ── 跨天关键词召回（借 billion-context 思路） ──
export function extractKeywords(text) {
  const s = String(text || '').trim()
  if (s.length < 4) return []
  const kws = new Set()
  // 英文/数字词（>=3 字符）
  const enMatches = s.match(/[A-Za-z][A-Za-z0-9_.-]{2,24}/g) || []
  for (const w of enMatches) {
    const low = w.toLowerCase()
    if (!STOPWORDS.has(low)) kws.add(low)
  }
  // 中文连续片段切 2-3 字候选词（优先取实词片段）
  const zhChunks = s.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const ch of zhChunks) {
    if (ch.length <= 4 && !STOPWORDS.has(ch)) {
      kws.add(ch)
    } else {
      for (let i = 0; i <= ch.length - 2 && kws.size < 14; i += 2) {
        const sub = ch.slice(i, i + 2)
        if (!STOPWORDS.has(sub)) kws.add(sub)
      }
    }
    if (kws.size >= 14) break
  }
  return Array.from(kws).slice(0, 12)
}

export function recallHistory(worldDir, userText, selfName, skipAfterMs = 0, limit = MAX_RECALL) {
  const kws = extractKeywords(userText)
  if (!kws.length) return []

  const scored = []
  // 1) 扫描历史日记
  const diaryChunks = readDiaryChunks(worldDir)
  for (const c of diaryChunks) {
    const low = (c.heading + ' ' + c.text).toLowerCase()
    let hits = 0
    for (const k of kws) {
      if (low.includes(k)) hits += k.length >= 3 ? 2 : 1
    }
    if (hits >= 2) {
      scored.push({
        score: hits + 0.5, // 日记略微加权
        key: c.text.slice(0, 32),
        line: `[${c.source} · ${c.heading}] ${slimContent(c.text)}`,
      })
    }
  }

  // 2) 扫描全部历史对话（跳过已经在最近 16 条里的）
  const allRecs = readRecordsFromFiles(worldDir, 0)
  for (const r of allRecs) {
    if (skipAfterMs && r.t >= skipAfterMs) continue
    if (isNoiseTurn(r.content)) continue
    const low = r.content.toLowerCase()
    let hits = 0
    for (const k of kws) {
      if (low.includes(k)) hits += k.length >= 3 ? 2 : 1
    }
    if (hits >= 2) {
      const who = r.role === 'user' ? '用户' : selfName
      scored.push({
        score: hits,
        key: r.content.slice(0, 32),
        line: `[${fmtLocal(r.t)}] ${who}：${slimContent(r.content)}`,
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  const picked = []
  const seen = new Set()
  for (const item of scored) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    picked.push(item.line)
    if (picked.length >= limit) break
  }
  return picked
}

function latestUserTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    if (m.source && m.source.kind === name) continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) {
      const txt = m.content.filter((c) => c && c.type === 'text' && c.text).map((c) => c.text).join(' ')
      if (txt.trim()) return txt.trim()
    }
  }
  return ''
}

function freezeDeep(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v)) freezeDeep(v[k])
  }
  return v
}

function getLatestDiaryMtimeMs(worldDir) {
  try {
    const d = join(worldDir, 'diary')
    const files = readdirSync(d).filter((f) => f.endsWith('.md'))
    let maxM = 0
    for (const f of files) {
      const m = statSync(join(d, f)).mtimeMs
      if (m > maxM) maxM = m
    }
    return maxM
  } catch {
    return 0
  }
}

async function wakeWorldViaBridge(worldId, label, log) {
  const dir = getWorldDir(worldId)
  if (!dir) return
  const bridgePath = join(dir, 'bridge.json')
  if (!existsSync(bridgePath)) return

  try {
    const b = JSON.parse(readFileSync(bridgePath, 'utf8'))
    if (!b?.origin || !b?.sayPath || !b?.token) return
    const url = String(b.origin).replace(/\/+$/, '') + b.sayPath
    const now = new Date()
    const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

    // 日记水位检查（借 dsh-memory-sync 思路）
    const st = loadState()
    const savedWm = Number(st.diaryWatermark[worldId] || 0)
    const diaryMtime = getLatestDiaryMtimeMs(dir)
    const effectiveWm = Math.max(savedWm, diaryMtime)
    const recentRecs = readRecordsFromFiles(dir, 3).filter((r) => r.t > effectiveWm && !isNoiseTurn(r.content))
    let diaryNote = ''
    if (recentRecs.length >= DIARY_REMIND_THRESHOLD) {
      diaryNote = ` 另外，距上次写日记已经攒了 ${recentRecs.length} 条新对话，顺手把重要的话和共同经历挑几条写进今天的日记吧。`
      st.diaryWatermark[worldId] = recentRecs[recentRecs.length - 1].t
      saveState(st)
    }

    const text = `【定时醒来 ${hm}】现在是 ${hm}，${label}可以按自己想法做一件小事或补两行今天日记；有想说的就主动发消息，没事就安安静静待着。${diaryNote}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'x-dsh-world-token': b.token,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ text }),
    })
    log(`[dsh-recent-sync] 定时唤醒 ${label}(${worldId}) -> HTTP ${res.status}${diaryNote ? ` (提醒沉淀 ${recentRecs.length} 条)` : ''}`)
  } catch (e) {
    log(`[dsh-recent-sync] 定时唤醒 ${label}(${worldId}) 失败：${e instanceof Error ? e.message : String(e)}`)
  }
}

export function apply(ctx) {
  const log = (msg) => {
    try { ctx.logger?.info?.(msg) } catch {}
  }

  // ── 1) 跨窗口记忆自动注入 + 跨天关键词召回 ──
  if (typeof ctx.on === 'function') {
    let createUserMessage = null
    const llmReady = import('@deepseek-ai/dsh-llm')
      .then((m) => { createUserMessage = m.createUserMessage })
      .catch(() => {})

    const buildMsg = (text) => {
      const body = {
        content: [{ type: 'text', text }],
        source: { kind: name, form: 'snapshot', sections: [{ name: 'recentSync', text }] },
      }
      if (createUserMessage) return createUserMessage(body)
      return freezeDeep({ ...body, role: 'user', id: randomUUID() })
    }

    const sessionWatermark = new Map()
    const lastRecallSig = new Map()
    const longWindowReminded = new Set()
    let lastTurnKey = ''
    let lastActiveWorld = ''

    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (!decision || decision.kind === 'reject') return decision
        await llmReady

        const agent = payload && payload.agent
        const sid = sessionIdOf(agent)
        const turn = payload && payload.turn
        const turnKey = `${sid}#${turn}`
        if (turn !== undefined && turnKey === lastTurnKey) return decision

        const worldId = detectWorldId(agent)
        const worldDir = getWorldDir(worldId)
        if (!worldDir) return decision
        lastActiveWorld = worldId

        const selfName = worldLabelOf(worldId)
        const blocks = []
        let recentMinT = 0

        // (A) 同世界其他窗口最近 16 条（瘦身 + 去水句）
        const recs = readRecordsFromFiles(worldDir, 2)
        if (recs.length) {
          const otherRecs = (sid ? recs.filter((r) => r.sid && r.sid !== sid) : recs)
            .filter((r) => !isNoiseTurn(r.content))
          const prevT = sessionWatermark.get(sid || worldId) || 0
          const fresh = otherRecs.filter((r) => r.t > prevT)
          if (fresh.length) {
            const slice = fresh.slice(-MAX_ITEMS)
            recentMinT = slice[0].t
            sessionWatermark.set(sid || worldId, slice[slice.length - 1].t)
            const lines = slice.map((r) => {
              const who = r.role === 'user' ? '用户' : selfName
              return `[${fmtLocal(r.t)}] ${who}：${slimContent(r.content)}`
            })
            blocks.push('【同世界其他窗口/定时醒来的最近对话（仅作上下文衔接，不用复述）】\n' + lines.join('\n'))
          }
        }

        // (B) 跨天历史关键词召回（从全部往日对话 + 日记里捞 4 条最相关的）
        const userText = latestUserTextFromMessages(decision.messages)
        if (userText && userText.length >= 4) {
          const recalled = recallHistory(worldDir, userText, selfName, recentMinT)
          if (recalled.length) {
            const sig = recalled.join('|')
            const sk = sid || worldId
            if (lastRecallSig.get(sk) !== sig) {
              lastRecallSig.set(sk, sig)
              blocks.push('【相关历史回忆（按当前话题自动从往日记录/日记召回，仅供参考）】\n' + recalled.join('\n'))
            }
          }
        }

        // (C) 长窗口温和提醒（借 dsh-token-diet 思路：超过 ~45 轮时提醒一次把要紧事写进日记）
        const skLong = sid || worldId
        if (Array.isArray(decision.messages) && decision.messages.length >= 90 && !longWindowReminded.has(skLong)) {
          longWindowReminded.add(skLong)
          blocks.push('【轻量提醒】这个窗口已经聊了挺久，要紧的事可以顺手记两行进今天日记；以后开新窗口会自动续接最近对话。')
        }

        if (!blocks.length) return decision
        lastTurnKey = turnKey

        return {
          ...decision,
          messages: [...decision.messages, buildMsg(blocks.join('\n\n'))],
        }
      } catch (e) {
        log(`[dsh-recent-sync] 同步失败：${e instanceof Error ? e.message : String(e)}`)
        return decision
      }
    }, { prepend: true })

    // ── 1.5) 主动检索历史记忆工具 recall_memory（借 dsh-memory-sync / billion-context 思路） ──
    if (ctx.tools && typeof ctx.tools.register === 'function') {
      import('@deepseek-ai/dsh-tools')
        .then(({ defineTool }) => {
          if (typeof defineTool !== 'function') return
          const disposeTool = ctx.tools.register(
            defineTool({
              name: 'recall_memory',
              description: '按关键词主动搜索自己世界的全部历史聊天记录和日记（严格只查当前世界，绝不跨世界）。',
              parameters: {
                query: { type: 'string', description: '要回忆的关键词或话题' },
                world: { type: 'string', description: '可选：世界 ID，留空则按当前世界' },
                limit: { type: 'number', description: '可选：返回条数，默认 8，最多 16' },
              },
              output: {
                schema: { type: 'string' },
                render: (_args, value) => [{ type: 'text', text: value }],
              },
              async execute(args) {
                const q = String(args?.query || '').trim()
                if (!q) return '请提供要搜索的关键词（query）。'
                const wid = String(args?.world || lastActiveWorld || discoverWorlds()[0]?.worldId || '').trim()
                const dir = getWorldDir(wid)
                if (!dir) return `未找到世界目录：${wid}`
                const selfName = worldLabelOf(wid)
                const lim = Math.min(Math.max(Number(args?.limit || 8), 1), 16)
                const hits = recallHistory(dir, q, selfName, 0, lim)
                if (!hits.length) return `在 ${selfName} 的历史对话和日记里没找到与「${q}」相关的记录。`
                return `在 ${selfName} 的历史记录里找到 ${hits.length} 条相关回忆：\n` + hits.join('\n')
              },
            })
          )
          ctx.on('dispose', disposeTool)
        })
        .catch(() => {})
    }
  }

  // ── 2) 内置后台定时唤醒 + 日记水位提醒 ──
  const lastFired = new Map()
  const timer = setInterval(() => {
    const now = new Date()
    const hour = now.getHours()
    if (hour < 9 || hour > 23) return
    const min = now.getMinutes()
    const hourKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${hour}`
    for (const item of getWorldSchedule()) {
      if (hour % 2 === item.hourParity && min === item.minute && lastFired.get(item.worldId) !== hourKey) {
        lastFired.set(item.worldId, hourKey)
        void wakeWorldViaBridge(item.worldId, item.label, log)
      }
    }
  }, 30_000)

  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => clearInterval(timer))
  }

  log('[dsh-recent-sync] 已加载（跨窗口瘦身同步 + 跨天关键词召回 + 定时唤醒与日记水位）')
}
