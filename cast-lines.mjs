/* 台词标注（插件自标注）
 *
 * 官方的「对话头像」会把每句台词单独渲染成一行（头像 + 名字 + 情绪 + 朗读按钮
 * + 该句再跑一遍渲染），楼层一多就卡。关掉对话头像，官方标注也一起停了
 * （服务端 castForTurns 返回 enabled:false，客户端就不再取标注）。
 *
 * 所以这里由插件自己做标注：结算时把本轮正文里的台词列成编号清单，让刚写完正文的
 * 那个模型当场用 voice_cast_submit 回报说话人与情绪，结果落在插件自己的 lines/ 目录。
 * 客户端只给台词文本套一层纯文本标记，不建组件、不重跑渲染。
 *
 * 复用了官方同一条引号正则，保证「什么算一句台词」和官方口径一致。
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERE, VOICE_DIR } from './userdata.mjs'

// 2.6.13：标注搬去 data/tavern-voice/lines（更新插件不会丢）；旧位置只读兜底
const LINES_DIR = join(VOICE_DIR, 'lines')
const LEGACY_LINES_DIR = join(HERE, 'lines')
const legacyOf = (file) => join(LEGACY_LINES_DIR, basename(file))

async function readJsonPair(file, legacyFile, label) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    if (error && error.code === 'ENOENT' && legacyFile && legacyFile !== file) {
      try {
        const parsed = JSON.parse(await readFile(legacyFile, 'utf8'))
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch { /* 旧位置也没有 */ }
    }
    if (error && error.code !== 'ENOENT') console.warn('[dsh-tavern-voice] ' + label + '读取失败:', error.message)
    return {}
  }
}

/** 与 Tavern 官方 findTavernQuoteRanges 完全一致的引号配对 */
const QUOTE_RE = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g

const MAX_LINES = 60

/** 官方台词情绪表，标注只能从这里挑，方便后面接音色 */
export const EMOTIONS = ['admiration', 'amusement', 'anger', 'annoyance', 'approval', 'caring',
  'confusion', 'curiosity', 'desire', 'disappointment', 'disapproval', 'disgust',
  'embarrassment', 'excitement', 'fear', 'gratitude', 'grief', 'joy',
  'love', 'nervousness', 'neutral', 'optimism', 'pride', 'realization',
  'relief', 'remorse', 'sadness', 'surprise']

/** 按正文顺序抽出每句台词（不含引号） */
export function extractQuotes(text) {
  const out = []
  if (typeof text !== 'string' || !text) return out
  for (const match of text.matchAll(QUOTE_RE)) {
    const inner = match[0].slice(1, -1).trim()
    if (!inner) continue
    out.push(inner)
    if (out.length >= MAX_LINES) break
  }
  return out
}

/* 整层正文的「段序列」：台词段 + 旁白段，按正文先后顺序排好。
 *
 * 只标台词时（点一句念一句）用不到它；一旦要「整层自动念」或者「连旁白一起念」，
 * 就必须知道台词之间夹着哪些叙述、顺序是什么——只拿着台词列表没法还原正文顺序。
 *
 * 段有两种：
 *   { kind:'line',      index, text, speaker, emotion }  —— 引号里的台词，编号与【本轮台词】一致
 *   { kind:'narration', text }                          —— 两句台词之间的叙述 / 旁白
 * 旁白段会再按句切开，免得一大段一口气念到底。
 */

/** 念出来的文本里不该有这些：markdown 记号、HTML 标签、引用的括号 */
function plainText(text) {
  return String(text || '')
    .replace(/<[^>]{1,200}>/g, ' ')
    .replace(/`{1,3}([^`\n]*)`{1,3}/g, '$1')
    .replace(/\*\*([^*\n]*)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 旁白段太长就按句切开：先按换行，再按句末标点，凑到约 120 字一段 */
const NARRATION_MAX = 120
function splitNarration(text) {
  const clean = plainText(text)
  if (!clean) return []
  const rough = clean.split(/(?<=[。！？!?…；;])\s*/).filter(Boolean)
  const out = []
  let buffer = ''
  for (const piece of rough) {
    if (!piece.trim()) continue
    if (buffer && (buffer + piece).length > NARRATION_MAX) {
      out.push(buffer)
      buffer = piece
    } else {
      buffer += piece
    }
  }
  if (buffer) out.push(buffer)
  return out
}

/** 按正文顺序把整层切成台词段与旁白段。台词段还没填 speaker/emotion，等标注回来再补 */
export function splitSegments(text) {
  const out = []
  if (typeof text !== 'string' || !text) return out
  let at = 0
  let index = 0
  for (const match of text.matchAll(QUOTE_RE)) {
    if (index >= MAX_LINES) break
    const start = match.index || 0
    for (const piece of splitNarration(text.slice(at, start))) {
      out.push({ kind: 'narration', text: piece, speaker: '', emotion: 'neutral' })
    }
    const inner = match[0].slice(1, -1).trim()
    if (inner) {
      index += 1
      out.push({ kind: 'line', index, text: inner, speaker: '', emotion: 'neutral' })
    }
    at = start + match[0].length
  }
  for (const piece of splitNarration(text.slice(at))) {
    out.push({ kind: 'narration', text: piece, speaker: '', emotion: 'neutral' })
  }
  return out
}

/** 一局的段序列单独存一份，不混进台词标注文件里（那边是按轮号当键的） */
function segmentFile(gameId) {
  return join(LINES_DIR, safeId(gameId) + '-segments.json')
}

export async function readSegments(gameId) {
  if (!gameId) return {}
  const file = segmentFile(gameId)
  return readJsonPair(file, legacyOf(file), '段序列')
}

export async function writeTurnSegments(gameId, turn, segments) {
  if (!gameId) return {}
  const all = await readSegments(gameId)
  all[String(turn)] = Array.isArray(segments) ? segments : []
  try {
    await mkdir(LINES_DIR, { recursive: true })
    await writeFile(segmentFile(gameId), JSON.stringify(all), 'utf8')
  } catch (error) {
    console.warn('[dsh-tavern-voice] 段序列写入失败:', error.message)
  }
  return all
}

/** 一局的临时路人外貌线索（2.6.9，给配套视觉插件用）：单独存 `<局号>-looks.json` */
function looksFile(gameId) {
  return join(LINES_DIR, safeId(gameId) + '-looks.json')
}

/** 读某局的 looks：{ [turn]: [{ name, look }] }；没有就空对象 */
export async function readLooks(gameId) {
  if (!gameId) return {}
  const file = looksFile(gameId)
  return readJsonPair(file, legacyOf(file), '路人样子')
}

export async function writeTurnLooks(gameId, turn, looks) {
  if (!gameId) return {}
  const all = await readLooks(gameId)
  all[String(turn)] = Array.isArray(looks) ? looks : []
  try {
    await mkdir(LINES_DIR, { recursive: true })
    await writeFile(looksFile(gameId), JSON.stringify(all), 'utf8')
  } catch (error) {
    console.warn('[dsh-tavern-voice] 路人样子写入失败:', error.message)
  }
  return all
}

/**
 * 模型交上来的 looks → 能存的小列表（同视觉小说 look.mjs 的 cleanLookRows 同口径，
 * 但这里不 import 对方模块 —— 配音插件要能单装）。
 */
export function cleanLooks(value) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const name = String((item && item.name) || '').trim().slice(0, 40)
    const look = String((item && item.look) || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!name || !look) continue
    const low = name.toLowerCase()
    if (low === '旁白' || low === '叙述' || low === 'narrator') continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, look })
    if (out.length >= 12) break
  }
  return out
}

function safeId(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown'
}

function fileFor(gameId) {
  return join(LINES_DIR, safeId(gameId) + '.json')
}

/** 读一局的全部标注：{ [turn]: [{ index, quote, speaker, emotion }] } */
export async function readLines(gameId) {
  if (!gameId) return {}
  const file = fileFor(gameId)
  return readJsonPair(file, legacyOf(file), '台词标注')
}

/**
 * 给客户端读标注用。
 *
 * 局号不可靠：结算那侧写标注用的是 session-xxx，界面手里可能是 chat-xxx，
 * 换一局也不会通知插件。所以除了精确匹配，还多了两层兜底：
 *   1. 按轮号对：界面把页面上真实存在的轮号发过来，哪个文件的轮号对得最多就用哪个；
 *   2. 都对不起就用目录里最新改过的那份。
 * 返回 source 说明走了哪条路，排障时一眼能看出。
 */
/** 去标点空白：只留字，用来判断「这句台词在不在那段正文里」。 */
function fitClean(text) {
  return String(text || '').replace(/[\s\u3000"'“”‘’「」『』（）()、，。！？；：…—～·\-~,.!?;:]/g, '')
}

/**
 * 「这段正文是不是这份标注说的」：每句台词取头 12 个字，去正文里找，返回命中比例。
 *
 * 为什么需要它：界面的局号常常是 `chat-xxx`，标注文件却按 `session-xxx` 存，精确匹配
 * 永远落空 —— 这时只能「按轮号猜哪份文件」。可轮号会撞车：两个局都有第 3 层，
 * 谁最后写过谁赢。2026-12-11 就是这么串的：刚玩完上一局，回头翻示例卡，
 * 第 2、3 层拿到的是上一局的 25 句台词，一句都对不上，界面退回「按引号猜说话人」。
 *
 * 拿不到正文、或这份没台词时返回 -1（= 没法判断，别参与排序，老规矩照旧）。
 */
function fitAgainst(text, rows) {
  const clean = fitClean(text)
  if (!clean) return -1
  const quotes = (Array.isArray(rows) ? rows : [])
    .map(row => fitClean(row && row.quote))
    .filter(q => q.length >= 2)
  if (!quotes.length) return -1
  let hit = 0
  for (const q of quotes) if (clean.includes(q.length > 12 ? q.slice(0, 12) : q)) hit += 1
  return hit / quotes.length
}

export async function loadLines(gameId, domTurns, text) {
  const wanted = Array.isArray(domTurns) ? domTurns.map(item => String(item)).filter(Boolean) : []
  const { stat } = await import('node:fs/promises')
  const mtimeOf = async (name) => {
    const a = await stat(join(LINES_DIR, name)).catch(() => null)
    const b = await stat(join(LEGACY_LINES_DIR, name)).catch(() => null)
    return Math.max(a ? a.mtimeMs : 0, b ? b.mtimeMs : 0)
  }
  /** 这份文件的「指定那几层」跟正文的贴合度。 */
  const fitOf = (data) => {
    if (!wanted.length || !data) return -1
    const rows = []
    for (const key of wanted) for (const row of (data[key] || [])) rows.push(row)
    return rows.length ? fitAgainst(text, rows) : -1
  }
  const exact = await readLines(gameId)
  const exactKeys = Object.keys(exact)
  const exactUsable = Boolean(exactKeys.length && (!wanted.length || exactKeys.some(key => wanted.includes(key))))
  const exactFit = exactUsable ? fitOf(exact) : -1
  // 局号对得上、台词也对得上（或根本没法判断）→ 就是它，不用再扫目录。
  // 只有「局号对上了、但台词一句都找不到」才往下走 —— 那是层号撞车或正文被重写过。
  if (exactUsable && exactFit < 0.5 && exactFit >= 0) {
    // 往下扫，让贴合度说话
  } else if (exactUsable) {
    const file = safeId(gameId) + '.json'
    return { turns: exact, source: 'exact', file, updatedAt: await mtimeOf(file), fit: exactFit }
  }
  let names = []
  try {
    const all = []
    for (const dir of [LINES_DIR, LEGACY_LINES_DIR]) {
      try { all.push(...await readdir(dir)) } catch { /* 这个目录还没有 */ }
    }
    names = [...new Set(all)]
      .filter(name => name.endsWith('.json') && !name.startsWith('_')
        && !name.endsWith('-segments.json') && !name.endsWith('-looks.json'))
  } catch {
    return exactKeys.length
      ? { turns: exact, source: 'exact-stale', file: safeId(gameId) + '.json' }
      : { turns: {}, source: 'none' }
  }
  if (!names.length) {
    return exactKeys.length
      ? { turns: exact, source: 'exact-stale', file: safeId(gameId) + '.json' }
      : { turns: {}, source: 'none' }
  }
  const { stat: stat2 } = await import('node:fs/promises')
  const scored = []
  for (const name of names) {
    const id = name.replace(/\.json$/, '')
    const data = await readLines(id)
    const keys = Object.keys(data)
    const infoA = await stat2(join(LINES_DIR, name)).catch(() => null)
    const infoB = await stat2(join(LEGACY_LINES_DIR, name)).catch(() => null)
    const info = (infoA && infoB) ? (infoA.mtimeMs >= infoB.mtimeMs ? infoA : infoB) : (infoA || infoB)
    scored.push({
      name,
      data,
      overlap: wanted.length ? keys.filter(key => wanted.includes(key)).length : 0,
      // 轮号撞车时，谁的台词真能在这段正文里找到，谁才是这一局的
      fit: fitOf(data),
      mtime: info ? info.mtimeMs : 0,
    })
  }
  // 轮号对得上的优先 → 再比台词贴不贴这段正文 → 最后才按修改时间。
  // 少了中间那一条，就是「谁最后写过谁赢」：上一局刚玩完，回头翻旧局，旧局全变成猜的。
  const rank = (a, b) => (b.overlap - a.overlap) || ((b.fit ?? -1) - (a.fit ?? -1)) || (b.mtime - a.mtime)
  if (wanted.length) {
    const best = scored.slice().sort(rank)[0]
    // 扫描出来这份也对不上正文，而局号本身是对得上的 → 宁可回局号那份（它至少没串局）
    if (best && best.overlap > 0 && !(exactUsable && (best.fit ?? -1) < (exactFit ?? -1))) {
      return { turns: best.data, source: 'turn-match', file: best.name, updatedAt: best.mtime, fit: best.fit }
    }
  }
  if (exactUsable) {
    const file = safeId(gameId) + '.json'
    return { turns: exact, source: 'exact-stale', file, updatedAt: await mtimeOf(file), fit: exactFit }
  }
  const latest = scored.slice().sort(rank)[0]
  if (latest) return { turns: latest.data, source: 'fallback', file: latest.name, updatedAt: latest.mtime, fit: latest.fit }
  return { turns: {}, source: 'none' }
}

/**
 * 客户端排障用的回传通道：把界面上真实看到的东西写进 lines/_debug.json。
 * 改成「追加流水」——以前只留最后一条，中途静默 return 的话什么都看不到。
 * 最多留最近 80 条，文件不会无限涨。
 */
export async function writeDebug(payload) {
  try {
    await mkdir(LINES_DIR, { recursive: true })
    const file = join(LINES_DIR, '_debug.json')
    let entries = []
    // clear: true 表示「新的一轮排查开始」，把旧流水清掉，只看这次的
    const clearing = Boolean(payload && payload.clear)
    if (!clearing) {
      try {
        const old = JSON.parse(await readFile(file, 'utf8'))
        if (Array.isArray(old && old.entries)) entries = old.entries
        else if (old && typeof old === 'object') entries = [old]
      } catch {}
    }
    entries.push({ at: new Date().toISOString(), ...payload })
    if (entries.length > 80) entries = entries.slice(-80)
    await writeFile(file, JSON.stringify({ updatedAt: Date.now(), entries }, null, 2), 'utf8')
    return true
  } catch { return false }
}

/** 写一局的某一轮标注 */
export async function writeTurnLines(gameId, turn, lines) {
  if (!gameId) return {}
  const all = await readLines(gameId)
  all[String(turn)] = Array.isArray(lines) ? lines : []
  try {
    await mkdir(LINES_DIR, { recursive: true })
    await writeFile(fileFor(gameId), JSON.stringify(all), 'utf8')
  } catch (error) {
    console.warn('[dsh-tavern-voice] 台词标注写入失败:', error.message)
  }
  return all
}

/**
 * 【提交顺序】。写在台词清单正上方 —— 模型读清单时一定看得见这一段。
 *
 * 起因：mvu_submit_update 一成功，宿主就把「本轮结算已完成」立起来，之后同一批里
 * 排在它后面的插件工具会被逐个拒绝（"当前任务已经提交完成"）。而插件工具在工具
 * 清单里的次序是按名字字母序排的（mvu 以 m 开头，voice_ / vn_ 全在它后面），模型
 * 按清单顺序排同一批调用时几乎必然踩中。文案改不了排序，所以只能让变量根本不出现
 * 在第一批里：只要第一批不含 mvu，封盘就发生在标注已经落盘之后。
 */
export const ORDER_NOTE = [
  '【提交顺序｜必须分两批，不要合并进同一次 tool call】',
  '第 1 批：只交标注 —— 调用 voice_cast_submit（本轮有配乐任务时，把 vn_audio_submit 放进同一批），交完立刻停下等结果。',
  '第 2 批：先 posture_submit，最后 mvu_submit_update。',
  'mvu_submit_update 一成功，本轮结算立即封盘，之后再调插件工具会被拒绝，这一层的标注、配音、',
  '配乐会整批丢失且无法补回。所以它必须是最后一步，绝不能和第 1 批的工具出现在同一次 tool call 里。',
  '（若上文写着「插件工具失败不影响本轮结算」：那只表示主结算不会因此失败，插件这边的配音、',
  '配乐与在场名单会永久缺失 —— 玩家看到的就是没有声音、没有人物。）',
].join('\n')

/** 生成给模型的【本轮台词】清单。characters 是已有角色名，用来让名字保持一致。 */
export function buildSection({ text, characters }) {
  const quotes = extractQuotes(text)
  if (!quotes.length) return ''
  const known = Array.isArray(characters) ? characters.filter(Boolean).slice(0, 40) : []
  const head = [
    '【本轮台词】',
    '下面是本轮正文里出现的台词，按顺序编号。请判断每一句是谁说的、带什么情绪，',
    '然后调用 voice_cast_submit 一次交回来（不用重复台词内容，只给编号与判断）。',
    '说话人写正文里实际用的称呼；叙述 / 旁白 / 不是人说的话一律写「旁白」。',
    known.length ? '已出现的人物：' + known.join('、') : '',
    '',
    '【临时路人的样子（looks，可选）】',
    '本层正文里如果有只是过场的临时路人（店员、卫兵、老人、学生、小贩、路人…），在 voice_cast_submit 里另外带一个 looks 数组，每人一条 { name, look }；没有就不传：',
    '· name 照抄正文里对他的称呼（和说话人写法一致）。',
    '· look 用 2~5 个短词，逗号隔开，只写正文里看得到的：身份（店员 / 卫兵 / 学生 / 小贩…）、',
    '  年龄（小孩 / 少年 / 青年 / 中年 / 老年；按正文原话判，没写就不填）、种族（人类 / 精灵 / 兽人…；没提到就不填）、',
    '  世界（现实 / 校园 / 游戏世界 / 奇幻 / 科幻 / 古风…）、区域（照抄这一层正文或地点里出现的地点 / 地图 / 服务器原词，如「孟买」「新手村」「三号服务器」；没出现就沿用当前地点，不要自己猜、不要改写成大区域）。',
    '· 主角、重要角色和旁白不填；拿不准的类别不写；每人一条。',
  ].filter(line => line !== null && line !== undefined).join('\n')
  const list = quotes.map((quote, i) => (i + 1) + '. ' + quote).join('\n')
  return head + '\n' + ORDER_NOTE + '\n\n' + list
}
