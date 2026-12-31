/**
 * 「关于与更新」页的原料（2.6.13）：固定资料、更新日志、检查更新。
 * 与视觉小说 / 视觉生图的 about.mjs 同一套字段与版式，各自独立发送（各自能单装）。
 * 单测可以直接 import 纯函数（compareVersions / checkLatestRelease），不碰网络。
 */

export const REPO = 'https://github.com/shutong-queyue/dsh-tavern-voice'
export const REPO_SLUG = 'shutong-queyue/dsh-tavern-voice'

export const SERIES = [
  {
    id: 'dsh-tavern-visual-novel',
    name: '视觉小说',
    layer: '显示层',
    tagline: '把正文区换成视觉小说横幅：立绘、背景、地点时间条、配乐、逐句翻页。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-visual-novel',
  },
  {
    id: 'dsh-tavern-visual-image',
    name: '视觉生图',
    layer: '画面层',
    tagline: '读正文、挑镜头、写提示词，调你的出图渠道把插图插回剧情里。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-visual-image',
  },
]

export const DATA_RULE = [
  '数据放在 data\\tavern-voice\\ 里，不在插件文件夹内；「更新插件」只换代码，不会碰它。',
  '音色素材（assets）也搬到了这里，插件文件夹里的 assets 是指向它的目录链接 —— 试听地址照常能用。',
  '第一次启动会把旧位置（插件目录）里的配置（含密钥）、绑定、模型表、标注复制过来，旧文件原样保留。',
  'config.json 里有你的 API 密钥，不会随代码发布到 GitHub。',
]

/** 首个公开版本（2.6.13）的更新说明；本地迭代历史不对外。与 CHANGELOG.md、Release 正文保持一致。 */
export const CHANGELOG = [
  {
    version: '2.6.16',
    date: '2026-12-31',
    groups: [
      {
        title: '优化',
        items: [
          '出错时被悄悄忽略的地方（几十处），现在会在浏览器控制台留一条记录，排查问题不用再靠猜。',
          '补上宿主版本兼容声明：宿主版本不匹配时，安装前就能提示，不会装上去才发现用不了。',
          '清掉了界面脚本里一段重复的旧代码，功能和外观没有变化。',
          'README 里「关于与更新页能一键更新」的说法改正为实际用法：关于页负责查看版本与检查更新，点「更新」在插件的插件页。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.6.15',
    date: '2026-12-24',
    groups: [
      {
        title: '修复',
        items: [
          '音色页「声音设计」里写好描述点「试听」，听到的却是默认声音（描述被当成不存在的人名、兜底成默认音色）—— 现在听到的就是你写的那段描述合成的声音。',
          '音色页上面那一排「音色试听」按钮（旁白、清冷女声、你自己存的那些），以前点它念的是各音色自带的固定台词（自己存的音色没有固定台词，会念一句默认旁白），不是上面「试听台词」框里那句 —— 现在都念上面那一句。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.6.14',
    date: '2026-12-23',
    groups: [
      {
        title: '修复',
        items: [
          '打开控制台「角色」页时，自动读「现在正在这一局」对应的人物卡与局；以前可能停在很久以前看过的另一张卡上，读的是别的角色表。',
          '给「临时角色」（只在台词里出现、变量里没有的人）选好音色后，「保存修改」按钮一直按不动、旁边还写着「没有未保存的改动」；现在会亮起来，音色也能存进角色素材，存过的音色重开面板会正确显示。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新页面。'] },
    ],
  },
  {
    version: '2.6.13',
    date: '2026-12-22',
    groups: [
      {
        title: '首个公开版本 · 新增',
        items: [
          '给 DSH Tavern 加一个配音渠道：本地 audio.cpp（推荐）或任意 OpenAI 兼容的 /v1/audio/speech；服务地址可在界面修改并「保存并测试」。',
          '每个角色一个声音：内置预设试听、用中文描述设计自定义音色；没单独配的按性别落到默认男 / 默认女，旁白单独一个声音。',
          '音色克隆：参考音频 + 一字不差的逐字稿，或在控制台「克隆」页直接添加音频；当前模型支不支持会直接标明。',
          '正文台词后 🔊 逐句朗读、整层自动朗读、可选连旁白一起念；装了视觉小说则由它翻页调用。',
          '提前合成 + 语音缓存：楼层显示「已缓存 x/y」；「看这层怎么念的」可查说话人、情绪、声音、来源、缓存、耗时；支持清缓存。',
          '控制台六个页签：状态 / 音色 / 角色 / 克隆 / 播放 / 关于与更新；「设置 → 酒馆配音」放总开关、自动配音、提前合成、清缓存、台词音量。',
          '台词标注由插件自己完成，不依赖宿主「对话头像」；视觉小说关掉显示或标注时同步停。',
          '数据搬到 data\\tavern-voice\\（配置含密钥、绑定、模型表、标注、音色素材），更新只换代码；旧文件原样保留、首次只复制不删。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新页面。'] },
    ],
  },
]

export function compareVersions(a, b) {
  const parse = (value) => String(value || '').replace(/^v/i, '').split('.').map(part => parseInt(part, 10) || 0)
  const left = parse(a), right = parse(b)
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff) return diff > 0 ? 1 : -1
  }
  return 0
}

export async function checkLatestRelease({ slug = REPO_SLUG, current = '', fetchImpl = globalThis.fetch, timeoutMs = 6000, now = Date.now } = {}) {
  const out = {
    current: String(current || ''), latest: '', hasUpdate: false, noRelease: false,
    publishedAt: '', notes: '', url: '', error: '', checkedAt: now(),
  }
  if (typeof fetchImpl !== 'function') { out.error = '当前环境不能联网检查更新'; return out }
  const controller = new AbortController()
  const timer = setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, timeoutMs)
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-tavern-voice' },
      signal: controller.signal,
    })
    if (response.status === 404) { out.noRelease = true; return out }
    if (!response.ok) { out.error = 'GitHub 返回 HTTP ' + response.status + '（访问太频繁时等一会再试）'; return out }
    const data = await response.json()
    const tag = String(data?.tag_name || '').replace(/^v/i, '')
    out.latest = tag
    out.publishedAt = String(data?.published_at || '')
    out.notes = String(data?.body || '').slice(0, 4000)
    out.url = String(data?.html_url || '')
    if (tag) out.hasUpdate = compareVersions(tag, out.current) > 0
    return out
  } catch (error) {
    out.error = error?.name === 'AbortError' ? '连 GitHub 超时了，稍后再试' : '连不上 GitHub（' + String(error?.message || error) + '）'
    return out
  } finally {
    clearTimeout(timer)
  }
}
