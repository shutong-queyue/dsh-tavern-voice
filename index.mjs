/**
 * dsh-tavern-voice
 *
 * 把本机部署的 Breeze TTS 2（audio.cpp 的 /v1/audio/speech 接口）接成
 * DSH Tavern 的配音渠道。玩家在「设置 → DSH Tavern → 显示与交互 → 配音」
 * 里选中「Breeze 本地配音」后，台词朗读、舞台朗读都会走这里。
 *
 * 设计要点：
 *  · 音色靠 voice 字段（舞台页「角色素材」里每个角色填一个名字）
 *  · 情绪靠 Tavern 后台结算标注的 emotion，追加到 instruct
 *  · 不依赖参考音频，走「音色设计」路线；以后要做克隆，在 buildInstruct 前面
 *    加一个 voice_ref 分支即可
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { dirname, extname, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildSection, cleanLooks, EMOTIONS, extractQuotes, loadLines, readLines, readLooks, readSegments, splitSegments, writeDebug, writeTurnLines, writeTurnLooks, writeTurnSegments } from './cast-lines.mjs'
// 用户数据搬家（2.6.13）：配置 / 绑定 / 模型表 / 标注 / 音色素材搬到 data/tavern-voice/
import { VOICE_DIR, dataInfo, ensureUserData } from './userdata.mjs'
// 「关于与更新」页的固定资料、更新日志、检查更新（2.6.13）
import { CHANGELOG, DATA_RULE, REPO, REPO_SLUG, SERIES, checkLatestRelease } from './about.mjs'


export const name = 'dsh-tavern-voice'
export const inject = ['tavern']

const HERE = dirname(fileURLToPath(import.meta.url))

// 2.6.13：配置搬去 data/tavern-voice/config.json（含密钥，不在代码仓库）；旧位置只读兜底
const CONFIG_FILE = join(VOICE_DIR, 'config.json')
const LEGACY_CONFIG_FILE = join(HERE, 'config.json')

/** 渠道 id：全名是 dsh-tavern-voice/breeze */
const PROVIDER_ID = 'local'
const PROVIDER_LABEL = '本地配音（audio.cpp）'
/** 渠道全名：写进角色素材的 voices 时用这个 */
const FULL_PROVIDER_ID = `${name}/${PROVIDER_ID}`

/** 舞台背景音乐：玩家往这个目录丢音频文件就行，插件自动挑第一首 */
const BGM_DIR = 'assets/bgm'
const AUDIO_EXT = ['.mp3', '.ogg', '.oga', '.wav', '.m4a', '.flac', '.opus', '.aac', '.webm']

/** 正文场景背景：按变量里的「位置」挑图，文件名 = 地点 / 地点_时段 / 场景 / 区域 / 默认 */
const SCENE_REL = '背景'
const SCENE_DIR = `assets/${SCENE_REL}`
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.avif']
/** 同名文件有多个扩展名时的优先顺序 */
const IMAGE_PREFER = ['.jpg', '.jpeg', '.png', '.webp', '.avif']
/** 兜底文件名 */
const DEFAULT_SCENE_NAMES = ['默认', 'default', '通用']
/** 同一轮反复渲染（往上滚历史）时不要每次都读盘 */
const SCENE_CACHE_MS = 30000

/** 舞台立绘：文件名 = 角色名_情绪.png 或 角色名.png，丢进目录就生效 */
const FIGURE_REL = '立绘'
const FIGURE_DIR = `assets/${FIGURE_REL}`

/**
 * 临时角色立绘库：正文里冒出来、还没进变量的路人（教习、摊主、卫兵…）
 * 没有专属立绘时从这里按名字取一张，替掉那个「一个字」的圆圈。
 * 同一张脸永远分给同一个名字（按名字算哈希），不会翻页就换人。
 * 可选子目录 男/ 女/：知道性别时优先在对应目录里取，不知道就用根目录那堆。
 */
const GENERIC_REL = `${FIGURE_REL}/通用`
const GENERIC_DIR = `assets/${GENERIC_REL}`

/** 克隆参考音频：<角色名>.wav + <角色名>.txt（逐字稿），放在这里 */
const VOICE_REF_REL = '音色'
const VOICE_REF_DIR = `assets/${VOICE_REF_REL}`
/** 旁白叙述用哪个参考音频的名字 */
const NARRATOR_REF = '旁白'

/**
 * 参考音频分块上传的四个数（宿主那 256 KB 参数上限逼出来的，见 `ref-upload-begin`）。
 * · 每块 base64 128 KB：宿主上限 256 KB，留了一半余量给 JSON 外壳和转义；
 * · 一段原始最多 4 MB：30 秒 24kHz 单声道 16 位只有 1.44 MB，给足两倍多；
 * · 同时最多留 8 段没传完、每段最多留 10 分钟：内存里不该堆没人要的半截数据。
 */
const UPLOAD_CHUNK_MAX = 128 * 1024
const UPLOAD_BYTES_MAX = 4 * 1024 * 1024
const UPLOAD_MAX_PENDING = 8
const UPLOAD_TTL_MS = 10 * 60 * 1000

/**
 * 「打开文件夹」用哪条命令。三个平台各一条，都是「参数里给路径」的写法
 * （不经 shell，路径里有中文、空格、括号都不用转义）。
 * 抽成纯函数是为了能直接测：测试不必真的把资源管理器弹出来。
 */
export function openDirCommand(platform, dir) {
  if (platform === 'win32') return ['explorer.exe', [dir]]
  if (platform === 'darwin') return ['open', [dir]]
  return ['xdg-open', [dir]]
}

/**
 * 合成方式变了就改这里，Tavern 会丢掉旧缓存。
 * 2.2.3：修了「查不到性别 → 把『自动』当音色描述」和「官方朗读那条线拿不到局号」，
 * 同一个人以前存下来的女声必须一起作废，不然新逻辑永远命中旧文件。
 */
const SYNTHESIS_VERSION = 'local-tts-2'

/**
 * 插件版本。改了 index.mjs 就必须整个退出 DSH 再重开，前端靠这个号
 * 判断宿主侧是不是还在跑旧代码。
 */
const PLUGIN_VERSION = '2.6.16'

/**
 * 「连旁白一起念」关着时，旁白一句都不合成。
 *
 * 判断只做在这里：两个入口（逐句朗读 speak-line、提前合成 warm）都问它，
 * 而不是各写一份。以前判断散在调用方 —— 视觉小说把整层 beat 全发过来（含旁白），
 * 它读不到这个开关，于是旁白照样被合成，界面上的勾还是关着的。
 */
export function shouldSkipNarration(narration, config) {
  return Boolean(narration) && config?.readNarration !== true
}

/**
 * 预热清单：先按开关剔掉旁白，再截断。`skipped` 是剔掉的条数，
 * 好让界面能说清「这次跳过了 N 句旁白」，而不是假装全合成完了。
 */
export function planWarmList(items, config) {
  const source = Array.isArray(items) ? items.filter(item => item && item.text) : []
  if (config?.readNarration === true) return { list: source.slice(0, 300), skipped: 0 }
  const kept = source.filter(item => !item.narration)
  return { list: kept.slice(0, 300), skipped: source.length - kept.length }
}

/**
 * 宿主的「游玩」模式。index.json 里 mode=card 的是卡片工作台对话，
 * 侧栏把它放在「卡片」那一组，不算一局。
 */
const PLAY_MODES = new Set(['story', 'script'])

const DEFAULT_CONFIG = {
  /**
   * 总开关。装上就是开的（跟以前一样），关掉之后这个插件什么都不做：
   * 不合成、不预热、不朗读，宿主的 speak 拿不到声音。
   * 之所以要有它：视觉小说那边逐句朗读、这边整层自动朗读，各自都有开关，
   * 想「先安静一会儿」得去两处关；留一个总闸，关一次全停。
   */
  enabled: true,
  /**
   * 配音来源。两选一：
   *   audiocpp —— 本机 audio.cpp（Breeze TTS 2），音色靠中文描述，支持克隆参考音频
   *   openai   —— 任何 OpenAI 兼容的 /v1/audio/speech，音色是服务那边的 voice id
   */
  provider: 'audiocpp',
  /** 自定义 API 的配置，只有 provider 是 openai 时才用 */
  api: {
    /** 显示名称，只用于界面 */
    name: '',
    /** 到 /v1 为止，插件自己接 /audio/speech */
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'tts-1',
    /** 音色列表，逗号分隔，界面下拉框用这个 */
    voices: 'alloy, echo, fable, onyx, nova, shimmer',
    /** 默认音色（旁白和没配声音的角色用它） */
    voice: 'alloy',
    /** wav / mp3 / opus / aac / flac */
    format: 'mp3',
    /** 把情绪写进 instructions。只有 gpt-4o-mini-tts 这类模型认，默认关 */
    instructions: false,
  },
  /** 换来源 / 换地址 / 换模型时要不要清语音缓存。默认不清，旧音频留着无所谓 */
  clearCacheOnSwitch: false,
  /** 本地 audio.cpp 服务地址（它自己的默认端口 8080；在控制台「状态」页可改，不预设任何机器路径） */
  baseUrl: 'http://127.0.0.1:8080',
  /** server.json 里 models[].id，不是 gguf 文件名 */
  model: 'breeze',
  /** 这个模型的 family（breeze_tts、qwen3_tts…）。空的话按 id 现查一次 */
  modelFamily: 'breeze_tts',
  /**
   * audio.cpp 安装目录（可选）。填了以后插件会读它的 model_specs/*.json，
   * 你自己装了新模型不用等插件更新就能在界面里认出来。**留空就只用内置表**，
   * 不指向任何机器上的固定路径 —— 放哪由用户自己在「状态」页填或留空。
   */
  audioCppDir: '',
  /**
   * 按 family 存的模型参数：{ breeze_tts: { language: 'zh' }, qwen3_tts: { voice_id: 'serena' } }
   * 发请求时只挑当前 family 认的那些（见 buildOptions）。
   */
  modelOptions: {},
  /** 1 等于关闭 CFG，必须大于 1 */
  guidanceScale: 4,
  /** 固定种子：Breeze 同一段参考音频会读得不一致，固定种子能稳住 */
  seed: 42,
  temperature: 0.9,
  /** 单句超时，接口规定 120 秒没返回就不播 */
  timeoutMs: 115000,
  /** 没单独配声音的角色，按变量里的「性别」用这两个（填预设名或一整段描述） */
  fallbackFemale: '默认女',
  fallbackMale: '默认男',
  /**
   * 既没配音色、变量里也查不到性别的角色用这个。
   * 以前这一档什么都不填，等于把「自动」两个字当成音色描述发给模型 → 模型随便挑一个嗓子（听着偏女）。
   */
  fallbackUnknown: '默认中性',
  /**
   * 新 NPC 的性别在「这一轮还没结算」时读不到。这时最多等多久（毫秒）让它结算，
   * 结算完再认人，就免得男角被念成中性 / 女声。0 = 不等，直接按现有信息念。
   */
  settleWaitMs: 9000,
  /**
   * 主角（玩家）的性别。变量里的「主角」常常只写姓名、不写性别，
   * 以前代码硬编码成「男」，换了女主角的卡就会配错声音。
   * 这里做成可改的一项，换卡时自己调一下就行。
   */
  playerGender: '男',
  /** 玩家在「声音设计」里存下来的音色库：{ 名字: 描述 } */
  customVoices: {},
  /** 关掉克隆的角色（存参考音频的名字）：这些角色改按选中的音色描述生成 */
  cloneOff: [],
  /**
   * 提前合成：每一层标完台词，后台就自动把这一层的语音合成好。
   * 之后点朗读 / 自动朗读都是读缓存，立刻出声。代价是出正文那几十秒显卡在忙。
   */
  prewarm: false,
  /**
   * 自动朗读时连旁白一起念。关着就只念台词（引号里的），旁白自己看。
   * 旁白的声音不在插件里选：去 设置 → DSH Tavern → 显示与交互 → 配音 → 旁白声音，
   * 或者往 assets/音色/ 里放 旁白.wav + 旁白.txt 走克隆（页面「克隆」页也能直接加）。
   */
  readNarration: false,
}

/**
 * 音色预设：名字 → 音色描述。
 * 玩家在「角色素材」里填的就是这些短名字（也可以直接填一整段描述）。
 */
const VOICE_PRESETS = {
  旁白: '一位沉稳中性的旁白嗓音，男女莫辨，音色干净，语速均匀，情绪克制，不带明显起伏。',
  清冷女声: '一位清冷理性的年轻女性，声音偏低而干净，语速平稳，咬字清晰利落，尾音干脆，带一点疏离感。',
  甜亮少女: '一位甜亮明快的少女，音色圆润通透，语调自然上扬带笑意，尾音轻柔，咬字带贵族式的讲究。',
  细软女声: '一位声音细软的女孩，音量偏小，气息轻浅，说话略迟疑，句尾往下掉，带一点怯。',
  软糯少女: '一位嗓音软糯的少女，音调偏高，带轻微鼻音，语气亲昵黏连，句尾微微上扬，活泼。',
  成熟低哑: '一位成熟低哑的女性嗓音，气息厚，语速缓慢，尾音沙哑下沉，带慵懒的挑逗感。',
  粗厚男声: '一位粗厚低沉的成年男性嗓音，胸腔共鸣重，语速偏慢，咬字钝实，气息足。',
  默认女: '一位年轻女性，音色自然干净，音调中等，语速平稳，语气平和，咬字清楚。',
  默认男: '一位年轻男性，音色自然干净，音调中等偏低，语速平稳，语气沉稳，咬字清楚。',
  // 查不到性别时用；男女莫辨但比「旁白」更像正常说话，免得男角色被念成女声
  默认中性: '一位年轻的成年人，音色自然干净，音调中等，男女莫辨，语速平稳，语气沉稳，咬字清楚。',
}

/** SillyTavern 表情扩展的 28 个情绪名 → 语气提示 */
const EMOTION_HINTS = {
  admiration: '语气里带赞叹，尾音略扬',
  amusement: '语气带笑意，节奏轻快',
  anger: '压着火气，咬字偏重，气息冲',
  annoyance: '语气不耐烦，语速偏快，尾音往下压',
  approval: '语气肯定，落地干脆',
  caring: '语气放柔，语速放缓，带着关切',
  confusion: '语气迟疑，句尾微微上扬',
  curiosity: '语气带探询，尾音挑起来',
  desire: '气息压低放软，语速放慢，尾音黏连',
  disappointment: '语气低沉下坠，气息发虚',
  disapproval: '语气冷硬，咬字短促',
  disgust: '语气带嫌恶，尾音带出一点鼻音',
  embarrassment: '语气局促，声音发虚，句尾收不住',
  excitement: '语速偏快，音调上扬，气息足',
  fear: '声音发紧，气息不稳，尾音发抖',
  gratitude: '语气诚恳，语速放缓',
  grief: '声音发闷发哽，语速断续',
  joy: '语调明快上扬，带笑意，气息轻快',
  love: '语气柔软亲昵，语速放慢，尾音轻',
  nervousness: '语气发虚，语速不稳，句尾飘',
  optimism: '语气轻快，尾音上扬',
  pride: '语气自得，尾音上扬，略拖长',
  realization: '起句一顿，中段转悟，尾音落定',
  relief: '语气松弛，气息长长吐出',
  remorse: '语气低回，语速放慢，尾音下沉',
  sadness: '声音发闷，语速放慢，尾音下坠',
  surprise: '语调骤然上扬，气息一冲',
  neutral: '',
}

/** 试听用的固定台词：每个音色一句，方便在控制台里对比 */
const PREVIEW_LINES = {
  旁白: '走廊尽头的钟声敲过十一下，雨水顺着窗棂滑下来。',
  清冷女声: '你迟到了三分钟。理由我不想听，站好。',
  甜亮少女: '你回来啦！我等了你好久呢。',
  细软女声: '那个……我、我有话想跟你说。',
  软糯少女: '欢迎回来，今天想先吃饭，还是先休息？',
  成熟低哑: '这么晚了还不睡，是想要人陪吗？',
  粗厚男声: '哟，今天这架势，是要跟我练两手？',
}

/**
 * 推荐映射（可选）：角色名 → 音色预设名，比如 {"角色名":"清冷女声"}。控制台「一键套用推荐映射」
 * 和角色表里的建议音色用它。它是「这张卡自己的配法」，所以不写进代码：放在用户数据目录
 * `data\tavern-voice\cast-recommend.json`（旧位置插件目录也认）；没有这个文件就没有推荐，按性别给默认音色。
 */
const RECOMMEND_PATH = join(VOICE_DIR, 'cast-recommend.json')
const LEGACY_RECOMMEND_PATH = join(HERE, 'cast-recommend.json')
let cachedRecommend = null
async function loadRecommend() {
  if (cachedRecommend) return cachedRecommend
  let raw = ''
  try {
    raw = await readFile(RECOMMEND_PATH, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT' || RECOMMEND_PATH === LEGACY_RECOMMEND_PATH) {
      cachedRecommend = {}
      return cachedRecommend
    }
    try {
      raw = await readFile(LEGACY_RECOMMEND_PATH, 'utf8')
    } catch {
      cachedRecommend = {}
      return cachedRecommend
    }
  }
  try {
    const parsed = JSON.parse(raw)
    cachedRecommend = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    cachedRecommend = {}
  }
  return cachedRecommend
}
// 不看角色素材里的映射，写成角色只会多出一个没用的「旁白」角色。

/** 读配置：data/tavern-voice/config.json（旧位置插件目录兜底），没有就用默认值 */
let cachedConfig = null
async function loadConfig() {
  if (cachedConfig) return cachedConfig
  let fromFile = {}
  try {
    let raw = ''
    try {
      raw = await readFile(CONFIG_FILE, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT' || CONFIG_FILE === LEGACY_CONFIG_FILE) throw error
      raw = await readFile(LEGACY_CONFIG_FILE, 'utf8')
    }
    fromFile = JSON.parse(raw)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[dsh-tavern-voice] config.json 读取失败，改用默认配置:', error.message)
    }
  }
  cachedConfig = { ...DEFAULT_CONFIG, ...fromFile }
  // api 是嵌套对象，浅合并会把没写的字段整个丢掉
  cachedConfig.api = { ...DEFAULT_CONFIG.api, ...(fromFile.api && typeof fromFile.api === 'object' ? fromFile.api : {}) }
  cachedConfig.baseUrl = String(cachedConfig.baseUrl || '').replace(/\/+$/, '')
  return cachedConfig
}

/** 改配置：只覆盖传进来的字段，写回 data/tavern-voice/config.json，顺手更新缓存 */
async function saveConfig(patch = {}) {
  const current = await loadConfig()
  const next = { ...current, ...patch }
  await mkdir(dirname(CONFIG_FILE), { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8')
  cachedConfig = next
  return next
}

/* ------------------------------------------------------------------ *
 * 模型能力表
 *
 * audio.cpp 的每个模型都自带一份规格：能干什么（tasks / capabilities）、
 * 认哪些请求参数（options.request）。服务端不通过 HTTP 暴露规格，所以：
 *   ① 内置 families.json           —— 插件自带，开箱即用
 *   ② families.user.json           —— 玩家自己写的补充/覆盖
 *   ③ config.audioCppDir 下的 model_specs/*.json —— 自动同步，装了新模型
 *      不用等插件更新
 *
 * 关键：audio.cpp 对请求参数是按 family 严格校验的，多发一个不认识的
 * 就整条 500（实测：把 template_name 发给 breeze 会报 unknown option）。
 * 所以发请求前一律按白名单过滤，绝不把一套参数发给所有模型。
 * ------------------------------------------------------------------ */

const FAMILIES_PATH = join(HERE, 'families.json')
// 2.6.13：玩家补的模型表搬去 data/tavern-voice/；旧位置只读兜底
const FAMILIES_USER_PATH = join(VOICE_DIR, 'families.user.json')
const LEGACY_FAMILIES_USER_PATH = join(HERE, 'families.user.json')
const FAMILIES_TTL_MS = 60000
let familiesCache = { at: 0, key: '', map: new Map() }

/* audio.cpp 的原始规格里没有「常用 / 高级」这个字段（只有内置表有）。
 * 不给一份名单，从 model_specs 读进来的家族会把全部参数都算成高级，
 * 面板上就只剩一个「展开高级参数（14 个）」，常用的那几个反而找不着。 */
const BASIC_OPTIONS = new Set([
  'instruct', 'reference_text', 'guidance_scale', 'seed', 'temperature', 'language',
  'voice_id', 'template_name', 'emotion_text', 'emotion_alpha', 'num_inference_steps',
  'speed', 'voice_samples', 'x_vector_only_mode', 'duration_scale',
])

/** 规格统一成插件内部用的形状；内置表和 audio.cpp 原始规格都能喂进来 */
/**
 * 实测「只能靠参考音频定音色、instruct 是摆设」的族。
 * 证据（cosyvoice3，2.1 GB q8_0）：
 *   ① 不给 voice_ref 一律 HTTP 500 "CosyVoice3 requires reference audio"，
 *      连 template_name=instruct 也一样；
 *   ② 给同一个参考音频，带不带 instruct、template_name 用 zero_shot 还是 instruct，
 *      输出字节完全相同（同种子两次指纹都是 7e7ca4be389b）；
 *   ③ template_name=cross_lingual 时指纹变成 b975a2a04e3a，说明 template 本身是认的，
 *      被忽略的只是 instruct。
 * 只写实测过的族，没测过的不猜；以后测出新的往这里加名字就行。
 */
const REFERENCE_ONLY = new Set(['cosyvoice3'])

function normalizeFamily(raw) {
  // 内置表用 caps，audio.cpp 原始规格用 capabilities，两个都认
  const caps = raw.capabilities || raw.caps || {}
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : []
  const source = Array.isArray(raw.options) ? raw.options : (raw.options && Array.isArray(raw.options.request) ? raw.options.request : [])
  const options = source
    .map(o => ({
      name: String(o?.name || ''),
      type: String(o?.type || 'string'),
      default: o?.default,
      values: Array.isArray(o?.values) ? o.values : undefined,
      required: o?.required === true,
      group: o?.group === 'basic' || (!o?.group && BASIC_OPTIONS.has(String(o?.name || ''))) ? 'basic' : 'advanced',
    }))
    .filter(o => o.name)
  const names = new Set(options.map(o => o.name))
  // 内置表里直接写了 caps.tts；audio.cpp 原始规格里只有 tasks。
  // 两个来源都要认，否则内置表会被整个过滤掉（目录填错时就没兜底了）。
  const hasTts = tasks.length ? tasks.includes('tts') : caps.tts === true
  const family = String(raw.family || '')
  const referenceOnly = REFERENCE_ONLY.has(family)
  return {
    family,
    name: String(raw.display_name || raw.name || raw.family || ''),
    status: String(raw.status || ''),
    caps: { tts: hasTts, design: !!caps.design, clone: !!caps.clone },
    referenceOnly,
    voice: {
      // 实测过的「只有参考音频」族：instruct 参数存在但不起作用，别让玩家选了它再撞 500
      instruct: names.has('instruct') && !referenceOnly,
      voiceId: names.has('voice_id'),
      voiceSamples: names.has('voice_samples'),
      reference: !!caps.clone,
    },
    langs: Array.isArray(raw.languages) ? raw.languages : Array.isArray(raw.langs) ? raw.langs : [],
    options,
  }
}

/** 认不出来的模型：当「只能读台词、认音色描述」的通用模型用，绝不因为认不出就罢工 */
const UNKNOWN_FAMILY = Object.freeze({
  family: '', name: '未知模型', status: '', referenceOnly: false,
  caps: { tts: true, design: false, clone: false },
  voice: { instruct: true, voiceId: false, voiceSamples: false, reference: false },
  langs: [],
  options: [
    { name: 'instruct', type: 'string', group: 'basic' },
    { name: 'seed', type: 'int', group: 'basic' },
  ],
})

async function loadFamilies(config) {
  const dir = String((config && config.audioCppDir) || '').trim()
  const now = Date.now()
  if (familiesCache.map.size && familiesCache.key === dir && now - familiesCache.at < FAMILIES_TTL_MS) return familiesCache.map
  const map = new Map()
  const add = raw => {
    const fam = normalizeFamily(raw)
    if (fam.family && fam.caps.tts) map.set(fam.family, fam)
  }
  try {
    const doc = JSON.parse(await readFile(FAMILIES_PATH, 'utf8'))
    for (const item of Array.isArray(doc?.families) ? doc.families : []) add(item)
  } catch (error) {
    console.warn('[dsh-tavern-voice] families.json 读取失败，只认当前 family:', error?.message || error)
  }
  try {
    let raw = ''
    try {
      raw = await readFile(FAMILIES_USER_PATH, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      raw = await readFile(LEGACY_FAMILIES_USER_PATH, 'utf8')
    }
    const doc = JSON.parse(raw)
    for (const item of Array.isArray(doc?.families) ? doc.families : []) add(item)
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn('[dsh-tavern-voice] families.user.json 读取失败:', error?.message || error)
  }
  if (dir) {
    try {
      const specDir = join(dir, 'model_specs')
      for (const file of await readdir(specDir)) {
        if (!file.endsWith('.json')) continue
        try { add(JSON.parse(await readFile(join(specDir, file), 'utf8'))) } catch (error) { void error }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') console.warn('[dsh-tavern-voice] model_specs 读取失败:', error?.message || error)
    }
  }
  familiesCache = { at: now, key: dir, map }
  return map
}

/** 短哈希（FNV-1a → 36 进制）：只用来做缓存键和版本号，不用于安全 */
function shortHash(text) {
  const raw = String(text || '')
  let h = 2166136261
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function familyOf(map, name) {
  const key = String(name || '').trim()
  return (key && map.get(key)) || null
}

/** 当前模型的规格；认不出来时用通用兜底，不抛错 */
function specOf(map, name) {
  return familyOf(map, name) || UNKNOWN_FAMILY
}

/** 这个模型支持哪几种音色来源，界面按它显隐 */
function voiceSources(spec) {
  const out = []
  if (spec.voice.instruct) out.push('描述')
  if (spec.voice.voiceId) out.push('内置音色')
  if (spec.voice.voiceSamples) out.push('参考样本')
  if (spec.voice.reference) out.push('参考音频')
  return out
}

/**
 * 按白名单拼请求参数。只发这个 family 认的，其余一律不发。
 * instruct / guidance_scale / seed / temperature 走插件自己的设置，
 * 别的参数（language、template_name、voice_id、emotion_text…）走玩家在
 * 「模型参数」里填的值。
 */
function buildOptions({ spec, config, instruct, cloning, voice }) {
  const allowed = new Set(spec.options.map(o => o.name))
  const out = {}
  const text = String(instruct || '').trim()
  const saved = (config.modelOptions && config.modelOptions[spec.family]) || {}
  /** 表单里存过的值；没存过（空串 / null / 缺键）返回 undefined */
  const savedValue = key => {
    const value = saved[key]
    return value === '' || value === null || value === undefined ? undefined : value
  }
  // instruct 归「音色 / 角色」两页管：角色写了描述就用角色的，没写才拿表单里那份兜底。
  // 表单那份绝不能盖掉角色描述，否则所有角色都会变成同一个声音。
  if (allowed.has('instruct')) {
    const fallback = savedValue('instruct')
    if (text) out.instruct = text
    else if (fallback !== undefined) out.instruct = String(fallback)
  }
  // 这三个是老字段（guidanceScale / seed / temperature）。表单里存过就以表单为准，
  // 没存过才退回老字段——否则「模型参数」里改了等于没改。
  if (allowed.has('guidance_scale')) {
    const value = Number(savedValue('guidance_scale') ?? config.guidanceScale)
    out.guidance_scale = Number.isFinite(value) ? value : 4
  }
  if (allowed.has('seed')) {
    const value = Number(savedValue('seed') ?? config.seed)
    out.seed = Number.isFinite(value) ? value : 42
  }
  if (allowed.has('temperature')) {
    const value = Number(savedValue('temperature') ?? config.temperature)
    out.temperature = Number.isFinite(value) ? value : 0.9
  }
  for (const [key, value] of Object.entries(saved)) {
    if (!allowed.has(key) || key in out) continue
    if (value === '' || value === null || value === undefined) continue
    // reference_text 是克隆用的顶层字段，不放进 options
    if (key === 'reference_text' && cloning) continue
    out[key] = value
  }
  // 角色配的声音名正好是这个模型的内置音色（比如叫 serena）就直接当 voice_id 用，
  // 同时别把这个名字又当描述塞进 instruct——那只会让模型读成一个奇怪的词
  if (allowed.has('voice_id') && out.voice_id === undefined) {
    const name = String(voice || '').trim()
    const enumOpt = spec.options.find(o => o.name === 'voice_id')
    if (name && Array.isArray(enumOpt?.values) && enumOpt.values.includes(name)) {
      out.voice_id = name
      if (String(out.instruct || '').trim() === name) delete out.instruct
    }
  }
  return out
}

/** voice 填的是预设名（内置或自己在音色库里设计的）就用描述，否则当作玩家写的一整段描述，最后兜底旁白 */
function resolveVoiceDescription(voice, custom) {
  const key = String(voice || '').trim()
  if (!key) return VOICE_PRESETS['旁白']
  if (custom && typeof custom === 'object' && typeof custom[key] === 'string' && custom[key].trim()) return custom[key]
  return VOICE_PRESETS[key] || key
}

/**
 * 拼出送给 Breeze 的 instruct。
 * 旁白不加情绪；其余按 emotion 追加一句语气提示。
 * custom 是玩家在「声音设计」里存下来的音色库。
 * emotionOnly：克隆模式下音色由参考音频决定，这里只写语气，写音色反而会跟参考打架。
 */
export function buildInstruct({ voice, emotion, narration, custom, emotionOnly }) {
  const hint = narration ? '' : EMOTION_HINTS[String(emotion || '').toLowerCase()] || ''
  if (emotionOnly) {
    return hint || (narration ? '语气平稳，情绪克制' : '语气自然，像日常说话')
  }
  const base = resolveVoiceDescription(voice, custom)
  if (!hint) return base
  const sep = /[。.!！?？]$/.test(base) ? '' : '。'
  return `${base}${sep}${hint}。`
}

/** 读一下 wav 头，算出时长；读不出来返回 null */
function wavInfo(buffer) {
  try {
    if (!buffer || buffer.length < 44) return null
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null
    let offset = 12
    let fmt = null
    let dataSize = 0
    while (offset + 8 <= buffer.length) {
      const id = buffer.toString('ascii', offset, offset + 4)
      const size = buffer.readUInt32LE(offset + 4)
      if (id === 'fmt ' && offset + 24 <= buffer.length) {
        fmt = {
          channels: buffer.readUInt16LE(offset + 10),
          rate: buffer.readUInt32LE(offset + 12),
          bits: buffer.readUInt16LE(offset + 22),
        }
      } else if (id === 'data') {
        dataSize = Math.min(size, buffer.length - offset - 8)
        break
      }
      offset += 8 + size + (size % 2)
    }
    if (!fmt || !fmt.rate || !dataSize) return null
    const perSecond = fmt.rate * fmt.channels * (fmt.bits / 8)
    if (!perSecond) return null
    return {
      seconds: Math.round((dataSize / perSecond) * 10) / 10,
      rate: fmt.rate,
      channels: fmt.channels,
      bits: fmt.bits,
    }
  } catch {
    return null
  }
}

/** 参考音频目录的短缓存，避免每句台词都扫一遍目录 */
let cloneCache = { at: 0, list: [] }

async function cloneIndex() {
  const now = Date.now()
  if (now - cloneCache.at < 5000 && cloneCache.list.length) return cloneCache.list
  let names = []
  try {
    names = await readdir(join(HERE, VOICE_REF_DIR))
  } catch {
    names = []
  }
  const list = names.filter(file => /\.wav$/i.test(file)).map(file => file.replace(/\.wav$/i, ''))
  cloneCache = { at: now, list }
  return list
}

/**
 * 名字对上参考音频。正文里可能写全名「小艾·示例」，文件叫「小艾」，
 * 所以先精确匹配，再退一步按前后缀匹配，多个命中取最长的那个。
 */
function pickRefName(who, list) {
  const key = String(who || '').trim()
  if (!key) return ''
  if (list.includes(key)) return key
  const hits = list.filter(item => item && (key.startsWith(item) || item.startsWith(key)))
  if (!hits.length) return ''
  hits.sort((a, b) => b.length - a.length)
  return hits[0]
}

/**
 * 找某个角色的克隆参考：assets/音色/<角色名>.wav + 同名 .txt 逐字稿。
 * 两样缺一不可——只有音频没有逐字稿，Breeze 会跑偏，所以宁可退回音色描述。
 */
async function readCloneRef(who) {
  const list = await cloneIndex()
  const key = pickRefName(who, list)
  if (!key) return null
  const dir = join(HERE, VOICE_REF_DIR)
  const file = join(dir, `${key}.wav`)
  try {
    const fileStat = await stat(file)
    if (!fileStat.isFile()) return null
  } catch {
    return null
  }
  let text = ''
  try {
    text = String(await readFile(join(dir, `${key}.txt`), 'utf8')).trim()
  } catch {
    text = ''
  }
  return {
    name: key,
    // Breeze 只吃 wav；路径按它文档里的写法用正斜杠
    voiceRef: file.replace(/\\/g, '/'),
    referenceText: text,
    usable: Boolean(text),
  }
}

/* ------------------------------------------------------------------ *
 * 手动绑定（面板「角色」页改的东西）
 *
 * 存在插件目录的 cast-bindings.json 里，按「哪一局」分开存：
 *   { byGame: { <gameId>: { cardId, people: { <名字>: { gender, hidden, added } } } },
 *     lastPick: { <cardId>: <gameId> }, lastCard: <cardId> }
 *
 * 一条硬规矩：**扫描结果只读这份文件，从来不写它。**
 * 楼层没更新、没新增时重开面板，改过的性别、删掉的多余角色、手动加的人都还在；
 * 只有玩家自己在面板上动手才写文件。
 * ------------------------------------------------------------------ */

// 2.6.13：绑定搬去 data/tavern-voice/；旧位置只读兜底
const BINDINGS_PATH = join(VOICE_DIR, 'cast-bindings.json')
const LEGACY_BINDINGS_PATH = join(HERE, 'cast-bindings.json')
let bindingsCache = null

function emptyBindings() {
  return { version: 1, byGame: {}, lastPick: {}, lastCard: '' }
}

async function loadBindings() {
  if (bindingsCache) return bindingsCache
  let fromFile = null
  try {
    let raw = ''
    try {
      raw = await readFile(BINDINGS_PATH, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT' || BINDINGS_PATH === LEGACY_BINDINGS_PATH) throw error
      raw = await readFile(LEGACY_BINDINGS_PATH, 'utf8')
    }
    fromFile = JSON.parse(raw)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[dsh-tavern-voice] cast-bindings.json 读取失败，按空表处理:', error.message)
    }
  }
  const base = emptyBindings()
  if (fromFile && typeof fromFile === 'object') {
    if (fromFile.byGame && typeof fromFile.byGame === 'object') base.byGame = fromFile.byGame
    if (fromFile.lastPick && typeof fromFile.lastPick === 'object') base.lastPick = fromFile.lastPick
    base.lastCard = String(fromFile.lastCard || '')
  }
  bindingsCache = base
  return base
}

async function writeBindings(next) {
  bindingsCache = next
  await mkdir(dirname(BINDINGS_PATH), { recursive: true })
  await writeFile(BINDINGS_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

/** 某一局的手动绑定条目（没有就是 null） */
function bindingOf(store, gameId) {
  const key = String(gameId || '')
  const entry = key && store.byGame ? store.byGame[key] : null
  return entry && typeof entry === 'object' ? entry : null
}

/**
 * 从人物卡的开场里读出 MVU 的变量初值（<initvar> 里那段 JSON）。
 * readCardRaw 给的是标准 SillyTavern 卡，第一个能解析的开场说了算。
 */
function initStatOf(raw) {
  const data = raw && raw.data ? raw.data : raw || {}
  const greetings = Array.isArray(data.alternate_greetings) ? data.alternate_greetings : []
  for (const text of [data.first_mes, ...greetings]) {
    if (typeof text !== 'string') continue
    const block = /<initvar>([\s\S]*?)<\/initvar>/.exec(text)
    if (!block) continue
    try {
      const parsed = JSON.parse(block[1])
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // 这个开场解析不了就试下一个
    }
  }
  return null
}

// ---------- 「谁在这个故事里」：不认容器名，只认形状 ----------
//
// 换一张卡，变量可能不叫 NPC，字段可能不叫「性别」，人也可能散落在别的容器里
// （这张卡的「装备栏.子字段」就住着一个有名字有性别的人）。
// 所以这里不查某个固定路径，而是把整棵变量树走一遍，看哪个对象长得像人。
//
// 「称呼」故意不收成别名：这张卡里它写的是「她怎么叫玩家」（阿明学长），
// 当成别名的话，别人喊玩家一句「学长」就会认错人。

const PERSON_NAME_FIELDS = ['名字', '姓名', '名称', '全名', 'name', 'fullName', 'nickname', '昵称']
const PERSON_GENDER_FIELDS = ['性别', 'gender', 'sex', '性别标识']
const PERSON_PRESENT_FIELDS = ['在场', '是否在场', 'present', 'presence']
const PERSON_ALIAS_FIELDS = ['别名', 'aliases', 'alias', '又称', '曾用名', '别称']
/** 这些字段出现两个以上，基本能确定这个对象是在描述一个人（哪怕没写性别） */
const PERSON_TRAIT_FIELDS = [
  '年龄', '身高', '职业', '种族', '关系', '档位', '境界', '身份', '职阶', '等级', '外貌', '心情', '性格', '阵营', '称号',
  // 换卡补的：恋爱 / 养成类卡常常只写这些，一个性别字段都没有
  '好感度', '好感', '亲密度', '当前穿着', '穿着', '衣着', '服装', '立绘', '头像', '音色',
]
/**
 * 这些容器底下的对象，**一律当人**，不再要求它带性别 ——
 * 「角色」这种名字已经说明里面装的是谁了，卡里不写性别是常态。
 *
 * 注意：「主角 / 玩家 / 我」**不在这里**。它们装的是**一个人身上的字段**
 * （姓名 / 装备穿戴 / 资产 / 装备栏……），不是一群人的表。以前把「主角」
 * 也算成人物容器，结果主角的「装备穿戴」「资产」「装备栏」全被当成三个 NPC
 * 挂进角色表 —— 阿强那张卡里多出来的正是这三行。
 */
const PERSON_CONTAINER_FIELDS = [
  '角色', '角色表', '角色列表', '人物', '人物表', '人物列表', '登场人物', 'NPC', 'npc', 'npc表',
  'characters', 'people', 'actors', 'cast',
]

/**
 * 「整个人就装在这个键里」的容器：主角自身。它本身算一个人，但它下面的
 * 每个键都是这个人身上的属性，不能再继续往人物方向走。
 */
const SELF_CONTAINER_FIELDS = ['主角', '玩家', '我', '本人', 'protagonist', 'player', '男主', '女主']

/** 用键名兜底当人名时要躲开的词：这些是「字段」不是「人」 */
const NOT_A_PERSON_HINTS = [
  '穿搭', '穿着', '服装', '衣着', '妆', '外貌', '性格', '物品', '背包', '道具', '技能', '属性', '状态', '关系',
  '时间', '地点', '天气', '任务', '日志', '设置', '信息', '规则', '说明', '背景', '开局', '统计',
  '好感', '收入', '支出', '金钱', '货币', '资源', '资源点', '档案', '记录', '列表', '面板',
]

function strOf(value) {
  return value === null || value === undefined ? '' : String(value).trim()
}

/** 「男性」「♀」「female」「M」都折成「男 / 女」，认不出就留空 */
export function genderTag(value) {
  const text = strOf(value)
  if (!text) return ''
  if (/^(男|男性|雄性|公|male|m|♂|man|boy)$/i.test(text)) return '男'
  if (/^(女|女性|雌性|母|female|f|♀|woman|girl)$/i.test(text)) return '女'
  if (/男/.test(text) && !/女/.test(text)) return '男'
  if (/女/.test(text) && !/男/.test(text)) return '女'
  return ''
}

function firstFieldOf(obj, fields) {
  if (!obj || typeof obj !== 'object') return ''
  for (const key of fields) {
    const text = strOf(obj[key])
    if (text) return text
  }
  return ''
}

/** 全名拆出能单独称呼的部分：小艾·示例 → 小艾 / 维尔 */
function namePartsOf(full) {
  const parts = strOf(full).split(/[·・•.．\s]+/).map(part => part.trim()).filter(Boolean)
  return parts.length > 1 ? parts.filter(part => part.length >= 2) : []
}

/**
 * 扫一遍变量树，把「像人」的条目捞出来。
 * 返回 Map<全名, { name, gender, present, keys:Set }>，keys 里是所有能指向他的写法。
 */
export function scanPeople(root, options = {}) {
  const maxDepth = Number(options.maxDepth) || 4
  const found = new Map()

  /** 直接挂在节点上的标量字段有几个（用来判断它是不是"一整块配置"而不是一个人） */
  const scalarsOf = (node) => Object.values(node).reduce((sum, value) => {
    const kind = typeof value
    return sum + (value === null || kind === 'string' || kind === 'number' || kind === 'boolean' ? 1 : 0)
  }, 0)

  const take = (node, hintKey, inPeopleBox, isSelf) => {
    // 有「名字」字段就用它（通常是全名）；没有就退回容器键名——
    // 很多卡只用短名做键，对象里一个名字字段都不写。
    const named = firstFieldOf(node, PERSON_NAME_FIELDS)
    const gender = genderTag(firstFieldOf(node, PERSON_GENDER_FIELDS))
    const present = /^(是|true|yes|1|在场)$/i.test(firstFieldOf(node, PERSON_PRESENT_FIELDS)) ? '是' : ''
    const traits = PERSON_TRAIT_FIELDS.reduce((sum, field) => sum + (field in node ? 1 : 0), 0)
    let name = named
    if (!name) {
      const key = hintKey && !hintKey.startsWith('$') && !hintKey.startsWith('__') ? hintKey : ''
      // 键名兜底要更谨慎：容器里的「当前穿着」「属性」这些分组也会被走到，
      // 它们长得也像人（一堆字段），不拦就会变成一串假角色。
      if (!key || key.length < 2 || key.length > 12) return
      if (NOT_A_PERSON_HINTS.some(word => key.includes(word))) return
      // 在人物容器里，只写一个字段（比如只有「性别」）也算；
      // 主角那种「整个人装在这个键里」的容器也算（它自己的键名就是这个人）。
      // 别处必须露出「人的痕迹」：要么写了性别，要么有两项只有人才会有的字段。
      // 只数标量会把「资产 = 金币/银币/铜币」「装备穿戴 = 上装/下装」也当成一个人，
      // 那是主角身上的分组，不是 NPC。
      if (inPeopleBox || isSelf) {
        if (scalarsOf(node) < 1) return
      } else if (!gender && traits < 2) {
        return
      }
      name = key
    }
    if (!name) return
    // 没写性别、又没有别的「人的痕迹」，就别当成角色表里的人。
    // 例外：它在「角色 / 人物 / NPC」这种容器底下（那里的东西就是人），
    // 或者它就是主角自己（主角不写性别是常态，性别由设置里的「主角性别」补）。
    if (!gender && !present && traits < 2 && !inPeopleBox && !isSelf && !options.keepUnknown) return

    const item = found.get(name) || { name, gender: '', present: '', keys: new Set() }
    if (gender) item.gender = gender
    if (present) item.present = present
    item.keys.add(name)
    // 容器里的键名常常是短名（键「小艾」→ 全名「小艾·示例」），收进来当别名
    if (hintKey && !hintKey.startsWith('$')) item.keys.add(hintKey)
    for (const field of PERSON_ALIAS_FIELDS) {
      const value = node[field]
      const list = Array.isArray(value) ? value : [value]
      for (const one of list) {
        const text = strOf(one)
        if (text && text !== '无' && text !== '暂无') item.keys.add(text)
      }
    }
    for (const part of namePartsOf(name)) item.keys.add(part)
    found.set(name, item)
  }

  const walk = (node, depth, hintKey, inPeopleBox) => {
    if (depth > maxDepth || !node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const one of node) walk(one, depth + 1, '', inPeopleBox)
      return
    }
    const isSelf = !inPeopleBox && SELF_CONTAINER_FIELDS.includes(hintKey)
    take(node, hintKey, inPeopleBox, isSelf)
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith('$') || key.startsWith('__')) continue
      const nextBox = inPeopleBox || PERSON_CONTAINER_FIELDS.includes(key)
      walk(value, depth + 1, key, nextBox)
    }
  }

  walk(root, 0, '', Boolean(options.keepUnknown))
  return found
}

function combineSignals(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal
}

/**
 * 造一个合成函数。抽出来是为了能脱离 Tavern 直接测试。
 */
export function createBreezeSynthesizer(overrides = {}) {
  return async function synthesize({ text, voice, emotion, speaker, narration, signal, voiceRef, referenceText, optionValues } = {}) {
    const config = { ...(await loadConfig()), ...overrides }
    const input = String(text || '').trim()
    if (!input) throw new Error('没有可合成的文字')

    // 有参考音频 + 逐字稿就走克隆：音色来自参考，instruct 只留语气
    const cloning = Boolean(voiceRef && referenceText)
    const instruct = buildInstruct({
      voice, emotion, narration, custom: config.customVoices, emotionOnly: cloning,
    })
    // optionValues 由调用方按当前模型的 family 白名单拼好；没给就退回 Breeze 那套默认
    const options = optionValues && typeof optionValues === 'object'
      ? { ...optionValues }
      : {
          instruct,
          guidance_scale: Number(config.guidanceScale) || 4,
          seed: Number.isFinite(Number(config.seed)) ? Number(config.seed) : 42,
          temperature: Number(config.temperature) || 0.9,
        }
    const payload = {
      model: config.model,
      input,
      response_format: 'wav',
      options,
    }
    // 这两个是顶层字段，放进 options 会被服务拒绝
    if (cloning) {
      payload.voice_ref = voiceRef
      payload.reference_text = referenceText
    }
    const who = String(config.model || 'audio.cpp')

    const url = `${config.baseUrl}/v1/audio/speech`
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
        signal: combineSignals(signal, Number(config.timeoutMs) || DEFAULT_CONFIG.timeoutMs),
      })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new Error(`${who} 合成超时（${config.timeoutMs} 毫秒）`)
      }
      throw new Error(
        `连不上本地语音服务（${config.baseUrl}）。请确认服务已启动、地址和端口正确（可在「状态」页改服务地址）。原因：${error?.message || error}`,
      )
    }

    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).slice(0, 300)
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（index.mjs:1029）：', __err) }
      // audio.cpp 加载失败时常常只回一个空 500，什么原因都不带——补一句去哪儿看
      const hint = detail
        ? '：' + detail
        : '（服务没给原因。多半是这个模型加载不起来：看 audio.cpp 那个黑窗口里的报错，或把「模型」换回能用的那个再试）'
      throw new Error(`${who} 合成失败 HTTP ${response.status}${hint}`)
    }

    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length < 1024) {
      throw new Error(`${who} 返回的音频过短（${buffer.length} 字节）`)
    }
    return { data: buffer, mediaType: 'audio/wav' }
  }
}

/** 把「a, b, c」拆成音色 id 列表，去重去空 */
function apiVoiceList(config) {
  const raw = config && config.api ? config.api.voices : ''
  const seen = new Set()
  const out = []
  for (const part of String(raw || '').split(/[,，\r\n]+/)) {
    const id = part.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** 模块级的去空白：setup 里的 textOf 只活在那一层作用域，模块级函数看不到它 */
const trimText = value => (value === null || value === undefined ? '' : String(value).trim())

/**
 * 这个值到底能不能当「服务那边的音色 id」发出去？
 *
 * 两套世界不一样：本机 audio.cpp 的音色是**中文描述**（「清冷女声」「默认女」），
 * 自定义 API 的音色是服务给的 **id**（`alloy`、`FunAudioLLM/CosyVoice2-0.5B:alex`）。
 * 换了来源以后，角色页和「默认音色」里还留着中文名，直接当 id 发过去只会换来 400
 * （硅基流动报 20047 Invalid voice）。所以：带中文的一律当「没配」，交给渠道默认音色；
 * 这样最差是「声音不对」，不会「整句不出声」。
 */
function isApiVoiceId(value) {
  const v = trimText(value)
  if (!v) return false
  return !/[\u3400-\u9fff\uf900-\ufaff]/.test(v)
}

/**
 * 有的服务要求音色写成「模型名:音色名」，只写 `alex` 会被回一句 20047 Invalid voice。
 * 这里按地址认人，短名自动补上模型名 —— 少一步被格式卡住，多一步也还是发的同名音色。
 * 明写冒号的（`模型:音色`、`speech:名:a:b`）一律原样放过，不动用户填的东西。
 */
function normalizeApiVoice(base, model, voice) {
  const v = trimText(voice)
  if (!v) return v
  if (v.includes(':')) return v
  if (!isApiVoiceId(v)) return v
  if (!/siliconflow/i.test(String(base || ''))) return v
  const m = trimText(model)
  return m && m.includes('/') ? m + ':' + v : v
}

/** 各家「列音色」的地址五花八门，没有统一标准，只能挨个试一遍 */
const VOICE_LIST_PROBES = ['/audio/voice/list', '/audio/voices', '/voices', '/audio/speakers']

/**
 * 从各种形状的返回里捞出音色 id。
 * 见过/可能见到的形状：
 *   ['alloy','nova']                       —— 纯数组
 *   [{ id }] / [{ voice_id }] / [{ name }] —— 常见字段
 *   { result: [...] } / { data: [...] }    —— 包一层
 *   硅基流动的用户音色：{ uri: 'speech:名字:xxx:yyy' }
 */
function idsFromVoicePayload(payload) {
  const bag = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.result) ? payload.result
      : Array.isArray(payload?.data) ? payload.data
        : Array.isArray(payload?.voices) ? payload.voices
          : Array.isArray(payload?.items) ? payload.items
            : Array.isArray(payload?.speakers) ? payload.speakers
              : null
  if (!bag) return []
  const out = []
  for (const item of bag) {
    const id = typeof item === 'string'
      ? item
      : trimText(item?.uri) || trimText(item?.voice_id) || trimText(item?.id) || trimText(item?.name) || trimText(item?.voice)
    const clean = String(id || '').trim()
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

/**
 * 接口读不到音色时的内置参考名单。
 *
 * 说明白：**没有一个通用的「列音色」接口**。OpenAI 官方压根不提供，
 * 硅基流动的 /audio/voice/list 只回你账号下自己传的音色（系统那 8 个不在里面）。
 * 所以这里按「地址里的服务名 + 模型名」认人，给一份能直接用的名单，认不出就留空让用户手填。
 */
const API_VOICE_TABLE = [
  {
    match: /siliconflow/i,
    build: model => (/moss-ttsd/i.test(model)
      ? { voices: [], note: 'MOSS-TTSD 走的是「参考音频」而不是固定音色：这个模型在插件里用不了音色列表，换 CosyVoice2-0.5B 才有系统音色' }
      : {
          voices: ['alex', 'benjamin', 'charles', 'david', 'anna', 'bella', 'claire', 'diana']
            .map(name => 'FunAudioLLM/CosyVoice2-0.5B:' + name),
          note: '硅基流动的系统音色要写成「模型名:音色名」，8 个都在这里（4 男 4 女）',
        }),
  },
  {
    match: /openai\.com/i,
    build: () => ({
      voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'],
      note: 'OpenAI 官方没有列音色的接口，这是它文档里的固定名单（tts-1 / gpt-4o-mini-tts 通用）',
    }),
  },
]

/** 按地址 + 模型猜一份名单；猜不出返回空 */
function builtinVoiceHint(base, model) {
  const hit = API_VOICE_TABLE.find(row => row.match.test(String(base || '')))
  if (!hit) {
    return {
      voices: [],
      source: '内置参考表',
      note: '不认识这个服务，没有现成名单。去它的文档里抄音色 id，一个一行或逗号隔开粘进来',
    }
  }
  const built = hit.build(String(model || ''))
  return { voices: built.voices, source: '内置参考表', note: built.note }
}

/**
 * 向服务问一次「你有哪些音色」。
 * 先挨个试约定的几个地址，全都不给就退回内置参考表。
 * 绝不会因为读不到就报错 —— 手动填始终可用。
 */
async function probeApiVoices({ base, key, model, timeoutMs = 6000 } = {}) {
  const root = String(base || '').trim().replace(/\/+$/, '')
  const tried = []
  const headers = key ? { authorization: 'Bearer ' + key } : {}
  for (const path of VOICE_LIST_PROBES) {
    let response = null
    try {
      response = await fetch(root + path, { headers, signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      tried.push({ path, status: 0, why: error?.name === 'TimeoutError' ? '超时' : '连不上' })
      continue
    }
    if (!response.ok) {
      tried.push({ path, status: response.status })
      continue
    }
    let payload = null
    try {
      payload = await response.json()
    } catch {
      tried.push({ path, status: response.status, why: '返回的不是 JSON' })
      continue
    }
    const ids = idsFromVoicePayload(payload)
    if (ids.length) return { voices: ids, source: root + path, tried, note: '' }
    tried.push({ path, status: response.status, why: '这里面没有音色字段' })
  }
  const guess = builtinVoiceHint(root, model)
  return { ...guess, tried }
}

const API_MEDIA = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
}

/**
 * 自定义 API：任何 OpenAI 兼容的 /v1/audio/speech。
 * 音色就是服务那边的 voice id，没有「中文描述 → instruct」这一层，
 * 也没有参考音频克隆。情绪只有部分模型认（instructions），默认不发。
 */
export function createOpenAiSynthesizer(overrides = {}) {
  return async function synthesize({ text, voice, emotion, narration, signal } = {}) {
    const config = { ...(await loadConfig()), ...overrides }
    const api = config.api || {}
    const base = String(api.baseUrl || '').replace(/\/+$/, '')
    if (!base) throw new Error('还没填 API 地址（设置 → 配音 → 配音来源 → 自定义 API）')
    const input = String(text || '').trim()
    if (!input) throw new Error('没有可合成的文字')

    const format = String(api.format || 'mp3').toLowerCase()
    const model = String(api.model || 'tts-1')
    const payload = {
      model,
      input,
      // 短名补齐成「模型:音色」（硅基流动这类服务的要求），别的服务原样发
      voice: normalizeApiVoice(base, model, String(voice || api.voice || 'alloy')),
      response_format: API_MEDIA[format] ? format : 'mp3',
    }
    // 只有 gpt-4o-mini-tts 这类模型认 instructions，别的模型会直接报 400，所以默认关
    if (api.instructions === true && narration !== true) {
      const hint = EMOTION_HINTS[String(emotion || '').toLowerCase()] || ''
      if (hint) payload.instructions = hint
    }

    const headers = { 'content-type': 'application/json; charset=utf-8' }
    const key = String(api.apiKey || '').trim()
    if (key) headers.authorization = 'Bearer ' + key

    let response
    try {
      response = await fetch(`${base}/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combineSignals(signal, Number(config.timeoutMs) || DEFAULT_CONFIG.timeoutMs),
      })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new Error(`配音 API 超时（${config.timeoutMs} 毫秒）`)
      }
      throw new Error(`连不上配音 API（${base}）：${error?.message || error}`)
    }

    if (!response.ok) {
      let detail = ''
      try { detail = (await response.text()).slice(0, 300) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（index.mjs:1259）：', __err) }
      throw new Error(`配音 API 返回 HTTP ${response.status}${detail ? '：' + detail : ''}`)
    }

    const buffer = Buffer.from(await response.arrayBuffer())
    if (!buffer.length) throw new Error('配音 API 返回了空音频（检查模型名和音色名对不对）')
    const declared = String(response.headers.get('content-type') || '').split(';')[0].trim()
    return { data: buffer, mediaType: declared && declared.startsWith('audio/') ? declared : (API_MEDIA[format] || 'audio/mpeg') }
  }
}

async function probeServer(config) {
  try {
    const response = await fetch(`${config.baseUrl}/health`, {
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) return `服务返回 HTTP ${response.status}`
    const health = await response.json()
    return `服务正常（后端 ${health.backend}，已加载模型 ${health.models} 个）`
  } catch (error) {
    return `服务未响应（${config.baseUrl}）：请确认服务已启动、地址和端口正确（可在「状态」页改服务地址）`
  }
}

export function apply(ctx) {
  if (ctx.tavern.apiVersion < 3) {
    console.warn('[dsh-tavern-voice] 需要插件接口第 3 版，当前是', ctx.tavern.apiVersion)
    return
  }

  // 2.6.13：用户数据搬出插件目录（旧位置只复制不删；assets 用目录链接接回插件目录）。
  // 幂等：已经搬过就直接返回；失败也不拦插件加载（数据不会丢，只是继续留在旧位置）。
  ensureUserData()

  const rawSynthesize = createBreezeSynthesizer()
  const rawApiSynthesize = createOpenAiSynthesizer()

  // 记下自己注册了哪些处理函数，/status 里回报给前端，用来判断宿主侧是不是旧代码
  const handlers = new Map()
  const handle = (key, fn) => {
    handlers.set(key, fn)
    ctx.tavern.handle(key, fn)
  }
  /** 任何值转成去掉首尾空白的字符串，null / undefined 变空串 */
  function textOf(value) {
    return value === null || value === undefined ? '' : String(value).trim()
  }

  /** 某一轮结算后的变量（读不到就 null） */
  async function statOf(gameId, turn) {
    if (!gameId || !turn) return null
    if (typeof ctx.tavern.getTurn !== 'function') return null
    try {
      const record = await ctx.tavern.getTurn({ gameId, turn })
      return record?.variables?.stat_data || null
    } catch {
      return null
    }
  }

  // ---------- 没单独配声音的角色，按性别兜底 ----------
  // Tavern 挑声音的顺序是：角色素材里配的 → 设置里的「默认声音」→ 空。
  // 插件改不了那个设置，但 synthesize 拿得到 gameId 和 speaker，
  // 所以「默认声音」这一档由插件自己接管：读变量里的性别，换成默认男 / 默认女。

  /** 空、自动、旁白 都当作「这个人没单独配声音」 */
  const AUTO_VOICE = new Set(['', '自动', '旁白'])

  const genderCache = new Map()

  /**
   * 最近一次见到的这一局的 id。
   * 侧栏控制台拿不到 gameId，靠这里记下来，才能读到模型在游玩中
   * 新生成的角色（那些角色只在运行时的变量里，不在卡的 <initvar> 里）。
   */
  let lastGameId = ''

  /** 和 statOf 一样，但读不到时说清是哪一环断的（排障用，别再默默换成中性） */
  async function statProbe(gameId, turn) {
    if (!gameId) return { stat: null, why: '没有局号' }
    if (!turn) return { stat: null, why: '没有轮号' }
    if (typeof ctx.tavern.getTurn !== 'function') return { stat: null, why: '宿主没有 getTurn 接口' }
    try {
      const record = await ctx.tavern.getTurn({ gameId, turn })
      if (!record) return { stat: null, why: '这一轮还没结算完（宿主对最新未结算轮不给变量）' }
      if (!record.variables) return { stat: null, why: '这一轮没有变量快照' }
      const stat = record.variables.stat_data
      if (!stat || typeof stat !== 'object') return { stat: null, why: '有快照但取不到 stat_data' }
      return { stat, why: '' }
    } catch (error) {
      return { stat: null, why: 'getTurn 报错：' + String((error && error.message) || error) }
    }
  }

  // ---------- 谁在这个故事里：卡 + 存档，并成一张表 ----------
  //
  // 播放是在结算之前开始的，那时这一轮的变量还读不出来（宿主对「最新一轮且未结算」
  // 直接返回 null）。所以不能只问变量一次，要按可靠度依次问：
  //   ① 人物卡 <initvar> 的初值 —— 静态，永远读得到
  //   ② 这一轮的变量 —— 模型新增 / 改动的以它为准
  //   ③ 上一轮的变量 —— 本轮还没落盘时，兜住「已经出场过的人」
  // 每一档读没读到都记下来，读不到要说得出原因，而不是默默换成中性。

  /* ------------------------------------------------------------------ *
   * 人物档案（每局一份，扫描的副产品）
   *
   * 存在的理由：变量只在「已经结算完的轮次」里读得到。配音开念的时候，
   * 这一轮往往还没结算，模型刚生出来的新 NPC 在变量里查不到 —— 于是掉中性。
   * 一旦某一轮读到了，就把「谁、什么性别、第几轮见过」记进
   *   lines/_people/<局号>.json
   * 以后哪一轮读不到（未结算、旧轮次被裁掉、换设备打开），都还能从这里认人。
   *
   * 和 cast-bindings.json 的分工：那份是玩家手动改的（优先级最高、只由玩家写）；
   * 这份是机器看到的（随时可以被新一轮覆盖，删掉也不影响玩家的手改）。
   * ------------------------------------------------------------------ */

  const PEOPLE_ARCHIVE_DIR = join('lines', '_people')
  const peopleArchive = new Map() // gameId -> { people, writing, timer }

  function archiveFileOf(gameId) {
    const root = dataRoot()
    const key = String(gameId || '')
    if (!root || !key) return ''
    const safe = key.replace(/[^\w.-]/g, '_').slice(0, 96)
    return join(root, PEOPLE_ARCHIVE_DIR, safe + '.json')
  }

  async function loadPeopleArchive(gameId) {
    const key = String(gameId || '')
    if (!key) return {}
    const hit = peopleArchive.get(key)
    if (hit) return hit.people
    let people = {}
    const file = archiveFileOf(key)
    if (file) {
      try {
        const raw = JSON.parse(await readFile(file, 'utf8'))
        if (raw && raw.people && typeof raw.people === 'object') people = raw.people
      } catch (error) {
        if (error?.code !== 'ENOENT') console.warn('[dsh-tavern-voice] 人物档案读取失败:', error.message)
      }
    }
    peopleArchive.set(key, { people, writing: false, timer: null })
    return people
  }

  /** 攒一下再写：一次扫描几十个人，不要一人一次盘 */
  function queuePeopleWrite(gameId) {
    const entry = peopleArchive.get(String(gameId || ''))
    if (!entry) return
    if (entry.timer) return
    entry.timer = setTimeout(() => {
      entry.timer = null
      const file = archiveFileOf(gameId)
      if (!file) return
      const body = JSON.stringify({
        version: 1,
        gameId,
        updatedAt: new Date().toISOString(),
        people: entry.people,
      }, null, 1)
      entry.writing = true
      mkdir(dirname(file), { recursive: true })
        .then(() => writeFile(file, body + '\n', 'utf8'))
        .catch(error => console.warn('[dsh-tavern-voice] 人物档案写不进去:', error.message))
        .finally(() => { entry.writing = false })
    }, 600)
    if (entry.timer.unref) entry.timer.unref()
  }

  /**
   * 把这一轮读到的人并进档案。只记有性别的 —— 没性别的记住也没用，
   * 反而会挡住以后某一轮补上的性别。
   */
  async function rememberPeople(gameId, people, layer, turn) {
    const key = String(gameId || '')
    if (!key || !Array.isArray(people) || !people.length) return 0
    const archive = await loadPeopleArchive(key)
    let changed = 0
    for (const person of people) {
      if (!person || !person.gender) continue
      const name = String(person.name == null ? '' : person.name).trim()
      if (!name) continue
      const known = archive[name]
      const keys = [...new Set([...(known && Array.isArray(known.keys) ? known.keys : []), ...(person.keys || [])])]
      const next = {
        gender: person.gender,
        keys,
        firstTurn: (known && known.firstTurn) || turn || 0,
        lastTurn: turn || (known && known.lastTurn) || 0,
        source: layer,
      }
      const same = known
        && known.gender === next.gender
        && (known.lastTurn || 0) === (next.lastTurn || 0)
        && (known.keys || []).length === keys.length
      if (!same) changed += 1
      archive[name] = next
    }
    if (changed) queuePeopleWrite(key)
    return changed
  }

  /** 档案里的人，按「各种写法 → { name, gender }」摊开，供合并用 */
  function archivePeopleOf(archive) {
    const out = new Map()
    for (const [name, info] of Object.entries(archive || {})) {
      if (!info || !info.gender) continue
      const keys = new Set([name, ...(Array.isArray(info.keys) ? info.keys : []), ...namePartsOf(name)])
      out.set(name, { name, gender: info.gender, present: '', keys })
    }
    return out
  }

  const peopleCache = new Map()

  async function peopleIndex(args = {}) {
    const gameId = textOf(args.gameId) || lastGameId
    const cardId = textOf(args.cardId)
    const cacheKey = cardId + '|' + gameId
    const hit = peopleCache.get(cacheKey)
    if (hit && Date.now() - hit.at < 12000) return hit.value

    const read = { card: 0, archive: 0, live: 0, prev: 0 }
    const why = []
    const table = new Map()

    /**
     * 每一档的可靠度。同一档里先扫到的算，跨档时「更可信的」压过「不太可信的」——
     * 以前是先到先得，于是卡里初值写错的性别会一直压着这一轮的变量。
     */
    const RANK = { card: 1, archive: 2, prev: 3, live: 4 }

    /** 把一档扫出来的人并进总表 */
    const merge = (source, layer) => {
      const rank = RANK[layer] || 0
      for (const person of source.values()) {
        const known = table.get(person.name)
        if (!known) {
          table.set(person.name, { ...person, keys: new Set(person.keys), from: layer, layers: [layer], rank })
          continue
        }
        for (const key of person.keys) known.keys.add(key)
        if (person.gender && (!known.gender || rank > (known.rank || 0))) {
          known.gender = person.gender
          known.from = layer
          known.rank = rank
        }
        if (person.present) known.present = person.present
        if (!known.layers.includes(layer)) known.layers.push(layer)
      }
    }

    // ① 卡里的初值：没有指定卡时，用这一局正在跑的这张
    let cardRaw = null
    if (cardId && typeof ctx.tavern.readCardRaw === 'function') {
      cardRaw = await ctx.tavern.readCardRaw({ card: cardId }).catch(error => {
        why.push('读卡失败：' + String((error && error.message) || error))
        return null
      })
    } else if (gameId && typeof ctx.tavern.getCard === 'function') {
      cardRaw = await ctx.tavern.getCard({ gameId }).catch(() => null)
    }
    if (cardRaw) {
      const init = initStatOf(cardRaw)
      if (init) {
        const found = scanPeople(init)
        read.card = found.size
        merge(found, 'card')
      } else {
        why.push('卡里没有可解析的 <initvar>')
      }
    }

    // ② 这一局的人物档案：以前某一轮读到过的人。这一轮还没结算、或者旧轮次读不到时靠它兜住。
    if (gameId) {
      const archive = await loadPeopleArchive(gameId).catch(() => ({}))
      const found = archivePeopleOf(archive)
      if (found.size) {
        read.archive = found.size
        merge(found, 'archive')
      }
    }

    // ③④ 这一轮 / 上一轮的变量
    let turn = 0
    if (gameId && typeof ctx.tavern.getTurnState === 'function') {
      try {
        const state = await ctx.tavern.getTurnState({ gameId })
        turn = Number(state && state.turn) || 0
      } catch (error) {
        why.push('取轮号失败：' + String((error && error.message) || error))
      }
    }
    if (turn) {
      const live = await statProbe(gameId, turn)
      if (live.stat) {
        const found = scanPeople(live.stat)
        read.live = found.size
        merge(found, 'live')
        // 读到了就记进档案：下一轮要是读不到，这些人还在
        void rememberPeople(gameId, [...found.values()], 'live', turn)
      } else {
        why.push('第 ' + turn + ' 轮：' + live.why)
      }
      if (turn > 1) {
        const prev = await statProbe(gameId, turn - 1)
        if (prev.stat) {
          const found = scanPeople(prev.stat)
          read.prev = found.size
          merge(found, 'prev')
          void rememberPeople(gameId, [...found.values()], 'prev', turn - 1)
        }
      }
    } else if (gameId) {
      why.push('拿不到这一局的轮号')
    }

    // ④ 手动绑定：面板上改过的东西压过扫描结果。
    //    这层必须放在最后 —— 变量里写的性别只是「模型说的」，玩家在面板上
    //    改过的才算「玩家确认的」；同理，面板上删掉的多余角色（资产 / 装备穿戴
    //    这类被误认的分组）不能被下一次扫描又捡回来。
    let manualCount = 0
    const store = await loadBindings().catch(() => emptyBindings())
    const binding = bindingOf(store, gameId)
    if (binding && binding.people && typeof binding.people === 'object') {
      for (const [who, info] of Object.entries(binding.people)) {
        if (!who || !info || typeof info !== 'object') continue
        if (info.hidden) {
          table.delete(who)
          continue
        }
        const gender = genderTag(info.gender)
        const known = table.get(who)
        if (known) {
          if (gender) {
            known.gender = gender
            known.from = 'manual'
            known.rank = 9
          }
          known.bound = true
        } else if (info.added || gender) {
          // 变量里根本没有、只在对白里出现过的角色（萝拉·格林、塞西莉亚·波旁…）：
          // 模型不给标注，就由玩家补一条，配音才有性别可用。
          table.set(who, {
            name: who,
            gender,
            present: '',
            keys: new Set([who, ...namePartsOf(who)]),
            from: 'manual',
            layers: ['manual'],
            manual: true,
            bound: true,
          })
          manualCount++
        }
      }
    }

    // 主角常常只写姓名、不写性别。别让他掉进「中性」——按设置里的主角性别补上。
    // （旧代码这里是硬编码 '男'，换成女主角的卡就会配错。）
    if (table.size) {
      const conf = await loadConfig().catch(() => ({}))
      const playerGender = genderTag(conf && conf.playerGender) || '男'
      for (const person of table.values()) {
        if (!person.gender && person.keys.has('主角')) person.gender = playerGender
      }
    }

    // 所有能指向同一个人的写法 → 条目。长得像的优先，免得短名盖掉全名
    const list = [...table.values()].map(person => ({
      name: person.name,
      gender: person.gender,
      present: person.present,
      from: person.from,
      layers: person.layers,
      manual: Boolean(person.manual),
      bound: Boolean(person.bound),
      keys: [...person.keys],
    }))
    const byKey = new Map()
    for (const person of list) {
      for (const key of person.keys) {
        const known = byKey.get(key)
        if (!known || key.length > known.name.length) byKey.set(key, person)
      }
    }

    const value = { list, byKey, turn, read, why: why.join('；'), gameId, cardId, manualCount, binding }
    peopleCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  /** 结算完、改了绑定、换了局：这一局的缓存全部作废，下一次读就是新的 */
  function dropPeopleCache(gameId) {
    const gid = textOf(gameId)
    for (const key of [...peopleCache.keys()]) {
      if (!gid || key.endsWith('|' + gid)) peopleCache.delete(key)
    }
    genderCache.clear()
  }

  /** 这一局所有查得到性别的人，键是各种写法（容器键名、全名、别名、拆分出的姓和名） */
  async function genderTable(gameId) {
    const index = await peopleIndex({ gameId }).catch(() => null)
    const map = new Map()
    if (!index) return map
    for (const person of index.list) {
      if (!person.gender) continue
      for (const key of person.keys) map.set(key, person.gender)
    }
    return map
  }

  // ---------- 名字里就写着性别的人：模型临时起的称呼 ----------
  //
  // 这一档是 2.3.5 补的。以前遇到「马尾的女孩」「短发的女孩」「老仆人」这种说话人，
  // 变量里没有、卡里也没有（模型只在正文里这么叫，没给它们建 stat 条目），
  // 等结算也等不到 —— 于是整层掉「默认中性」，听上去就是男声。
  // 这类称呼本身已经把性别写在字面上了，先从称呼里读，读不到再等结算。

  /** 名字里出现这些词，基本就是女的。按「命中词越长越可信」比，长的赢 */
  const FEMALE_WORDS = [
    '女孩', '女孩儿', '少女', '姑娘', '女子', '女生', '女人', '女的', '女仆', '女佣', '侍女', '女侍',
    '女官', '女学生', '女同学', '女教师', '女老师', '女侠', '女将', '女兵', '女童', '女婴', '女主角',
    '小姐', '女士', '夫人', '太太', '婆婆', '阿姨', '大妈', '大婶', '婶子', '姐姐', '妹妹', '母亲', '妈妈',
    '外婆', '奶奶', '姥姥', '公主', '女王', '老板娘', '婆娘', '妇人', '老妇', '修女', '圣女', '学姐', '学妹',
  ]

  /** 这些词是男的 */
  const MALE_WORDS = [
    '男孩', '男孩儿', '少年', '男子', '男生', '男人', '男的', '男仆', '男佣', '男学生', '男同学',
    '男教师', '男老师', '男童', '男婴', '男主角', '先生', '老爷', '大叔', '大爷', '大伯', '伯父',
    '哥哥', '弟弟', '父亲', '爸爸', '爷爷', '外公', '王子', '国王', '学长', '学弟', '修士', '神父',
    '老仆', '老管家', '伙计', '小子', '后生', '汉子', '大汉', '青年男子', '老翁', '老头',
  ]

  /**
   * 从称呼本身猜性别。只认很硬的词（「女孩」「少年」「女仆」「老爷」），
   * 拿不准就返回空 —— 宁可掉中性，也不要给男角色配上女声。
   */
  function nameGenderHint(speaker) {
    const name = textOf(speaker)
    if (!name || name.length > 40) return ''
    let female = 0
    let male = 0
    for (const word of FEMALE_WORDS) if (name.includes(word) && word.length > female) female = word.length
    for (const word of MALE_WORDS) if (name.includes(word) && word.length > male) male = word.length
    // 「女装少爷」这种两边都沾的，谁长算谁；一样长就当没说
    if (female > male) return '女'
    if (male > female) return '男'
    return ''
  }

  /**
   * 台词里的 speaker 可能写全名、短名、别名，也可能只写一个姓。
   * 返回 { gender, from }：from 是「这个性别是从哪一档来的」（card / archive / prev / live / manual / player / name），
   * 排查「为什么这个男的是女声」时，光知道性别不够，得知道它是谁说的。
   */
  async function genderHit(gameId, speaker) {
    const wanted = textOf(speaker)
    if (!wanted) return { gender: '', from: '' }
    const index = await peopleIndex({ gameId }).catch(() => null)
    if (index) {
      const exact = index.byKey.get(wanted)
      if (exact && exact.gender) return { gender: exact.gender, from: exact.from || '' }
      // 退一步做前后缀比对，但两边都得有两个字以上，
      // 否则「艾」这种单字会把所有姓艾的人都吃掉。
      for (const [key, person] of index.byKey) {
        if (!person.gender) continue
        if (key.length < 2 || wanted.length < 2) continue
        if (wanted.startsWith(key) || key.startsWith(wanted)) return { gender: person.gender, from: person.from || '' }
      }
    }
    // 哪一档都没有这个人：看他名字自己有没有说。这一档永远排在真实档案之后，
    // 所以变量里一补上他的性别，就自动让位给变量。
    const hint = nameGenderHint(wanted)
    if (hint) return { gender: hint, from: 'name' }
    return { gender: '', from: '' }
  }

  async function genderOf(gameId, speaker) {
    return (await genderHit(gameId, speaker)).gender
  }

  // ---------- 新 NPC 的性别：等这一轮结算完再认人 ----------
  //
  // 播放是在结算之前就开始的（标注一到就念），那时这一轮的变量还读不出来，
  // 模型刚生出来的 NPC 在变量里根本不存在 → 只能掉中性。
  // 所以这里做一件事：念到「查不到性别的人」时，如果这一轮正好是最新且还在结算，
  // 就等它最多 settleWaitMs 毫秒，结算一完成立刻重扫、把性别补上。
  // 已经念出来的句子追不回来，但同一层后面的句子、以及之后的楼层就都对了。

  /** 结算完也取不到变量的局：这局没有 MVU，等也没用，记住别再等 */
  const noVarGames = new Set()
  /** 「这局这轮等过了」——同一轮只等一次，免得每句台词都干等 */
  const settleWaited = new Set()

  function settleWords(state) {
    if (!state) return '拿不到结算状态'
    if (state.settled) return '已结算'
    if (state.settling) return '正在结算'
    if (state.generating) return '还在生成'
    if (state.busy) return '忙碌中'
    return '未结算'
  }

  const settleSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  /**
   * 认一个人：先查表，查不到再看值不值得等结算。
   * 返回 { gender, from, waited, settle, why }，why 用一句话说清「为什么查不到」。
   */
  async function recognize(gameId, speaker, turn, config) {
    const first = await genderHit(gameId, speaker)
    // 名字里就写着性别（「马尾的女孩」）：不用等结算，直接算已知
    if (first.gender) {
      return { ...first, waited: 0, settle: first.from === 'name' ? '名字线索' : '已知', why: '' }
    }
    if (!gameId) return { gender: '', from: '', waited: 0, settle: '', why: '没有局号，查不了' }
    if (!turn) return { gender: '', from: '', waited: 0, settle: '', why: '没给轮号，只能按现有档案' }
    if (noVarGames.has(gameId)) {
      return { gender: '', from: '', waited: 0, settle: '这局没有变量', why: '这一局结算完也取不到变量，等也没用' }
    }
    if (typeof ctx.tavern.getTurnState !== 'function') {
      return { gender: '', from: '', waited: 0, settle: '', why: '宿主没有 getTurnState 接口' }
    }
    const mark = gameId + ':' + turn
    if (settleWaited.has(mark)) {
      return { gender: '', from: '', waited: 0, settle: '等过了', why: '这一轮已经等过一次，还是没读到这个人' }
    }
    let state = null
    try { state = await ctx.tavern.getTurnState({ gameId }) } catch (error) { state = null }
    if (!state) return { gender: '', from: '', waited: 0, settle: '', why: '取结算状态失败' }
    // 只有「最新一轮 + 正在生成/结算」才值得等。旧轮次读不到是别的原因（被裁掉、没有变量）
    if (Number(state.turn) !== Number(turn)) {
      return { gender: '', from: '', waited: 0, settle: settleWords(state), why: '这一轮不是最新的，变量本该已经有了' }
    }
    if (state.settled) {
      return { gender: '', from: '', waited: 0, settle: '已结算', why: '结算完了，变量里也没有这个人（模型没给他建档案）' }
    }
    if (!state.busy) {
      return { gender: '', from: '', waited: 0, settle: settleWords(state), why: '宿主这会儿没在生成也没在结算' }
    }
    const raw = Number(config && config.settleWaitMs)
    const budget = Number.isFinite(raw) ? Math.max(0, Math.min(20000, raw)) : 9000
    if (budget <= 0) {
      return { gender: '', from: '', waited: 0, settle: settleWords(state), why: '设置里关掉了「等结算」' }
    }
    settleWaited.add(mark)
    const started = Date.now()
    while (Date.now() - started < budget) {
      await settleSleep(700)
      try { state = await ctx.tavern.getTurnState({ gameId }) } catch { break }
      if (!state) break
      if (state.settled) {
        dropPeopleCache(gameId)
        const hit = await genderHit(gameId, speaker)
        return {
          ...hit,
          waited: Date.now() - started,
          settle: '等到了',
          why: hit.gender ? '' : '结算完了，变量里还是没有这个人',
        }
      }
      if (!state.busy) break
    }
    return {
      gender: '', from: '', waited: Date.now() - started,
      settle: settleWords(state), why: '等满 ' + Math.round(budget / 1000) + ' 秒还没结算完，先按现有信息念',
    }
  }

  const isFemale = (value) => genderTag(value) === '女'
  const isMale = (value) => genderTag(value) === '男' 

  /**
   * 把「没配声音」这一档换成默认男 / 默认女；其他情况原样放行。
   *
   * 音色优先级（这里只负责后面几档，克隆在 synthesize 里已经先接管了）：
   *   ① 克隆参考音频（音色\<名字>.wav + .txt，且没在「克隆」页关掉）
   *   ② 角色页给这个角色配的音色
   *   ③ 音色库里同名的一条描述
   *   ④ 变量里的「性别」→ 默认男 / 默认女
   *   ⑤ 都查不到 → 中性描述（以前这里会把「自动」两个字直接当描述发给模型）
   */
  async function resolveFallbackVoice(args, config) {
    const voice = textOf(args.voice)
    if (args.narration) return voice // 旁白走「旁白声音」，不碰
    // 声音设计的「试听」（2.6.15）：voice 是用户刚敲在文本框里的描述（还没存进音色库），
    // 不是音色名。以前拿去白名单里查名字查不到 → 当「没配」兜底成默认音色，试听永远不是刚写的声音。
    if (args.design === true && voice && !isApi(config)) return voice
    // 自定义 API：音色是服务那边的 id，没有「预设表」这一层。
    // 以前这里不分来源，一律拿 VOICE_PRESETS 白名单去验，而 API 音色
    // （FunAudioLLM/CosyVoice2-0.5B:alex）不在那张表里 → 被当成「写了个不存在的名字」丢掉
    // → 回落成「默认女」三个字原样发给服务 → 硅基流动 20047 Invalid voice。
    // 现在：能当 id 的原样放行；中文名（audio.cpp 时代留下的）当没配，按性别取默认音色。
    if (isApi(config)) {
      if (voice && !AUTO_VOICE.has(voice) && isApiVoiceId(voice)) return voice
      const gender = await genderOf(textOf(args.gameId) || lastGameId, args.speaker)
      const fallback = isFemale(gender)
        ? textOf(config.fallbackFemale)
        : isMale(gender) ? textOf(config.fallbackMale) : textOf(config.fallbackUnknown)
      if (isApiVoiceId(fallback)) return fallback
      // 默认音色也是中文占位词：交回空字符串，让 synthesize 里那条 API 分支用渠道默认音色（api.voice）
      return ''
    }
    const custom = config.customVoices && typeof config.customVoices === 'object' ? config.customVoices : {}
    // 名字是真的（预设或音色库里有）：角色页配过，就用它
    if (voice && !AUTO_VOICE.has(voice) && (VOICE_PRESETS[voice] || textOf(custom[voice]))) return voice
    // 空 / 自动 / 旁白 / 写了个不存在的名字：一律当「没配」，按性别兜底。
    // 这里以前用 args.gameId，可官方整段朗读和后台预热都不带局号 → 查不到性别 → 落回默认女。
    const gender = await genderOf(textOf(args.gameId) || lastGameId, args.speaker)
    if (isFemale(gender)) return textOf(config.fallbackFemale) || '默认女'
    if (isMale(gender)) return textOf(config.fallbackMale) || '默认男'
    return textOf(config.fallbackUnknown) || '默认中性'
  }

  /** 是不是走「自定义 API」而不是本机 audio.cpp */
  const isApi = config => config.provider === 'openai'

  async function synthesize(args = {}) {
    if (args.gameId) lastGameId = String(args.gameId)
    const config = await loadConfig()
    // 克隆优先：音色目录里有这个人的参考音频，音色就由 wav 决定，这里的描述只管情绪。
    // 没有参考音频才按 角色页 → 音色库 → 变量性别 → 中性 的顺序挑。
    const voice = await resolveFallbackVoice(args, config)
    // 记下「官方整段朗读 / 后台预热」这条路上到底给谁用了什么声音，
    // 界面上能看到的只有插件自己合成的句子，这条线以前是黑的。
    try {
      if (textOf(args.speaker) || args.narration) {
        const gid = textOf(args.gameId) || lastGameId
        const hit = args.narration ? { gender: '', from: '' } : await genderHit(gid, args.speaker)
        const gender = hit.gender
        let clone = ''
        try {
          const ref = await readCloneRef(args.speaker)
          const cloneOff = Array.isArray(config.cloneOff) ? config.cloneOff : []
          if (ref && ref.usable && !cloneOff.includes(ref.name)) clone = ref.name
        } catch { clone = '' }
        noteResolve({
          at: new Date().toISOString(),
          stage: 'synth',
          speaker: textOf(args.speaker),
          emotion: textOf(args.emotion),
          narration: Boolean(args.narration),
          hadGameId: Boolean(args.gameId),
          gameId: gid,
          cast: textOf(args.voice),
          voice,
          gender,
          genderFrom: hit.from,
          clone,
          text: String(args.text || '').slice(0, 18),
        })
      }
    } catch (error) { void error }

    if (isApi(config)) {
      // 自定义 API：voice 就是服务那边的 id。没配声音（空 / 自动 / 旁白）时用渠道默认音色。
      const pick = AUTO_VOICE.has(textOf(voice)) ? (textOf(config.api?.voice) || apiVoiceList(config)[0] || 'alloy') : textOf(voice)
      return rawApiSynthesize({ ...args, voice: pick })
    }

    // 有参考音频就走克隆；玩家在「克隆音色」里关掉这个角色的，按选中的音色描述生成
    const families = await loadFamilies(config)
    const spec = specOf(families, config.modelFamily)
    const cloneOff = Array.isArray(config.cloneOff) ? config.cloneOff : []
    // 这个模型不支持克隆：参考音频一概不用，直接走音色描述（页面里已经提示过）
    if (spec.caps.clone) {
      const ref = await readCloneRef(args.narration ? NARRATOR_REF : args.speaker)
      if (ref && ref.usable && !cloneOff.includes(ref.name)) {
        const options = buildOptions({
          spec,
          config,
          voice,
          cloning: true,
          instruct: buildInstruct({ voice, emotion: args.emotion, narration: args.narration, custom: config.customVoices, emotionOnly: true }),
        })
        return rawSynthesize({ ...args, voice, voiceRef: ref.voiceRef, referenceText: ref.referenceText, optionValues: options })
      }
    }
    // 既不能克隆、又没有音色参数的模型：角色配的声音名对它没意义，提前说清楚，别让它默默全员同声
    if (!spec.voice.instruct && !spec.voice.voiceId && !spec.voice.voiceSamples) {
      throw new Error(
        spec.referenceOnly
          ? `${spec.name || '当前模型'} 只能靠参考音频定音色，这个角色还没有参考音频。`
            + '请把 <角色名>.wav 和 <角色名>.txt（逐字稿）放进插件的 音色 目录，或在「角色」页给它指一个。'
          : `${spec.name || '当前模型'} 没有音色参数，所有角色只能用模型自带的那一个声音。`
            + '要一人一个声音，请换一个支持克隆或音色设计的模型。',
      )
    }
    const options = buildOptions({
      spec,
      config,
      voice,
      cloning: false,
      instruct: buildInstruct({ voice, emotion: args.emotion, narration: args.narration, custom: config.customVoices }),
    })
    return rawSynthesize({ ...args, voice, optionValues: options })
  }

  /* 渠道版本号会进 Tavern 的语音缓存键。换了模型 / 来源 / 关键参数就必须换一个，
   * 否则同一句话会命中旧模型合成的音频（听起来就是错的）。旧文件不用删，命不中而已。
   * version 在注册时按值拷走、之后改不了，所以换模型时只能注销再注册。 */
  let providerDispose = null
  let providerVersion = ''

  /* 出厂配置的版本号就是老的那个字符串：这样升级插件不会把已有语音缓存全作废，
   * 只有真的换了模型/来源/参数才变。 */
  const BASELINE_KEY = ['cpp', DEFAULT_CONFIG.modelFamily, DEFAULT_CONFIG.model, shortHash('{}')].join('|')

  /**
   * 「谁该用什么声音」的规则版本。改了下面任一条就 +1（g1 → g2）：
   *   · 性别档位的优先级 / 名字线索 / 人物档案 / 手动绑定
   *   · 音色优先级（克隆 > 角色页 > 音色库 > 性别兜底 > 中性）
   *
   * 为什么要它：宿主合成语音时，缓存键里只有 [渠道, 设置, voice, 情绪, 文本, 渠道版本, speaker, 旁白]，
   * **不含插件自己算出来的那个音色**。规则改了但版本号没动，旧音色合成出来的音频会被一直命中——
   * 表现就是「配音插件点这句是女声，视觉小说念同一句还是中性」。改规则必须带一版。
   */
  const VOICE_LOGIC_VERSION = 'g1'

  function synthesisVersion(config) {
    const key = isApi(config)
      ? ['api', textOf(config.api?.baseUrl), textOf(config.api?.model), shortHash('{}')].join('|')
      : [
          'cpp',
          textOf(config.modelFamily),
          textOf(config.model),
          shortHash(JSON.stringify((config.modelOptions && config.modelOptions[config.modelFamily]) || {})),
        ].join('|')
    const base = key === BASELINE_KEY ? SYNTHESIS_VERSION : (SYNTHESIS_VERSION + '#' + shortHash(key)).slice(0, 40)
    // 规则版本永远挂在最后：旧缓存（旧规则下用错音色合成的）就此全部作废一次
    return (base + '+' + VOICE_LOGIC_VERSION).slice(0, 64)
  }

  function registerProvider(config) {
    const version = synthesisVersion(config)
    if (providerDispose && version === providerVersion) return version
    const entry = {
      id: PROVIDER_ID,
      label: PROVIDER_LABEL,
      description: '本地运行的 audio.cpp 服务（任意支持的模型）或任何 OpenAI 兼容的配音 API。音色由「角色素材」里的名字决定，情绪由台词标注决定；没配声音的角色按变量里的性别用默认男 / 默认女。',
      voices: Object.keys(VOICE_PRESETS),
      defaultVoice: '旁白',
      version,
      synthesize,
    }
    if (providerDispose) {
      try { providerDispose() } catch (error) { void error }
      providerDispose = null
    }
    providerDispose = ctx.tavern.speechProvider(entry)
    providerVersion = version
    return version
  }

  // 先用默认配置占位，读到磁盘配置后如果版本不同再重注册一次（同一版本不会重复注册）
  registerProvider({ ...DEFAULT_CONFIG })
  loadConfig().then(config => {
    try { registerProvider(config) } catch (error) { console.warn('[dsh-tavern-voice] 配音渠道重注册失败:', error?.message || error) }
  }).catch(error => console.warn('[dsh-tavern-voice] 读取配置失败:', error?.message || error))

  // ---------- 关于与更新（2.6.13） ----------
  // 与视觉小说 / 视觉生图同版式：版本、更新日志、数据在哪、上手清单、系列插件、安装方式；检查更新单走一个接口。
  async function aboutVersion() {
    try { return String(JSON.parse(await readFile(join(HERE, 'package.json'), 'utf8')).version || '') } catch { return '' }
  }
  async function siblingPlugin(dirName) {
    const dir = join(HERE, '..', dirName)
    try {
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      return { installed: true, version: String(pkg.version || ''), dir }
    } catch { return { installed: false, version: '', dir } }
  }
  async function seriesInfo() {
    return Promise.all(SERIES.map(async (item) => ({ ...item, ...(await siblingPlugin(item.id)) })))
  }
  async function readSourceInfo() {
    try {
      const raw = JSON.parse(await readFile(join(HERE, '.tavern-source.json'), 'utf8'))
      const kind = String(raw?.kind || '')
      return {
        kind: kind || 'folder', repo: String(raw?.repo || ''), ref: String(raw?.ref || ''),
        installedAt: String(raw?.installedAt || ''),
        label: kind === 'github' ? 'GitHub 仓库安装' : kind === 'zip' ? 'ZIP 上传' : '手动放入',
      }
    } catch {
      return { kind: 'folder', repo: '', ref: '', installedAt: '', label: '手动放入' }
    }
  }
  async function aboutChecklist() {
    const config = await loadConfig().catch(() => null)
    const providerReady = Boolean(config && (isApi(config) ? textOf(config.api?.baseUrl) && textOf(config.api?.key) : true))
    const refs = await (async () => {
      try { return await readdir(join(HERE, VOICE_REF_DIR)).catch(() => []) } catch { return [] }
    })()
    const hasRefs = refs.some(name => /\.(wav|mp3|m4a)$/i.test(name))
    const siblings = await seriesInfo()
    const novel = siblings.find(item => item.id === 'dsh-tavern-visual-novel')
    return [
      { key: 'provider', label: '配音来源配好了', ok: providerReady, where: '状态',
        detail: providerReady ? ('当前来源：' + (isApi(config) ? '自定义 API' : '本地 audio.cpp') + '，点「状态」页「保存并测试」确认通') : '还没填完整：到「状态」页选来源并保存' },
      { key: 'refs', label: '音色素材（可选）', ok: hasRefs, where: '克隆',
        detail: hasRefs ? 'assets\\音色 里有参考音频' : '没有参考音频也行：可用内置音色，或到「克隆」页加一段' },
      { key: 'novel', label: '视觉小说联动（可选）', ok: Boolean(novel && novel.installed), where: '',
        detail: novel && novel.installed ? ('已装视觉小说 ' + novel.version) : '没装视觉小说：装了之后台词会随正文逐句朗读' },
    ]
  }
  handle(`${name}/about`, async () => ({
    id: name,
    title: '酒馆配音',
    layer: '声音层',
    tagline: '给酒馆加一个配音渠道：本地 audio.cpp 或任何 OpenAI 兼容接口，台词逐句朗读。',
    version: await aboutVersion(),
    repo: REPO,
    releases: REPO + '/releases',
    changelog: CHANGELOG,
    data: dataInfo(),
    dataRule: DATA_RULE,
    series: await seriesInfo(),
    checklist: await aboutChecklist(),
    source: await readSourceInfo(),
  }))
  handle(`${name}/check-update`, async () => checkLatestRelease({ slug: REPO_SLUG, current: await aboutVersion() }))

  // 默认音色（没单独配声音的角色按性别用这两个）
  handle(`${name}/defaults`, async () => {
    const config = await loadConfig()
    return {
      female: textOf(config.fallbackFemale),
      male: textOf(config.fallbackMale),
      presets: isApi(config) ? apiVoiceList(config) : Object.keys(VOICE_PRESETS),
    }
  })

  handle(`${name}/save-defaults`, async (args = {}) => {
    const patch = {}
    if (typeof args.female === 'string') patch.fallbackFemale = args.female.trim()
    if (typeof args.male === 'string') patch.fallbackMale = args.male.trim()
    const config = await saveConfig(patch)
    return { female: textOf(config.fallbackFemale), male: textOf(config.fallbackMale) }
  })

  // ---------- 控制台（侧栏「配音」入口）用的宿主侧接口 ----------

  // 服务状态
  handle(`${name}/status`, async () => {
    const config = await loadConfig()
    const api = isApi(config)
    let healthy = false
    let backend = ''
    let loadedModels = 0
    let error = ''
    if (api) {
      // 自定义 API：探一下 /models 就算通（不少中转没实现 /health）
      const base = String(config.api?.baseUrl || '').replace(/\/+$/, '')
      if (!base) {
        error = '还没填 API 地址'
      } else {
        try {
          const headers = {}
          const key = textOf(config.api?.apiKey)
          if (key) headers.authorization = 'Bearer ' + key
          const response = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(6000) })
          if (response.ok) {
            healthy = true
            backend = 'api'
          } else {
            error = `API 返回 HTTP ${response.status}（密钥或地址不对？）`
          }
        } catch (cause) {
          error = `连不上 API（${base}）：${cause?.message || cause}`
        }
      }
    } else {
      try {
        const response = await fetch(`${config.baseUrl}/health`, { signal: AbortSignal.timeout(2500) })
        if (response.ok) {
          const health = await response.json()
          healthy = true
          backend = String(health.backend || '')
          loadedModels = Number(health.models) || 0
        } else {
          error = `服务返回 HTTP ${response.status}`
        }
      } catch {
        error = `服务未响应（${config.baseUrl}）：请确认服务已启动、地址和端口正确`
      }
    }
    const families = await loadFamilies(config)
    const spec = specOf(families, config.modelFamily)
    const bindings = await loadBindings().catch(() => emptyBindings())
    return {
      provider: api ? 'openai' : 'audiocpp',
      enabled: config.enabled !== false,
      apiName: textOf(config.api?.name),
      hasApiKey: Boolean(textOf(config.api?.apiKey)),
      clearOnSwitch: config.clearCacheOnSwitch === true,
      baseUrl: api ? String(config.api?.baseUrl || '') : config.baseUrl,
      model: api ? String(config.api?.model || '') : config.model,
      family: textOf(config.modelFamily),
      specName: spec.name,
      specStatus: spec.status,
      caps: spec.caps,
      voiceSources: voiceSources(spec),
      specKnown: familyOf(families, config.modelFamily) !== null,
      familiesKnown: families.size,
      audioCppDir: textOf(config.audioCppDir),
      voice: api ? String(config.api?.voice || '') : '',
      guidanceScale: config.guidanceScale,
      seed: config.seed,
      providerId: FULL_PROVIDER_ID,
      version: providerVersion || SYNTHESIS_VERSION,
      pluginVersion: PLUGIN_VERSION,
      handlers: [...handlers.keys()].map(key => String(key).replace(`${name}/`, '')),
      lastCard: bindings.lastCard || '',
      lastPick: bindings.lastPick || {},
      warm: lastWarm,
      prewarm: config.prewarm === true,
      readNarration: config.readNarration === true,
      healthy,
      backend,
      loadedModels,
      error,
    }
  })

  // ---------- 总开关 ----------
  //
  // 单独留一个轻接口：/status 会去探活外部服务（最长 6 秒 + 一次真实网络请求），
  // 而视觉小说的正文工具条只想问一句「配音现在能不能出声」，不该为此拖一个探测。
  // 这里一次磁盘读都不做网络，读的是内存里的配置缓存。
  handle(`${name}/state`, async () => {
    const config = await loadConfig()
    return {
      enabled: config.enabled !== false,
      pluginVersion: PLUGIN_VERSION,
      provider: isApi(config) ? 'openai' : 'audiocpp',
    }
  })

  handle(`${name}/set-enabled`, async (args = {}) => {
    const enabled = args.enabled === true || args.enabled === '1'
    await saveConfig({ enabled })
    return { enabled }
  })

  // ---------- 配音来源：本地 audio.cpp / 自定义 API ----------
  /** 前端能看到的 API 配置：密钥只回一个「填没填」 */
  const publicApi = config => {
    const api = config.api || {}
    return {
      name: textOf(api.name),
      baseUrl: textOf(api.baseUrl),
      model: textOf(api.model),
      voices: textOf(api.voices),
      voice: textOf(api.voice),
      format: textOf(api.format) || 'mp3',
      instructions: api.instructions === true,
      hasKey: Boolean(textOf(api.apiKey)),
    }
  }

  handle(`${name}/provider`, async () => {
    const config = await loadConfig()
    return {
      provider: isApi(config) ? 'openai' : 'audiocpp',
      api: publicApi(config),
      clearOnSwitch: config.clearCacheOnSwitch === true,
    }
  })

  handle(`${name}/save-provider`, async (args = {}) => {
    const config = await loadConfig()
    const before = isApi(config) ? 'openai' : 'audiocpp'
    const provider = args.provider === 'openai' ? 'openai' : 'audiocpp'
    const patch = { provider }
    const prevApi = config.api || {}

    if (args.api && typeof args.api === 'object') {
      const api = { ...prevApi }
      if (typeof args.api.name === 'string') api.name = textOf(args.api.name)
      if (typeof args.api.baseUrl === 'string') api.baseUrl = textOf(args.api.baseUrl).replace(/\/+$/, '')
      if (typeof args.api.model === 'string') api.model = textOf(args.api.model)
      if (typeof args.api.voices === 'string') api.voices = textOf(args.api.voices)
      if (typeof args.api.voice === 'string') api.voice = textOf(args.api.voice)
      if (typeof args.api.format === 'string') api.format = textOf(args.api.format) || 'mp3'
      if (typeof args.api.instructions === 'boolean') api.instructions = args.api.instructions
      // 密钥留空表示不改；要清空得显式传 clearKey
      if (args.api.clearKey === true) api.apiKey = ''
      else if (typeof args.api.apiKey === 'string' && args.api.apiKey.trim()) api.apiKey = args.api.apiKey.trim()
      if (api.baseUrl) {
        let url = null
        try { url = new URL(api.baseUrl) } catch { url = null }
        if (!url || !['http:', 'https:'].includes(url.protocol)) {
          throw new Error('API 地址要填完整的 http:// 或 https:// 地址')
        }
      }
      if (provider === 'openai' && !api.baseUrl) throw new Error('选了自定义 API 就必须填地址')
      if (provider === 'openai' && !api.model) throw new Error('选了自定义 API 就必须填模型名')
      patch.api = api
    }
    if (typeof args.clearOnSwitch === 'boolean') patch.clearCacheOnSwitch = args.clearOnSwitch

    const next = { ...config, ...patch }
    next.api = patch.api || prevApi
    const changed = before !== provider
      || textOf(prevApi.baseUrl) !== textOf(next.api.baseUrl)
      || textOf(prevApi.model) !== textOf(next.api.model)
      || textOf(prevApi.voice) !== textOf(next.api.voice)
    if (changed) lastWarm = null

    await saveConfig(patch)
    // 版本号里带来源 + 地址 + 模型，重注册之后旧音频自然命不中
    const version = registerProvider(await loadConfig())

    // 换来源 / 换地址 / 换模型 / 换默认音色，旧缓存就不再是同一副嗓子了。
    // 默认不清（旧音频留着无所谓），玩家勾了才清。
    let cleared = 0
    let cleanError = ''
    if (changed && next.clearCacheOnSwitch === true) {
      try {
        const clean = handlers.get(`${name}/cache-clean`)
        if (clean) {
          const result = await clean({ mode: 'all' })
          cleared = Number(result?.removed) || 0
        }
      } catch (error) {
        cleanError = String(error?.message || error)
      }
    }
    return { provider, api: publicApi(next), clearOnSwitch: next.clearCacheOnSwitch === true, changed, cleared, cleanError, version }
  })

  // 音色库（内置预设 + 自己设计的）、试听台词、推荐映射
  handle(`${name}/presets`, async () => {
    const config = await loadConfig()
    // 自定义 API 的音色是服务那边的 id，没有描述也没有情绪提示
    if (isApi(config)) {
      return {
        voices: apiVoiceList(config).map(id => ({ name: id, description: '', preview: '', custom: false, api: true })),
        emotions: [],
        recommended: {},
        api: true,
        defaultVoice: textOf(config.api?.voice),
      }
    }
    const custom = config.customVoices && typeof config.customVoices === 'object' ? config.customVoices : {}
    const builtin = Object.entries(VOICE_PRESETS).map(([key, description]) => ({
      name: key,
      description,
      preview: PREVIEW_LINES[key] || '',
      custom: false,
    }))
    const mine = Object.entries(custom)
      .filter(([key, description]) => key && typeof description === 'string' && description.trim())
      .map(([key, description]) => ({ name: key, description, preview: '', custom: true }))
    return {
      voices: [...builtin, ...mine],
      emotions: Object.entries(EMOTION_HINTS)
        .filter(([, hint]) => hint)
        .map(([key, hint]) => ({ key, hint })),
      recommended: await loadRecommend(),
    }
  })

  /**
   * 从接口读一份音色列表（设置页「音色列表」旁边那颗「读接口」按钮用）。
   *
   * args 允许带界面里还没保存的地址 / 模型；密钥没传就用已存的那份（前端不回显密钥）。
   * 读不到不报错：退回内置参考表，最差是空数组，手动填始终可用。
   */
  handle(`${name}/fetch-voices`, async (args = {}) => {
    const config = await loadConfig()
    const api = config.api || {}
    const base = String(args.baseUrl || api.baseUrl || '').trim()
    const model = String(args.model || api.model || '').trim()
    const key = String(args.key || '').trim() || textOf(api.apiKey)
    if (!base) throw new Error('先填 API 地址，再读音色')
    try {
      new URL(base)
    } catch {
      throw new Error('API 地址不是完整网址（要带 http:// 或 https://）')
    }
    const result = await probeApiVoices({ base, key, model })
    return { ...result, hasKey: Boolean(key) }
  })

  // 试听：真实合成一句，回传 base64 让浏览器直接播
  // 带 speaker 时优先走这个角色的克隆参考
  handle(`${name}/preview`, async (args = {}) => {
    const config = await loadConfig()
    const speaker = textOf(args.speaker)
    const voice = textOf(args.voice) || (speaker ? '旁白' : '旁白')
    const emotion = String(args.emotion || 'neutral')
    const narration = Boolean(args.narration) || (!speaker && voice === '旁白')
    const text = String(args.text || PREVIEW_LINES[voice] || PREVIEW_LINES['旁白'])
    // 声音设计的「试听」（2.6.15）：voice 是草稿描述文本，标记 design 让合成别把它当音色名去兜底
    const design = args.design === true
    const started = Date.now()
    const result = await synthesize({ text, voice, emotion, speaker, narration, ...(design ? { design: true } : {}) })
    if (isApi(config)) {
      // 自定义 API 没有参考音频，也没有 instruct 这一层
      return {
        base64: Buffer.from(result.data).toString('base64'),
        mediaType: result.mediaType,
        bytes: result.data.length,
        ms: Date.now() - started,
        instruct: '',
        cloned: false,
        cloneName: '',
        text,
        api: true,
      }
    }
    const ref = await readCloneRef(narration ? NARRATOR_REF : speaker)
    const cloneOff = Array.isArray(config.cloneOff) ? config.cloneOff : []
    const cloned = Boolean(ref && ref.usable && !cloneOff.includes(ref.name))
    return {
      base64: Buffer.from(result.data).toString('base64'),
      mediaType: result.mediaType,
      bytes: result.data.length,
      ms: Date.now() - started,
      instruct: buildInstruct({ voice, emotion, narration, custom: config.customVoices, emotionOnly: cloned }),
      cloned,
      cloneName: cloned ? ref.name : '',
      text,
    }
  })

  // 克隆参考音频清单：哪些角色已经有 <名字>.wav + <名字>.txt
  handle(`${name}/clone`, async () => {
    const config = await loadConfig()
    // 自定义 API 没有「参考音频」这个概念
    if (isApi(config)) {
      return { enabled: false, reason: '自定义 API 不支持参考音频克隆，切回本地 audio.cpp 才有', entries: [], dir: '', exists: false }
    }
    // 当前模型不支持克隆：参考音频放了也用不上，直说
    const families = await loadFamilies(config)
    const spec = specOf(families, config.modelFamily)
    if (!spec.caps.clone) {
      return {
        enabled: false,
        reason: `${spec.name || '当前模型'} 不支持参考音频克隆。要克隆就把模型换成支持克隆的（比如 breeze_tts、qwen3_tts、cosyvoice3），或者改用文字描述音色。`,
        entries: [], dir: '', exists: false, caps: spec.caps,
      }
    }
    const dir = join(HERE, VOICE_REF_DIR)
    let names = []
    let exists = true
    let created = false
    try {
      names = await readdir(dir)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      exists = false
      // 装完插件这个目录并不存在 —— `assets/音色` 归素材、不随代码建，玩家「按说明放进去」
      // 第一步就卡在「没有这个文件夹」。第一次打开这一页时直接建出来，空着也行。
      try {
        await mkdir(dir, { recursive: true })
        exists = true
        created = true
      } catch (buildError) {
        console.warn('[dsh-tavern-voice] 建不出参考音频目录:', buildError?.message || buildError)
      }
    }
    const entries = []
    for (const file of names) {
      if (!/\.wav$/i.test(file)) continue
      const base = file.replace(/\.wav$/i, '')
      const full = join(dir, file)
      let bytes = 0
      let seconds = 0
      try {
        const fileStat = await stat(full)
        if (!fileStat.isFile()) continue
        bytes = fileStat.size
        const info = wavInfo(await readFile(full))
        seconds = info ? info.seconds : 0
      } catch {
        continue
      }
      let text = ''
      try {
        text = String(await readFile(join(dir, `${base}.txt`), 'utf8')).trim()
      } catch {
        text = ''
      }
      const problems = []
      if (!text) problems.push('缺逐字稿 ' + base + '.txt，现在会退回音色描述')
      if (seconds && seconds < 5) problems.push('参考只有 ' + seconds + ' 秒，太短，建议 10~30 秒')
      if (seconds > 40) problems.push('参考 ' + seconds + ' 秒，太长，建议剪到 10~30 秒')
      entries.push({
        name: base,
        file,
        bytes,
        seconds,
        hasText: Boolean(text),
        textPreview: text.slice(0, 80),
        usable: Boolean(text),
        problems,
      })
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    const cloneOff = Array.isArray(config.cloneOff) ? config.cloneOff : []
    const withSwitch = entries.map(item => ({ ...item, enabled: item.usable && !cloneOff.includes(item.name) }))
    return {
      dir,
      // 显示用的短路径：以前写死成「插件素材\dsh-tavern-voice\音色」，可那是我这边的自定义目录，
      // 换台机器对不上；现在按它真正的相对位置显示
      displayDir: `插件目录\\${VOICE_REF_DIR.replace(/\//g, '\\')}`,
      exists,
      created,
      entries: withSwitch,
      usable: withSwitch.filter(item => item.usable).length,
      enabled: withSwitch.filter(item => item.enabled).length,
      narrator: withSwitch.some(item => item.name === NARRATOR_REF && item.enabled),
    }
  })

  // 开关某个角色的克隆：关掉后这个角色按「角色素材」里选的音色描述生成
  handle(`${name}/clone-toggle`, async (args = {}) => {
    const who = textOf(args.name)
    if (!who) return { ok: false, error: '没有角色名' }
    const enabled = Boolean(args.enabled)
    const config = await loadConfig()
    const current = Array.isArray(config.cloneOff) ? config.cloneOff.filter(item => item !== who) : []
    const next = enabled ? current : [...current, who]
    await saveConfig({ cloneOff: next })
    return { ok: true, name: who, enabled, cloneOff: next }
  })

  /**
   * 把一段 wav 落成「名字.wav + 名字.txt」，返回给界面的那一份结果。
   *
   * `ref-import`（小文件一次传完）和分块上传的 `ref-upload-end` 都走这里，
   * 所以两条路的校验一字不差 —— 不然会出现「小块走一套规则、大块走另一套」。
   *
   * 前端已经把它转成 Breeze 要的样子（24kHz、单声道、16 位 wav），这里只负责：
   * 剔掉名字里的非法字符 → 建目录 → 落两个文件 → 清扫描缓存。
   *
   * **逐字稿必须由人给**：克隆要求「一字不差」，让机器听写会有个别字错，
   * 错一个字音色就飘，所以宁可不导入也不猜。
   */
  async function saveRefAudio(rawName, rawText, bytes) {
    const raw = textOf(rawName)
    // 文件名要能在 Windows 上存下来：去掉路径符号和控制字符，开头的点也去掉（隐藏文件）
    const who = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/^\.+/, '').trim()
    if (!who) return { ok: false, error: '要填角色名（和正文里写的一致，全名或简称都行）' }
    const text = String(rawText == null ? '' : rawText).trim()
    if (!text) return { ok: false, error: '逐字稿是空的。克隆要求逐字稿和音频一字不差，缺了会退回音色描述' }
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes || ''), 'base64')
    if (data.length < 2048) return { ok: false, error: `音频只有 ${data.length} 字节，听不出音色` }
    if (data.toString('ascii', 0, 4) !== 'RIFF') return { ok: false, error: '拿到的不是 wav 数据（转换这一步失败了）' }

    const dir = join(HERE, VOICE_REF_DIR)
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      return { ok: false, error: '建不出目录：' + (error?.message || error) }
    }
    const wavPath = join(dir, `${who}.wav`)
    const txtPath = join(dir, `${who}.txt`)
    const replaced = await stat(wavPath).then(item => item.isFile()).catch(() => false)
    try {
      await writeFile(wavPath, data)
      await writeFile(txtPath, text, 'utf8')
    } catch (error) {
      return { ok: false, error: '写不进去：' + (error?.message || error) }
    }
    // 扫描有 5 秒缓存：不清的话「刚导进来、列表里没有」
    cloneCache = { at: 0, list: [] }
    const info = wavInfo(data)
    return {
      ok: true,
      name: who,
      renamed: who !== raw.trim() ? who : '',
      replaced,
      bytes: data.length,
      seconds: info ? info.seconds : 0,
      rate: info ? info.rate : 0,
      channels: info ? info.channels : 0,
    }
  }

  /**
   * 导入一段参考音频（面板「克隆 → 添加」）。只收小文件：大文件由界面切块走下面那三趟。
   */
  handle(`${name}/ref-import`, async (args = {}) => {
    return await saveRefAudio(args.name, args.text, Buffer.from(String(args.wav || ''), 'base64'))
  })

  /**
   * 分块上传：一段参考音频分几次送过来再拼起来。
   *
   * 为什么必须切：宿主给 `callHost` 的参数设了 256 KB 硬上限（宿主 `plugin-api.js` 里
   * `MAX_HANDLER_ARGS = 256 * 1024`，判据是 `JSON.stringify(参数).length`）。
   * base64 让体积再涨三分之一：8.6 秒的 24kHz 单声道 wav 是 413 KB，转成 base64 就 551 KB，
   * 一次送必然报「callHost 的参数不能超过 256 KB」。这是宿主规则，插件只能照着切。
   *
   * 三趟：`begin`（交代名字 / 逐字稿 / 总字节）→ `chunk`（第几段 + 这一段 base64）→
   * `end`（拼起来落盘，和 `ref-import` 走同一个 `saveRefAudio`）。
   */
  const uploads = new Map()

  /** 丢掉过期的、以及太多条时丢最旧的：宁可让那一次重传，也不让内存一直涨 */
  function sweepUploads() {
    const now = Date.now()
    for (const [id, item] of uploads) {
      if (now - item.at > UPLOAD_TTL_MS) uploads.delete(id)
    }
    while (uploads.size > UPLOAD_MAX_PENDING) {
      let oldest = ''
      let oldestAt = Infinity
      for (const [id, item] of uploads) {
        if (item.at < oldestAt) {
          oldestAt = item.at
          oldest = id
        }
      }
      if (!oldest) break
      uploads.delete(oldest)
    }
  }

  handle(`${name}/ref-upload-begin`, async (args = {}) => {
    sweepUploads()
    const raw = textOf(args.name)
    const who = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/^\.+/, '').trim()
    if (!who) return { ok: false, error: '要填角色名（和正文里写的一致，全名或简称都行）' }
    const text = String(args.text == null ? '' : args.text).trim()
    if (!text) return { ok: false, error: '逐字稿是空的。克隆要求逐字稿和音频一字不差，缺了会退回音色描述' }
    const total = Number(args.bytes)
    if (!Number.isFinite(total) || total < 2048) return { ok: false, error: `音频只有 ${Math.max(0, Math.round(total || 0))} 字节，听不出音色` }
    if (total > UPLOAD_BYTES_MAX) {
      return { ok: false, error: `音频太大（${Math.round(total / 1024)} KB），单段最多 ${Math.round(UPLOAD_BYTES_MAX / 1024)} KB` }
    }
    const id = randomUUID()
    uploads.set(id, { id, name: raw, text, total, received: 0, parts: [], at: Date.now() })
    return { ok: true, id, chunkMax: UPLOAD_CHUNK_MAX, bytes: total }
  })

  handle(`${name}/ref-upload-chunk`, async (args = {}) => {
    const item = uploads.get(String(args.id || ''))
    if (!item) return { ok: false, error: '这段上传已经过期（超过 10 分钟没传完），重新选一次文件就好' }
    const index = Number(args.index)
    const data = String(args.data || '')
    if (!Number.isInteger(index) || index < 0) return { ok: false, error: '第几段没交代清楚' }
    if (index !== item.parts.length) {
      return { ok: false, error: `顺序乱了：该传第 ${item.parts.length + 1} 段，收到第 ${index + 1} 段` }
    }
    if (!data) return { ok: false, error: '这一段是空的' }
    if (data.length > UPLOAD_CHUNK_MAX) {
      return { ok: false, error: `一段最多 ${Math.round(UPLOAD_CHUNK_MAX / 1024)} KB，这段是 ${Math.round(data.length / 1024)} KB` }
    }
    const bytes = Buffer.from(data, 'base64')
    if (!bytes.length) return { ok: false, error: '这一段解不出音频数据' }
    if (item.received + bytes.length > item.total) {
      // 长度对不上说明前端切错了，整段作废，免得拼出一个坏文件
      uploads.delete(item.id)
      return { ok: false, error: '送来的数据比说好的长，已经作废，重新选一次文件' }
    }
    item.parts.push(bytes)
    item.received += bytes.length
    item.at = Date.now()
    return { ok: true, received: item.received, total: item.total, done: item.received === item.total }
  })

  handle(`${name}/ref-upload-end`, async (args = {}) => {
    const id = String(args.id || '')
    const item = uploads.get(id)
    if (!item) return { ok: false, error: '这段上传已经过期（超过 10 分钟没传完），重新选一次文件就好' }
    if (item.received !== item.total) {
      return {
        ok: false,
        error: `还差 ${item.total - item.received} 字节没传完`
          + `（${Math.round((item.received / Math.max(1, item.total)) * 100)}%），重新选一次文件就好`,
      }
    }
    // 先撤掉记录再落盘：落盘失败也不留半截数据等着下一个人用
    uploads.delete(id)
    return await saveRefAudio(item.name, item.text, Buffer.concat(item.parts, item.total))
  })

  /** 删掉一段参考音频（wav + txt 一起）。列表里那行「✕」用它 */
  handle(`${name}/ref-remove`, async (args = {}) => {
    const who = textOf(args.name)
    if (!who) return { ok: false, error: '没有角色名' }
    const dir = join(HERE, VOICE_REF_DIR)
    let removed = 0
    for (const ext of ['.wav', '.txt']) {
      try {
        await unlink(join(dir, who + ext))
        removed += 1
      } catch { /* 本来就没有这个文件，不算失败 */ }
    }
    cloneCache = { at: 0, list: [] }
    return { ok: removed > 0, name: who, removed }
  })

  /**
   * 打开参考音频目录（克隆页右上角「打开文件夹」）。
   *
   * 为什么必须由后端做：宿主给插件的界面能力（`tavernUi` v10）只有
   * `submitInput` / `setInput` / `speak`，没有「打开本机路径」这一项；
   * 浏览器端更不可能替用户拉起文件管理器。只有后端跑在 Node 里，
   * 能用 `spawn` 把系统文件管理器叫起来。
   *
   * 目录不存在就先建出来 —— 和「打开克隆页自动建目录」同一个理由：
   * 用户不该为了放一段录音去手工建文件夹。
   *
   * 不去等它退出：`explorer.exe` 打开目录后通常立刻返回，而且**退出码可能是 1**
   * （资源管理器复用已有窗口时就是这样），拿它当失败会误报。这里只判「进程能不能拉起来」。
   */
  handle(`${name}/ref-open-dir`, async () => {
    const dir = join(HERE, VOICE_REF_DIR)
    const displayDir = `插件目录\\${VOICE_REF_DIR.replace(/\//g, '\\')}`
    // 记「是不是刚建出来的」：前端拿到 true 就把列表重读一遍（从「没有这个目录」变成空列表）
    const created = !existsSync(dir)
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      return { ok: false, created: false, dir, displayDir, error: `建不出目录：${String(error?.message || error)}` }
    }
    const command = openDirCommand(process.platform, dir)
    try {
      // 测试用：只走「建目录 + 算命令」，不真的把资源管理器弹到屏幕上。
      // 只有 spawn 这一步被跳过，前面那些真逻辑照跑，所以测的仍是同一份代码。
      if (process.env.DSH_VOICE_OPEN_DRY === '1') {
        return { ok: true, created, dir, displayDir, command: command[0], argv: command[1], dry: true }
      }
      const { spawn } = await import('node:child_process')
      const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: false })
      // 拉不起来时错误是异步发的（比如系统里没有 explorer），不接住会变成未捕获异常
      child.on('error', () => {})
      child.unref()
      return { ok: true, created, dir, displayDir, command: command[0] }
    } catch (error) {
      return { ok: false, created, dir, displayDir, error: `打不开文件管理器：${String(error?.message || error)}` }
    }
  })

  // 预生成一整轮的语音：正文翻到哪一句就直接读缓存，不用等合成
  // 和「逐句朗读」共用 synthOne()：同一个缓存文件，预热过的句子朗读时直接命中。
  // 以前这里走宿主 synthesizeSpeech，缓存键由宿主算，与插件自己的键永远对不上，
  // 于是「预热说好了、翻页还在生成」——2.5.2 改掉了。
  const warming = new Map()
  const warmResults = new Map()
  const warmState = new Map()
  // 最近一次预生成的统计，控制台拿它判断「到底是在合成还是命中缓存」
  let lastWarm = null
  /** 上一次「有人等着要声音」的时刻（自动朗读 / 手动点读）。后台预热要给它让路 */
  let lastSpeakAt = 0
  const WARM_HIT_MS = 120 // 低于这个耗时不可能真的跑了模型，只可能是命中缓存
  /**
   * 后台把一整层的句子合成好（提前合成）。
   * 面板上的「试跑预生成」和结算后自动预热共用这一段，差别只是谁决定跑不跑。
   */
  function runWarm(key, gameId, list) {
    // 后台跑，立刻返回，避免把浏览器那边等超时
    const state = { running: true, done: 0, total: list.length, aborted: '', silent: 0, failed: 0, at: 0, hits: 0, slow: 0, msSum: 0, sample: null }
    warmState.set(key, state)
    const task = (async () => {
      let done = 0
      let silent = 0
      let failed = 0
      let streak = 0
      let hits = 0
      let slow = 0
      let msSum = 0
      let msMax = 0
      let aborted = ''
      // 第一句真出声的音频地址。框架回的是 /api/dsh-tavern/speech-audio?id=…，
      // 前端拿它直接播就行——试跑预生成要能听见，不然「出音频了」是句空话。
      let sample = null
      for (const line of list) {
        if (aborted) break
        // 有人正等着听（自动朗读 / 手动点读）就先让一让：
        // 不然那句要排在几十个预热任务后面，听上去就是「点了没反应 / 半天不出声」。
        let waited = 0
        while (Date.now() - lastSpeakAt < 2500 && waited < 60000) {
          await new Promise(resolve => setTimeout(resolve, 800))
          waited += 800
        }
        const started = Date.now()
        try {
          // 和「逐句朗读」走同一个函数、同一个缓存文件。以前这里调宿主的 synthesizeSpeech，
          // 缓存键由宿主算（还含渠道版本号），朗读时插件按自己的键查 → 永远查不到，
          // 于是「预热说合成完了，翻一页又从零合成一遍」。改成同一条路就没有这道墙了。
          const one = await synthOne({
            gameId,
            speaker: line.speaker,
            text: line.text,
            emotion: line.emotion,
            narration: line.narration,
          }, { markSpeak: false })
          const ms = Date.now() - started
          if (one && one.data && one.data.length) {
            done += 1
            streak = 0
            if (!sample) {
              // 试跑预生成要能听见：直接把第一句做成 data: 地址，不用再开一条文件路由。
              sample = {
                url: 'data:' + (one.mediaType || 'audio/wav') + ';base64,' + one.data.toString('base64'),
                mediaType: one.mediaType || 'audio/wav',
                text: line.text,
                speaker: line.speaker,
              }
              state.sample = sample
            }
            msSum += ms
            if (ms > msMax) msMax = ms
            if (ms < WARM_HIT_MS) hits += 1
            else slow += 1
          } else {
            silent += 1
            if (!line.narration) {
              streak += 1
              if (streak >= 3) aborted = '连续 3 句台词都没合成出来：去 设置 → 配音 确认已开启、渠道选好'
            }
          }
        } catch (error) {
          failed += 1
          streak += 1
          if (streak >= 3) aborted = String(error?.message || error)
        }
        // 进度按「真的出了音频的条数」走。以前按「试过几条」走，旁白被跳过也算 1 条，
        // 于是 37/37 打勾、实际只有 16 句有声音 —— 用户看到的就是「说好了却又在生成」。
        state.at = done
        state.done = done
        state.silent = silent
        state.failed = failed
        state.aborted = aborted
        state.hits = hits
        state.slow = slow
        state.msSum = msSum
      }
      return { ok: !aborted, done, silent, failed, aborted, total: list.length, hits, slow, msSum, msMax, sample }
    })()
      .catch(error => ({ ok: false, error: String(error?.message || error), total: list.length }))
      .then(result => {
        state.running = false
        state.done = result.done ?? state.done
        state.aborted = result.aborted || result.error || ''
        warmResults.set(key, result)
        warming.delete(key)
        lastWarm = {
          at: Date.now(),
          key,
          total: Number(result.total) || list.length,
          done: Number(result.done) || 0,
          silent: Number(result.silent) || 0,
          failed: Number(result.failed) || 0,
          hits: Number(result.hits) || 0,
          slow: Number(result.slow) || 0,
          avgMs: (Number(result.hits) || 0) + (Number(result.slow) || 0)
            ? Math.round((Number(result.msSum) || 0) / Math.max(1, (Number(result.hits) || 0) + (Number(result.slow) || 0)))
            : 0,
          maxMs: Number(result.msMax) || 0,
          aborted: state.aborted,
          sample: result.sample || state.sample || null,
        }
        return result
      })
    warming.set(key, task)
    return { ok: true, total: list.length, started: true, key }
  }

  /**
   * 决定这一层要合成哪些句子。
   * 连旁白一起念时按段序列（台词 + 旁白混着，顺序即正文顺序）；只念台词时只取引号里那些，
   * 模型判成「旁白」的台词也跳过——那本来就不是人说的话。
   */
  function buildWarmList(lines, segments, withNarration) {
    if (withNarration && Array.isArray(segments) && segments.length) {
      return segments
        .map(item => ({
          speaker: item && item.kind === 'line' ? textOf(item.speaker) : '',
          text: textOf(item && item.text),
          emotion: textOf(item && item.emotion) || 'neutral',
          narration: !item || item.kind !== 'line',
        }))
        .filter(item => item.text)
        .slice(0, 300)
    }
    return (Array.isArray(lines) ? lines : [])
      .map(item => ({
        speaker: textOf(item && item.speaker),
        text: textOf(item && item.quote),
        emotion: textOf(item && item.emotion) || 'neutral',
        narration: false,
      }))
      .filter(item => item.text && item.speaker && item.speaker !== '旁白')
      .slice(0, 300)
  }

  /** 结算标完台词后自动预热这一层。开关是 config.prewarm，关着就什么都不做 */
  async function warmAfterSettlement(gameId, turn, lines, segments) {
    try {
      const config = await loadConfig()
      if (config.prewarm !== true) return
      // 总开关关掉时连预热也不做：它是最容易被忘掉的一条 —— 界面上「声音关了」，
      // 后台还在按层批量合成，白花时间。
      if (config.enabled === false) return
      const list = buildWarmList(lines, segments, config.readNarration === true)
      if (!list.length) return
      const key = `${gameId}:${turn}`
      // 已经在跑或者已经跑完的别重复启动
      if (warming.has(key)) return
      const previous = warmResults.get(key)
      if (previous && !previous.aborted && !previous.error) return
      runWarm(key, gameId, list)
      console.info(`[dsh-tavern-voice] 提前合成：第 ${turn} 层 ${list.length} 句${config.readNarration === true ? '（含旁白）' : ''}`)
    } catch (error) {
      console.warn('[dsh-tavern-voice] 提前合成启动失败:', error?.message || error)
    }
  }

  handle(`${name}/warm`, async (args = {}) => {
    // 关着就别预热：预热是后台批量合成，最容易在「已经关掉声音」之后还在悄悄跑
    const config = await loadConfig()
    if (config.enabled === false) {
      return { ok: false, error: '配音插件已停用（设置 → 配音 → 最上面的总开关）', total: 0 }
    }
    const gameId = textOf(args.gameId) || lastGameId
    if (!gameId) return { ok: false, error: '没有局号', total: 0 }
    const raw = Array.isArray(args.lines) ? args.lines : []
    const mapped = raw
      .map(item => ({
        speaker: textOf(item && item.speaker),
        text: textOf(item && item.text),
        emotion: textOf(item && item.emotion) || 'neutral',
        narration: Boolean(item && item.narration),
      }))
    // 「连旁白一起念」关着时，调用方塞过来的旁白一律丢掉。调用方是别的插件的界面
    // （视觉小说把整层 beat 全发过来，含旁白），它读不到这个开关，只能由这里把关。
    const planned = planWarmList(mapped, config)
    const list = planned.list
    const skippedNarration = planned.skipped
    if (!list.length) return { ok: true, total: 0, started: false, skipped: skippedNarration }
    const key = textOf(args.key) || `${gameId}:${list.length}`
    if (warming.has(key)) return { ok: true, total: list.length, started: false, running: true, skipped: skippedNarration }
    // 这一轮已经预热成功过了（比如翻页让前端重挂了一次），别再从头跑一遍
    const previous = warmResults.get(key)
    if (previous && !previous.aborted && !previous.error) {
      return { ok: true, total: list.length, started: false, cached: true, skipped: skippedNarration, result: previous }
    }
    return Object.assign(runWarm(key, gameId, list), { skipped: skippedNarration })
  })

  // 查预生成跑到哪了（正文那边拿它显示「语音 12/33」）
  handle(`${name}/warm-progress`, async (args = {}) => {
    const key = textOf(args.key)
    const state = key ? warmState.get(key) : null
    const result = key ? warmResults.get(key) || null : null
    if (state) {
      return {
        known: true,
        running: state.running,
        done: state.done,
        at: state.at,
        total: state.total,
        aborted: state.aborted,
        silent: state.silent,
        failed: state.failed,
        hits: state.hits,
        slow: state.slow,
        msSum: state.msSum,
        sample: state.sample || (result && result.sample) || null,
        result,
      }
    }
    return { known: false, running: key ? warming.has(key) : warming.size > 0, done: 0, total: 0, aborted: '', sample: null, result }
  })

  // 提前合成 / 连旁白一起念：两个开关存在插件 config.json 里。
  // 存这里而不是浏览器本地，是因为「结算完自动预热」发生在服务端——那边读不到浏览器的 localStorage。
  handle(`${name}/prewarm`, async (args = {}) => {
    if (typeof args.on !== 'boolean') {
      const config = await loadConfig()
      return { on: config.prewarm === true }
    }
    const config = await saveConfig({ prewarm: args.on })
    return { on: config.prewarm === true }
  })

  handle(`${name}/read-narration`, async (args = {}) => {
    if (typeof args.on !== 'boolean') {
      const config = await loadConfig()
      return { on: config.readNarration === true }
    }
    const config = await saveConfig({ readNarration: args.on })
    return { on: config.readNarration === true }
  })

  // ---- 语音缓存清理 ----
  // Tavern 把合成好的台词按内容指纹存成 data/speech-cache/<64位十六进制>.<音频扩展名>，
  // 只写不清，会一直长。这里只动这一个目录里符合指纹命名的文件，别的一概不碰。
  const SPEECH_CACHE = 'speech-cache'
  const CACHE_FILE = /^[0-9a-f]{64}\.(mp3|wav|ogg|aac|flac)$/

  /** Tavern 数据目录：插件装在 <data>/plugins/<名字>，往上两级就是 */
  function dataRoot() {
    const candidates = [resolve(HERE, '..', '..')]
    if (process.env.DSH_HOME) candidates.push(resolve(process.env.DSH_HOME, 'profile-data', 'tavern', 'data'))
    for (const dir of candidates) {
      try {
        if (existsSync(join(dir, 'sessions.json')) && existsSync(join(dir, SPEECH_CACHE))) return dir
      } catch (error) { void error }
    }
    for (const dir of candidates) {
      try {
        if (existsSync(join(dir, 'sessions.json'))) return dir
      } catch (error) { void error }
    }
    return ''
  }

  /**
   * 这个对话里到底有没有「局」的内容。
   *
   * index.json 会把开卡时建的那个工作台对话也列着，卡被删了、对话早删了，
   * 记录还留在里面。判断依据不是 mode（阿明那张卡有一局是真玩过的，
   * mode 却一直是 card），而是**里面有没有消息**：
   *   · 新格式：有 head.json（里面有开场）
   *   · 旧格式：最新快照里有 messages，或者日志里出现过 splice messages
   */
  async function chatHasContent(root, chatId) {
    const dir = join(root, 'chats', chatId)
    if (existsSync(join(dir, 'head.json'))) return true
    try {
      const snaps = (await readdir(join(dir, 'snapshots'))).filter(name => /\.json(\.gz)?$/.test(name)).sort()
      const newest = snaps[snaps.length - 1]
      if (newest) {
        const file = join(dir, 'snapshots', newest)
        const text = newest.endsWith('.gz')
          ? gunzipSync(await readFile(file)).toString('utf8')
          : await readFile(file, 'utf8')
        const data = JSON.parse(text)
        if (Array.isArray(data.messages) && data.messages.length) return true
      }
    } catch (error) { void error }
    try {
      // 快照每 200 步才落一次，最近的消息只在日志里
      const files = (await readdir(join(dir, 'journals'))).sort()
      for (const name of files.slice(-2)) {
        const body = await readFile(join(dir, 'journals', name), 'utf8')
        if (body.includes('"path":["messages"]')) return true
      }
    } catch (error) { void error }
    return false
  }

  /**
   * 这台机器上的「局」。
   *
   * 一张卡可以开好几局，每局的变量各走各的，所以按卡猜人是猜不准的 ——
   * 必须落到「哪一局」。数据在 data 目录里：
   *   index.json   → chats: [{ id: chat-xxx, cardPath, cardName, title, lastOpenedAt }]
   *   sessions.json → { session-xxx: chat-yyy }
   * 宿主那边认的 gameId 是 sessionId，不是 chatId，所以两边要接起来。
   */
  async function gamesOf(cardId) {
    const root = dataRoot()
    if (!root) return []
    let sessions = {}
    let chats = []
    try {
      const raw = JSON.parse(await readFile(join(root, 'sessions.json'), 'utf8'))
      if (raw && typeof raw === 'object') sessions = raw
    } catch (error) { void error }
    try {
      const index = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'))
      if (index && Array.isArray(index.chats)) chats = index.chats
    } catch (error) { void error }

    // chatId → sessionId
    const byChat = new Map()
    for (const [sessionId, chatId] of Object.entries(sessions)) {
      if (typeof chatId === 'string' && chatId) byChat.set(chatId, sessionId)
    }

    const want = textOf(cardId)
    const list = []
    const seen = new Set()
    for (const chat of chats) {
      if (!chat || typeof chat !== 'object') continue
      const chatId = textOf(chat.id)
      if (!chatId) continue
      const cardPath = textOf(chat.cardPath)
      if (want && cardPath !== want) continue
      // index.json 里留着「删掉的局」和「开卡时那个卡片工作台对话」：
      // 侧栏里它们不在「游玩」那一组，面板却会算成一局，选进去全是空的。
      // 两道筛子：
      //   ① mode 必须是游玩（story / script）—— 卡片工作台是 card，
      //      它里面也有几百条消息（跟 AI 聊怎么改卡），只看消息会误判；
      //   ② 里面得真有内容（新格式有 head.json，旧格式有 messages）
      if (!PLAY_MODES.has(textOf(chat.mode) || 'story')) continue
      try {
        if (!existsSync(join(root, 'chats', chatId))) continue
      } catch (error) { void error }
      if (seen.has(chatId)) continue
      if (!await chatHasContent(root, chatId)) continue
      seen.add(chatId)
      const lastOpenedAt = Number(chat.lastOpenedAt) || 0
      const updatedAt = Number(chat.updatedAt) || 0
      list.push({
        gameId: byChat.get(chatId) || '',
        chatId,
        cardId: cardPath,
        cardName: textOf(chat.cardName),
        title: textOf(chat.title),
        mode: textOf(chat.mode),
        createdAt: Number(chat.createdAt) || 0,
        updatedAt,
        lastOpenedAt,
        // 面板上显示用：优先自定义标题，没有就用卡名 + 开局时间
        label: textOf(chat.title)
          || (textOf(chat.cardName) || '未命名卡') + ' · ' + (Number(chat.createdAt) ? new Date(Number(chat.createdAt)).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '早期'),
        sortAt: lastOpenedAt || updatedAt,
      })
    }
    list.sort((a, b) => b.sortAt - a.sortAt)
    return list
  }

  /**
   * 角色页给这个角色配的声音（存在卡的角色素材里）。
   * 点一句念一句时也读它，不然角色页配的音色只在官方台词行里生效，等于白配。
   */
  async function castVoiceOf(gameId, speaker, narration) {
    if (narration) return ''
    const who = textOf(speaker)
    if (!who) return ''
    try {
      const list = await castAssetsOf(gameId)
      // 先按全名 / 别名精确找
      let hit = list.find((item) => textOf(item && item.name) === who
        || (Array.isArray(item && item.aliases) && item.aliases.includes(who)))
      // 台词里常写短名（小云），角色素材里存的是全名（小云·示例）。以前这里只认全名，
      // 短名就匹配不上 → 掉回「默认女 / 默认男」，听起来像换了个人。这里补一层前缀匹配。
      if (!hit && who.length >= 2) {
        hit = list.find((item) => {
          const full = textOf(item && item.name)
          if (!full || full === '旁白' || full.length < 2) return false
          if (full.startsWith(who) || who.startsWith(full)) return true
          return Array.isArray(item && item.aliases) && item.aliases.some((alias) => {
            const name = textOf(alias)
            return name.length >= 2 && (name.startsWith(who) || who.startsWith(name))
          })
        })
      }
      const voices = hit && hit.voices && typeof hit.voices === 'object' ? hit.voices : null
      return voices ? textOf(voices[FULL_PROVIDER_ID]) : ''
    } catch {
      return ''
    }
  }

  /**
   * 角色素材读一次用几秒，别每句台词都问宿主一遍：
   * 一次整层朗读几十句、报表一次上百句，每次都问会明显变慢。
   */
  const castAssetsCache = new Map()
  async function castAssetsOf(gameId) {
    const key = String(gameId || '')
    const hit = castAssetsCache.get(key)
    if (hit && Date.now() - hit.at < 8000) return hit.list
    if (typeof ctx.tavern.getCastAssets !== 'function') return []
    const assets = await ctx.tavern.getCastAssets({ gameId }).catch(() => null)
    const list = assets && Array.isArray(assets.characters) ? assets.characters : []
    castAssetsCache.set(key, { at: Date.now(), list })
    return list
  }

  /**
   * 这句到底用哪个声音。只判断、不合成。
   *
   * 优先级：克隆参考音频 ＞ 角色页 ＞ 音色库 ＞ 按变量性别兜底 ＞ 中性。
   * 单句朗读的缓存指纹、楼层上的「已缓存 x/y」、判定报表都走这一个函数，
   * 免得「报表说默认男、实际念的是别的」这种对不上的情况。
   */
  async function resolveLineVoice(gameId, speaker, narration, config) {
    const conf = config || await loadConfig()
    const gid = textOf(gameId) || lastGameId
    const who = textOf(speaker)
    if (narration) {
      // 旁白不吃角色页、也不吃性别兜底：要么走「设置 → 配音 → 旁白声音」，要么走 音色\旁白.wav 克隆
      let ref = null
      try { ref = await readCloneRef(NARRATOR_REF) } catch { ref = null }
      const cloneOff = Array.isArray(conf.cloneOff) ? conf.cloneOff : []
      const on = Boolean(ref && ref.usable && !cloneOff.includes(ref.name))
      return { voice: '', gender: '', source: on ? '旁白（克隆）' : '旁白', clone: ref ? ref.name : '', cloneOn: on, cast: '' }
    }
    // ① 克隆：音色目录里有 <名字>.wav + 逐字稿，并且没在「克隆」页关掉它
    let ref = null
    try { ref = await readCloneRef(who) } catch { ref = null }
    const cloneOff = Array.isArray(conf.cloneOff) ? conf.cloneOff : []
    const cloneOn = Boolean(ref && ref.usable && !cloneOff.includes(ref.name))
    // ② 角色页；③ 音色库同名条目
    const cast = await castVoiceOf(gid, who, false)
    const custom = conf.customVoices && typeof conf.customVoices === 'object' ? conf.customVoices : {}
    const hit = await genderHit(gid, who)
    const gender = hit.gender
    // 名字里猜出来的性别单独标一档，报表里能一眼看出「这个不是变量写的，是从称呼读的」
    const genderSource = hit.from === 'name' ? '按名字猜性别' : '按性别兜底'
    // 自定义 API 这一支要单独算：音色是服务 id，不能拿 audio.cpp 的中文预设表去验，
    // 否则报表会写「默认女」而实际发的是别的名字，跟 synthesize 那边对不上。
    if (isApi(conf)) {
      const fallback = isFemale(gender)
        ? textOf(conf.fallbackFemale)
        : isMale(gender) ? textOf(conf.fallbackMale) : textOf(conf.fallbackUnknown)
      let picked = ''
      let pickedFrom = ''
      if (cast && !AUTO_VOICE.has(cast) && isApiVoiceId(cast)) {
        picked = cast
        pickedFrom = '角色页'
      } else if (isApiVoiceId(fallback)) {
        picked = fallback
        pickedFrom = genderSource
      } else {
        picked = textOf(conf.api?.voice)
        pickedFrom = '接口默认音色'
      }
      const cloneLabel = cloneOn ? '克隆参考音频' : pickedFrom
      return { voice: picked, gender, genderFrom: hit.from, source: cloneLabel, clone: ref ? ref.name : '', cloneOn, cast }
    }
    let voice = ''
    let source = ''
    if (cast && !AUTO_VOICE.has(cast) && (VOICE_PRESETS[cast] || textOf(custom[cast]))) {
      voice = cast
      source = '角色页'
    } else if (isFemale(gender)) {
      voice = textOf(conf.fallbackFemale) || '默认女'
      source = genderSource
    } else if (isMale(gender)) {
      voice = textOf(conf.fallbackMale) || '默认男'
      source = genderSource
    } else {
      voice = textOf(conf.fallbackUnknown) || '默认中性'
      source = '查不到性别·中性'
    }
    // 克隆在 synthesize 里优先级最高：有参考音频时音色由 wav 决定，上面那档描述只管情绪
    if (cloneOn) source = '克隆参考音频'
    return { voice, gender, genderFrom: hit.from, source, clone: ref ? ref.name : '', cloneOn, cast }
  }

  /** 单句朗读也写进同一个缓存目录，命名与官方一致（64 位指纹 + 扩展名） */
  function speechCacheFile(key) {
    const root = dataRoot()
    if (!root) return ''
    return join(root, SPEECH_CACHE, key + '.wav')
  }

  async function cacheScan() {
    const root = dataRoot()
    if (!root) return { ok: false, error: '找不到 Tavern 数据目录', dir: '', files: 0, bytes: 0, oldest: 0, newest: 0 }
    const dir = join(root, SPEECH_CACHE)
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      return { ok: true, dir, exists: false, files: 0, bytes: 0, oldest: 0, newest: 0 }
    }
    let files = 0
    let bytes = 0
    let oldest = 0
    let newest = 0
    for (const item of names) {
      if (!CACHE_FILE.test(item)) continue
      const info = await stat(join(dir, item)).catch(() => null)
      if (!info || !info.isFile()) continue
      files += 1
      bytes += info.size
      if (!oldest || info.mtimeMs < oldest) oldest = info.mtimeMs
      if (info.mtimeMs > newest) newest = info.mtimeMs
    }
    return { ok: true, dir, exists: true, files, bytes, oldest, newest }
  }

  handle(`${name}/cache`, async () => cacheScan())

  handle(`${name}/cache-clean`, async (args = {}) => {
    const root = dataRoot()
    if (!root) throw new Error('找不到 Tavern 数据目录')
    const dir = join(root, SPEECH_CACHE)
    // 双保险：算出来的路径必须还在数据目录下面
    if (!resolve(dir).startsWith(resolve(root))) throw new Error('路径越界，拒绝删除')
    const mode = textOf(args.mode) || 'days'
    const days = Number(args.days) > 0 ? Number(args.days) : 7
    const keep = Math.max(0, Number(args.keep) || 0)
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      return { ok: true, mode, removed: 0, freed: 0, dir, files: 0, bytes: 0 }
    }
    const list = []
    for (const item of names) {
      if (!CACHE_FILE.test(item)) continue
      const info = await stat(join(dir, item)).catch(() => null)
      if (!info || !info.isFile()) continue
      list.push({ name: item, size: info.size, at: info.mtimeMs })
    }
    let targets = []
    if (mode === 'all') {
      targets = list
    } else if (mode === 'keep') {
      targets = list.slice().sort((a, b) => b.at - a.at).slice(keep)
    } else {
      const cut = Date.now() - days * 86400000
      targets = list.filter(item => item.at < cut)
    }
    let removed = 0
    let freed = 0
    for (const item of targets) {
      try {
        await unlink(join(dir, item.name))
        removed += 1
        freed += item.size
      } catch (error) { void error }
    }
    const after = await cacheScan()
    return {
      ok: true,
      mode,
      days,
      keep,
      removed,
      freed,
      dir,
      files: Number(after.files) || 0,
      bytes: Number(after.bytes) || 0,
    }
  })

  // ---------- 模型选择 ----------
  // audio.cpp 的 /v1/models 就是 server.json 里的 models 列表；
  // 请求里的 model 必须填 models[].id，填 gguf 文件名会报 unknown model id。

  /** 把 /v1/models 读成一份给下拉框用的清单，顺手带上模型文件大小（同一个磁盘，能 stat） */
  async function readModelList(config) {
    const families = await loadFamilies(config)
    const rows = []
    let error = ''
    try {
      const response = await fetch(`${config.baseUrl}/v1/models`, { signal: AbortSignal.timeout(4000) })
      if (!response.ok) {
        error = `服务返回 HTTP ${response.status}`
      } else {
        const data = await response.json()
        for (const row of Array.isArray(data?.data) ? data.data : []) {
          const id = textOf(row?.id)
          if (!id) continue
          const file = textOf(row?.path)
          let sizeBytes = 0
          if (file) {
            try { sizeBytes = (await stat(file)).size } catch { sizeBytes = 0 }
          }
          const family = textOf(row?.family)
          const spec = specOf(families, family)
          rows.push({
            id,
            family,
            task: textOf(row?.task),
            mode: textOf(row?.mode),
            loaded: row?.loaded === true,
            file: file ? file.split(/[\\/]/).pop() : '',
            sizeBytes,
            specName: spec.name,
            status: spec.status,
            known: familyOf(families, family) !== null,
            caps: spec.caps,
            voiceSources: voiceSources(spec),
          })
        }
      }
    } catch {
      error = `读不到模型列表：请确认服务已启动、地址和端口正确（${config.baseUrl}）`
    }
    const current = textOf(config.model) || DEFAULT_CONFIG.model
    // 配置里写了、服务里却没有：也列出来并标出来，不然下拉框会显示成第一个模型，误导
    if (current && !rows.some(item => item.id === current)) {
      const spec = specOf(families, config.modelFamily)
      rows.unshift({
        id: current, family: textOf(config.modelFamily), task: '', mode: '', loaded: false, file: '', sizeBytes: 0, missing: true,
        specName: spec.name, status: spec.status, known: familyOf(families, config.modelFamily) !== null,
        caps: spec.caps, voiceSources: voiceSources(spec),
      })
    }
    const spec = specOf(families, config.modelFamily)
    return {
      baseUrl: config.baseUrl,
      current,
      currentFamily: textOf(config.modelFamily),
      currentSpec: { family: spec.family, name: spec.name, status: spec.status, caps: spec.caps, voiceSources: voiceSources(spec), known: familyOf(families, config.modelFamily) !== null },
      familiesKnown: families.size,
      models: rows,
      error,
    }
  }

  handle(`${name}/models`, async () => readModelList(await loadConfig()))

  /** 当前模型的完整能力 + 它能认的参数（界面照这个生成表单，只显示能用的功能） */
  handle(`${name}/capabilities`, async () => {
    const config = await loadConfig()
    // 自定义 API 只有「文本转语音 + voice id」：没有描述，也没有参考音频
    if (isApi(config)) {
      return {
        provider: 'openai',
        family: '',
        model: textOf(config.api?.model),
        name: textOf(config.api?.name) || '自定义 API',
        status: '',
        known: true,
        familiesKnown: 0,
        caps: { tts: true, design: false, clone: false },
        voiceSources: ['内置音色'],
        langs: [],
        options: [
          { name: 'voice', type: 'string', group: 'basic', values: apiVoiceList(config), required: false, specDefault: null, value: textOf(config.api?.voice) },
        ],
        hint: {
          design: '自定义 API 不支持用文字描述设计音色：音色只能填服务那边给的 voice id。',
          clone: '自定义 API 不支持参考音频克隆。',
          voice: '',
        },
      }
    }
    const families = await loadFamilies(config)
    const spec = specOf(families, config.modelFamily)
    const saved = (config.modelOptions && config.modelOptions[spec.family]) || {}
    const known = familyOf(families, config.modelFamily) !== null
    return {
      provider: config.provider,
      family: spec.family,
      model: config.model,
      name: spec.name,
      status: spec.status,
      known,
      familiesKnown: families.size,
      audioCppDir: textOf(config.audioCppDir),
      caps: spec.caps,
      voiceSources: voiceSources(spec),
      langs: spec.langs,
      options: spec.options.map(o => ({
        name: o.name,
        type: o.type,
        group: o.group,
        values: o.values || null,
        required: o.required === true,
        specDefault: o.default === undefined ? null : o.default,
        value: saved[o.name] !== undefined ? saved[o.name] : null,
      })),
      hint: {
        design: spec.caps.design
          ? '这个模型支持用文字描述设计音色，「音色」页可以写描述。'
          : '这个模型不支持文字描述音色：请给角色选内置音色，或在「克隆」页配参考音频。',
        clone: spec.caps.clone
          ? '这个模型支持参考音频克隆，「克隆」页可以放参考音频。'
          : '这个模型不支持参考音频克隆，「克隆」页用不了，只能靠音色描述。',
        voice: spec.voice.instruct || spec.voice.voiceId || spec.voice.voiceSamples
          ? ''
          : '这个模型没有音色参数：所有角色只能用模型自带的那一个声音。',
      },
    }
  })

  /** 保存 audio.cpp 安装目录：填了以后自动读它的 model_specs，装了新模型不用等插件更新 */
  handle(`${name}/save-dir`, async (args = {}) => {
    const dir = textOf(args.dir)
    const config = await loadConfig()
    const previous = textOf(config.audioCppDir)
    if (dir === previous) return { dir, changed: false, families: (await loadFamilies(config)).size }
    await saveConfig({ audioCppDir: dir })
    // 立刻重扫，别等 60 秒缓存过期
    familiesCache = { at: 0, key: '', map: new Map() }
    const next = await loadConfig()
    const families = await loadFamilies(next)
    const spec = specOf(families, next.modelFamily)
    return {
      dir, changed: true, previous, families: families.size,
      known: familyOf(families, next.modelFamily) !== null,
      specName: spec.name,
    }
  })

  /**
   * 保存本地服务地址 / audio.cpp 安装目录（2.6.11）。
   *
   * 以前只存目录、服务地址写死在默认值里且界面没入口；错误文案还硬编码某台机器的
   * 启动脚本路径 —— 别人机器上根本没有那个盘。这里统一成一个入口：
   * 地址必须是 http(s)，目录可留空（留空只用内置模型表）。
   */
  handle(`${name}/save-server`, async (args = {}) => {
    const config = await loadConfig()
    const patch = {}
    if (typeof args.baseUrl === 'string') {
      const base = textOf(args.baseUrl).replace(/\/+$/, '')
      if (!base) throw new Error('服务地址不能留空（本地 audio.cpp 默认 http://127.0.0.1:8080）')
      let url = null
      try { url = new URL(base) } catch { url = null }
      if (!url || !['http:', 'https:'].includes(url.protocol)) {
        throw new Error('服务地址要填完整的 http:// 或 https:// 地址')
      }
      if (base !== textOf(config.baseUrl)) patch.baseUrl = base
    }
    if (typeof args.dir === 'string') {
      const dir = textOf(args.dir).replace(/^["']|["']$/g, '')
      if (dir !== textOf(config.audioCppDir)) patch.audioCppDir = dir
    }
    const changed = Object.keys(patch).length > 0
    if (changed) await saveConfig(patch)
    if (changed && 'audioCppDir' in patch) familiesCache = { at: 0, key: '', map: new Map() }
    const next = await loadConfig()
    const families = await loadFamilies(next)
    const version = registerProvider(next)
    let healthy = false
    let error = ''
    try {
      const response = await fetch(`${next.baseUrl}/health`, { signal: AbortSignal.timeout(2500) })
      if (response.ok) healthy = true
      else error = `服务返回 HTTP ${response.status}`
    } catch {
      error = `服务未响应（${next.baseUrl}）：确认服务已启动、地址和端口正确`
    }
    return {
      baseUrl: next.baseUrl,
      dir: textOf(next.audioCppDir),
      changed,
      families: families.size,
      known: familyOf(families, next.modelFamily) !== null,
      specName: specOf(families, next.modelFamily).name,
      healthy,
      error,
      version,
    }
  })

  /** 保存当前 family 的模型参数；只收它认的那些，别的直接忽略 */
  handle(`${name}/save-options`, async (args = {}) => {
    const config = await loadConfig()
    const families = await loadFamilies(config)
    const spec = specOf(families, config.modelFamily)
    const allowed = new Set(spec.options.map(o => o.name))
    const incoming = args && typeof args.options === 'object' && args.options ? args.options : {}
    const all = { ...(config.modelOptions || {}) }
    const kept = {}
    const dropped = []
    for (const [key, value] of Object.entries(incoming)) {
      if (!allowed.has(key)) { dropped.push(key); continue }
      if (value === '' || value === null || value === undefined) continue
      kept[key] = value
    }
    all[spec.family] = kept
    await saveConfig({ modelOptions: all })
    registerProvider(await loadConfig())
    return { family: spec.family, options: kept, dropped, applied: Object.keys(kept) }
  })

  handle(`${name}/save-model`, async (args = {}) => {
    const id = textOf(args.model)
    if (!id) throw new Error('模型 id 不能为空')
    const config = await loadConfig()
    const previous = textOf(config.model)
    const previousFamily = textOf(config.modelFamily)
    // family 由前端从模型列表带过来；没带就保持原样，等下次读列表时校正
    const family = textOf(args.family) || previousFamily
    const families = await loadFamilies(config)
    const spec = specOf(families, family)
    if (!spec.caps.tts) throw new Error(`${spec.name || family} 不能把文字读成声音，配音用不上，换一个模型`)
    if (id === previous && family === previousFamily) {
      return { model: id, family, changed: false, cleared: 0, previous, version: providerVersion }
    }
    await saveConfig({ model: id, modelFamily: family })
    const next = await loadConfig()
    // 版本号里带 family + model，重注册之后旧音频自然命不中；旧文件留着不删
    const version = registerProvider(next)
    // 语音缓存里是旧模型合成的音频。清掉是为了让玩家看得见「确实换了」，
    // 正确性已经由 version 保证，所以默认不清。
    let cleared = 0
    let cleanError = ''
    const wantClear = typeof args.clearCache === 'boolean' ? args.clearCache : config.clearCacheOnSwitch === true
    if (wantClear) {
      try {
        const clean = handlers.get(`${name}/cache-clean`)
        if (clean) {
          const result = await clean({ mode: 'all' })
          cleared = Number(result?.removed) || 0
        }
      } catch (error) {
        cleanError = String(error?.message || error)
      }
    }
    // 上一轮预生成统计是旧模型跑出来的，留着会看混
    lastWarm = null
    return {
      model: id, family, specName: spec.name, caps: spec.caps, voiceSources: voiceSources(spec),
      changed: true, cleared, cleanError, previous, previousFamily, version,
    }
  })

  // 声音设计：把「名字 + 描述」存进插件自己的音色库，之后所有下拉框里都能选
  handle(`${name}/save-voice`, async (args = {}) => {    const key = String(args.name || '').trim()
    const description = String(args.description || '').trim()
    if (!key) throw new Error('音色名不能为空')
    if (!description) throw new Error('音色描述不能为空')
    if (Object.prototype.hasOwnProperty.call(VOICE_PRESETS, key)) throw new Error(`「${key}」是内置音色，换一个名字`)
    const config = await loadConfig()
    const custom = { ...(config.customVoices || {}), [key]: description }
    await saveConfig({ customVoices: custom })
    return { name: key, description, customVoices: custom }
  })

  handle(`${name}/remove-voice`, async (args = {}) => {
    const key = String(args.name || '').trim()
    const config = await loadConfig()
    const custom = { ...(config.customVoices || {}) }
    if (Object.prototype.hasOwnProperty.call(VOICE_PRESETS, key)) throw new Error(`「${key}」是内置音色，不能删`)
    delete custom[key]
    await saveConfig({ customVoices: custom })
    return { customVoices: custom }
  })

  // 这张卡里有哪些角色：读卡里 <initvar> 的 NPC 列表，新加的角色也能列出来
  // 这台机器上所有的局（可按卡过滤）：面板用它来挑「读哪一局的变量」
  handle(`${name}/games`, async (args = {}) => {
    const list = await gamesOf(textOf(args.card))
    const store = await loadBindings().catch(() => emptyBindings())
    return {
      games: list,
      current: textOf(args.gameId) || (store.lastPick || {})[textOf(args.card)] || lastGameId,
      lastPick: store.lastPick || {},
      lastCard: store.lastCard || '',
    }
  })

  /**
   * 手动绑定：改性别 / 删掉多余角色 / 手动加一个变量里没有的人。
   * 只写 cast-bindings.json 里这一局那一条，别的一律不动 ——
   * 所以刷新角色表、切楼层、甚至这一轮变量读不到，都不会把这上面的东西刷掉。
   */
  handle(`${name}/save-binding`, async (args = {}) => {
    const gameId = textOf(args.gameId)
    const cardId = textOf(args.card)
    const action = textOf(args.action)
    const who = textOf(args.name)
    if (!gameId) throw new Error('还不知道是哪一局——先在面板上选好「哪一局」')
    if (action !== 'reset' && action !== 'pick' && action !== 'apply' && !who) throw new Error('缺少角色名')

    const store = await loadBindings()
    const entry = bindingOf(store, gameId) || { cardId, people: {} }
    if (cardId) entry.cardId = cardId
    entry.people = entry.people && typeof entry.people === 'object' ? entry.people : {}
    const person = who ? { ...(entry.people[who] || {}) } : null

    if (action === 'gender') {
      person.gender = genderTag(args.gender) || ''
      if (!person.added && !person.gender && !person.hidden) delete entry.people[who]
      else entry.people[who] = person
    } else if (action === 'hide') {
      entry.people[who] = { ...person, hidden: true }
    } else if (action === 'restore') {
      // 从「删掉的」里放回来：连性别一起清掉，回到变量说了算
      delete entry.people[who]
    } else if (action === 'add') {
      const known = entry.people[who] || {}
      entry.people[who] = { gender: genderTag(args.gender) || '', added: true, hidden: false, ...(known.gender && !args.gender ? { gender: known.gender } : {}) }
    } else if (action === 'reset') {
      delete store.byGame[gameId]
    } else if (action === 'apply') {
      // 面板一次性保存：把「这一局应该是谁、谁被我删了」整份递过来，整份替换。
      // 面板上点 ✕ 只是先记在本地，按了保存才走到这里 —— 不会手滑一下就把人删了。
      const wanted = args.people && typeof args.people === 'object' ? args.people : {}
      const nextPeople = {}
      for (const [name, raw] of Object.entries(wanted)) {
        const key = textOf(name)
        if (!key || !raw || typeof raw !== 'object') continue
        const gender = genderTag(raw.gender) || ''
        const added = raw.added === true
        const hidden = raw.hidden === true
        // 什么都没填又没标「手动补」的，等于没这个人
        if (!gender && !added && !hidden) continue
        nextPeople[key] = { gender, added, hidden }
      }
      entry.people = nextPeople
    } else if (action !== 'pick') {
      throw new Error('不认识的操作：' + action)
    }

    if (action !== 'reset') {
      entry.updatedAt = Date.now()
      store.byGame[gameId] = entry
    }
    if (cardId) {
      store.lastPick[cardId] = gameId
      store.lastCard = cardId
    }
    await writeBindings(store)
    // 扫描结果缓存（12 秒）里还留着改之前的那份，清掉才能立刻看到效果
    peopleCache.clear()
    genderCache.clear()
    return {
      gameId,
      people: (bindingOf(store, gameId) || {}).people || {},
      lastPick: store.lastPick,
      lastCard: store.lastCard,
    }
  })

  /** 只记「这张卡上次看的是哪一局」，面板下次打开直接回到那一局 */
  handle(`${name}/pick-game`, async (args = {}) => {
    const cardId = textOf(args.card)
    const gameId = textOf(args.gameId)
    const store = await loadBindings()
    if (cardId && gameId) {
      store.lastPick[cardId] = gameId
      store.lastCard = cardId
      // 切换局面本身也要落盘，否则重开插件又跳回最近的局
      await writeBindings(store)
    }
    return { lastPick: store.lastPick, lastCard: store.lastCard }
  })

  handle(`${name}/characters`, async (args = {}) => {
    const card = String(args.card || '')
    if (!card) return { characters: [], error: '没有指定人物卡', games: [] }
    if (typeof ctx.tavern.readCardRaw !== 'function') return { characters: [], error: '当前 Tavern 不支持 readCardRaw', games: [] }

    // 一张卡能开好几局，每局的变量各走各的 —— 所以不能拿「当前正在玩的那局」凑数，
    // 必须落到这张卡自己的某一局。优先级：
    //   ① 面板上刚选的这局（args.gameId）—— 但要确认它真的属于这张卡
    //   ② 上一次在这张卡上选的局（存在 cast-bindings.json 里，重开插件还在）
    //   ③ 这张卡最近打开的一局
    const games = await gamesOf(card)
    const store = await loadBindings().catch(() => emptyBindings())
    const asked = textOf(args.gameId)
    const remembered = textOf((store.lastPick || {})[card])
    const picked = games.find(item => item.gameId && item.gameId === asked)
      || games.find(item => item.gameId && item.gameId === remembered)
      || games.filter(item => item.gameId).sort((a, b) => b.sortAt - a.sortAt)[0]
      || null
    const gameId = picked ? picked.gameId : ''
    const note = []
    if (asked && picked && picked.gameId !== asked) {
      note.push('你选的那一局不属于这张卡，已换成这张卡最近打开的一局')
    }
    if (!picked) {
      note.push(games.length
        ? '这张卡有 ' + games.length + ' 局，但都还没和局面接上（sessions.json 里缺记录），只能读卡里的初值'
        : '这张卡还没开过局，只能读卡里的初值')
    }

    // 卡里的初值 + 这一局的变量 + 上一轮的变量，用同一套扫描器全扫一遍。
    // 不认「NPC」这个容器名，也不只认「性别」这一个字段，换卡就不用改代码。
    const index = await peopleIndex({ gameId, cardId: card })
    const why = [index.why, note.join('；')].filter(Boolean).join('；')

    // 这张卡的角色素材里已经配好的声音。面板要拿它当初始值 ——
    // 以前面板只按性别猜「默认女 / 默认男」，于是重开面板选过的音色看起来全变回默认了。
    // 2.6.14：挪到临时角色之前 —— 临时角色也要带出已保存的音色（不然给「老太」存过音色、
    // 重开面板又变回（不配），看着像没存住）。
    const castList = picked ? await castAssetsOf(gameId).catch(() => []) : []
    const voiceIndex = new Map()
    for (const item of Array.isArray(castList) ? castList : []) {
      const nm = textOf(item && item.name)
      if (!nm) continue
      const voices = item && item.voices && typeof item.voices === 'object' ? item.voices : null
      const voice = voices ? textOf(voices[FULL_PROVIDER_ID]) : ''
      if (voice) voiceIndex.set(nm, voice)
    }
    const savedVoiceOf = (name) => {
      if (!name) return ''
      if (voiceIndex.has(name)) return voiceIndex.get(name)
      // 角色素材里存全名、台词里写短名（小云 / 小云·示例），两边互认
      if (name.length >= 2) {
        for (const [full, voice] of voiceIndex) {
          if (full.length >= 2 && (full.startsWith(name) || name.startsWith(full))) return voice
        }
      }
      return ''
    }

    // ---------- 正文里临时出现的人 ----------
    //
    // 「马尾的女孩」「学生」这种：模型只在正文的对白里这么写，变量里根本没给它们建条目，
    // 卡里、档案里也没有。以前面板里看不到这些人 —— 想给她们定个性别都没地方点，
    // 只能一直按「默认中性」念，听上去就是男声。
    // 所以把最近一层里出现、又不在任何一档里的说话人单列出来，让玩家能直接指定。
    const tempSpeakersOf = async (knownNames) => {
      if (!gameId) return []
      try {
        const loadedLines = await loadLines(gameId)
        const turns = (loadedLines && loadedLines.turns) || {}
        const keys = Object.keys(turns).map(Number).filter(n => Number.isFinite(n) && n > 0)
        if (!keys.length) return []
        const latest = Math.max(...keys)
        const spoken = Array.isArray(turns[String(latest)]) ? turns[String(latest)] : []
        const counts = new Map()
        for (const line of spoken) {
          const who = textOf(line && line.speaker)
          if (!who || who === '旁白' || knownNames.has(who)) continue
          counts.set(who, (counts.get(who) || 0) + 1)
        }
        return [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([name, count]) => {
            const guess = nameGenderHint(name)
            const voice = savedVoiceOf(name)
            return {
              name,
              guess,
              turn: latest,
              lines: count,
              // 2.6.14：临时角色也要认出角色素材里已经存过的音色，面板才能一打开就显示对
              voice,
              suggested: voice ? '' : (guess === '女' ? '默认女' : guess === '男' ? '默认男' : ''),
            }
          })
      } catch (error) {
        void error
        return []
      }
    }

    if (!index.list.length) {
      return {
        characters: [], temp: await tempSpeakersOf(new Set()),
        error: why || '这张卡和这一局都没读到角色',
        gameId, cardId: card, games, game: picked, turn: index.turn,
        binding: index.binding ? { people: index.binding.people || {}, updatedAt: Number(index.binding.updatedAt) || 0 } : null,
      }
    }

    const recommend = await loadRecommend()
    const characters = index.list.map(person => ({
      name: person.name,
      gender: person.gender,
      // 角色页里已经存下来的音色（空 = 还没配过，面板按性别给个建议）
      voice: savedVoiceOf(person.name),
      // 主角：变量的「主角 / 玩家 / 我」那一条。面板把他排在最上面并单独标色
      self: (person.keys || []).some(key => SELF_CONTAINER_FIELDS.includes(key)),
      // from 说「这个人最初是从哪认出来的」，layers 是「哪几档都见过他」
      from: person.from,
      layers: person.layers,
      present: person.present,
      keys: person.keys,
      // manual = 变量里没有、玩家手动补的；bound = 性别被玩家改过（压过变量）
      manual: Boolean(person.manual),
      bound: Boolean(person.bound),
      // 「本轮」= 只在这一次游玩的变量里、卡里没有、上一轮也没有
      fresh: person.layers.includes('live')
        && !person.layers.includes('prev')
        && !person.layers.includes('card'),
      // 变量里没写性别时，配音会退到「从称呼里读」（「马尾的女孩」这种）。
      // 面板把这条也显示出来，免得「面板写未知、实际念的是女声」看起来对不上。
      guess: person.gender ? '' : nameGenderHint(person.name),
      suggested: recommend[person.name] || (isFemale(person.gender) ? '默认女' : isMale(person.gender) ? '默认男' : ''),
    }))

    // 变量里查不到、只在正文里说话的人（临时角色）。已知的任何写法都不再重复列。
    const knownNames = new Set()
    for (const item of characters) {
      knownNames.add(item.name)
      for (const key of item.keys || []) knownNames.add(key)
    }
    const temp = await tempSpeakersOf(knownNames)

    return {
      characters,
      temp,
      games,
      game: picked,
      added: characters.filter(item => item.fresh).length,
      manual: index.manualCount || 0,
      binding: index.binding
        ? { people: index.binding.people || {}, updatedAt: Number(index.binding.updatedAt) || 0 }
        : null,
      gameId,
      cardId: card,
      turn: index.turn,
      live: index.read.live > 0,
      liveError: index.read.live > 0 ? '' : String(why || ''),
      read: index.read,
      why,
    }
  })

  // 人物卡列表
  handle(`${name}/cards`, async () => {
    if (typeof ctx.tavern.listCards !== 'function') return { cards: [], error: '当前 Tavern 不支持 listCards' }
    const cards = await ctx.tavern.listCards()
    return {
      cards: cards.map(card => ({
        id: card.id,
        name: card.name,
        fileName: card.fileName,
        error: card.error || '',
      })),
    }
  })

  // 一键把映射写进某张卡的角色素材
  handle(`${name}/assign`, async (args = {}) => {
    const card = String(args.card || '')
    if (!card) throw new Error('缺少 card')
    const mapping = args.mapping && typeof args.mapping === 'object' ? args.mapping : await loadRecommend()
    const applied = []
    const failed = []
    for (const [character, voice] of Object.entries(mapping)) {
      if (!voice) continue
      try {
        await ctx.tavern.setCastVoice({ card, name: character, provider: FULL_PROVIDER_ID, voice })
        applied.push({ name: character, voice })
      } catch {
        // 角色还没进素材库时，先建出来再写声音
        try {
          await ctx.tavern.setCastCharacter({ card, name: character })
          await ctx.tavern.setCastVoice({ card, name: character, provider: FULL_PROVIDER_ID, voice })
          applied.push({ name: character, voice, created: true })
        } catch (error) {
          failed.push({ name: character, error: String(error?.message || error) })
        }
      }
    }
    // 素材缓存 8 秒：清掉，面板保存后立刻能读回刚写进去的音色
    castAssetsCache.clear()
    return { applied, failed }
  })

  // ---------- 台词自标注（用来替代官方「对话头像」的标注） ----------
  //
  // 官方标注一开，每句台词都会被单独渲染成一行（头像 + 名字 + 情绪 + 朗读按钮，
  // 外加该句再跑一遍渲染），楼层一多就卡。而关掉对话头像，官方标注也一起停了。
  // 所以这里由插件自己标：结算段落能拿到本轮刚生成的正文，抽出台词列成编号清单；
  // 模型用 voice_cast_submit 回报说话人与情绪；结果落在插件的 lines/ 目录。
  // 客户端只读这份标注，给台词文本套一层纯标记，不建组件、不重跑渲染。

  // 同一轮里段落函数先跑、工具后跑，靠它把编号对应的台词原文递给 execute
  const pendingQuotes = new Map()
  const quoteKey = (gameId, turn) => String(gameId || '') + ' ' + String(turn || '')

  // 台词标注闸门（2.6.12）：默认开。视觉小说插件关掉显示、或关掉「显示」页的「台词标注」开关时，
  // 由它的前端 callHost('dsh-tavern-voice/annotate-gate', { on }) 通知这里 —— 关着时
  // voice-lines 段返回空串、voice_cast_submit 挂 enabledFor 不在工具清单里，一次模型往返都不花。
  // 只在内存里：单装配音（没装视觉小说）时没人来关，一直开着；宿主重启后也回到开着，
  // 视觉小说前端加载时会重新同步。
  let annotateGateOn = true

  ctx.tavern.settlementSection({
    name: 'voice-lines',
    text: (section) => {
      if (!annotateGateOn) return ''
      const body = section && typeof section.text === 'string' ? section.text : ''
      const quotes = extractQuotes(body)
      if (!quotes.length) return ''
      // 段序列一起存：自动朗读要连旁白一起念时，顺序只有这里能拿到
      pendingQuotes.set(quoteKey(section && section.gameId, section && section.turn), {
        quotes,
        segments: splitSegments(body),
      })
      if (pendingQuotes.size > 200) pendingQuotes.delete(pendingQuotes.keys().next().value)
      return buildSection({ text: body, characters: [] })
    },
  })

  ctx.tavern.settlementTool({
    name: 'voice_cast_submit',
    description: '标注本轮每句台词的说话人与情绪。本轮正文里出现过台词时必须调用一次：这是结算的第一步，单独一批提交（有配乐任务时同批带上 vn_audio_submit），等结果返回后再交 posture_submit 与 mvu_submit_update。mvu 一成功本轮即封盘，之后调用本工具会被拒绝，本层配音与在场名单全部丢失。',
    // 2.6.12：视觉小说关了显示 / 关了台词标注开关时，这个工具根本不出现在清单里
    enabledFor: () => annotateGateOn,
    parameters: {
      type: 'object',
      properties: {
        lines: {
          type: 'array',
          description: '按【本轮台词】的编号顺序给出判断，一句一项。',
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer', description: '台词编号，从 1 开始' },
              speaker: { type: 'string', description: '说话人的称呼；叙述、旁白或非人声一律写「旁白」' },
              emotion: { type: 'string', enum: EMOTIONS, description: '情绪，只能取这些值之一' },
            },
            required: ['index', 'speaker', 'emotion'],
          },
        },
        looks: {
          type: 'array',
          description: '可选（2.6.9）：只给本层正文里过场的临时路人填，每人一条；主角、重要角色和旁白不填，没有就不传或传空数组。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '正文里对这个人的称呼（和说话人写法一致）' },
              look: { type: 'string', description: '2~5 个短词，逗号隔开：身份、年龄（没写就不填）、种族（没提到就不填）、世界、照抄原词的区域' },
            },
            required: ['name', 'look'],
          },
        },
      },
      required: ['lines'],
    },
    execute: async ({ gameId, turn, arguments: args }) => {
      if (!annotateGateOn) return { ok: false, error: '本轮台词标注现在关着，不要调用。本轮其它内容照常交。' }
      const pending = pendingQuotes.get(quoteKey(gameId, turn)) || { quotes: [], segments: [] }
      const quoted = pending.quotes || []
      const raw = Array.isArray(args && args.lines) ? args.lines : []
      const lines = []
      for (const item of raw) {
        const index = Number(item && item.index)
        if (!Number.isInteger(index) || index < 1 || index > quoted.length) continue
        const speaker = textOf(item && item.speaker) || '旁白'
        const emotion = EMOTIONS.indexOf(String(item && item.emotion)) >= 0 ? String(item.emotion) : 'neutral'
        lines.push({ index, quote: quoted[index - 1], speaker, emotion })
      }
      if (!lines.length) return { ok: false, error: '没有可用的标注' }
      // 2.6.9：临时路人的样子线索（可选，给配套视觉插件挑路人立绘用）。
      // 先写它再写台词标注：视觉插件轮询 /cast-lines 一看到台词标注就要能同时拿到 looks，
      // 反过来的话可能正好卡在两次写之间，快照拿全后不再轮询，looks 就永远缺这一层。
      const looks = cleanLooks(args && args.looks)
      await writeTurnLooks(gameId, turn, looks)
      await writeTurnLines(gameId, turn, lines)

      // 段序列：把标回来的说话人与情绪填进台词段，旁白段原样留着
      const byIndex = new Map(lines.map(item => [item.index, item]))
      const segments = (pending.segments || [])
        .map((seg) => {
          if (!seg || seg.kind !== 'line') return seg
          const hit = byIndex.get(seg.index)
          return { ...seg, speaker: hit ? hit.speaker : '旁白', emotion: hit ? hit.emotion : 'neutral' }
        })
        .filter(Boolean)
      if (segments.length) await writeTurnSegments(gameId, turn, segments)

      // 提前合成：开关开着就在后台把这一层的语音先做好，之后点朗读立刻出声
      void warmAfterSettlement(gameId, turn, lines, segments)
      // next 是给模型看的下一步。结算文案在长上下文里会被稀释，工具返回值就摆在它眼前
      return {
        ok: true,
        saved: lines.length,
        segments: segments.length,
        looks: looks.length,
        next: '标注已保存。现在提交 posture_submit，最后提交 mvu_submit_update。不要回头再调本工具。',
      }
    },
  })

  // 这一轮结算完了 —— 变量终于能读了。这是「配音在 T2 就开念、变量到 T4 才有」
  // 那道缝的补法：一结算就把人物缓存作废、重新扫一遍，顺手写进这一局的人物档案。
  // 于是同一层后面的句子、以及之后所有楼层，新 NPC 的性别就都是准的了。
  if (typeof ctx.tavern.onTurnSettled === 'function') {
    ctx.tavern.onTurnSettled(async (payload) => {
      try {
        const gameId = textOf(payload && payload.gameId)
        const turn = Number(payload && payload.turn) || 0
        if (!gameId) return
        lastGameId = gameId
        dropPeopleCache(gameId)
        const found = await peopleIndex({ gameId }).catch(() => null)
        if (!found) return
        // 结算完还是一个人都读不到 → 这局根本没有变量，以后别再为它等结算了
        if (!found.read.live && !found.read.prev) noVarGames.add(gameId)
        else noVarGames.delete(gameId)
        noteResolve({
          at: new Date().toISOString(),
          stage: 'settle',
          gameId,
          turn,
          read: found.read,
          people: found.list.length,
          why: found.why,
        })
      } catch (error) { void error }
    })
  }

  /** 台词标注总闸（2.6.12）：视觉小说前端同步「现在该不该标」；不带 on 只读 */
  handle(`${name}/annotate-gate`, async (args = {}) => {
    if (args && args.on !== undefined) annotateGateOn = args.on === true
    return { ok: true, on: annotateGateOn }
  })

  handle(`${name}/cast-lines`, async (args = {}) => {
    const asked = String(args.gameId || '')
    // 界面把页面上真实存在的轮号一起发过来：局号对不上时靠它认出该读哪份标注
    const wanted = Array.isArray(args.turns) ? args.turns.map(item => String(item)) : []
    if (!asked && !wanted.length) return { turns: {}, segments: {}, gameId: '', source: 'empty' }
    // 正文一起发过来：轮号撞车时（两个局都有第 3 层），靠「这些台词能不能在这段正文里找到」
    // 认出真正的那一份。不传就退回老规矩（轮号 → 修改时间），见 cast-lines.mjs 的 fitAgainst。
    const loaded = await loadLines(asked, wanted, String(args.text || ''))
    const turns = loaded.turns || {}
    // 结算那侧用的局号和界面手里的有时不是同一个。把真正读到文件的那个 id 回出去，
    // 界面后面合成 / 朗读都用这个，角色页配的音色才查得到（不然会按男女兜底）。
    const realId = loaded.file ? String(loaded.file).replace(/\.json$/, '') : asked
    const allSegments = await readSegments(realId).catch(() => ({}))
    // 临时路人样子线索（2.6.9）：跟台词标注同一份局号；老版本没有这个文件 → 空对象
    const allLooks = await readLooks(realId).catch(() => ({}))
    if (args.turn !== undefined && args.turn !== null) {
      const one = String(args.turn)
      return {
        turns: { [one]: turns[one] || [] },
        segments: { [one]: allSegments[one] || [] },
        looks: { [one]: allLooks[one] || [] },
        gameId: realId,
        source: loaded.source,
        file: loaded.file,
        // 这份标注最后改动的时间。界面靠它判断「这层是刚生成的还是存档里本来就有的」
        updatedAt: Number(loaded.updatedAt) || 0,
      }
    }
    return {
      turns,
      segments: allSegments,
      looks: allLooks,
      gameId: realId,
      source: loaded.source,
      file: loaded.file,
      updatedAt: Number(loaded.updatedAt) || 0,
    }
  })

  // 排障通道：界面把自己看到的东西回传，落盘后可以从文件里读，不用开控制台
  handle(`${name}/voice-debug`, async (args = {}) => {
    const payload = args && typeof args === 'object' ? args : {}
    if (payload.clear === true) await writeDebug({ stage: 'log-cleared', clear: true })
    else await writeDebug(payload)
    return { ok: true }
  })

  /**
   * 单句的缓存指纹：speak-line 用它查缓存，「这句合成过没有」也用它判断，两处必须一致。
   * voice 要传**最终解析出来的那个声音**（默认男 / 默认女…），不能传角色页里的「自动」，
   * 否则同一个「自动」会对应好几种实际音色，旧的女声会被一直命中。
   * clone 传克隆参考音频的名字（没走克隆就空），这样在「克隆」页开关一下也能立刻生效。
   */
  function lineKey({ text, speaker, emotion, narration, gameId, voice, clone, config }) {
    return createHash('sha256').update(JSON.stringify([
      'line', text, speaker, emotion, narration, gameId, voice, clone || '',
      config.model, config.baseUrl, config.seed, config.temperature, config.guidanceScale,
      JSON.stringify(config.customVoices || {}),
    ])).digest('hex')
  }

  /** 最近合成过的句子（报表用）：谁、什么情绪、用什么声音、花了多久 */
  const synthLog = []
  function noteSynth(record) {
    synthLog.push(record)
    if (synthLog.length > 400) synthLog.shift()
  }

  /**
   * 「这句用了什么声音、为什么」的流水：官方整段朗读和后台预热不经过插件的前端，
   * 只能在这里记。落盘到 <data>\lines\_resolve.json（data = 插件目录往上两级），
   * 排障时直接读文件，不用开控制台。
   * 写盘做了节流（1.5 秒最多一次），整层几十句也不会拖慢合成。
   */
  const resolveLog = []
  let resolveLogAt = 0
  let resolveLogBusy = false
  function noteResolve(row) {
    resolveLog.push(row)
    if (resolveLog.length > 300) resolveLog.shift()
    if (resolveLogBusy || Date.now() - resolveLogAt < 1500) return
    const root = dataRoot()
    if (!root) return
    resolveLogAt = Date.now()
    resolveLogBusy = true
    writeFile(join(root, 'lines', '_resolve.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      rows: resolveLog.slice(-200),
    }, null, 1))
      .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（index.mjs:4134）：', __err) })
      .then(() => { resolveLogBusy = false })
  }

  /**
   * 合成一句话。`speak-line` 和「提前合成」都走这一段 —— 这是「预热完了朗读还要再合成一遍」
   * 的根治办法：以前预热走宿主的 synthesizeSpeech、缓存键由宿主算，逐句朗读走插件自己的
   * 缓存键，两边永远对不上，于是预热白跑、每翻一页都重新合成。现在只有一个写入口、
   * 一个读入口，预热过的句子朗读时必定命中。
   *
   * options.markSpeak：预热自己合成时要传 false。那句「有人正等着听就让一让」原本是给
   * 前台朗读用的，预热如果也标记，就会一直给自己让路，整批合成卡成一条直线。
   */
  async function synthOne(args = {}, options = {}) {
    const text = textOf(args.text)
    if (!text) throw new Error('没有要朗读的台词')
    // 总开关：关了就不合成。前端已经先拦了一道，这里是兜底 —— 别的插件直接
    // callHost 过来（视觉小说的逐句朗读就是），不经过任何前端判断。
    // 抛错比返回空音频好：宿主 speak 会 catch 成 false，界面能显示「这句没读出来」。
    if ((await loadConfig()).enabled === false) {
      throw new Error('配音插件已停用（设置 → 配音 → 最上面的总开关）')
    }
    const speaker = textOf(args.speaker)
    const emotion = EMOTIONS.indexOf(String(args.emotion)) >= 0 ? String(args.emotion) : 'neutral'
    // 旁白：没说话人、说话人写「旁白」，或者调用方直接指明是旁白，都算。
    // 旁白的声音不在角色页配，走 Tavern 的「旁白声音」设置（或 音色\旁白.wav 克隆）。
    const narration = args.narration === true || !speaker || speaker === '旁白'
    const gameId = textOf(args.gameId) || lastGameId
    // 这是「马上要听」的请求，让后台预热先避一避
    if (options.markSpeak !== false) lastSpeakAt = Date.now()

    // 和官方整段朗读共用 data/speech-cache：同一句、同一角色、同一套参数只合成一次。
    // 这里就把声音解析定下来：克隆 ＞ 角色页 ＞ 音色库 ＞ 性别兜底 ＞ 中性。
    // 以前这里只读角色页，存的指纹是「空」，实际念的是默认女→ 换性别 / 换音色都可能命中旧文件。
    const config = await loadConfig()
    const turnNo = Number(args.turn) || 0
    // 新出场的人：先给它一点时间结算，别一上来就按中性念
    const probe = narration
      ? { gender: '', from: '', waited: 0, settle: '', why: '' }
      : await recognize(gameId, speaker, turnNo, config)
    const pick = await resolveLineVoice(gameId, speaker, narration, config)
    // 查不到性别 / 等过结算的，单独记一条：以后看「这层怎么念的」能一眼看到原因
    if (!narration && (!probe.gender || probe.waited > 0)) {
      try {
        const index = await peopleIndex({ gameId }).catch(() => null)
        noteResolve({
          at: new Date().toISOString(),
          stage: 'line',
          speaker,
          turn: turnNo,
          gameId,
          voice: pick.voice,
          source: pick.source,
          gender: probe.gender || pick.gender,
          genderFrom: probe.from,
          waited: probe.waited,
          settle: probe.settle,
          why: probe.why,
          read: index ? index.read : null,
          peopleWhy: index ? index.why : '',
        })
      } catch (error) { void error }
    }
    const voice = pick.voice
    const clone = pick.cloneOn ? pick.clone : ''
    // 指纹里带上音色相关的参数，换模型 / 换音色 / 换情绪都会自然落到新文件。
    const key = lineKey({ text, speaker, emotion, narration, gameId, voice, clone, config })
    const file = speechCacheFile(key)
    const startedAt = Date.now()
    const tag = { voice, source: pick.source, gender: pick.gender, cloneOn: pick.cloneOn }
    if (file) {
      const hit = await readFile(file).catch(() => null)
      if (hit && hit.length) {
        noteSynth({ at: startedAt, gameId, turn: Number(args.turn) || 0, index: Number(args.index) || 0, speaker, emotion, voice, narration, ms: 0, cached: true, text, ...tag })
        return { mediaType: 'audio/wav', data: hit, cached: true, ms: 0, voice, source: pick.source, narration, key }
      }
    }

    const result = await synthesize({
      text,
      speaker,
      voice,
      emotion,
      narration,
      gameId,
    })
    const data = result && result.data ? result.data : null
    if (data && file) await writeFile(file, data).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（index.mjs:4221）：', __err) })
    const ms = Date.now() - startedAt
    noteSynth({ at: startedAt, gameId, turn: Number(args.turn) || 0, index: Number(args.index) || 0, speaker, emotion, voice, narration, ms, cached: false, text, ...tag })
    return { mediaType: (result && result.mediaType) || 'audio/wav', data: data ? Buffer.from(data) : null, cached: false, ms, voice, source: pick.source, narration, key }
  }

  handle(`${name}/speak-line`, async (args = {}) => {
    const config = await loadConfig()
    const speaker = textOf(args.speaker)
    const narration = args.narration === true || !speaker || speaker === '旁白'
    // 旁白念不念，唯一开关就是设置页那个「连旁白一起念」。关着就直接说「跳过」：
    // 不合成、不写缓存、不占显卡。视觉小说的逐句朗读和预热都不必各自再写一遍判断 ——
    // 之前两边各判一次、还都判错了（旁白照样合成），根因就是判断散在调用方。
    if (shouldSkipNarration(narration, config)) return { skipped: 'narration-off', narration: true }
    const one = await synthOne(args)
    if (!one || !one.data || !one.data.length) throw new Error('配音渠道没有返回音频')
    return {
      mediaType: one.mediaType,
      data: one.data.toString('base64'),
      cached: one.cached,
      ms: one.ms,
      voice: one.voice,
      source: one.source,
      narration,
    }
  })

  // ---------- 这一层到底会怎么念（判定记录） ----------
  // 每句：谁、什么情绪、用哪个音色、这个音色是哪来的（角色页配的 / 按性别兜底 / 没有性别只能吃模型默认）、
  // 有没有缓存、上次合成花了多久。玩家问「为什么这个男的是女声」时看这个就够。

  async function voiceReportFor(gameId, turn, withReport) {
    const loaded = await loadLines(gameId, [String(turn)])
    const realId = loaded.file ? String(loaded.file).replace(/\.json$/, '') : gameId
    const turns = loaded.turns || {}
    const segments = await readSegments(realId).catch(() => ({}))
    const config = await loadConfig()
    const withNarration = config.readNarration === true
    const list = buildWarmList(turns[String(turn)] || [], segments[String(turn)] || [], withNarration)
    const items = []
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i]
      // 和真正合成时用的是同一套判断（克隆 ＞ 角色页 ＞ 音色库 ＞ 性别 ＞ 中性）
      const pick = await resolveLineVoice(realId, item.speaker, item.narration, config)
      const voice = pick.voice
      const used = item.narration ? '旁白设置' : voice
      const source = pick.source
      const gender = item.narration ? '' : pick.gender
      const clone = pick.cloneOn ? pick.clone : ''
      const key = lineKey({ text: item.text, speaker: item.speaker, emotion: item.emotion, narration: item.narration, gameId: realId, voice, clone, config })
      const file = speechCacheFile(key)
      const cached = file ? await stat(file).then(info => info.isFile() && info.size > 0).catch(() => false) : false
      let log = null
      for (let k = synthLog.length - 1; k >= 0; k -= 1) {
        const row = synthLog[k]
        if (row.turn === turn && row.text === item.text) { log = row; break }
      }
      items.push({
        index: i + 1,
        speaker: item.speaker || '（旁白）',
        emotion: item.emotion,
        voice: used,
        source,
        gender,
        genderFrom: pick.genderFrom || '',
        clone: clone || '',
        cached,
        ms: log ? Number(log.ms) || 0 : null,
        text: item.text.length > 24 ? item.text.slice(0, 24) + '…' : item.text,
      })
    }
    const bySource = {}
    let cachedCount = 0
    let msSum = 0
    let msCount = 0
    let msMax = 0
    let state = null
    if (typeof ctx.tavern.getTurnState === 'function') {
      const got = await ctx.tavern.getTurnState({ gameId: realId }).catch(() => null)
      if (got) state = { turn: Number(got.turn) || 0, settled: got.settled === true, busy: got.busy === true }
    }
    const people = await peopleIndex({ gameId: realId }).catch(() => null)
    for (const item of items) {
      bySource[item.source] = (bySource[item.source] || 0) + 1
      if (item.cached) cachedCount += 1
      if (item.ms) { msSum += item.ms; msCount += 1; msMax = Math.max(msMax, item.ms) }
    }
    const report = {
      at: new Date().toISOString(),
      gameId: realId,
      turn,
      withNarration,
      total: items.length,
      cached: cachedCount,
      sources: bySource,
      avgMs: msCount ? Math.round(msSum / msCount) : 0,
      maxMs: msMax,
      timed: msCount,
      // 这一轮结算了没有：没结算时，新出场的人必然查不到性别 —— 报表里直接说清楚，
      // 省得再去猜「到底是没这个角色，还是变量还没到」。
      settle: state,
      people: people ? { read: people.read, total: people.list.length, why: people.why } : null,
      items,
    }
    if (withReport) {
      const root = dataRoot()
      if (root) {
        try { await writeFile(join(root, 'lines', '_voice-report.json'), JSON.stringify(report, null, 2)) } catch (error) { void error }
      }
    }
    return report
  }

  handle(`${name}/voice-report`, async (args = {}) => {
    const gameId = textOf(args.gameId) || lastGameId
    const turn = Number(args.turn) || 0
    if (!gameId || !turn) return { ok: false, error: '缺少局号或轮号' }
    try {
      const report = await voiceReportFor(gameId, turn, true)
      return { ok: true, report }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  })

  // 楼层按钮上的「已缓存 12/18」：只查缓存文件在不在，不合成
  handle(`${name}/line-cache`, async (args = {}) => {
    const gameId = textOf(args.gameId) || lastGameId
    const wanted = Array.isArray(args.turns) ? args.turns.map(item => String(item)).slice(0, 40) : []
    if (!gameId || !wanted.length) return { counts: {} }
    const loaded = await loadLines(gameId, wanted)
    const realId = loaded.file ? String(loaded.file).replace(/\.json$/, '') : gameId
    const turns = loaded.turns || {}
    const segments = await readSegments(realId).catch(() => ({}))
    const config = await loadConfig()
    const withNarration = config.readNarration === true
    const counts = {}
    // 一层几十句大半是同几个人说的：声音解析（查克隆参考音频 / 角色页 / 性别）按说话人记一次，
    // 别一句查一遍。前端正在念的这一层会隔几秒来问一次缓存数，这里快一点不拖页面。
    const voiceMemo = new Map()
    const pickOf = async (speaker, narration) => {
      const memoKey = narration ? '\u0000旁白' : String(speaker || '')
      if (!voiceMemo.has(memoKey)) voiceMemo.set(memoKey, await resolveLineVoice(realId, speaker, narration, config))
      return voiceMemo.get(memoKey)
    }
    for (const turn of wanted) {
      const list = buildWarmList(turns[turn] || [], segments[turn] || [], withNarration)
      let cached = 0
      for (const item of list) {
        const pick = await pickOf(item.speaker, item.narration)
        const key = lineKey({
          text: item.text, speaker: item.speaker, emotion: item.emotion, narration: item.narration,
          gameId: realId, voice: pick.voice, clone: pick.cloneOn ? pick.clone : '', config,
        })
        const file = speechCacheFile(key)
        if (file && await stat(file).then(info => info.size > 0).catch(() => false)) cached += 1
      }
      counts[turn] = { total: list.length, cached }
    }
    return { counts, gameId: realId }
  })

  // 背景音乐：扫 assets/bgm/，按「情绪组」分组，交给浏览器侧的 playMusic 去播。
  //
  // 组名认两种写法：
  //   bgm/happy1.ogg  bgm/happy2.ogg  → happy 组（文件名去掉结尾数字）
  //   bgm/主题.ogg                    → 没有数字，落进「默认」
  // 想加「开心 9 首」就往目录里丢 happy3.ogg … happy9.ogg，不用改代码。
  //
  // 挑曲顺序：请求的组 → 默认组 → 随便一首。一组都没有就返回 null，不出声。
  // 启动时探一次服务，没开就在日志里说清楚，别等玩家点了才发现
  loadConfig()
    .then(probeServer)
    .then(result => console.info('[dsh-tavern-voice]', result))
    .catch(error => console.warn('[dsh-tavern-voice] 启动检查失败:', error?.message || error))
}
