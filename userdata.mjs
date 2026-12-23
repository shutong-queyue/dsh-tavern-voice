/**
 * 用户数据搬家（2.6.13）：配置（含密钥）、角色绑定、音色模型表、台词标注、音色素材库，
 * 从插件目录搬到 data/tavern-voice/。
 *
 * 为什么搬：酒馆的「更新插件」会把整个插件文件夹换掉（旧目录挪进 plugin-backups），
 * 用户数据留在插件目录里就会跟着丢。生图插件早就搬到了 data/tavern-image/，这里对齐。
 *
 * 三条规矩：
 *   1. 旧位置只复制不删：第一次启动把旧目录复制到新位置，旧文件原样留着。
 *   2. 读的时候新位置优先、旧位置兜底：迁移没跑成或被跳过，旧数据照样读得到。
 *   3. 素材库 assets 太大不复制：搬进 data 后再以目录链接（junction）接回插件目录，
 *      这样宿主的 assetUrl()（只认 <插件目录>/assets/）照旧能用。
 *
 * 测试隔离：DSH_TAVERN_DATA_DIR 改数据根、DSH_VOICE_DATA_DIR 直接指定本插件数据目录。
 * 不设这两个变量时就是真机；ensureUserData() 幂等，重复调用不会重复搬。
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// DSH_VOICE_HERE：只给测试把「插件目录」指到临时目录（生产不设）
export const HERE = (() => {
  const override = String(process.env.DSH_VOICE_HERE || '').trim()
  return override ? resolve(override) : dirname(fileURLToPath(import.meta.url))
})()

export const DATA_ROOT = (() => {
  const override = String(process.env.DSH_TAVERN_DATA_DIR || '').trim()
  return override ? resolve(override) : join(HERE, '..', '..')
})()

export const VOICE_DIR = (() => {
  const override = String(process.env.DSH_VOICE_DATA_DIR || '').trim()
  return override ? resolve(override) : join(DATA_ROOT, 'tavern-voice')
})()

/** 旧位置（插件目录里），只读兜底 */
export const LEGACY = {
  lines: join(HERE, 'lines'),
  config: join(HERE, 'config.json'),
  bindings: join(HERE, 'cast-bindings.json'),
  families: join(HERE, 'families.user.json'),
  assets: join(HERE, 'assets'),
}

const COPY_DIRS = ['lines']
const COPY_FILES = ['config.json', 'cast-bindings.json', 'families.user.json', 'cast-recommend.json']

let memo = null

function lstatOf(p) {
  try { return lstatSync(p) } catch { return null }
}
function liveExists(p) {
  try { return existsSync(p) } catch { return false }
}
function rawLinkOf(p) {
  try { return readlinkSync(p) } catch { return '' }
}
function sameDir(a, b) {
  try { return realpathSync(a) === realpathSync(b) } catch { return false }
}

/** 目录链接：Windows 用 junction（普通用户就能建），其它平台退回普通符号链接 */
function makeLink(target, at) {
  try { symlinkSync(target, at, 'junction'); return true } catch { /* 继续试别的 */ }
  try { symlinkSync(target, at, 'dir'); return true } catch { return false }
}

/** 把 src 里「dst 没有的」文件补进去，不覆盖已有文件 */
function copyMissing(src, dst) {
  let copied = 0
  const info = lstatOf(src)
  if (!info) return copied
  if (info.isSymbolicLink()) {
    try { return copyMissing(realpathSync(src), dst) } catch { return copied }
  }
  if (info.isDirectory()) {
    try { mkdirSync(dst, { recursive: true }) } catch { return copied }
    for (const name of readdirSync(src)) copied += copyMissing(join(src, name), join(dst, name))
    return copied
  }
  if (info.isFile() && !liveExists(dst)) {
    try {
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst)
      copied += 1
    } catch { /* 单个文件失败不拦整次迁移 */ }
  }
  return copied
}

/**
 * 素材库搬家。返回：
 *   'linked'      本来就接好了
 *   'restored'    插件更新后链接丢了，已补回（data 下是真身）
 *   'moved'       插件目录里的真目录搬进了 data，已接回链接
 *   'moved-link'  插件里原本是指向别处（如外置素材盘）的链接，data 下建了链接指向同一处
 *   'merged'      更新时解压回来一个空壳目录，已把缺的文件并进真身并接回链接
 *   'missing'     还没有素材库（首次使用）
 *   'local'       保持原样（建不了链接等，数据不会丢，只是还在插件目录里）
 */
function ensureAssets() {
  const here = LEGACY.assets
  const target = join(VOICE_DIR, 'assets')
  const hereInfo = lstatOf(here)
  const targetInfo = lstatOf(target)
  const hereLive = liveExists(here)
  const targetLive = liveExists(target)

  // 1) 插件里的 assets 已经是指向 data 的链接
  if (hereInfo && hereInfo.isSymbolicLink() && hereLive && targetLive && sameDir(here, target)) return 'linked'

  // 2) data 下有真身，插件里没有（更新后 zip 里不带 assets）→ 补链接
  if (!hereInfo && targetLive) return makeLink(target, here) ? 'restored' : 'local'

  // 3) 插件里有，data 下还没有 → 搬过去再接回链接
  if (hereInfo && !targetInfo) {
    if (hereInfo.isSymbolicLink()) {
      // 外面指着的真实目录（比如放在别的盘的素材库）：不动原目录，data 下建个链接指过去
      let real = ''
      try { real = realpathSync(here) } catch { return 'local' }
      // 已经是「接在某个 data/tavern-voice/assets 上」的链接（换过数据根或测试隔离）：
      // 不抢改插件目录的链接，免得把真机接好的素材库指到临时目录去
      if ((/[\\/]tavern-voice[\\/]assets$/i.test(real) || /[\\/]tavern-voice[\\/]assets$/i.test(rawLinkOf(here))) && !sameDir(real, target)) return 'local'
      if (!makeLink(real, target)) return 'local'
      try { unlinkSync(here) } catch { try { unlinkSync(target) } catch { /* ignore */ } return 'local' }
      if (makeLink(target, here)) return 'moved-link'
      // 接不回去就还原
      try { unlinkSync(target) } catch { /* ignore */ }
      try { symlinkSync(real, here, 'junction') } catch { /* ignore */ }
      return 'local'
    }
    if (hereInfo.isDirectory()) {
      try {
        renameSync(here, target)
      } catch {
        // 跨盘等情况：复制过去，旧目录改个名留作备份（不直接删）
        try { cpSync(here, target, { recursive: true }) } catch { return 'local' }
        try { renameSync(here, join(VOICE_DIR, 'assets-旧目录-' + Date.now())) } catch { return 'local' }
      }
      if (makeLink(target, here)) return 'moved'
      if (!liveExists(here)) {
        try { renameSync(target, here) } catch { /* ignore */ }
      }
      return 'local'
    }
    return 'local'
  }

  // 4) 两边都有：插件更新后解压回来一个空壳目录，data 里才是真身
  if (hereInfo && targetLive) {
    if (hereInfo.isSymbolicLink()) {
      // 用户自己配的另一个链接，不动它
      return hereLive ? 'local' : 'missing'
    }
    if (hereInfo.isDirectory()) {
      copyMissing(here, target)
      const parked = join(VOICE_DIR, '.zip-assets-' + Date.now())
      try { renameSync(here, parked) } catch { return 'local' }
      if (makeLink(target, here)) return 'merged'
      try { renameSync(parked, here) } catch { /* ignore */ }
      return 'local'
    }
  }
  return 'missing'
}

/**
 * 首次启动（或测试手动调用）跑一次搬家。幂等、永不抛错：迁移失败也不拦插件加载。
 * @returns {{ dir: string, migrated: string[], assets: string, note: string, at: number }}
 */
export function ensureUserData({ force = false } = {}) {
  if (memo && !force) return memo
  const out = { dir: VOICE_DIR, migrated: [], assets: 'missing', note: '', at: Date.now() }
  try {
    mkdirSync(VOICE_DIR, { recursive: true })
  } catch (error) {
    out.note = '数据目录建不起来：' + String(error?.message || error)
    memo = out
    return out
  }
  for (const name of COPY_DIRS) {
    const from = LEGACY[name]
    const to = join(VOICE_DIR, name)
    try {
      if (!liveExists(to) && liveExists(from)) cpSync(from, to, { recursive: true })
      if (liveExists(to) && !out.migrated.includes(name)) out.migrated.push(name)
    } catch (error) {
      out.note = (out.note ? out.note + '；' : '') + name + ' 迁移失败：' + String(error?.message || error)
    }
  }
  for (const name of COPY_FILES) {
    const from = join(HERE, name)
    const to = join(VOICE_DIR, name)
    try {
      if (!liveExists(to) && liveExists(from)) {
        cpSync(from, to)
        out.migrated.push(name)
      }
    } catch (error) {
      out.note = (out.note ? out.note + '；' : '') + name + ' 迁移失败：' + String(error?.message || error)
    }
  }
  try { out.assets = ensureAssets() } catch (error) {
    out.assets = 'local'
    out.note = (out.note ? out.note + '；' : '') + '素材库链接失败：' + String(error?.message || error)
  }
  memo = out
  return out
}

/** 「关于与更新」页「你的数据在哪」那张卡的原料 */
export function dataInfo() {
  const state = ensureUserData()
  const has = (...paths) => paths.some(p => liveExists(p))
  const items = [
    { label: '配置', ok: has(join(VOICE_DIR, 'config.json'), LEGACY.config), detail: '配音来源、服务地址、密钥（不放进代码仓库）' },
    { label: '角色绑定', ok: has(join(VOICE_DIR, 'cast-bindings.json'), LEGACY.bindings), detail: '角色音色 / 性别 / 手动增删' },
    { label: '音色模型表', ok: has(join(VOICE_DIR, 'families.user.json'), LEGACY.families), detail: '玩家自己补的模型能力表（可选）' },
    { label: '台词标注', ok: has(join(VOICE_DIR, 'lines'), LEGACY.lines), detail: '每局谁在说话、什么情绪的标注' },
    { label: '音色素材', ok: has(join(VOICE_DIR, 'assets'), LEGACY.assets), detail: assetsDetail(state.assets) },
  ]
  return {
    dir: VOICE_DIR,
    legacyDir: HERE,
    migrated: state.migrated,
    assets: state.assets,
    note: state.note,
    items,
  }
}

function assetsDetail(mode) {
  switch (mode) {
    case 'linked': return '克隆参考音频等（插件目录的 assets 是指向这里的链接）'
    case 'restored': return '数据在 data 下，已重新接回插件目录'
    case 'moved': return '已从插件目录搬到这里并接回链接'
    case 'moved-link': return '原本指向外置素材目录，已在 data 下建链接指向同一处'
    case 'merged': return '插件更新时带来的空壳已并入，数据仍在 data 下'
    case 'missing': return '还没有音色素材（第一次上传参考音频时自动建）'
    default: return '还在插件目录里（链接没建成），数据没丢'
  }
}

/** 测试用：清掉「已跑过」的标记 */
export function resetUserDataMemo() {
  memo = null
}
