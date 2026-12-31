/* dsh-tavern-voice 浏览器半边。
 *
 * 两件事：
 *   1. 侧栏底部加一个「配音」入口，尽量排在「本地生图」上面
 *   2. 点开后是配音控制台：服务状态 / 7 个音色试听 / 一键把音色写进角色素材
 *
 * 真正的合成在宿主侧（index.mjs 的 speechProvider 与 handle），
 * 这里只通过 tavernUi.callHost 调它。接口拿不到时安静降级，绝不在启动阶段抛错。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tavern-voice',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'dsh-tavern-voice'
    const OPEN_EVENT = 'dsh-tavern-voice:open-console'
    /** apply 里填上，组件通过它调宿主 */
    let host = null

    /** apply 里填上，舞台组件用它调 playMusic / assetUrl */
    let tavernUiRef = null

    function uiNow() {
      return tavernUiRef
    }

    // ---------- 台词朗读（替代官方「对话头像」） ----------
    //
    // 官方对话头像把每句台词渲染成独立一行（头像 + 名字 + 情绪 + 朗读按钮，还要把这句
    // 再渲染一遍），楼层一多就卡。关掉它之后正文是整块渲染的，这里只读插件自己的标注，
    // 给台词文本套一层 span —— 纯标记，不建组件、不重跑渲染 —— 点一下就朗读。
    // 全程只挂一个事件委托，不逐句挂监听，也不监听滚动。

    const LINES_ON_KEY = 'dsh-tavern-voice-lines-on'
    /**
     * 情绪的中文说法。标注里存的是 ST 的那 28 个英文键（annoyance / amusement…），
     * 面板上给用户看的时候一律翻成中文——英文键只在文件和接口里流通。
     * 这张表跟视觉小说插件那份保持一致，两边说法才不会打架。
     */
    const EMOTION_LABEL = {
      admiration: '钦佩', amusement: '逗乐', anger: '生气', annoyance: '烦躁', approval: '赞同',
      caring: '关心', confusion: '困惑', curiosity: '好奇', desire: '渴望', disappointment: '失望',
      disapproval: '不满', disgust: '嫌弃', embarrassment: '害羞', excitement: '兴奋', fear: '害怕',
      gratitude: '感激', grief: '悲痛', joy: '开心', love: '爱慕', nervousness: '紧张',
      neutral: '平静', optimism: '期待', pride: '得意', realization: '恍然', relief: '释然',
      remorse: '懊悔', sadness: '难过', surprise: '惊讶',
    }
    const emotionText = (value) => EMOTION_LABEL[String(value || '').trim()] || String(value || '').trim() || '平静'
    const LINE_CLASS = 'dsh-voice-line'
    const WRAPPED_ATTR = 'data-dsh-voice-wrapped'

    function voiceLinesOn() {
      try { return window.localStorage.getItem(LINES_ON_KEY) !== '0' } catch { return true }
    }

    function setVoiceLinesOn(on) {
      try { window.localStorage.setItem(LINES_ON_KEY, on ? '1' : '0') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:64）：', __err) }
      if (!on) clearVoiceLines()
      else void refreshVoiceLines()
    }

    let linesCache = { gameId: '', turns: {} }
    let lineAudio = null
    /** 服务端真正存标注用的局号。界面手里的有时和它不是同一个，合成 / 朗读都用这个 */
    let realGameId = ''
    /** 整层的段序列：{ [turn]: [{ kind:'line'|'narration', text, speaker, emotion }] } */
    let segmentCache = {}
    // ---- 整层自动朗读 ----
    let autoToken = 0
    let autoAudio = null
    /** 这一轮是不是被浏览器拦了自动播放。拦了就把「试过」清掉，等用户点一下页面重来 */
    let autoBlocked = false
    /** 已经自动念过的楼层，避免刷新 / 翻页时念第二遍 */
    const autoDone = new Set()
    /**
     * 本次启动里已经「试过」的楼层（只活在内存里，重开 DSH 就清空）。
     * 用户的要求是：一进对话，最新那层就该有声音。所以「这层以前念过」不再拦人，
     * 只在同一次运行里拦——不然每 3 秒一次的轮询会把同一层念个没完。
     */
    const bootTried = new Set()
    /** 第一次读到标注时的最新层号：只念比它更新的层，重开 DSH 不会突然念起旧楼层 */
    const autoBaseline = new Map()
    /** 这份标注最后改动的时间：用来判断最新那层是不是刚生成的 */
    let linesUpdatedAt = 0
    /** 上次刷新时的「标注 + 楼层」指纹。没变就不必重新包一遍台词，省开销 */
    let lastStamp = ''
    /** 上次一共包成功几句。用来发现「标记被 React 冲掉了」 */
    let lastHit = 0
    /** 上次强制重包的时间：冲掉了才补，别每轮都补 */
    let lastRepackAt = 0
    /** 上一条 auto-skip 日志的指纹：轮询每 3 秒一条会把 80 条上限冲满，改成就变才记 */
    let lastSkipNote = ''

    // ---- 念过的层（跨重启记住，避免重开后又念一遍） ----
    const AUTO_DONE_KEY = 'dsh-tavern-voice-auto-done'
    const AUTO_LAST_KEY = 'dsh-tavern-voice-auto-last'

    function rememberedDone() {
      try {
        const list = JSON.parse(window.localStorage.getItem(AUTO_DONE_KEY) || '[]')
        return Array.isArray(list) ? list : []
      } catch { return [] }
    }

    function rememberDone(mark) {
      try {
        const list = rememberedDone().filter(item => item !== mark)
        list.push(mark)
        window.localStorage.setItem(AUTO_DONE_KEY, JSON.stringify(list.slice(-40)))
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:117）：', __err) }
    }

    /** 这个局号上次念到的是第几层。null = 从没念过 */
    function lastAutoTurn(gameId) {
      try {
        const map = JSON.parse(window.localStorage.getItem(AUTO_LAST_KEY) || '{}')
        const value = Number(map && map[gameId])
        return Number.isFinite(value) && value > 0 ? value : null
      } catch { return null }
    }

    function setLastAutoTurn(gameId, turn) {
      try {
        const map = JSON.parse(window.localStorage.getItem(AUTO_LAST_KEY) || '{}')
        map[String(gameId)] = Number(turn) || 0
        window.localStorage.setItem(AUTO_LAST_KEY, JSON.stringify(map))
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:134）：', __err) }
    }

    function clearSpeaking() {
      const spans = document.querySelectorAll('.' + LINE_CLASS + '.is-speaking')
      for (const el of spans) el.classList.remove('is-speaking')
    }

    /** 停掉正在自动念的那一段。换层、手动点读、关开关都要先停 */
    function stopAuto() {
      autoToken += 1
      playingTurn = 0
      if (autoAudio) {
        try { autoAudio.pause() } catch (error) { void error }
        autoAudio = null
      }
      if (lineAudio) {
        try { lineAudio.pause() } catch (error) { void error }
      }
      clearSpeaking()
      // 停掉时把进度行也收掉，不然会一直挂着「7/50」
      const bars = document.querySelectorAll('[' + PROGRESS_ATTR + ']')
      for (const bar of bars) { if (bar.parentNode) bar.parentNode.removeChild(bar) }
    }

    /** 念到哪一句就把那句标亮 */
    function markSpeaking(text, on) {
      const spans = document.querySelectorAll('.' + LINE_CLASS)
      for (const el of spans) {
        if (el.getAttribute('data-voice-text') !== text) continue
        if (on) el.classList.add('is-speaking')
        else el.classList.remove('is-speaking')
      }
    }

    function installLineStyles() {
      if (document.getElementById('dsh-voice-line-style')) return
      const style = document.createElement('style')
      style.id = 'dsh-voice-line-style'
      style.textContent = [
        // 常驻可见：淡橙底 + 下方一条细线，句尾一个小喇叭。不用悬停才发现得了。
        '.' + LINE_CLASS + ' { cursor: pointer; border-radius: 3px; background: rgba(255,150,60,.13); box-shadow: inset 0 -1px 0 rgba(255,150,60,.5); }',
        '.' + LINE_CLASS + '::after { content: "🔊"; font-size: 10px; opacity: .55; margin-left: 3px; vertical-align: super; }',
        '.' + LINE_CLASS + ':hover { background: rgba(255,150,60,.32); }',
        '.' + LINE_CLASS + ':hover::after { opacity: 1; }',
        '.' + LINE_CLASS + '.is-speaking { background: rgba(255,150,60,.5); }',
        // 楼层下方的配音进度：橙色是生成中，绿色是这一层念完了
        '.' + PROGRESS_CLASS + ' { margin: 6px 0 2px; font-size: 12px; color: #f0a35e; letter-spacing: .3px; }',
        '.' + PROGRESS_CLASS + '.is-done { color: #6cc48a; }',
      ].join('\n')
      document.head.appendChild(style)
    }

    /** 去掉空白与标点。正文渲染后标点可能被正则改写，宽松比对要靠它 */
    function normalizeMap(text) {
      const chars = []
      const map = []
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]
        if (/[\s\p{P}\p{S}\p{C}]/u.test(ch)) continue
        chars.push(ch)
        map.push(i)
      }
      return { norm: chars.join(''), map }
    }

    /**
     * 这个元素现在是不是「看得见」。
     *
     * 宿主渲染正文时是**两份**：`props.children`（原生 markdown）和
     * `div.mes_text.dsh-tavern-script-layer`（脚本层），由层自己切换显示，
     * React 从来不设 hidden。所以同一句话在 DOM 里有两个副本，看不见的那份也有。
     * 不做可见性判断的话，标记会被包进看不见的那份里 —— 字数算对了、喇叭一个不显。
     */
    function isVisibleNode(node) {
      try {
        const el = node && node.nodeType === 1 ? node : (node && node.parentElement)
        if (!el || !el.isConnected) return false
        // getClientRects 对 display:none 返回空；SR 里真正被折叠的正文也走这条
        return el.getClientRects().length > 0
      } catch (error) { return true }
    }

    /** 收集一个楼层里的文本节点，以及各自在整段文字中的起始位置 */
    function textNodesOf(row, options) {
      const visibleOnly = Boolean(options && options.visibleOnly)
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement
          if (parent && parent.closest && parent.closest('.' + LINE_CLASS)) return NodeFilter.FILTER_REJECT
          if (visibleOnly && !isVisibleNode(parent)) return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_ACCEPT
        },
      })
      const nodes = []
      const offsets = []
      const parts = []
      let at = 0
      let current = walker.nextNode()
      while (current) {
        nodes.push(current)
        offsets.push(at)
        parts.push(current.nodeValue)
        at += current.nodeValue.length
        current = walker.nextNode()
      }
      return { nodes, offsets, text: parts.join('') }
    }

    function nodeIndexAt(offsets, pos) {
      let lo = 0
      let hi = offsets.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (offsets[mid] <= pos) lo = mid
        else hi = mid - 1
      }
      return lo
    }

    /** 在楼层正文里定位一句台词。先精确，再退到「忽略标点空白」 */
    function findQuote(row, quote, options) {
      const { nodes, offsets, text } = textNodesOf(row, options)
      const at = text.indexOf(quote)
      if (at >= 0) return { nodes, offsets, start: at, end: at + quote.length, loose: false }
      const src = normalizeMap(text)
      const dst = normalizeMap(quote)
      if (!dst.norm) return null
      const k = src.norm.indexOf(dst.norm)
      if (k < 0) return null
      return { nodes, offsets, start: src.map[k], end: src.map[k + dst.norm.length - 1] + 1, loose: true }
    }

    /** 把 [start,end) 套进标记。整句只出一个标记：跨文本节点时用 Range 整段搬进去 */
    function wrapRange(found, line, quote) {
      const { nodes, offsets, start, end } = found
      const a = nodeIndexAt(offsets, start)
      const b = nodeIndexAt(offsets, end - 1)
      const first = nodes[a]
      const last = nodes[b]
      if (!first || !last || !first.parentNode) return 0
      const span = document.createElement('span')
      span.className = LINE_CLASS
      span.setAttribute('data-voice-text', quote)
      span.setAttribute('data-voice-speaker', String((line && line.speaker) || ''))
      span.setAttribute('data-voice-emotion', String((line && line.emotion) || 'neutral'))
      try {
        const range = document.createRange()
        range.setStart(first, start - offsets[a])
        range.setEnd(last, end - offsets[b])
        const moved = range.extractContents()
        span.appendChild(moved)
        range.insertNode(span)
        return 1
      } catch {
        // 极少数情况下搬不动，退回分段包裹：点哪一段都能念完整这句
        let made = 0
        for (let i = a; i <= b; i += 1) {
          const node = nodes[i]
          if (!node || !node.parentNode) continue
          const head = Math.max(0, start - offsets[i])
          const tail = Math.min(node.nodeValue.length, end - offsets[i])
          if (tail <= head) continue
          let target = node
          if (head > 0) target = node.splitText(head)
          if (target.nodeValue.length > tail - head) target.splitText(tail - head)
          const piece = span.cloneNode(false)
          target.parentNode.insertBefore(piece, target)
          piece.appendChild(target)
          made += 1
        }
        return made
      }
    }

    /** 这句为什么没匹配上？把楼层里对应位置的真实文字抓一小段写进日志，好对症 */
    function missSnippet(row, quote, knownText) {
      try {
        // 调用方手里通常已经有整段文字了，别再为一句诊断重建一次遍历器
        const text = typeof knownText === 'string' ? knownText : textNodesOf(row, { visibleOnly: true }).text
        const head = String(quote || '').slice(0, 4)
        const at = head ? text.indexOf(head) : -1
        if (at >= 0) return text.slice(Math.max(0, at - 6), at + 40).replace(/\s+/g, ' ')
        return '楼层文字 ' + text.length + ' 字，找不到开头「' + head + '」'
      } catch { return '' }
    }

    /**
     * 这一层的正文到底在哪个元素上。
     *
     * 宿主把一层消息拆成很多「行」（正文、思考过程、生图小卡、动作条），它们都带
     * data-chat-turn。以前拿这些行逐个套台词，结果 16 字的小卡去背几千字的台词，
     * 一条都套不上 —— 页面上一个喇叭都没有，就是这么来的。
     * 现在按轮号分组，每组里挑「看得见、字最多」的那个当正文容器。
     */
    /** 这个节点里装着哪些轮（它自己带的轮号 + 后代带 data-chat-turn 的） */
    function turnsInside(node) {
      const set = new Set()
      if (!node) return set
      try {
        const own = node.getAttribute && node.getAttribute('data-chat-turn')
        if (own) set.add(String(own))
        const list = node.querySelectorAll ? node.querySelectorAll('[data-chat-turn]') : []
        for (const one of list) set.add(String(one.getAttribute('data-chat-turn')))
      } catch (error) { void error }
      return set
    }

    /**
     * 这个节点能不能当「某一层的正文」：它不许包着**别的**轮。
     *
     * 踩过的坑（2026-11-23）：往上找两级碰运气，碰到「整列对话区」那种大容器——
     * 它一次装下第 1~14 轮，于是每一层都被挑成同一个 div（诊断里 12 个 turn 的
     * cls 全是 xz4KEq_column、len 全是 3797）。结果每层都拿整列的文字去套自己那几句，
     * 套不上，全靠整页兜底捡回零星几句 —— 表现就是「整页只有几个喇叭」。
     * 正文容器天然只属于一轮，用「里面有没有别人的轮号」这条就能精确排除。
     */
    function onlyThisTurn(node, turn) {
      const inside = turnsInside(node)
      if (!inside.size) return true
      for (const one of inside) if (one !== turn) return false
      return true
    }

    function turnCandidates(rows) {
      const groups = new Map()
      for (const row of rows) {
        const turn = String(row.getAttribute('data-chat-turn') || '')
        if (!turn) continue
        const list = groups.get(turn) || []
        if (!list.includes(row)) list.push(row)
        // 正文有时套在更外层带 chat 记号的外壳里，往上两级都算候选
        let node = row.parentElement
        for (let depth = 0; depth < 2 && node; depth += 1) {
          if (hasChatMark(node) && !list.includes(node)) list.push(node)
          node = node.parentElement
        }
        groups.set(turn, list)
      }
      const out = []
      const used = new Set()
      for (const [turn, list] of groups) {
        // 先剔掉「包着别人」的容器，再剔掉已经分给别层的节点：一个容器只能当一层的正文
        const usable = list.filter(node => !used.has(node) && onlyThisTurn(node, turn))
        // 正文一定是「字最多」的那几个之一，先粗排再对前几个算可见长度
        const top = usable
          .map(node => ({ node, rough: String(node.textContent || '').length }))
          .sort((a, b) => b.rough - a.rough)
          .slice(0, 3)
        let best = null
        let bestLen = 0
        for (const item of top) {
          const len = textLen(item.node, { visibleOnly: true })
          if (len > bestLen) { bestLen = len; best = item.node }
        }
        if (best) {
          used.add(best)
          out.push({
            turn,
            node: best,
            len: bestLen,
            tag: String(best.tagName || '').toLowerCase(),
            cls: String(best.className || '').slice(0, 40),
          })
        }
      }
      return out
    }

    /** 把某个楼层里被标注到的台词文本套上标记 */
    function wrapTurn(row, lines, options) {
      const out = { hit: 0, missed: [] }
      if (!lines || !lines.length || !row.parentNode) return out
      const visible = { visibleOnly: true }
      // 标记里存一份「这一层文字长什么样」的指纹。只是布尔值的话，
      // 楼层被重写 / 回退后文字换了，标记还在，这一层就永远拿不到新标记（喇叭一直不出现）。
      // 指纹按**看得见的正文**算：视觉小说切换显示层时 textContent 一个字都不变，
      // 但看得见的那一份换了，拿 textContent 当指纹会以为没变、永远不重包。
      const body = (() => {
        try {
          const seen = textNodesOf(row, visible).text
          return seen || row.textContent || ''
        } catch (error) { return row.textContent || '' }
      })()
      const sig = String(body.length) + ':' + body.slice(0, 6)
      if (row.getAttribute(WRAPPED_ATTR) === sig) return out
      // 先用整段文字粗筛一遍：这一层根本没有的那句，不必再建一次 TreeWalker。
      // 整页兜底会一口气喂几十句进来，不筛就是几十次全页遍历 —— 页面会明显卡一下。
      let flatNorm = ''
      for (const line of lines) {
        const quote = String((line && line.quote) || '')
        if (!quote) continue
        if (body.indexOf(quote) < 0) {
          if (!flatNorm) { try { flatNorm = normalizeMap(body).norm } catch (error) { flatNorm = '' } }
          let loose = ''
          try { loose = normalizeMap(quote).norm } catch (error) { loose = '' }
          if (!loose || !flatNorm || flatNorm.indexOf(loose) < 0) {
            out.missed.push('未匹配: ' + quote.slice(0, 20) + ' ｜ ' + missSnippet(row, quote, body))
            continue
          }
        }
        const found = findQuote(row, quote, visible)
        if (!found) { out.missed.push('未匹配: ' + quote.slice(0, 20) + ' ｜ ' + missSnippet(row, quote, body)); continue }
        if (!wrapRange(found, line, quote)) out.missed.push('未包裹: ' + quote.slice(0, 30))
        else out.hit += 1
      }
      // 一句都没包上就不打标记：这一层多半还没渲染完（刚挂载 / 正文还在流式输出），
      // 打了标记以后就再也不会重试——表现就是「台词一直是死的，句尾没有小喇叭」。
      // 整页兜底那次也不能打：body 只有一个，打了标记下一次整页都跳过。
      if (out.hit > 0 && !(options && options.noMark)) row.setAttribute(WRAPPED_ATTR, sig)
      return out
    }

    /** 摘掉所有标记，回到纯正文 */
    function clearVoiceLines() {
      const spans = document.querySelectorAll('.' + LINE_CLASS)
      for (const span of spans) {
        const parent = span.parentNode
        if (!parent) continue
        while (span.firstChild) parent.insertBefore(span.firstChild, span)
        parent.removeChild(span)
      }
      const rows = document.querySelectorAll('[' + WRAPPED_ATTR + ']')
      for (const row of rows) row.removeAttribute(WRAPPED_ATTR)
    }

    /** 排障通道：把界面上真实看到的东西回传给服务端落盘，省得开控制台 */
    async function reportDebug(payload) {
      if (!host) return
      try { await host.call('voice-debug', payload) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:463）：', __err) }
    }

    function domAttrsSnapshot(row) {
      if (!row || !row.getAttributeNames) return []
      return row.getAttributeNames().slice(0, 30)
    }

    /** 这个元素身上有没有宿主给的 chat 记号（用来确认「爬上去的这一层还是对话，不是整页」） */
    function hasChatMark(node) {
      if (!node || !node.getAttributeNames) return false
      try {
        return node.getAttributeNames().some(name => name.startsWith('data-chat-') || name.startsWith('data-turn-'))
      } catch (error) { return false }
    }

    /** 一个容器里有多少字（不含已经包好的标记） */
    function textLen(node, options) {
      if (!node) return 0
      try { return textNodesOf(node, options).text.length } catch (error) { return 0 }
    }

    /**
     * 页面上真实存在的台词标记数量。
     * 「明白为什么没有小喇叭」靠这行最快：页面 0 句而标注里几十句，就是标记没包上 / 被冲掉了。
     */
    function domMarkStats() {
      try {
        return {
          spans: document.querySelectorAll('.' + LINE_CLASS).length,
          rows: document.querySelectorAll('[data-chat-turn]').length,
          hit: lastHit,
          on: voiceLinesOn(),
        }
      } catch { return { spans: 0, rows: 0, hit: lastHit, on: voiceLinesOn() } }
    }

    function scanTurnishAttrs() {
      const found = {}
      const all = document.querySelectorAll('[data-chat-turn],[data-turn],[data-chat-index],[data-chat-flow-key]')
      for (const el of all) {
        for (const name of el.getAttributeNames()) {
          if (!name.startsWith('data-')) continue
          found[name] = (found[name] || 0) + 1
        }
      }
      return found
    }

    /**
     * 页面上「现在这一局」的局号。
     *
     * 为什么不能只信 localStorage：那个键只在**打开配音控制台**时才写（`noteGameId` 的唯一调用点
     * 在面板里）。换句话说，换了一局、或者重开 DSH 之后第一次渲染正文时，手里拿的还是上一局的号 ——
     * 服务端照着旧局去读标注，页面上自然一个喇叭都没有，楼层条还会写「没有配音标注」。
     *
     * 宿主的正文层自己带 `data-session`（`div.mes_text.dsh-tavern-script-layer`），
     * 那是渲染这一条消息时由宿主给的，比我们记的任何缓存都新。读不到再退回缓存。
     */
    function domSessionId() {
      try {
        const node = document.querySelector('[data-session]')
        const value = node && node.getAttribute ? String(node.getAttribute('data-session') || '') : ''
        return value.trim()
      } catch (error) { return '' }
    }

    async function refreshVoiceLines() {
      if (!voiceLinesOn()) return
      // 页面上印着的局号和我们记的不一样：先改成页面上那个（noteGameId 会清标记并重跑一遍）。
      // 只认宿主写在 DOM 上的，不猜。
      const domGame = domSessionId()
      if (domGame && domGame !== seenGameId) {
        await reportDebug({ stage: 'game-id-from-dom', was: seenGameId, now: domGame })
        noteGameId(domGame)
        return
      }
      const gameId = seenGameId
      if (!gameId) {
        await reportDebug({ stage: 'no-game-id', storage: (() => { try { return window.localStorage.getItem(GAME_ID_KEY) || '' } catch { return '' } })() })
        return
      }
      if (!host) {
        await reportDebug({ stage: 'no-host', gameId })
        return
      }
      // 先把页面上真实存在的楼层号收出来，连同局号一起发给服务端。
      // 局号经常对不上（换对话、session-/chat- 两套 id），轮号才是可靠的认人凭据。
      const rows = Array.from(document.querySelectorAll('[data-chat-turn]'))
      const domTurns = rows.map((row) => String(row.getAttribute('data-chat-turn')))
      let result = null
      try {
        result = await host.call('cast-lines', { gameId, turns: domTurns })
      } catch (error) {
        await reportDebug({ stage: 'call-failed', gameId, error: String((error && error.message) || error) })
        return
      }
      linesCache = { gameId, turns: (result && result.turns) || {} }
      // 服务端回的是真正存了标注的那个局号。后面合成 / 朗读都用它，
      // 不然角色页配的音色查不到，只能按男女兜底。
      realGameId = String((result && result.gameId) || gameId)
      segmentCache = (result && result.segments) || {}
      linesUpdatedAt = Number((result && result.updatedAt) || 0)
      // 进 DSH 的第一眼，把「当时最新的那层」记成基线：自动朗读只念比它更新的层。
      // 这样重开 DSH / 换回这个对话时，不会再把已经看过的最后一层从头念一遍
      //（以前每条命都念一遍，反复进对话就听很多次）。
      // 取标注和页面上轮号的最大值：标注文件偶尔还没落盘，这时以页面上看见的为准。
      if (realGameId && !autoBaseline.has(realGameId)) {
        const annotated = Object.keys(linesCache.turns)
          .map(Number).filter(n => Number.isFinite(n))
          .reduce((max, n) => Math.max(max, n), 0)
        const onScreen = domTurns.reduce((max, t) => Math.max(max, Number(t) || 0), 0)
        const latest0 = Math.max(annotated, onScreen)
        autoBaseline.set(realGameId, latest0)
        await reportDebug({ stage: 'auto-baseline', gameId: realGameId, annotated, onScreen })
      }
      // 标注和楼层都没变就别重包一遍，也别刷诊断——轮询是常驻的，省点开销。
      // 换对话 / 出新楼层 / 标注定稿，这个指纹都会变，变了才真干活。
      const stamp = [
        (result && result.file) || '',
        linesUpdatedAt,
        Object.keys(linesCache.turns).length,
        rows.length,
        domTurns.length,
      ].join('|')
      const changed0 = stamp !== lastStamp
      // ---- 标记自愈 ----
      // 手工插进去的 span 会被 React 重渲染冲掉（虚拟 DOM 只认纯文本），而指纹可能一点没变，
      // 光看 changed 就永远不会补回来 —— 表现就是「看着看着，喇叭全没了」。
      // 另外老版本对「一句都没匹配上」的楼层也打了 WRAPPED_ATTR，那些层同样得救一次。
      const hasLines = Object.keys(linesCache.turns).some(k => (linesCache.turns[k] || []).length)
      const liveSpans = document.querySelectorAll('.' + LINE_CLASS).length
      let needRepack = false
      if (hasLines && !changed0 && Date.now() - lastRepackAt > 8000) {
        if (liveSpans === 0 || liveSpans < lastHit) needRepack = true
      }
      if (needRepack) {
        lastRepackAt = Date.now()
        // clearVoiceLines 顺手把每层的 WRAPPED_ATTR 一起摘掉，旧标记也能重试
        clearVoiceLines()
      }
      const changed = changed0 || needRepack
      lastStamp = stamp
      if (changed) {
        let hit = 0
        const missed = []
        let mode = 'rows'
        let climbed = 0
        let census = null
        // 视觉小说正在画这一层的正文时，我们插不进任何东西。
        //
        // 舞台上的正文是它自己渲染的每一句（`.dsh-breeze-text`），带打字机效果，
        // 每显示一个字就重渲染一次 —— 手工插进去的 span 一帧就被 React 移除。
        // 实测：包上 61 句、下一次统计剩 0。以前每 9 秒重包一遍，等于一直在做无用功，
        // 还在诊断里写成「61 句包上了」，把人往错方向带。
        //
        // 喇叭是配音的功能，但它只对**宿主正文**有效（纯文字玩法就是这么用的）。
        // 视觉小说模式下的播放入口是它自己的逐句朗读 / 楼层条的「重念这层」。
        const vnBody = (() => {
          try { return document.querySelector('.dsh-breeze-vn-stage .dsh-breeze-text') } catch (error) { return null }
        })()
        if (vnBody) {
          mode = 'skip-vn'
        } else if (rows.length) {
          // 按轮号分组，每组挑「看得见、字最多」的那个容器当正文
          const groups = turnCandidates(rows)
          // 这行诊断常驻：下次「又没有喇叭」时，直接看每一层挑中的容器有多大，
          // 就知道是挑错了元素，还是标注本身没到（不必再猜）。
          census = groups.map(group => ({
            turn: group.turn, len: group.len, tag: group.tag, cls: group.cls, hit: 0,
          }))
          for (const group of groups) {
            const lines = linesCache.turns[group.turn]
            if (!lines || !lines.length) continue
            const out = wrapTurn(group.node, lines)
            const slot = census.find(item => item.turn === group.turn)
            if (slot) slot.hit = out.hit
            hit += out.hit
            if (out.missed.length) missed.push(...out.missed)
          }
          // 还有台词没包上：正文可能根本不在带轮号的这些行里（宿主把正文和过程条
          // 分成兄弟节点，或脚本层换了一份副本）。那就按台词原文在整页找一次 ——
          // 只认看得见的文字，命中的就是那句话本身，不是「按关键词瞎找」。
          if (missed.length && document.body) {
            mode = 'body-fallback'
            const doneQuotes = new Set()
            for (const el of document.querySelectorAll('.' + LINE_CLASS)) {
              const quote = el.getAttribute('data-voice-text')
              if (quote) doneQuotes.add(quote)
            }
            const leftover = []
            const seen = new Set()
            // 只找**页面上看得见的那几层**的台词。以前把标注库里所有层的句子都丢进
            // 整页找一次，「嗯」「哦」这种一两个字的短句会命中别层里第一次出现的位置，
            // 结果喇叭挂在别的楼层上、点下去念的也不是你看到的那句。
            const onScreen = new Set(domTurns)
            for (const key of Object.keys(linesCache.turns)) {
              if (onScreen.size && !onScreen.has(key)) continue
              for (const line of linesCache.turns[key] || []) {
                const quote = String((line && line.quote) || '')
                if (!quote || seen.has(quote) || doneQuotes.has(quote)) continue
                seen.add(quote)
                leftover.push(line)
              }
            }
            if (leftover.length) {
              const out = wrapTurn(document.body, leftover, { noMark: true })
              hit += out.hit
              missed.length = 0
              for (const item of out.missed.slice(0, 12)) missed.push(item)
              if (out.hit) climbed = out.hit
            }
          }
        } else if (document.body) {
          // 楼层定位不到时的退路：不再区分楼层，直接按台词文本在全页找
          mode = 'body'
          const seen = new Set()
          const uniq = []
          for (const key of Object.keys(linesCache.turns)) {
            for (const line of linesCache.turns[key] || []) {
              const quote = line && line.quote
              if (!quote || seen.has(quote)) continue
              seen.add(quote)
              uniq.push(line)
            }
          }
          const out = wrapTurn(document.body, uniq)
          hit += out.hit
          missed.push(...out.missed)
        }
        await reportDebug({
          stage: 'refresh',
          mode,
          // 跳过时把原因写清楚：不是「没找到台词」，是「正文不归我们画」
          reason: mode === 'skip-vn' ? 'visual-novel-renders-body' : '',
          gameId,
          repack: needRepack,
          spanBefore: liveSpans,
          lastHit,
          storage: (() => { try { return window.localStorage.getItem(GAME_ID_KEY) || '' } catch { return '' } })(),
          source: (result && result.source) || '',
          file: (result && result.file) || '',
          turnKeys: Object.keys(linesCache.turns).slice(0, 40),
          rowCount: rows.length,
          domTurns: domTurns.slice(0, 40),
          hit,
          climbed,
          census,
          missed: missed.slice(0, 12),
          rowAttrs: domAttrsSnapshot(rows[0]),
          turnishAttrs: scanTurnishAttrs(),
          sampleText: String((rows.length ? rows[rows.length - 1].textContent : (document.body && document.body.textContent)) || '').slice(-300),
          spanCount: document.querySelectorAll('.' + LINE_CLASS).length,
          realGameId,
          // 页面上看得见的轮号（去重后），用来核对服务端挑的那份文件对不对
          domTurnSet: Array.from(new Set(domTurns)).slice(0, 40),
          maxDomTurn: domTurns.reduce((max, item) => Math.max(max, Number(item) || 0), 0),
          segmentTurns: Object.keys(segmentCache).slice(0, 40),
          autoRead: autoReadPref(),
          // 这份标注有多久了（秒）。刚生成的层才允许自动念一次，避免重开后念起旧楼层
          linesAgeSec: linesUpdatedAt ? Math.round((Date.now() - linesUpdatedAt) / 1000) : null,
          lastAutoTurn: lastAutoTurn(realGameId),
        })
        lastHit = hit
        // 一句都没包上：把这一层真实文字留一段下来，下次排障直接看文件就知道差在哪
        if (!hit && missed.length) {
          await reportDebug({ stage: 'wrap-miss', gameId, rowCount: rows.length, missed: missed.slice(0, 6) })
        }
      }
      // 每层挂「重念这层」（不依赖自动朗读开关，随时能手动开念）+ 缓存提示
      try {
        ensureFloorBars()
        void refreshCacheCounts(false)
        const turnKeys = Object.keys(linesCache.turns).map(Number).filter(n => Number.isFinite(n)).sort((a, b) => a - b)
        if (turnKeys.length) void writeVoiceReport(turnKeys[turnKeys.length - 1])
      } catch (error) { void error }
      // 标完就看这层要不要自己开口
      try { await maybeAutoPlay() } catch (error) { void error }
    }

    async function speakLine(el) {
      const text = el.getAttribute('data-voice-text') || el.textContent || ''
      if (!text || !host) return
      // 手动点读优先：先把自动念的那串停掉
      stopAuto()
      el.classList.add('is-speaking')
      const started = Date.now()
      try {
        const result = await host.call('speak-line', {
          gameId: realGameId || seenGameId,
          text,
          speaker: el.getAttribute('data-voice-speaker') || '',
          emotion: el.getAttribute('data-voice-emotion') || 'neutral',
          turn: turnOfNode(el),
        })
        const data = result && result.data
        if (!data) {
          el.classList.remove('is-speaking')
          await reportDebug({ stage: 'speak-empty', text: text.slice(0, 40), speaker: el.getAttribute('data-voice-speaker'), result: String(result).slice(0, 200) })
          return
        }
        // 这一句可能刚合成好写进缓存：楼层条上的「已缓存 x/y」立刻跟着涨
        void refreshCacheCounts(true)
        const url = URL.createObjectURL(base64ToBlob(data, (result && result.mediaType) || 'audio/wav'))
        if (lineAudio) { try { lineAudio.pause() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:767）：', __err) } }
        lineAudio = new Audio(url)
        lineAudio.volume = voiceVolume()
        lineAudio.onended = () => { el.classList.remove('is-speaking'); URL.revokeObjectURL(url) }
        lineAudio.onerror = () => { el.classList.remove('is-speaking') }
        await lineAudio.play()
        await reportDebug({ stage: 'speak-ok', ms: Date.now() - started, text: text.slice(0, 40), speaker: el.getAttribute('data-voice-speaker') })
      } catch (error) {
        el.classList.remove('is-speaking')
        await reportDebug({ stage: 'speak-failed', ms: Date.now() - started, text: text.slice(0, 40), speaker: el.getAttribute('data-voice-speaker'), error: String((error && error.message) || error).slice(0, 300) })
        try { console.warn('[dsh-tavern-voice] 台词朗读失败:', (error && error.message) || error) } catch {}
      }
    }

    // ---------- 整层自动朗读 ----------
    //
    // 新楼层出完标注，就按正文顺序一句一句念下去：台词用角色自己的声音，
    // 旁白用你在「设置 → 配音 → 旁白声音」里选的那个（或 音色\旁白.wav 的克隆声）。
    // 要不要连旁白一起念由「连旁白一起念」开关决定，默认只念台词。
    // 同时只让最新一层在念：新层开口前先停掉上一层；手动点一句也会把它停掉。

    /** 这一层要念哪些句子：按段序列（台词 + 旁白）或只要台词 */
    async function buildAutoItems(turn) {
      let withNarration = false
      try {
        const picked = await host.call('read-narration', {})
        withNarration = Boolean(picked && picked.on)
      } catch (error) { void error }
      const segs = segmentCache[String(turn)] || []
      if (withNarration && segs.length) {
        return segs
          .filter(item => item && item.text)
          .map(item => ({
            text: item.text,
            speaker: item.kind === 'line' ? String(item.speaker || '') : '',
            emotion: String(item.emotion || 'neutral'),
            narration: item.kind !== 'line',
          }))
      }
      return (linesCache.turns[String(turn)] || [])
        .filter(line => line && line.quote && line.speaker && line.speaker !== '旁白')
        .map(line => ({
          text: line.quote,
          speaker: String(line.speaker || ''),
          emotion: String(line.emotion || 'neutral'),
          narration: false,
        }))
    }

    /** 念一句。返回 false 表示念不下去（浏览器拦了自动播放 / 合成失败），后面别再硬念 */
    async function playOne(item, token) {
      markSpeaking(item.text, true)
      const started = Date.now()
      let url = ''
      try {
        const result = await host.call('speak-line', {
          gameId: realGameId || seenGameId,
          text: item.text,
          speaker: item.speaker,
          emotion: item.emotion,
          narration: Boolean(item.narration),
        })
        if (token !== autoToken) return false
        const data = result && result.data
        if (!data) {
          await reportDebug({ stage: 'auto-empty', text: item.text.slice(0, 40), narration: Boolean(item.narration) })
          // 旁白没设声音是正常情况（设置里「旁白声音」空着），跳过继续念下一句；
          // 台词念不出来才说明配音没开 / 没配声音，那就别再白念了。
          return Boolean(item.narration)
        }
        url = URL.createObjectURL(base64ToBlob(data, (result && result.mediaType) || 'audio/wav'))
        const audio = new Audio(url)
        audio.volume = voiceVolume()
        autoAudio = audio
        const ended = new Promise(resolve => {
          audio.onended = () => resolve(true)
          audio.onerror = () => resolve(false)
        })
        try {
          await audio.play()
        } catch (error) {
          await reportDebug({
            stage: 'auto-blocked',
            text: item.text.slice(0, 40),
            error: String((error && error.message) || error).slice(0, 200),
          })
          return false
        }
        const ok = await ended
        if (token !== autoToken) return false
        if (!ok) await reportDebug({ stage: 'auto-audio-error', text: item.text.slice(0, 40) })
        await reportDebug({ stage: 'auto-ok', ms: Date.now() - started, text: item.text.slice(0, 40), speaker: item.speaker, narration: Boolean(item.narration) })
        return ok
      } catch (error) {
        await reportDebug({
          stage: 'auto-failed',
          ms: Date.now() - started,
          text: item.text.slice(0, 40),
          error: String((error && error.message) || error).slice(0, 200),
        })
        return false
      } finally {
        if (url) { try { URL.revokeObjectURL(url) } catch (error) { void error } }
        markSpeaking(item.text, false)
      }
    }

    // ---------- 楼层里的配音进度 ----------
    //
    // 一层几十句，全合成完要一两分钟。给正在念的这层挂一行小字：
    // 「配音生成中 7/50 · 约还剩 42 秒」，念完变绿色的「配音 50/50 ✓」，过一会儿自己消失。

    const PROGRESS_ATTR = 'data-dsh-voice-progress'
    const PROGRESS_CLASS = 'dsh-voice-progress'

    /** 找到（或新建）这一层下面的进度行。楼层不在页面上就返回 null，不硬塞 */
    function progressEl(turn) {
      let el = document.querySelector('[' + PROGRESS_ATTR + '="' + turn + '"]')
      if (el) return el
      const rows = document.querySelectorAll('[data-chat-turn="' + turn + '"]')
      const anchor = rows.length ? rows[rows.length - 1] : null
      if (!anchor || !anchor.parentNode) return null
      el = document.createElement('div')
      el.className = PROGRESS_CLASS
      el.setAttribute(PROGRESS_ATTR, String(turn))
      anchor.parentNode.insertBefore(el, anchor.nextSibling)
      return el
    }

    function paintProgress(el, done, total, etaSec) {
      if (!el) return
      if (done >= total) {
        el.textContent = '配音 ' + total + '/' + total + ' ✓'
        el.classList.add('is-done')
        const gone = el
        setTimeout(function () { if (gone && gone.parentNode) gone.parentNode.removeChild(gone) }, 8000)
        return
      }
      el.textContent = '配音生成中 ' + done + '/' + total + (etaSec > 0 ? ' · 约还剩 ' + etaSec + ' 秒' : '')
    }

    function dropProgress(turn) {
      const el = document.querySelector('[' + PROGRESS_ATTR + '="' + turn + '"]')
      if (el && el.parentNode) el.parentNode.removeChild(el)
    }

    // ---------- 每层下方的「重念这层」按钮 ----------
    //
    // 官方那排消息按钮里的「重新朗读」是跟着「对话头像」走的，头像一关就没了。
    // 所以插件自己挂一颗，样式直接借「生图」那一排的 class（dsh-tavern-plugin-message-actions /
    // dsh-tavern-btn），插在那一排的最前面 —— 看起来就是同一排里的第一个按钮。
    // 旁边那句「已缓存 12/18」是给玩家看的：全绿就不用等合成，点了立刻出声。

    const BAR_ATTR = 'data-dsh-voice-bar'
    const BAR_HINT_CLASS = 'dsh-voice-cache-hint'
    /** 正在念哪一层：0 = 没在念。按钮文案靠它切换「重念」/「停止」 */
    let playingTurn = 0
    /** 每层缓存情况：{ turn: { total, cached } } */
    let cacheCounts = {}
    let cacheStamp = ''
    /** 上次问缓存数的时间：有楼层还没录满时要隔几秒重问 */
    let cacheAt = 0

    /** 往上找这个节点属于第几层（动作排那一行本身没带轮号，祖先里才有） */
    function turnOfNode(node) {
      let el = node
      for (let i = 0; i < 8 && el; i += 1) {
        if (el.getAttribute) {
          const raw = el.getAttribute('data-chat-turn')
          if (raw) return Number(raw) || 0
        }
        el = el.parentElement
      }
      return 0
    }

    function barHintText(turn) {
      const lines = linesCache.turns[String(turn)]
      if (!lines || !lines.length) return '没有配音标注'
      const row = cacheCounts[String(turn)]
      if (!row || !row.total) return ''
      if (row.cached >= row.total) return '已缓存 ' + row.total + '/' + row.total
      return '已缓存 ' + row.cached + '/' + row.total
    }

    function paintBars() {
      // 总开关关着：楼层按钮直接标成「配音已关闭」，别让人反复点一个没反应的按钮
      const voiceOff = !voiceOnPref()
      for (const el of document.querySelectorAll('[' + BAR_ATTR + ']')) {
        if (!el.isConnected) continue
        const turn = Number(el.getAttribute(BAR_ATTR)) || 0
        const btn = el.querySelector('button')
        const on = playingTurn && playingTurn === turn
        if (btn) {
          if (voiceOff) {
            btn.textContent = '🔇 配音已关闭'
            btn.title = '设置 → 配音 最上面的总开关关着，打开它才会合成和朗读'
            btn.disabled = true
          } else {
            btn.disabled = false
            btn.textContent = on ? '⏹ 停止' : '🔊 重念这层'
            btn.title = on ? '马上停，不再往下念' : '把第 ' + turn + ' 层从头念一遍（念过也会再念）'
          }
        }
        const hint = el.querySelector('.' + BAR_HINT_CLASS)
        if (hint) hint.textContent = voiceOff ? '' : barHintText(turn)
      }
    }

    function makeBar(turn) {
      const bar = document.createElement('span')
      bar.setAttribute(BAR_ATTR, String(turn))
      bar.style.cssText = 'display:inline-flex;align-items:center;gap:6px'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dsh-tavern-btn'
      btn.textContent = '🔊 重念这层'
      btn.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (playingTurn === turn) {
          stopAuto()
          playingTurn = 0
          paintBars()
          void reportDebug({ stage: 'replay-stop', turn })
          return
        }
        void replayTurn(turn)
      })
      const hint = document.createElement('span')
      hint.className = BAR_HINT_CLASS
      hint.style.cssText = 'font-size:11px;opacity:.62;white-space:nowrap'
      hint.textContent = barHintText(turn)
      bar.appendChild(btn)
      bar.appendChild(hint)
      return bar
    }

    /** 每层都挂一颗；已有的只更新文案，缺的补上 */
    function ensureFloorBars() {
      if (!voiceLinesOn()) return
      const turns = Object.keys(linesCache.turns).map(Number).filter(n => Number(n) > 0).sort((a, b) => a - b)
      const present = new Set()
      for (const el of document.querySelectorAll('[' + BAR_ATTR + ']')) {
        if (el.isConnected) present.add(el.getAttribute(BAR_ATTR))
      }
      // 1) 生图那一排：插在最前面（有的话就是同一排）
      for (const row of document.querySelectorAll('.dsh-tavern-plugin-message-actions')) {
        const turn = turnOfNode(row)
        if (!turn) continue
        if (row.querySelector(':scope > [' + BAR_ATTR + '="' + turn + '"]')) { present.add(String(turn)); continue }
        // 这一排可能已经挂着别的层的按钮（换层重渲染后残留），别重复塞
        row.insertBefore(makeBar(turn), row.firstChild)
        present.add(String(turn))
      }
      // 2) 没有那一排的层（生图插件没装 / 这层还没结算）：自己在楼层末尾开一排
      for (const turn of turns) {
        if (present.has(String(turn))) continue
        const rows = document.querySelectorAll('[data-chat-turn="' + turn + '"]')
        const anchor = rows.length ? rows[rows.length - 1] : null
        if (!anchor || !anchor.parentNode) continue
        const wrap = document.createElement('div')
        wrap.className = 'dsh-tavern-plugin-message-actions'
        wrap.appendChild(makeBar(turn))
        anchor.parentNode.insertBefore(wrap, anchor.nextSibling)
        present.add(String(turn))
      }
      paintBars()
    }

    /** 这几层里还有没录满的吗（已缓存 < 总共）。录满之前缓存文件会一句句多出来，提示得跟着动 */
    function hasPendingCache() {
      const turns = Object.keys(linesCache.turns).map(Number).filter(n => Number(n) > 0)
      return turns.some((n) => {
        const row = cacheCounts[String(n)]
        return Boolean(row && Number(row.total) > 0 && Number(row.cached) < Number(row.total))
      })
    }

    /** 问服务端：这几层各自「几句 / 几句已经有缓存」。只查文件在不在，不合成 */
    async function refreshCacheCounts(force) {
      if (!host) return
      const turns = Object.keys(linesCache.turns).map(Number).filter(n => Number(n) > 0).sort((a, b) => a - b)
      if (!turns.length) return
      const stamp = turns.join(',')
      // 以前只在「楼层列表变了」时才重问：视觉小说逐句朗读（或后台预热）把这一层都录完了，
      // 楼层条那行还停在刚出标注时的「已缓存 1/20」。没录满就隔 ~2.5 秒重问一次，录满自然停。
      const pending = turns.some((n) => {
        const row = cacheCounts[String(n)]
        return Boolean(row && Number(row.total) > 0 && Number(row.cached) < Number(row.total))
      })
      const due = pending && Date.now() - cacheAt > 2500
      if (!force && stamp === cacheStamp && !due) return
      cacheStamp = stamp
      cacheAt = Date.now()
      try {
        const got = await host.call('line-cache', { gameId: realGameId || seenGameId, turns })
        if (got && got.counts) { cacheCounts = got.counts; paintBars() }
      } catch (error) { void error }
    }

    /** 顺手把最新一层的判定记录写一份到 lines/_voice-report.json（看谁用了什么声音） */
    let reportMark = ''
    async function writeVoiceReport(turn) {
      if (!host || !turn) return
      const mark = (realGameId || seenGameId) + ':' + turn
      if (mark === reportMark) return
      reportMark = mark
      try { await host.call('voice-report', { gameId: realGameId || seenGameId, turn }) } catch (error) { void error }
    }

    /** 指定某一层从头念一遍，不看「念过没念过」 */
    async function replayTurn(turn) {
      if (!host) {
        await reportDebug({ stage: 'replay-no-host' })
        return
      }
      // 总开关关着：点了也不念，记一条原因（不然「点重念没反应」会被当成卡住）
      if (!voiceOnPref()) {
        await reportDebug({ stage: 'replay-blocked', turn: Number(turn) || 0, why: 'voice-disabled' })
        return
      }
      const n = Number(turn) || 0
      if (!n) return
      stopAuto()
      autoDone.delete(realGameId + ':' + n)
      await reportDebug({ stage: 'replay-ask', turn: n, gameId: realGameId })
      const items = await buildAutoItems(n)
      if (!items.length) {
        await reportDebug({ stage: 'replay-no-items', turn: n })
        return
      }
      autoDone.add(realGameId + ':' + n)
      await reportDebug({ stage: 'auto-go', turn: n, count: items.length, forced: true })
      await runTurnAuto(n, items)
      void ensureFloorBars()
      void refreshCacheCounts(true)
    }

    /**
     * 一层接一层地念。关键是「边合成边念」：
     * 后台从第 2 句开始排队合成，前台只要第 1 句合成完就开念——念第一句要好几秒，
     * 这段时间足够后台把后面的句子攒出来，所以听上去是连着的，不用干等整层合成完。
     */
    async function runTurnAuto(turn, items) {
      const token = ++autoToken
      const total = items.length
      autoBlocked = false
      playingTurn = turn
      paintBars()
      await reportDebug({ stage: 'auto-start', turn, count: total, gameId: realGameId })
      const jobs = new Map()
      let done = 0
      const costs = []
      const bar = progressEl(turn)
      paintProgress(bar, 0, total, 0)

      /** 取第 index 句的音频。同一句只合成一次：后台预取和前台播放共用这一个承诺 */
      const ensure = (index) => {
        let job = jobs.get(index)
        if (job) return job
        job = (async () => {
          const item = items[index]
          const started = Date.now()
          try {
            const result = await host.call('speak-line', {
              gameId: realGameId || seenGameId,
              text: item.text,
              speaker: item.speaker,
              emotion: item.emotion,
              narration: Boolean(item.narration),
              turn,
              index: index + 1,
            })
            const data = result && result.data
            if (!data) return { ok: false, empty: true, ms: Date.now() - started }
            return {
              ok: true,
              url: URL.createObjectURL(base64ToBlob(data, (result && result.mediaType) || 'audio/wav')),
              ms: Date.now() - started,
              cached: Boolean(result && result.cached),
            }
          } catch (error) {
            return { ok: false, error: String((error && error.message) || error).slice(0, 200), ms: Date.now() - started }
          } finally {
            done += 1
            costs.push(Date.now() - started)
            const avg = costs.reduce((sum, n) => sum + n, 0) / costs.length
            paintProgress(bar, done, total, Math.max(0, Math.round(avg * (total - done) / 1000)))
          }
        })()
        jobs.set(index, job)
        return job
      }

      // 后台排队合成。先等第 1 句出来——它是马上要听的，别让后面的句子跟它抢显卡；
      // 之后就一路往下攒，念一句的时间足够攒出下一句，所以听上去是连着的。
      const filling = (async () => {
        await ensure(0)
        for (let i = 1; i < total; i += 1) {
          if (token !== autoToken) return
          await ensure(i)
        }
      })()

      let played = 0
      for (let i = 0; i < total; i += 1) {
        if (token !== autoToken) break
        const got = await ensure(i)
        if (token !== autoToken) break
        if (!got.ok) {
          // 旁白念不出来多半是「旁白声音」没设，跳过继续念台词；台词念不出来就别白念了
          if (got.empty && items[i] && items[i].narration) {
            await reportDebug({ stage: 'auto-skip-narration', turn, index: i })
            continue
          }
          await reportDebug({ stage: 'auto-broken', turn, index: i, empty: Boolean(got.empty), error: got.error || '' })
          break
        }
        const ok = await playUrl(got, items[i])
        if (token !== autoToken) break
        if (!ok) break
        played += 1
      }
      try { await filling } catch (error) { void error }
      for (const job of jobs.values()) {
        const got = await job.catch(() => null)
        if (got && got.url) { try { URL.revokeObjectURL(got.url) } catch (error) { void error } }
      }
      if (token !== autoToken) { dropProgress(turn); if (playingTurn === turn) { playingTurn = 0; paintBars() } return { played, total, blocked: autoBlocked } }
      paintProgress(bar, total, total, 0)
      if (playingTurn === turn) { playingTurn = 0; paintBars() }
      await reportDebug({ stage: 'auto-end', turn, count: total, played })
      // 整层念完才记「念过」：中途被打断的话下次重开还会再念这层
      if (played >= total) {
        rememberDone(realGameId + ':' + turn)
        setLastAutoTurn(realGameId, turn)
      }
      // 这一层刚合成了一些新文件，缓存数变了，刷新一下提示
      void refreshCacheCounts(true)
      return { played, total, blocked: autoBlocked }
    }

    /** 播一句。被浏览器拦了（还没点过页面）就返回 false，整层停下来等人点一下 */
    function playUrl(got, item) {
      return new Promise(resolve => {
        markSpeaking(item.text, true)
        const audio = new Audio(got.url)
        audio.volume = voiceVolume()
        autoAudio = audio
        let settled = false
        // 保险：万一音频既不放完也不报错（浏览器 / 解码异常），别把整层永久卡在这一句
        const guard = setTimeout(function () {
          if (settled) return
          try { audio.pause() } catch (error) { void error }
          void reportDebug({ stage: 'auto-timeout', text: String(item.text).slice(0, 30) })
          finish(false)
        }, 120000)
        const finish = (ok) => {
          if (settled) return
          settled = true
          clearTimeout(guard)
          markSpeaking(item.text, false)
          resolve(ok)
        }
        audio.onended = () => finish(true)
        audio.onerror = () => {
          void reportDebug({ stage: 'auto-audio-error', text: String(item.text).slice(0, 30) })
          finish(false)
        }
        audio.play().catch(async (error) => {
          autoBlocked = true
          await reportDebug({
            stage: 'auto-blocked',
            text: String(item.text).slice(0, 30),
            error: String((error && error.message) || error).slice(0, 160),
          })
          finish(false)
        })
      })
    }

    /**
     * 同一种「这层不念」的原因只记一次。
     * 轮询每两三秒跑一趟，原来每次都写一条 auto-skip，几分钟就把 _debug.json 的 80 条额度冲满，
     * 真正有用的 refresh / wrap-miss 全被挤掉了——排障时什么都看不见。
     */
    async function noteSkip(payload) {
      const key = [payload.why, payload.turn, payload.base, payload.gameId].join('|')
      if (key === lastSkipNote) return
      lastSkipNote = key
      await reportDebug({ stage: 'auto-skip', ...payload })
    }

    /**
     * 正文是不是正被视觉小说插件接管。
     *
     * 两个插件读的是同一个「自动配音」开关（dsh-breeze-auto-read），拆成两个插件之后
     * 各自都会念：这边按整层顺序念一遍，那边按翻页逐句念一遍 —— 同一层听两遍，
     * 合成请求也跟着发两遍，看起来就像「又生成了一遍」。
     *
     * 谁该念由正文长什么样决定：VN 的朗读跟翻页绑定（念完才翻），只能它念；
     * 这边安静让位。VN 关掉（正文样式选「内置正文」）时页面上没有这个容器，这边照旧。
     */
    function visualNovelOwnsText() {
      try { return Boolean(document.querySelector('.dsh-breeze-turn')) } catch (error) { return false }
    }

    /** 标注刷完就问一次：最新那层该不该开口。每个不念的原因都记下来，方便排查 */
    async function maybeAutoPlay(force) {
      if (!host || !realGameId) return
      // 总开关关着就一个字都不念，手动「重念这层」也挡：关掉配音就是这个意思。
      // 服务端 speak-line 还有一道同样的闸，这里先拦是为了不发那次请求。
      if (!voiceOnPref()) {
        await noteSkip({ why: 'voice-disabled', gameId: realGameId })
        return
      }
      if (!autoReadPref()) return
      // force 是用户点「重念这层」，那就听他的，不让位
      if (!force && visualNovelOwnsText()) {
        await noteSkip({ why: 'vn-takeover', gameId: realGameId })
        return
      }
      const keys = Object.keys(linesCache.turns).map(Number).filter(n => Number.isFinite(n)).sort((a, b) => a - b)
      if (!keys.length) return
      const turn = keys[keys.length - 1]
      const mark = realGameId + ':' + turn
      // force：面板 / 楼层上的「重念」。念没念过、是不是新的都不管，念就是了
      if (!force) {
        if (autoDone.has(mark)) return
        // 基线：进 DSH 时已经在的那一层不念。只念比它更新的（＝这之后才生成的）
        const base = autoBaseline.has(realGameId) ? autoBaseline.get(realGameId) : null
        if (base === null) {
          autoBaseline.set(realGameId, turn)
          await noteSkip({ turn, why: 'set-baseline', gameId: realGameId })
          return
        }
        if (turn <= base) {
          await noteSkip({ turn, why: 'not-newer-than-boot', base, gameId: realGameId })
          return
        }
        // 内存里已经试过这层（念过、或者失败了）就不再重复——轮询每 3 秒一次，不拦会念个没完
        if (bootTried.has(mark)) {
          await noteSkip({ turn, why: 'already-played', gameId: realGameId })
          return
        }
        const last = lastAutoTurn(realGameId)
        const remembered = rememberedDone().indexOf(mark) >= 0
        const ageSec = linesUpdatedAt ? Math.round((Date.now() - linesUpdatedAt) / 1000) : null
        await reportDebug({ stage: 'auto-go', turn, count: 0, ageSec, last, remembered, base })
      }
      bootTried.add(mark)
      autoDone.add(mark)
      const items = await buildAutoItems(turn)
      if (!items.length) {
        // 这层暂时没句子可念（标注还没落盘 / 全是旁白而旁白没开）。别把「试过」记死，
        // 下一轮轮询再给一次机会，不然新楼层永远开不了口。
        bootTried.delete(mark)
        autoDone.delete(mark)
        await reportDebug({ stage: 'auto-skip', turn, why: 'no-items' })
        return
      }
      await reportDebug({ stage: 'auto-go', turn, count: items.length, forced: Boolean(force) })
      const out = await runTurnAuto(turn, items)
      // 被浏览器拦了自动播放：等用户点一下页面就该自己接上，所以把「试过」清掉让它重试
      if (out && out.blocked) {
        bootTried.delete(mark)
        autoDone.delete(mark)
      } else if ((autoBaseline.get(realGameId) || 0) < turn) {
        // 真的念下去了才把基线推到这一层。被拦 / 没句子时不动，下次还能补念
        autoBaseline.set(realGameId, turn)
      }
    }

    /** 面板上的「重念最新一层」：不用等新楼层，点了就该出声 */
    async function replayLatestTurn() {
      const keys = Object.keys(linesCache.turns).map(Number).filter(n => Number.isFinite(n)).sort((a, b) => a - b)
      if (!keys.length) {
        await reportDebug({ stage: 'replay-no-turns', turnKeys: Object.keys(linesCache.turns).slice(0, 20) })
        return
      }
      await replayTurn(keys[keys.length - 1])
    }

    function watchVoiceLines() {
      installLineStyles()
      // 每次启动清一次排障流水：文件里只留这一轮的记录，看的时候不用翻旧账
      void reportDebug({ stage: 'client-boot', build: CLIENT_BUILD, clear: true })
      document.addEventListener('click', function (event) {
        if (!voiceLinesOn()) return
        const target = event.target
        const el = target && target.closest ? target.closest('.' + LINE_CLASS) : null
        if (el) void speakLine(el)
      })
      // 只在消息渲染完成时补跑；标注是异步到的，启动后再补几次就够了
      try { window.addEventListener('dsh-tavern-message-rendered', function () { void refreshVoiceLines() }) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:1362）：', __err) }
      // 面板上的「重念最新一层」按钮
      try { window.addEventListener('dsh-voice-replay', function () { void replayLatestTurn() }) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:1364）：', __err) }
      void refreshVoiceLines()
      // 常驻兜底：每 4 秒看一眼页面上「有几个楼层、最大轮号是多少」，变了才真干活。
      // 光靠上面那个事件不够——新楼层有时不会触发它，那样标注刷完了也没人去读。
      let lastSignature = ''
      let rounds = 10 // 开头先认真刷几轮，把启动前就存在的标注包上
      let heart = 0
      const timer = setInterval(function () {
        let signature = ''
        try {
          const rows = document.querySelectorAll('[data-chat-turn]')
          let max = 0
          for (const row of rows) max = Math.max(max, Number(row.getAttribute('data-chat-turn')) || 0)
          signature = rows.length + ':' + max
        } catch (error) { void error }
        // 楼层变了就再刷几轮：正文先渲染、标注后到，一次刷很可能扑空
        if (signature !== lastSignature) {
          lastSignature = signature
          rounds = 6
        }
        heart += 1
        // 常驻心跳：页面上看不出变化时，也每 3 次（约 9 秒）认真读一次标注。
        // 新楼层不一定触发渲染事件——光等事件就会漏掉，这次就是这么漏的。
        const beat = heart >= 3
        if (beat) heart = 0
        if (rounds > 0 || beat) {
          if (rounds > 0) rounds -= 1
          void refreshVoiceLines()
        }
        // 这一层还没录满：3 秒心跳顺手问一次缓存数（refreshCacheCounts 自己按 ~2.5 秒节流）。
        // 视觉小说那边逐句合成不走这个前端，光等标注指纹变化永远等不到。
        if (voiceLinesOn() && hasPendingCache()) void refreshCacheCounts(false)
      }, 3000)
    }

    // ---------- 小工具 ----------

    function base64ToBlob(base64, mediaType) {
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return new Blob([bytes], { type: mediaType || 'audio/wav' })
    }

    // ---------- 参考音频：导入前的转码 ----------
    //
    // 玩家手上的音源什么样都有（手机 m4a、mp3、别人给的 48k 立体声 wav），而 audio.cpp 只吃 wav。
    // 让他自己装个转换工具比登天还难，所以用浏览器自带的解码器读，再自己写成 wav。
    // 统一成 24kHz / 单声道 / 16 位：这是 Breeze 这类模型稳当的输入，文件也小一半。

    const REF_RATE = 24000
    const REF_MAX_SECONDS = 30

    /**
     * AudioBuffer → wav 字节。
     * 多声道取**平均**而不是只取左声道：只取左边，坐在右边的人声就丢了。
     * 超过 `maxSeconds` 的只取前段（Breeze 说 10~30 秒最稳，长了他也不听那么多）。
     */
    function encodeWavMono(audio, maxSeconds, rate) {
      const target = Number(rate) || REF_RATE
      const channels = Math.max(1, audio.numberOfChannels)
      const limit = Math.max(1, Math.round((Number(maxSeconds) || REF_MAX_SECONDS) * audio.sampleRate))
      const frames = Math.min(audio.length, limit)
      const step = audio.sampleRate / target
      const outLength = Math.max(1, Math.floor(frames / step))
      const bytes = new Uint8Array(44 + outLength * 2)
      const view = new DataView(bytes.buffer)
      const tag = (offset, text) => {
        for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i)
      }
      tag(0, 'RIFF')
      view.setUint32(4, 36 + outLength * 2, true)
      tag(8, 'WAVE')
      tag(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)                 // PCM
      view.setUint16(22, 1, true)                 // 单声道
      view.setUint32(24, target, true)
      view.setUint32(28, target * 2, true)        // 每秒字节数
      view.setUint16(32, 2, true)                 // 一个采样占 2 字节
      view.setUint16(34, 16, true)
      tag(36, 'data')
      view.setUint32(40, outLength * 2, true)
      const lines = []
      for (let c = 0; c < channels; c += 1) lines.push(audio.getChannelData(c))
      let at = 44
      for (let i = 0; i < outLength; i += 1) {
        const src = i * step
        const left = Math.floor(src)
        const right = Math.min(frames - 1, left + 1)
        const part = src - left
        let sum = 0
        for (let c = 0; c < channels; c += 1) {
          const line = lines[c]
          sum += line[left] * (1 - part) + (line[right] ?? line[left]) * part
        }
        const value = Math.max(-1, Math.min(1, sum / channels))
        view.setInt16(at, value < 0 ? value * 0x8000 : value * 0x7fff, true)
        at += 2
      }
      return bytes
    }

    function bytesToBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      }
      return btoa(binary)
    }

    /** 一次能直接送过去的 base64 长度上限。宿主给 callHost 的参数上限是 256 KB，这里留一半余量 */
    const REF_INLINE_MAX = 128 * 1024

    /**
     * 把一段参考音频送到后端存下来。
     *
     * 为什么要分块：宿主对 `callHost` 的参数设了**硬上限 256 KB**
     * （宿主 `plugin-api.js` 的 `MAX_HANDLER_ARGS`，判据是 `JSON.stringify(参数).length`）；
     * 而 base64 会让体积再涨三分之一 —— 8.6 秒的 24kHz 单声道 wav 是 413 KB，
     * 转成 base64 就 551 KB，一次送必然报「callHost 的参数不能超过 256 KB」。
     *
     * 小的仍然一次送（`ref-import`），省三趟往返；大的切块：
     * `begin` 交代总字节 → 每块 `chunk` → `end` 让后端拼起来落盘。
     * 后端从 `begin` 返回它收多大一块（`chunkMax`），这边照着切，两边同一个数。
     */
    async function uploadRefAudio(host, name, text, wav, onProgress) {
      const base64 = bytesToBase64(wav)
      if (base64.length <= REF_INLINE_MAX) {
        return await host.call('ref-import', { name, text, wav: base64 })
      }
      const begin = await host.call('ref-upload-begin', { name, text, bytes: wav.length })
      if (!begin || begin.ok === false) return begin || { ok: false, error: '上传没能开始' }
      const size = Math.max(16 * 1024, Number(begin.chunkMax) || REF_INLINE_MAX)
      const total = Math.max(1, Math.ceil(base64.length / size))
      for (let i = 0; i < total; i += 1) {
        if (typeof onProgress === 'function') onProgress(i + 1, total)
        const part = await host.call('ref-upload-chunk', {
          id: begin.id,
          index: i,
          data: base64.slice(i * size, (i + 1) * size),
        })
        if (!part || part.ok === false) {
          return part || { ok: false, error: '第 ' + (i + 1) + ' 段没传上去' }
        }
      }
      return await host.call('ref-upload-end', { id: begin.id })
    }

    /** 用浏览器读玩家选的音频；读不出来（不是音频 / 编码不支持）就抛错，由界面说人话 */
    async function decodeAudioFile(file) {
      const Ctx = window.AudioContext || window.webkitAudioContext
      if (!Ctx) throw new Error('这个界面没有音频解码能力')
      if (typeof file.arrayBuffer !== 'function') throw new Error('读不到这个文件')
      const bytes = await file.arrayBuffer()
      const ctx = new Ctx()
      try {
        return await ctx.decodeAudioData(bytes)
      } finally {
        try { ctx.close() } catch (error) { void error }
      }
    }

    // ---------- 样式 ----------

    /** 服务端的 genderFrom → 人话。排查「这个男的为什么是女声」时看得懂它来自哪一档 */
    const GENDER_LAYER = { card: '卡', archive: '档案', prev: '上一轮', live: '本轮', manual: '手改', player: '主角设置', name: '从名字判断的' }

    const sectionTitle = {
      fontSize: '13px',
      fontWeight: 600,
      color: '#9fb0c8',
      margin: '16px 0 8px',
      letterSpacing: '.04em',
    }

    const cardStyle = {
      background: 'rgba(255,255,255,.04)',
      border: '1px solid rgba(255,255,255,.08)',
      borderRadius: '10px',
      padding: '12px 14px',
    }

    const btn = (active, disabled) => ({
      background: active ? 'rgba(96,165,250,.22)' : 'rgba(255,255,255,.06)',
      color: disabled ? '#6b7688' : '#dfe4ec',
      border: '1px solid ' + (active ? 'rgba(96,165,250,.6)' : 'rgba(255,255,255,.14)'),
      borderRadius: '8px',
      padding: '6px 12px',
      cursor: disabled ? 'default' : 'pointer',
      fontSize: '12.5px',
      fontFamily: 'inherit',
    })

    /** 字节数说人话 */
    function formatBytes(value) {
      const bytes = Number(value) || 0
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(2) + ' MB'
      return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    const selectStyle = {
      background: '#0f131a',
      color: '#dfe4ec',
      border: '1px solid rgba(255,255,255,.16)',      borderRadius: '8px',
      padding: '5px 8px',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      minWidth: '120px',
    }

    // 角色音色那一列是「可选可填」的输入框，不是下拉框
    const inputStyle = {
      background: '#0f131a',
      color: '#dfe4ec',
      border: '1px solid rgba(255,255,255,.16)',
      borderRadius: '8px',
      padding: '5px 8px',
      fontSize: '12.5px',
      fontFamily: 'inherit',
    }

    // 二选一的按钮（本地 audio.cpp / 自定义 API）
    const seg = active => ({
      padding: '6px 14px',
      borderRadius: '8px',
      border: '1px solid ' + (active ? 'rgba(96,165,250,.65)' : 'rgba(255,255,255,.14)'),
      background: active ? 'rgba(96,165,250,.16)' : 'transparent',
      color: active ? '#93c5fd' : '#9aa6b6',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      cursor: 'pointer',
    })

    // 表单一行：上面标题、中间控件、下面小字说明
    const field = (label, control, hint) => h('div', { style: { marginBottom: '10px' } },
      h('div', { style: { color: '#9aa6b6', fontSize: '12px', marginBottom: '3px' } }, label),
      control,
      hint ? h('div', { style: { color: '#6b7688', fontSize: '11px', marginTop: '3px' } }, hint) : null,
    )

    /** 能力徽章：有这个能力是亮色，没有就压暗并划线，一眼看出模型缺什么 */
    const capBadge = (label, on) => h('span', {
      key: label,
      title: on ? '这个模型支持' : '这个模型不支持',
      style: {
        padding: '1px 7px',
        borderRadius: '999px',
        fontSize: '11px',
        border: '1px solid ' + (on ? 'rgba(74,222,128,.45)' : 'rgba(255,255,255,.14)'),
        background: on ? 'rgba(74,222,128,.12)' : 'transparent',
        color: on ? '#86efac' : '#5c6779',
        textDecoration: on ? 'none' : 'line-through',
        whiteSpace: 'nowrap',
      },
    }, label)

    /**
     * 模型参数的中文名。没列到的参数直接用原字段名——
     * audio.cpp 以后加新参数时不需要改这里，界面照样能生成控件。
     */
    const OPTION_LABELS = {
      instruct: '音色描述',
      reference_text: '参考音频逐字稿',
      guidance_scale: '描述遵循强度',
      seed: '随机种子',
      temperature: '随机度',
      depth_temperature: '深层随机度',
      language: '语言',
      voice_id: '内置音色',
      template_name: '合成模板',
      emotion_text: '情绪描述',
      emotion_alpha: '情绪强度',
      num_inference_steps: '推理步数',
      speed: '语速',
      voice_samples: '参考样本',
      x_vector_only_mode: '只学音色不学内容',
      duration_scale: '时长缩放',
      max_tokens: '最长时长',
      min_tokens: '最短时长',
      text_chunk_size: '分段长度',
      text_chunk_mode: '分段方式',
      top_k: '采样候选数',
      top_p: '采样累计概率',
      repetition_penalty: '重复惩罚',
      do_sample: '随机采样',
      max_frames: '最长帧数',
      min_frames: '最短帧数',
      stop_threshold: '停止阈值',
      use_emotion_text: '启用情绪描述',
      interval_silence_ms: '句间静音（毫秒）',
      stream_chunk_policy: '流式分块策略',
      stream_frames_per_event: '每次推送帧数',
    }
    const optionLabel = name => OPTION_LABELS[name] || name
    /** 参数说明：只解释最常被问到的几个，其余留空 */
    const OPTION_HINTS = {
      instruct: '这个模型用文字描述来控制音色和语气。角色在「角色素材」里填的声音名会换算成这里的描述。',
      reference_text: '参考音频里逐字对应的稿子，要和音频一字不差。',
      guidance_scale: '越高越严格照描述来，低了音色会飘。Breeze 建议 4。',
      seed: '固定种子 + 同一句台词 = 每次都一样的声音，方便复现。',
      temperature: '越高越有起伏，也越容易跑调。',
      language: '有的模型要显式指定语言，auto 表示自己判断。',
      voice_id: '用模型自带的那几个音色，不走文字描述。',
      template_name: '决定这次合成走「零样本克隆」「跨语言」还是「描述控制」。',
      emotion_text: '有的模型要单独一段情绪文字，和音色描述分开填。',
      num_inference_steps: '越高越慢越稳。',
      speed: '大于 1 变快。',
    }
    const optionHint = name => OPTION_HINTS[name] || ''

    /** 一个参数 → 一个控件。类型照规格来：bool 复选框、enum 下拉、int/float 数字框、其余文本框 */
    const optionControl = (item, value, onChange) => {
      if (item.type === 'bool') {
        return h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', color: '#dfe4ec' } },
          h('input', { type: 'checkbox', checked: value === true, onChange: event => onChange(event.target.checked) }),
          value === true ? '开' : '关',
        )
      }
      if (Array.isArray(item.values) && item.values.length) {
        return h('select', {
          style: { ...selectStyle, width: '100%', boxSizing: 'border-box' },
          value: value === null || value === undefined ? '' : String(value),
          onChange: event => onChange(event.target.value),
        },
          h('option', { value: '' }, '（模型默认）'),
          item.values.map(choice => h('option', { key: String(choice), value: String(choice) }, String(choice))),
        )
      }
      if (item.type === 'int' || item.type === 'float') {
        return h('input', {
          type: 'number',
          step: item.type === 'int' ? '1' : 'any',
          style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
          value: value === null || value === undefined ? '' : value,
          onChange: event => onChange(event.target.value === '' ? '' : Number(event.target.value)),
        })
      }
      return h('input', {
        style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
        value: value === null || value === undefined ? '' : String(value),
        onChange: event => onChange(event.target.value),
      })
    }

    /**
     * 声音设计那块的外观。
     * 这里只写布局：底色、边框、字色交给 effect 用 !important 压，
     * 因为宿主皮肤里有的规则会把这块压成白底，普通内联样式赢不了。
     */
    const formCard = {
      position: 'relative',
      borderRadius: '10px',
      padding: '12px',
      marginBottom: '4px',
    }
    /** 强制这层元素的外观，每次渲染后都重压一遍 */
    const FORM_SKIN = [
      ['background', '#151b24'],
      ['background-color', '#151b24'],
      ['background-image', 'none'],
      ['border', '1px solid rgba(255,255,255,.14)'],
      ['border-radius', '10px'],
      ['padding', '12px'],
      ['color', '#dfe4ec'],
      // 宿主皮肤可能用 inset 阴影刷底面，它会画在背景之上、文字之下
      ['box-shadow', 'none'],
      ['text-shadow', 'none'],
      // 里面的输入框、下拉框也按深色渲染
      ['color-scheme', 'dark'],
    ]
    /** 声音设计里的按钮：给实色，别用半透明白 */
    const formBtn = (disabled) => ({
      padding: '5px 12px',
      borderRadius: '8px',
      border: '1px solid ' + (disabled ? 'rgba(255,255,255,.10)' : 'rgba(90,169,255,.55)'),
      background: disabled ? '#1c232d' : '#1d3550',
      color: disabled ? '#69737f' : '#cfe6ff',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
    })

    // ---------- 控制台内容（浮层和面板共用）----------

    /** 前端这个号必须和 index.mjs 里的 PLUGIN_VERSION 一致；不一致就是宿主侧还没重载 */
    const EXPECTED_HOST = '2.6.16'
    /** 前端这一侧的构建号；只用来确认浏览器里跑的是不是最新代码 */
    const CLIENT_BUILD = 'c68'

    // ──────────────────────────────────────────────────────────
    // 「关于与更新」页（2.6.13）
    // 与视觉小说 / 视觉生图同一套版式：版本 → 检查更新 → 更新日志 → 怎么更新 → 数据在哪 → 上手清单 → 系列插件。
    // 只展示 + 检查更新（查 GitHub 最新 Release）；真正的「更新」在酒馆「设置 → DSH Tavern → 插件」里点。
    // ──────────────────────────────────────────────────────────
    const ABOUT_CARD = {
      background: '#1c222d',
      border: '1px solid rgba(255,255,255,.08)',
      borderRadius: '10px',
      padding: '14px 16px',
      marginBottom: '12px',
      color: '#dfe4ec',
      fontSize: '13px',
      lineHeight: 1.7,
    }
    const ABOUT_MUTED = { color: '#9aa3b2', fontSize: '12px', lineHeight: 1.65 }
    const ABOUT_TITLE = { fontSize: '14px', fontWeight: 600, marginBottom: '8px', color: '#f0f3f8' }
    const ABOUT_BTN = {
      background: 'rgba(110,168,255,.16)', color: '#bcd4ff', border: '1px solid rgba(110,168,255,.35)',
      borderRadius: '8px', padding: '5px 12px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '12.5px',
    }
    const ABOUT_LINK = { color: '#8bb8ff', textDecoration: 'none' }
    function VoiceAboutPage() {
      const [info, setInfo] = useState(null)
      const [err, setErr] = useState('')
      const [checking, setChecking] = useState(false)
      const [update, setUpdate] = useState(null)
      useEffect(() => {
        let alive = true
        if (!host || typeof host.call !== 'function') { setErr('暂时连不上插件，请刷新页面再试'); return undefined }
        host.call('about', {}).then((res) => { if (alive) setInfo(res) }).catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
        return () => { alive = false }
      }, [])
      const runCheck = () => {
        if (checking) return
        setChecking(true)
        setUpdate(null)
        host.call('check-update', {}).then((res) => { setUpdate(res || { error: '没有返回结果' }) })
          .catch((e) => setUpdate({ error: String((e && e.message) || e) }))
          .finally(() => setChecking(false))
      }
      if (err) return h('div', { style: ABOUT_CARD }, '关于信息没读出来：' + err)
      if (!info) return h('div', { style: ABOUT_CARD }, '正在读取版本信息…')
      const version = String(info.version || '')
      const source = info.source || {}
      const data = info.data || {}
      const check = update
      let checkLine = ''
      if (check) {
        if (check.error) checkLine = check.error
        else if (check.noRelease) checkLine = '这个仓库还没发过版本（Release）'
        else if (check.hasUpdate) checkLine = '有新版本 v' + check.latest + (check.publishedAt ? ('（' + String(check.publishedAt).slice(0, 10) + ' 发布）') : '')
        else checkLine = '当前已是最新版本' + (check.latest ? ('（v' + check.latest + '）') : '')
      }
      return h('div', null,
        h('div', { style: ABOUT_CARD },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '15px', fontWeight: 600 } }, info.title || '酒馆配音'),
            h('span', { style: { fontSize: '12px', color: '#9aa6b8', padding: '1px 8px', borderRadius: '999px', background: 'rgba(255,255,255,.06)' } }, 'v' + version),
            h('span', { style: { fontSize: '12px', color: '#9aa6b8', padding: '1px 8px', borderRadius: '999px', background: 'rgba(255,255,255,.06)' } }, source.label || '手动放入'),
          ),
          h('div', { style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px' }) }, info.tagline || ''),
          h('div', { style: { marginTop: '10px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: ABOUT_BTN, disabled: checking, onClick: runCheck }, checking ? '正在检查…' : '检查更新'),
            checkLine ? h('span', { style: { fontSize: '12.5px', color: check && check.hasUpdate ? '#f0c674' : (check && check.error ? '#f0b45c' : '#9aa3b2') } }, checkLine) : null,
            check && check.hasUpdate && check.url ? h('a', { href: check.url, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, '看这一版的更新说明 →') : null,
          ),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '更新日志'),
          (info.changelog || []).map((entry, idx) => h('details', { key: entry.version, open: idx < 2, style: { marginBottom: '6px' } },
            h('summary', { style: { cursor: 'pointer', color: '#dfe4ec', fontSize: '13px' } },
              'v' + entry.version + (entry.version === version ? '（当前）' : '') + (entry.date ? '　' + entry.date : '')),
            h('div', { style: { padding: '6px 0 2px 12px', borderLeft: '2px solid rgba(255,255,255,.10)', marginLeft: '6px' } },
              (entry.groups || []).map((group, gi) => h('div', { key: gi, style: { marginBottom: '6px' } },
                h('div', { style: { fontSize: '12px', color: '#8fb8ff', marginBottom: '2px' } }, group.title),
                (group.items || []).map((item, ii) => h('div', { key: ii, style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.65 } }, '· ' + item)),
              )),
            ),
          )),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '怎么更新'),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } },
            source.kind === 'github'
              ? '① 你这份是从 GitHub 仓库装的：到「设置 → DSH Tavern → 插件」找到本插件，点「更新」即可；旧版会自动备份到 data\\plugin-backups\\。'
              : '① 推荐以后用 GitHub 仓库安装（设置 → DSH Tavern → 插件 → 粘贴仓库地址），以后就能在那页一键更新；现在是「' + (source.label || '手动放入') + '」，下载新包覆盖或重新上传 ZIP 即可。',
          ),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } }, '② 更新完必须「完全退出 DSH 再重开」（托盘退出），页面按 Ctrl+F5 刷新。'),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } }, '③ 更新只换插件代码，不会动你的数据（下面列的那些）。'),
          h('div', { style: { marginTop: '8px', display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '12.5px' } },
            info.repo ? h('a', { href: info.repo, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, 'GitHub 仓库') : null,
            info.releases ? h('a', { href: info.releases, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, '发布页（更新说明 / 历史版本 ZIP）') : null,
          ),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '你的数据在哪'),
          h('div', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '12px', color: '#dfe4ec', background: 'rgba(120,140,170,.12)', padding: '8px 10px', borderRadius: '6px', wordBreak: 'break-all', userSelect: 'all' } }, data.dir || '（没读到）'),
          (data.items || []).length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(90px, auto) 1fr', gap: '4px 12px', fontSize: '12px', marginTop: '10px' } },
            data.items.flatMap((item) => [
              h('span', { key: item.label + '-k', style: { color: '#9aa3b2' } }, item.label),
              h('span', { key: item.label + '-v', style: { color: item.ok ? '#8fd18f' : '#f0b45c' } }, (item.ok ? '✓ ' : '○ ') + (item.detail || '')),
            ]),
          ) : null,
          data.note ? h('div', { style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px', color: '#f0b45c' }) }, data.note) : null,
          (info.dataRule || []).map((line, i) => h('div', { key: i, style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px' }) }, line)),
        ),
        (info.checklist || []).length ? h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '上手清单'),
          (info.checklist || []).map((item) => h('div', { key: item.key, style: { display: 'flex', gap: '8px', alignItems: 'baseline', marginBottom: '4px', flexWrap: 'wrap' } },
            h('span', { style: { color: item.ok ? '#8fd18f' : '#f0b45c', fontSize: '12.5px' } }, item.ok ? '✓' : '○'),
            h('span', { style: { fontSize: '12.5px', color: '#cfd6e2' } }, item.label + '：' + (item.detail || '')),
          )),
        ) : null,
        (info.series || []).length ? h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '同一系列的插件'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' } },
            (info.series || []).map((item) => h('div', { key: item.id, style: { border: '1px solid rgba(255,255,255,.08)', borderRadius: '8px', padding: '10px 12px' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600 } },
                item.name,
                h('span', { style: { fontSize: '11px', fontWeight: 400, color: item.installed ? '#8fd18f' : '#9aa3b2' } }, item.installed ? ('已装 v' + item.version) : '未安装'),
              ),
              h('div', { style: { fontSize: '12px', color: '#9aa3b2', marginTop: '4px', lineHeight: 1.6 } }, item.tagline || ''),
              h('a', { href: item.repo, target: '_blank', rel: 'noopener noreferrer', style: Object.assign({}, ABOUT_LINK, { fontSize: '12px' }) }, 'GitHub 仓库 →'),
            )),
          ),
        ) : null,
      )
    }

    // ---------- 设置页分页 ----------
    // 状态 / 音色 / 角色 / 克隆 / 播放。默认停在「角色」——那是每天真要动的地方。
    // 「克隆」这一页只有当前模型支持参考音频克隆才出现（见 tabList）。
    const TAB_KEY = 'dsh-breeze-tab'
    const TABS = [
      { id: 'status', label: '状态', hint: '用哪个配音来源、连没连上、上一轮预生成跑了多少' },
      { id: 'voice', label: '音色', hint: '试听、设计自定义音色、没配声音时按性别自动选' },
      { id: 'cast', label: '角色', hint: '每个角色用哪个声音，一键写进角色素材' },
      { id: 'clone', label: '克隆', hint: '有参考音频的角色，音色钉死', needs: 'clone' },
      { id: 'play', label: '播放', hint: '自动配音开关、语音缓存清理' },
      { id: 'about', label: '关于与更新', hint: '版本、更新日志、怎么更新、数据在哪' },
    ]
    /** 页签永远全部显示：模型缺什么能力，点进去用红字说清楚，不偷偷藏掉 */
    function tabList() {
      return TABS
    }
    /** 当前模型缺这一页需要的能力时返回一句原因；能用返回空串 */
    function tabBlockReason(id, caps) {
      const item = TABS.find(entry => entry.id === id)
      if (!item || !item.needs || !caps) return ''
      if (caps[item.needs]) return ''
      return item.needs === 'clone' ? '这个模型不支持参考音频克隆' : '这个模型没有这一页需要的能力'
    }
    function tabPref() {
      try {
        const saved = localStorage.getItem(TAB_KEY)
        if (saved && TABS.some(item => item.id === saved)) return saved
      } catch (error) { void error }
      return 'cast'
    }
    function saveTabPref(value) {
      try { localStorage.setItem(TAB_KEY, value) } catch (error) { void error }
    }

    /** 角色表默认显示几行，超出就折叠 */
    const CHARACTER_ROW_LIMIT = 6

    /**
     * 最近一次渲染正文 / 舞台时看到的这一局 id。
     * 侧栏控制台本身拿不到 gameId，靠这个值传给宿主，才能读到运行时新生成的角色。
     * 存一份到本地，重开 DSH 也不会丢。
     */
    const GAME_ID_KEY = 'dsh-breeze-game-id'
    let seenGameId = (() => {
      try { return window.localStorage.getItem(GAME_ID_KEY) || '' } catch { return '' }
    })()
    function noteGameId(value) {
      const id = String(value || '')
      if (!id || id === seenGameId) return
      seenGameId = id
      try { window.localStorage.setItem(GAME_ID_KEY, id) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:1943）：', __err) }
      // 换了局就重新拉一次标注，并清掉上一局留在 DOM 上的标记
      try {
        stopAuto()
        autoDone.clear()
        autoBaseline.delete(realGameId)
        segmentCache = {}
        realGameId = ''
        lastStamp = '' // 换局一定要让指纹失效，否则新局的台词可能不重新包一遍
        clearVoiceLines()
        void refreshVoiceLines()
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:1954）：', __err) }
    }

    /**
     * 宿主页面「现在打开的是哪一局」。
     *
     * 3.7 起正文层不再挂 `data-session`，侧栏入口也拿不到 gameId —— 面板只能问 DSH 页面自己
     * 记的那份（同一站点下的 localStorage `dsh.sessions.current`，宿主主视图当前会话）。
     * 读不到就返回空串，交给后端退到「最近打开的一局」；返回的是**候选**，后端会先验证它真是游玩局。
     */
    function currentGameHint() {
      try {
        const raw = window.localStorage.getItem('dsh.sessions.current')
        if (raw) {
          const parsed = JSON.parse(raw)
          const id = String((parsed && parsed.sessionId) || '')
          if (id) return id
        }
      } catch (error) { void error }
      return ''
    }

    // 「自动配音」与「换模型清缓存」这两个偏好，和视觉小说那半边共用同一套 localStorage key。
    // 拆成两个插件后各自留一份读写，值仍然是同一个：在哪个面板改都生效。
    const AUTO_READ_KEY = 'dsh-breeze-auto-read'
    const MODEL_CLEAR_KEY = 'dsh-breeze-model-clear'
    /**
     * 总开关的本地镜像。真身是 config.json 的 enabled（服务端合成前要看），
     * 这里只是给「别的插件」一个不用发请求就能读到的答案：
     * 视觉小说的正文工具条每层都要判断「现在能不能出声」，为这个去 callHost 不划算。
     * 两边写的是同一个 key，谁改了另一个下次读就是新值。
     */
    const VOICE_ON_KEY = 'dsh-breeze-voice-enabled'

    function voiceOnPref() {
      try {
        // 没存过就是开：这一版之前一直是开的，升级上来不该突然变哑
        return localStorage.getItem(VOICE_ON_KEY) !== '0'
      } catch (error) { return true }
    }

    function saveVoiceOnPref(value) {
      try { localStorage.setItem(VOICE_ON_KEY, value ? '1' : '0') } catch (error) { /* 存不了就只在本次页面有效 */ }
    }

    function autoReadPref() {
      try { return localStorage.getItem(AUTO_READ_KEY) === '1' } catch (error) { return false }
    }

    function saveAutoReadPref(value) {
      try { localStorage.setItem(AUTO_READ_KEY, value ? '1' : '0') } catch (error) { /* 存不了就只在本次页面有效 */ }
    }

    /**
     * 台词音量，0~100 的整数。**两个插件共用这一个 key**（`dsh-breeze-voice-volume`）：
     * 视觉小说「配乐」页那根「台词」滑条拖的就是它。
     * 为什么要有：以前 new Audio 不给 volume，等于永远 1.0 —— 用户把 BGM 压到 20 之后，
     * 念白就显得特别吵，而插件这边没有任何地方能调。
     */
    const VOICE_VOLUME_KEY = 'dsh-breeze-voice-volume'
    /** 视觉小说那边拖完滑条会派这个事件，正在念的这句立刻跟着变 */
    const VOICE_VOLUME_EVENT = 'dsh-voice-volume'

    function voiceVolumePref() {
      try {
        const raw = Number(localStorage.getItem(VOICE_VOLUME_KEY))
        // 没存过 → 100（跟这版之前一样，升级上来不该突然变小声）
        if (!Number.isFinite(raw)) return 100
        return Math.max(0, Math.min(100, Math.round(raw)))
      } catch (error) { return 100 }
    }

    /** 给 <audio> 用的 0~1。每次播放现读，拖完滑条下一句就生效 */
    function voiceVolume() {
      return voiceVolumePref() / 100
    }

    /** 正在念的那句也跟着变（不用等下一句），由视觉小说那边的滑条触发 */
    function applyVoiceVolumeNow() {
      const value = voiceVolume()
      try { if (lineAudio) lineAudio.volume = value } catch (error) { void error }
      try { if (autoAudio) autoAudio.volume = value } catch (error) { void error }
    }

    /** 存一次音量：写 key → 作用到正在念的音频 → 通知另一侧把滑条读数跟上 */
    function saveVoiceVolumePref(value) {
      const next = Math.max(0, Math.min(100, Math.round(Number(value) || 0)))
      try { localStorage.setItem(VOICE_VOLUME_KEY, String(next)) } catch (error) { void error }
      applyVoiceVolumeNow()
      try { window.dispatchEvent(new CustomEvent(VOICE_VOLUME_EVENT, { detail: next })) } catch (error) { void error }
      return next
    }

    function ConsoleBody(props) {
      // 当前是哪一页。真身在外壳那边（标题栏右侧的下拉），这里留一份兜底，
      // 单独挂 ConsoleBody 时也能自己切。
      const [tabSelf, setTabSelf] = useState(() => tabPref())
      const tab = (props && props.tab) || tabSelf
      const setTab = (next) => {
        setTabSelf(next)
        saveTabPref(next)
        try { if (props && props.onTab) props.onTab(next) } catch (error) { void error }
      }
      // 总开关。真身是 config.json 的 enabled（服务端合成前要看），
      // 这里先按本地镜像显示，status 回来再拿服务端那份校准。
      const [enabled, setEnabled] = useState(() => voiceOnPref())
      const [enabledBusy, setEnabledBusy] = useState(false)
      const [status, setStatus] = useState(null)
      // 服务连不上时自动切到「状态」：省得翻半天找为什么没声音。
      // 只在「正常 → 不正常」那一下切，你手动翻走之后不会被拽回来。
      const wasHealthy = useRef(true)
      useEffect(() => {
        const nowHealthy = !status || status.healthy !== false
        if (!nowHealthy && wasHealthy.current) {
          saveTabPref('status')
          setTab('status')
        }
        wasHealthy.current = nowHealthy
      }, [status && status.healthy])

      // 换对话时把新局号记下来。之前这个函数写了却没人调用，
      // 于是换一局后还在拿着上一局的标注找台词——页面上自然一个喇叭都没有。
      useEffect(() => {
        const id = String((props && props.gameId) || '')
        if (id) noteGameId(id)
      }, [props && props.gameId])

      // 「提前合成」和「连旁白一起念」真正存在插件配置里（服务端也要读），
      // 服务状态回来以后按它校准两个开关，免得界面显示和实际生效的不一样。
      useEffect(() => {
        if (!status) return
        if (typeof status.prewarm === 'boolean') setPrewarm(status.prewarm)
        if (typeof status.readNarration === 'boolean') setNarrationOn(status.readNarration)
        // 总开关以服务端那份为准（真身是 config.json）。顺手把本地镜像写成一样，
        // 视觉小说那边读的就是这个镜像 —— 不校准的话，改完配置文件重启，
        // 面板显示关着、那边却以为开着。
        if (typeof status.enabled === 'boolean') {
          setEnabled(status.enabled)
          saveVoiceOnPref(status.enabled)
        }
      }, [status && status.prewarm, status && status.readNarration, status && status.enabled])

      /**
       * 总开关切换：先改界面（点了就有反应），再串到服务端。
       * 服务端那份（config.json 的 enabled）才是真闸：视觉小说的逐句朗读是直接
       * callHost('speak-line')，不经过这个面板，只在前端拦挡不住。
       */
      async function toggleEnabled(next) {
        if (enabledBusy) return
        setEnabledBusy(true)
        setEnabled(next)
        saveVoiceOnPref(next)
        // 关掉就立刻停，别让已经排上的整层朗读继续念下去
        if (!next) { try { stopAuto() } catch (error) { void error } }
        // 楼层上的「重念这层」按钮跟着变灰 / 恢复
        try { paintBars() } catch (error) { void error }
        try {
          await host.call('set-enabled', { enabled: next })
        } catch (error) {
          setMessage({ kind: 'error', text: '总开关没写进插件配置：' + (error?.message || error) + '（这次只在当前页面有效，重启后会回到旧值）' })
        } finally {
          setEnabledBusy(false)
        }
      }
      const [presets, setPresets] = useState(null)
      const [cards, setCards] = useState([])
      const [cardId, setCardId] = useState('')
      const [mapping, setMapping] = useState({})
      // 这轮手动改过音色的角色（只有它们会被写进角色素材，免得建议值被当成改动）
      const [voiceTouched, setVoiceTouched] = useState({})
      const [busy, setBusy] = useState('')
      const [playing, setPlaying] = useState('')
      const [message, setMessage] = useState(null)
      // 试听用的台词：预设按钮用各自的固定台词，角色行用这一句
      const [sampleLine, setSampleLine] = useState('少爷，欢迎回来。今天想先吃饭，还是先洗澡？')
      // 没单独配声音的角色，按性别用这两个
      const [fallback, setFallback] = useState({ female: '', male: '' })
      // 这张卡里有哪些角色：卡里开场的 NPC 表 + 这一局运行时新生成的角色
      const [characters, setCharacters] = useState([])
      // 一张卡能开好几局，变量各走各的：面板上先选「哪一局」，再读那一局的人
      const [games, setGames] = useState([])
      const [gameSel, setGameSel] = useState('')
      // loadCharacters 里读它，避免把 gameSel 塞进依赖触发二次请求
      const gameRef = useRef('')
      // 角色表折叠：默认只显示前几个，角色多了可以展开
      const [showAll, setShowAll] = useState(false)
      // 角色表来源信息
      const [charMeta, setCharMeta] = useState({ added: 0, live: false, liveError: '', gameId: '', cardId: '', turn: 0, read: null, game: null, why: '', temp: [] })
      const [charLoading, setCharLoading] = useState(false)
      // 手动绑定：这一局玩家自己改的性别 / 删掉的人 / 手动补的人（存在插件目录，不会被扫描刷掉）
      const [bindingPeople, setBindingPeople] = useState({})
      // 改动草稿：改性别、点 ✕、补一个人，全都只记在这里，按「保存」才落盘。
      // 面板一关（ConsoleBody 卸载）草稿就没了 —— 手滑点 ✕ 也不会真的把人删掉。
      const [bindDraft, setBindDraft] = useState({ gender: {}, hidden: {}, added: [], clear: false })
      const [bindBusy, setBindBusy] = useState('')
      // 「补一个人」那一行的输入
      const [newName, setNewName] = useState('')
      const [newGender, setNewGender] = useState('女')
      // 哪些行正在「自定义描述」模式
      const [customMode, setCustomMode] = useState({})
      // 声音设计草稿
      const [draftName, setDraftName] = useState('')
      const [draftDesc, setDraftDesc] = useState('')
      // 宿主侧回报的插件版本；空字符串表示宿主侧是旧代码、压根没回报
      const [hostVersion, setHostVersion] = useState(null)
      // 读角色表失败的原因
      const [charError, setCharError] = useState('')
      // 底色压不住时的诊断文字（正常为空）
      const [skinDiag, setSkinDiag] = useState('')
      // 克隆参考音频清单
      const [clone, setClone] = useState(null)
      const [cloneLoading, setCloneLoading] = useState(false)
      const [cloneToggling, setCloneToggling] = useState('')
      const [showCloneAll, setShowCloneAll] = useState(false)
      // 「添加参考音频」：展开状态、名字、逐字稿、选中并转好的那段音频
      const [refOpen, setRefOpen] = useState(false)
      const [refName, setRefName] = useState('')
      const [refText, setRefText] = useState('')
      const [refPick, setRefPick] = useState(null)
      const [refBusy, setRefBusy] = useState('')
      const [refMsg, setRefMsg] = useState(null)
      const [refDeleting, setRefDeleting] = useState('')
      const [cache, setCache] = useState(null)
      const [cacheBusy, setCacheBusy] = useState('')
      const [cacheConfirm, setCacheConfirm] = useState(false)
      const [autoRead, setAutoRead] = useState(() => autoReadPref())
      const [prewarm, setPrewarm] = useState(() => {
        try { return localStorage.getItem('dsh-breeze-prewarm') === '1' } catch { return false }
      })
      // 「连旁白一起念」：真正的值在插件配置里（服务端要读它决定预热哪些句子）
      const [narrationOn, setNarrationOn] = useState(false)
      const [linesOn, setLinesOn] = useState(() => voiceLinesOn())
      // 最新一层的「判定记录」：谁、什么情绪、用了哪个声音、这声音哪来的、有没有缓存、合成了多久
      const [report, setReport] = useState(null)
      const [reportBusy, setReportBusy] = useState(false)
      const [warmBusy, setWarmBusy] = useState(false)
      const [warmTest, setWarmTest] = useState('')
      // 服务上有哪些模型（audio.cpp 的 /v1/models），以及当前选中的那个
      const [models, setModels] = useState(null)
      const [modelPick, setModelPick] = useState('')
      const [modelBusy, setModelBusy] = useState('')
      const [modelMsg, setModelMsg] = useState(null)
      // 当前模型能干什么（宿主 /capabilities 回报）：决定哪几页出现、哪些块显示、发哪些参数
      const [caps, setCaps] = useState(null)
      // 模型参数表单的草稿：{ 参数名: 值 }
      const [optForm, setOptForm] = useState({})
      const [optBusy, setOptBusy] = useState('')
      const [optMsg, setOptMsg] = useState(null)
      const [showAdvanced, setShowAdvanced] = useState(false)
      // audio.cpp 安装目录：填了就能自动读它的 model_specs，装了新模型不用等插件更新
      const [dirForm, setDirForm] = useState('')
      const [dirBusy, setDirBusy] = useState('')
      const [dirMsg, setDirMsg] = useState(null)
      // 本地服务地址（默认 127.0.0.1:8080，可改；不预设任何机器路径）
      const [svcForm, setSvcForm] = useState('')
      const [svcBusy, setSvcBusy] = useState('')
      const [svcMsg, setSvcMsg] = useState(null)
      // 换模型时清不清语音缓存：旧缓存是旧模型合成的，默认不清
      const [clearOnModel, setClearOnModel] = useState(() => {
        try { return localStorage.getItem(MODEL_CLEAR_KEY) === '1' } catch { return false }
      })
      // 配音来源：audiocpp（本机 audio.cpp）/ openai（自定义 API）
      const [provider, setProvider] = useState('audiocpp')
      const [apiForm, setApiForm] = useState({
        name: '', baseUrl: '', model: '', voices: '', voice: '', format: 'mp3',
        instructions: false, hasKey: false, clearKey: false,
      })
      // 新填的密钥；留空表示不改已存的
      const [apiKey, setApiKey] = useState('')
      const [providerBusy, setProviderBusy] = useState('')
      const [providerMsg, setProviderMsg] = useState(null)
      // 「读接口」那颗按钮的状态：读音色列表用的是界面上还没保存的地址，跟「保存」分开
      const [voicesBusy, setVoicesBusy] = useState(false)
      const [voicesMsg, setVoicesMsg] = useState(null)
      const audioRef = useRef(null)
      const objectUrlRef = useRef('')
      // 声音设计那块的容器；底色要绕过样式表必须直接改 DOM
      const formRef = useRef(null)

      // 每次渲染后重压一遍：React 重写 style 会把 !important 冲掉
      useEffect(() => {
        const el = formRef.current
        if (!el) return
        for (const [key, value] of FORM_SKIN) {
          try { el.style.setProperty(key, value, 'important') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:2238）：', __err) }
        }
        // 底色仍然不是深色就把实情写出来（正常时不显示）
        try {
          const cs = window.getComputedStyle(el)
          const bg = String(cs.backgroundColor || '')
          if (bg !== 'rgb(21, 27, 36)') {
            const parent = el.parentElement
            const pcs = parent ? window.getComputedStyle(parent) : null
            setSkinDiag(
              '底色没压住：本块 bg=' + bg + '，阴影=' + String(cs.boxShadow || 'none').slice(0, 48) +
              '；外层 <' + (parent ? parent.tagName.toLowerCase() : '?') + '> class=' +
              (parent && parent.className ? String(parent.className).slice(0, 60) : '(无)') +
              ' bg=' + (pcs ? String(pcs.backgroundColor || '') : '?'),
            )
          } else if (skinDiag) {
            setSkinDiag('')
          }
        } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:2256）：', __err) }
      })

      // 克隆参考音频清单：哪些角色已经有 <名字>.wav + <名字>.txt
      const loadClone = useCallback(async () => {
        if (!host) return
        setCloneLoading(true)
        try {
          const result = await host.call('clone', {})
          setClone(result || null)
        } catch (error) {
          setClone({ error: String(error?.message || error), entries: [], usable: 0 })
        } finally {
          setCloneLoading(false)
        }
      }, [])

      // 开关某个角色的克隆：关掉后按「角色素材」里选的音色描述生成
      const toggleClone = useCallback(async (item) => {
        if (!host || !item?.usable) return
        setCloneToggling(item.name)
        try {
          const next = !item.enabled
          await host.call('clone-toggle', { name: item.name, enabled: next })
          setClone(current => {
            if (!current || !Array.isArray(current.entries)) return current
            const entries = current.entries.map(entry =>
              entry.name === item.name ? { ...entry, enabled: next } : entry)
            return {
              ...current,
              entries,
              enabled: entries.filter(entry => entry.enabled).length,
              narrator: entries.some(entry => entry.name === '旁白' && entry.enabled),
            }
          })
        } catch (error) {
          setMessage({ kind: 'error', text: '切换克隆失败：' + (error?.message || error) })
        } finally {
          setCloneToggling('')
        }
      }, [])

      /**
       * 选完文件就地转码：在点「保存」之前就让玩家看到「几秒 / 多大 / 有没有被截」，
       * 而不是存进去再发现「30 秒被剪了一半」。
       */
      const refReview = useCallback(async file => {
        if (!file) return
        setRefBusy('decode')
        setRefPick(null)
        setRefMsg(null)
        try {
          const audio = await decodeAudioFile(file)
          const full = Number(audio.duration) || 0
          const wav = encodeWavMono(audio, REF_MAX_SECONDS)
          setRefPick({
            file: file.name,
            full,
            seconds: Math.round(Math.min(full, REF_MAX_SECONDS) * 10) / 10,
            clipped: full > REF_MAX_SECONDS + 0.5,
            rate: audio.sampleRate,
            channels: audio.numberOfChannels,
            bytes: wav.length,
            wav,
          })
          // 文件名常常就是角色名（小艾·示例.wav）：空着的时候拿它当默认值，省一步输入
          const base = String(file.name || '').replace(/\.[^.]+$/, '').trim()
          if (base) setRefName(previous => previous || base)
        } catch (error) {
          setRefMsg({ kind: 'error', text: '读不了这个音频：' + (error?.message || error) + '。换成 wav / mp3 / m4a 再试。' })
        } finally {
          setRefBusy('')
        }
      }, [])

      const saveRef = useCallback(async () => {
        if (!host) return
        if (!refPick) { setRefMsg({ kind: 'error', text: '还没选音频文件' }); return }
        if (!refName.trim()) { setRefMsg({ kind: 'error', text: '要填角色名——和正文里写的一致，全名或简称都行' }); return }
        if (!refText.trim()) { setRefMsg({ kind: 'error', text: '要填这段音频的逐字稿（一字不差），缺了克隆用不上' }); return }
        setRefBusy('save')
        setRefMsg(null)
        try {
          // 大文件会分块送，这时把「第几块 / 共几块」摆在按钮上，否则十几秒不动像卡死
          const result = await uploadRefAudio(host, refName.trim(), refText.trim(), refPick.wav,
            (done, total) => {
              if (total > 1) setRefBusy('save ' + done + '/' + total)
            })
          if (!result || result.ok === false) {
            setRefMsg({ kind: 'error', text: String((result && result.error) || '保存失败') })
            return
          }
          setRefMsg({
            kind: 'ok',
            text: '已存「' + result.name + '」：' + result.seconds + ' 秒 · ' + formatBytes(result.bytes)
              + (result.replaced ? '（覆盖了同名的旧文件）' : '')
              + '。下一句就用这个音色念。',
          })
          setRefOpen(false)
          setRefName('')
          setRefText('')
          setRefPick(null)
          await loadClone()
        } catch (error) {
          setRefMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setRefBusy('')
        }
      }, [host, refPick, refName, refText, loadClone])

      const removeRef = useCallback(async item => {
        if (!host || !item) return
        const sure = window.confirm('删掉「' + item.name + '」的参考音频？\n\n会删掉 '
          + item.name + '.wav 和 ' + item.name + '.txt。删完这个角色就回到「按文字描述生成」的音色。')
        if (!sure) return
        setRefDeleting(item.name)
        try {
          const result = await host.call('ref-remove', { name: item.name })
          setRefMsg(result && result.ok
            ? { kind: 'ok', text: '已删掉「' + item.name + '」的参考音频' }
            : { kind: 'error', text: '没删掉：' + String((result && result.error) || '文件本来就不在了') })
          await loadClone()
        } catch (error) {
          setRefMsg({ kind: 'error', text: '删除失败：' + (error?.message || error) })
        } finally {
          setRefDeleting('')
        }
      }, [host, loadClone])

      /**
       * 打开参考音频所在文件夹。
       * 界面这边没有「打开本机路径」的能力（`tavernUi` 只给了 submitInput / setInput / speak），
       * 所以只能让后端替用户把系统文件管理器拉起来。目录不在时后端会先建出来。
       */
      const openRefDir = useCallback(async () => {
        if (!host) return
        setRefMsg(null)
        try {
          const result = await host.call('ref-open-dir', {})
          if (!result || result.ok === false) {
            setRefMsg({
              kind: 'error',
              text: '打不开文件夹：' + String((result && result.error) || '系统没让打开')
                + (result && result.dir ? '（路径：' + result.dir + '）' : ''),
            })
            return
          }
          setRefMsg({
            kind: 'ok',
            text: (result.created ? '文件夹原来不在，已经建好了，现在是空的：' : '已经在文件管理器里打开：')
              + String(result.displayDir || result.dir || ''),
          })
          // 目录是刚建出来的，列表还停在「没有这个目录」的状态，重读一遍
          if (result.created) await loadClone()
        } catch (error) {
          setRefMsg({ kind: 'error', text: '打不开文件夹：' + (error?.message || error) })
        }
      }, [host, loadClone])

      // 把一段已经合成好的音频放出来。预生成返回的是 /api/dsh-tavern/speech-audio?id=… 的地址，
      // 不再走一遍合成，所以零延迟、也不动缓存。
      const playSampleUrl = useCallback(async url => {
        if (!url) return false
        try {
          try { audioRef.current?.pause() } catch (error) { void error }
          const audio = new Audio(url)
          audio.volume = voiceVolume()
          audioRef.current = audio
          audio.onerror = () => setWarmTest('音频地址打不开：' + url)
          await audio.play()
          return true
        } catch (error) {
          setWarmTest('播放失败：' + (error?.message || error) + '（点一下页面任意位置再试，浏览器会拦自动播放）')
          return false
        }
      }, [])

      /** 放这段参考音频本身（不是拿它合成的），用来确认「我放对人了」。
       *  必须写在 playSampleUrl 之后：React 渲染时立刻求值依赖数组，
       *  写在前面就会撞「用了还没初始化的 const」→ 整个面板白屏（2.6.5 修的）。 */
      const listenRaw = useCallback(async item => {
        const ui = uiNow()
        if (!ui || typeof ui.assetUrl !== 'function') {
          setRefMsg({ kind: 'error', text: '这个界面拿不到素材地址，没法放原音' })
          return
        }
        setRefMsg(null)
        const played = await playSampleUrl(ui.assetUrl('音色/' + item.file))
        if (!played) setRefMsg({ kind: 'error', text: '放不出来：' + item.file })
      }, [playSampleUrl])

      // ---- 预生成自检：合成 1 句，看宿主到底有没有真在生成 ----
      const testWarm = useCallback(async () => {
        if (!host) return
        let gameId = (props && props.gameId) || seenGameId || ''
        if (!gameId) { try { gameId = window.localStorage.getItem(GAME_ID_KEY) || '' } catch (error) { void error } }
        if (!gameId) { setWarmTest('还没有局号：先在正文里读一楼'); return }
        const who = (characters || []).map(item => item && item.name).filter(Boolean)[0] || ''
        if (!who) { setWarmTest('角色表还是空的，先点上面的「刷新角色表」'); return }
        setWarmBusy(true)
        setWarmTest('测试中…')
        const key = 'warmtest-' + Date.now()
        const started = Date.now()
        try {
          const result = await host.call('warm', {
            gameId,
            key,
            lines: [{ speaker: who, text: '预生成测试，一二三。', emotion: 'neutral', narration: false }],
          })
          if (!result || !result.total) {
            setWarmTest('酒馆没接上：' + ((result && result.error) || '没有返回内容'))
            return
          }
          let info = null
          for (let i = 0; i < 80; i += 1) {
            await new Promise(resolve => setTimeout(resolve, 300))
            info = await host.call('warm-progress', { key })
            if (info && info.known && !info.running) break
          }
          const ms = Date.now() - started
          if (!info || !info.known) { setWarmTest('酒馆没回报进度'); return }
          const parts = [`${who} 这句用了 ${(ms / 1000).toFixed(1)} 秒`]
          parts.push(info.done ? '出音频了' : '没出音频')
          parts.push(`新合成 ${Number(info.slow) || 0} / 命中 ${Number(info.hits) || 0}`)
          if (info.aborted) parts.push('中断：' + info.aborted)
          // 「出音频了」但听不见等于没测：把这一句直接放出来
          const sample = info.sample || (info.result && info.result.sample) || null
          if (sample && sample.url) {
            const played = await playSampleUrl(sample.url)
            if (played) parts.push('已播放')
          } else if (info.done) {
            parts.push('酒馆没返回播放地址')
          }
          setWarmTest(parts.join('　'))
        } catch (error) {
          setWarmTest('失败：' + (error?.message || error))
        } finally {
          setWarmBusy(false)
        }
      }, [characters, playSampleUrl])

      // ---- 语音缓存：Tavern 只写不清，这里给个手动清理 ----
      const loadCache = useCallback(async () => {
        if (!host) return
        try {
          setCache(await host.call('cache', {}))
        } catch (error) {
          setMessage({ kind: 'error', text: '读取缓存失败：' + (error?.message || error) })
        }
      }, [])

      const cleanCache = useCallback(async (mode, extra) => {
        if (!host) return
        // busy 标记带上参数，好让对应那个按钮单独显示「清理中…」
        const label = extra && extra.keep ? ':' + extra.keep : extra && extra.days ? ':' + extra.days : ''
        setCacheBusy(mode + label)
        try {
          const result = await host.call('cache-clean', { mode, ...(extra || {}) })
          setCache(previous => ({
            ...(previous || {}),
            dir: result.dir || (previous && previous.dir) || '',
            files: Number(result.files) || 0,
            bytes: Number(result.bytes) || 0,
          }))
          setMessage({
            kind: 'ok',
            text: result.removed
              ? `已删 ${result.removed} 个缓存文件，释放 ${formatBytes(result.freed)}`
              : '没有需要删的缓存文件',
          })
        } catch (error) {
          setMessage({ kind: 'error', text: '清理失败：' + (error?.message || error) })
        } finally {
          setCacheBusy('')
          setCacheConfirm(false)
        }
      }, [])

      const refresh = useCallback(async () => {
        if (!host) {
          setMessage({ kind: 'error', text: '插件还没加载完，稍等再试' })
          return
        }
        try {
          const [statusResult, presetResult, cardResult, defaultResult] = await Promise.all([
            host.call('status'),
            host.call('presets'),
            host.call('cards'),
            host.call('defaults'),
          ])
          setStatus(statusResult)
          const savedBase = String(statusResult?.baseUrl || '')
          if (savedBase) setSvcForm(previous => (previous ? previous : savedBase))
          setHostVersion(String(statusResult?.pluginVersion || ''))
          setPresets(presetResult)
          if (defaultResult) setFallback({ female: defaultResult.female || '', male: defaultResult.male || '' })
          const list = (cardResult?.cards || []).filter(item => !item.error)
          setCards(list)
          // 打开面板默认读「本局」（2.6.14）：拿宿主当前会话的局号，去所有游玩局里找它属于哪张卡
          // （宿主给不出 / 对不上就用最近打开的那一局）。以前只看 lastCard —— 它可能停在
          // 很久以前看过的另一张卡上，于是角色页一打开读的是别的卡、别的局，得手动换「人物卡 / 哪一局」。
          let hereCard = ''
          const hint = currentGameHint()
          try {
            const all = await host.call('games', {})
            const rows = Array.isArray(all?.games) ? all.games : []
            const hit = (hint && rows.find(item => item && item.gameId === hint)) || rows[0]
            if (hit && hit.cardId && list.some(item => item.id === hit.cardId)) hereCard = hit.cardId
          } catch (error) { void error }
          if (list.length) {
            const last = String(statusResult?.lastCard || '')
            setCardId(previous => previous
              || hereCard
              || (last && list.some(item => item.id === last) ? last : '')
              || list[0].id)
          }
        } catch (error) {
          setMessage({ kind: 'error', text: '读取插件状态失败：' + (error?.message || error) })
        }
      }, [])

      // 「看这层怎么念的」：读最新一层的判定记录（谁 / 情绪 / 声音 / 来源 / 缓存 / 耗时）
      const loadReport = useCallback(async () => {
        if (!host) return
        setReportBusy(true)
        try {
          const keys = Object.keys(linesCache.turns).map(Number).filter(n => Number.isFinite(n)).sort((a, b) => a - b)
          const turn = keys.length ? keys[keys.length - 1] : 0
          if (!turn) {
            setReport({ error: '还没读到这一层的台词标注，等这一轮结算完再试。' })
            return
          }
          const got = await host.call('voice-report', { gameId: realGameId || seenGameId, turn })
          if (got && got.report) setReport({ ...got.report, dom: domMarkStats() })
          else setReport({ error: (got && got.error) || '读不到这一层的判定记录' })
        } catch (error) {
          setReport({ error: String((error && error.message) || error) })
        } finally {
          setReportBusy(false)
        }
      }, [])

      // 服务上能用哪些模型：/v1/models 就是 server.json 的 models 列表
      const loadModels = useCallback(async () => {
        if (!host) return
        setModelBusy('load')
        try {
          const result = await host.call('models')
          setModels(result)
          setModelPick(String(result?.current || ''))
          if (result?.error) setModelMsg({ kind: 'error', text: String(result.error) })
          else setModelMsg(null)
        } catch (error) {
          setModelMsg({ kind: 'error', text: '读模型列表失败：' + (error?.message || error) })
        } finally {
          setModelBusy('')
        }
      }, [])

      // 当前模型能干什么：哪几页出现、哪些块显示、发哪些参数，全看它
      const loadCaps = useCallback(async () => {
        if (!host) return
        try {
          const result = await host.call('capabilities')
          setCaps(result)
          const draft = {}
          for (const item of Array.isArray(result?.options) ? result.options : []) {
            draft[item.name] = item.value !== null && item.value !== undefined
              ? item.value
              : (item.specDefault !== null && item.specDefault !== undefined ? item.specDefault : '')
          }
          setOptForm(draft)
          setDirForm(String(result?.audioCppDir || ''))
        } catch (error) {
          setCaps(null)
          console.warn('[dsh-tavern-voice] 读模型能力失败:', error?.message || error)
        }
      }, [])

      const saveDir = useCallback(async () => {
        setDirBusy('save')
        setDirMsg(null)
        try {
          const result = await host.call('save-server', { dir: String(dirForm || '').trim() })
          if (!result?.changed) {
            setDirMsg({ kind: 'ok', text: '目录没变，认出 ' + result.families + ' 个模型家族' })
          } else {
            const bits = ['已重新扫描，认出 ' + result.families + ' 个模型家族']
            if (result.known === false) bits.push('当前模型还是认不出，检查目录填得对不对')
            setDirMsg({ kind: 'ok', text: bits.join('；') })
            await loadCaps()
            await loadModels()
          }
        } catch (error) {
          setDirMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setDirBusy('')
        }
      }, [dirForm, loadCaps, loadModels])

      // 保存本地服务地址（+ 顺手测一下通不通）；写进 config.json 的 baseUrl
      const saveServer = useCallback(async () => {
        if (!host || svcBusy === 'save') return
        setSvcBusy('save')
        setSvcMsg(null)
        try {
          const result = await host.call('save-server', { baseUrl: String(svcForm || '').trim(), dir: String(dirForm || '').trim() })
          setSvcForm(String(result?.baseUrl || ''))
          setDirForm(String(result?.dir || ''))
          setSvcMsg({
            kind: result?.healthy ? 'ok' : 'error',
            text: result?.healthy
              ? '已保存，服务正常：' + result.baseUrl
              : '已保存，但服务未响应：' + (result?.error || result?.baseUrl || ''),
          })
          await refresh()
          await loadCaps()
          await loadModels()
        } catch (error) {
          setSvcMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setSvcBusy('')
        }
      }, [host, svcBusy, svcForm, dirForm, refresh, loadCaps, loadModels])

      const saveOptions = useCallback(async () => {
        setOptBusy('save')
        setOptMsg(null)
        try {
          const result = await host.call('save-options', { options: optForm })
          const bits = []
          if (result?.applied?.length) bits.push('已保存 ' + result.applied.length + ' 个参数')
          else bits.push('已清空（都用模型默认值）')
          if (result?.dropped?.length) bits.push('模型不认、已忽略：' + result.dropped.join('、'))
          setOptMsg({ kind: 'ok', text: bits.join('；') })
          await loadCaps()
        } catch (error) {
          setOptMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setOptBusy('')
        }
      }, [optForm, loadCaps])

      const saveModel = useCallback(async () => {
        const pick = String(modelPick || '').trim()
        if (!pick) {
          setModelMsg({ kind: 'error', text: '先选一个模型' })
          return
        }
        // family 跟着选中的模型一起提交，宿主靠它决定发哪些参数
        const row = (models?.models || []).find(item => item.id === pick)
        setModelBusy('save')
        setModelMsg(null)
        try {
          const result = await host.call('save-model', { model: pick, family: row?.family || '', clearCache: clearOnModel })
          if (result?.changed) {
            const bits = ['已切到 ' + result.model]
            if (result.specName) bits.push(result.specName)
            if (result.cleared) bits.push('清掉 ' + result.cleared + ' 个旧模型合成的语音')
            else if (clearOnModel) bits.push('语音缓存本来就是空的')
            if (result.cleanError) bits.push('清缓存失败：' + result.cleanError)
            setModelMsg({ kind: result.cleanError ? 'error' : 'ok', text: bits.join('，') })
            await refresh()
            await loadCache()
            await loadModels()
            await loadCaps()
          } else {
            setModelMsg({ kind: 'ok', text: '当前就是这个模型，没有改动' })
          }
        } catch (error) {
          setModelMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setModelBusy('')
        }
      }, [modelPick, models, clearOnModel, refresh, loadCache, loadModels, loadCaps])

      // 配音来源 + 自定义 API 的配置（密钥只回「填没填」）
      const loadProvider = useCallback(async () => {
        if (!host) return
        try {
          const result = await host.call('provider')
          setProvider(result?.provider === 'openai' ? 'openai' : 'audiocpp')
          setApiForm(previous => ({ ...previous, ...(result?.api || {}), clearKey: false }))
          setClearOnModel(Boolean(result?.clearOnSwitch))
          setApiKey('')
        } catch (error) {
          setProviderMsg({ kind: 'error', text: '读配音来源失败：' + (error?.message || error) })
        }
      }, [])

      const saveProvider = useCallback(async nextProvider => {
        const target = nextProvider || provider
        setProviderBusy('save')
        setProviderMsg(null)
        try {
          const api = {
            name: apiForm.name,
            baseUrl: apiForm.baseUrl,
            model: apiForm.model,
            voices: apiForm.voices,
            voice: apiForm.voice,
            format: apiForm.format,
            instructions: apiForm.instructions === true,
          }
          if (apiKey.trim()) api.apiKey = apiKey.trim()
          if (apiForm.clearKey === true) api.clearKey = true
          const result = await host.call('save-provider', {
            provider: target,
            api,
            clearOnSwitch: clearOnModel,
          })
          setProvider(result?.provider === 'openai' ? 'openai' : 'audiocpp')
          setApiForm(previous => ({ ...previous, ...(result?.api || {}), clearKey: false }))
          setApiKey('')
          setClearOnModel(Boolean(result?.clearOnSwitch))
          const bits = [result?.changed ? '已保存' : '没有变化']
          if (result?.cleared) bits.push('清掉 ' + result.cleared + ' 个旧语音')
          if (result?.cleanError) bits.push('清缓存失败：' + result.cleanError)
          setProviderMsg({ kind: result?.cleanError ? 'error' : 'ok', text: bits.join('，') })
          await refresh()
          await loadCache()
          await loadModels()
        } catch (error) {
          setProviderMsg({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setProviderBusy('')
        }
      }, [provider, apiForm, apiKey, clearOnModel, refresh, loadCache, loadModels])

      /**
       * 点一下「本地 audio.cpp / 自定义 API」就**直接切过去并落盘**。
       *
       * 以前这里只改界面上的高亮，真正的保存要靠「自定义 API」那一块里的按钮。
       * 可那一块只在 `provider === 'openai'` 时才渲染 —— 一旦点「本地」，它连人带
       * 保存按钮一起消失，于是**没有任何入口能把「本地」写进配置**。
       * 表现（2026-11-23 实测）：界面明明选着本地，后端 config.json 还是
       * `provider: "openai"`，18 句台词全发去硅基流动合成，一直在花 API 的钱。
       *
       * 所以切换必须自己保存，而且**只提交来源、不带上半填的 API 表单**——
       * 切到本地时那些字段一个都不该被写进去。
       */
      const switchProvider = useCallback(async target => {
        if (!host || providerBusy === 'save') return
        const next = target === 'openai' ? 'openai' : 'audiocpp'
        setProvider(next)
        setProviderMsg(null)
        setProviderBusy('save')
        try {
          const payload = { provider: next, clearOnSwitch: clearOnModel }
          // 切到自定义 API 时把表单一起提交：地址 / 模型缺了会被当场拦下，
          // 界面正好停在表单上等人填 —— 不会出现「配置是 openai、地址却是空的」。
          if (next === 'openai') {
            const api = {
              name: apiForm.name,
              baseUrl: apiForm.baseUrl,
              model: apiForm.model,
              voices: apiForm.voices,
              voice: apiForm.voice,
              format: apiForm.format,
              instructions: apiForm.instructions === true,
            }
            if (apiKey.trim()) api.apiKey = apiKey.trim()
            if (apiForm.clearKey === true) api.clearKey = true
            payload.api = api
          }
          const result = await host.call('save-provider', payload)
          const landed = result?.provider === 'openai' ? 'openai' : 'audiocpp'
          setProvider(landed)
          const bit = [landed === 'openai' ? '已切到自定义 API' : '已切到本机 audio.cpp']
          if (landed === 'audiocpp') {
            // 本地服务没跑时别让人以为「切好了就有声」：先探一次服务。
            // models 里带 error 就是连不上；只剩一条 missing 的是「配置里写了但服务没有」，
            // 同样等于服务没起来，所以用「有没有一条不是 missing 的真模型」当活着的凭据。
            let alive = null
            try {
              const probe = await host.call('models')
              const rows = Array.isArray(probe?.models) ? probe.models : []
              alive = !probe?.error && rows.some(one => one && one.missing !== true)
            } catch (error) { alive = false }
            if (alive === false) bit.push('但本机服务没响应，先启动 audio.cpp 再用')
          }
          setProviderMsg({ kind: 'ok', text: bit.join('，') })
          await refresh()
          await loadCache()
          await loadModels()
        } catch (error) {
          setProviderMsg({ kind: 'error', text: '切换失败：' + (error?.message || error) })
          // 切「自定义 API」失败多半是地址 / 模型没填全 —— 停在表单上让人补，别弹回去。
          // 切「本地」失败才是真没写进去，那就退回界面上真实的那一份，别让界面撒谎。
          if (next !== 'openai') await loadProvider()
        } finally {
          setProviderBusy('')
        }
      }, [host, providerBusy, apiForm, apiKey, clearOnModel, refresh, loadCache, loadModels, loadProvider])

      // 向服务问一次「你有哪些音色」，把结果填进「音色列表」。
      // 没有通用标准：先试几个约定地址，读不到就用内置参考表（按服务名认人）。
      // 填完不自动保存 —— 让用户先看一眼对不对，再点「保存」。
      const fetchVoices = useCallback(async () => {
        if (!host || voicesBusy) return
        setVoicesBusy(true)
        setVoicesMsg(null)
        try {
          const result = await host.call('fetch-voices', {
            baseUrl: apiForm.baseUrl,
            model: apiForm.model,
          })
          const list = Array.isArray(result?.voices) ? result.voices : []
          const tried = Array.isArray(result?.tried) ? result.tried : []
          const trace = tried.length
            ? '试过：' + tried.map(one => one.path + ' ' + (one.status || one.why || '')).join('，')
            : ''
          if (!list.length) {
            setVoicesMsg({
              kind: 'error',
              text: '没读到音色。' + (result?.note || '去服务文档里抄音色 id 手填吧') + (trace ? '（' + trace + '）' : ''),
            })
            return
          }
          const joined = list.join(', ')
          setApiForm(previous => {
            // 原来的默认音色还在新名单里就留着，否则换成第一个
            const keep = previous.voice && list.includes(previous.voice) ? previous.voice : (list[0] || '')
            return { ...previous, voices: joined, voice: keep }
          })
          setVoicesMsg({
            kind: 'ok',
            text: '读到 ' + list.length + ' 个，来源：' + (result?.source || '接口')
              + (result?.note ? '。' + result.note : '')
              + '。确认没问题再点下面的「保存」。',
          })
        } catch (error) {
          setVoicesMsg({ kind: 'error', text: '读取失败：' + (error?.message || error) })
        } finally {
          setVoicesBusy(false)
        }
      }, [host, voicesBusy, apiForm.baseUrl, apiForm.model])

      // 换卡或换局时重新读角色表（卡里的初值 + 这一局运行时新生成的角色）
      const loadCharacters = useCallback(async () => {
        if (!host || !cardId) return
        setCharError('')
        setCharLoading(true)
        try {
          // gameRef 是「面板上手动选的局」；没选过就带上本局的局号（宿主当前会话优先，
          // 退回以前记的局号），服务端会先确认这个局号确实属于所选这张卡，不属于才退到这张卡最近打开的一局。
          const result = await host.call('characters', { card: cardId, gameId: gameRef.current || currentGameHint() || seenGameId })
          if (result?.error) setCharError(String(result.error))
          const list = result?.characters || []
          setCharacters(list)
          // 服务端会回它实际读的是哪一局（指定的局不属于这张卡时会换一局），以下发的为准
          const used = String(result?.gameId || '')
          gameRef.current = used
          setGameSel(used)
          setGames(Array.isArray(result?.games) ? result.games : [])
          setCharMeta({
            added: Number(result?.added) || 0,
            live: Boolean(result?.live),
            liveError: String(result?.liveError || ''),
            gameId: used,
            cardId: String(result?.cardId || ''),
            turn: Number(result?.turn) || 0,
            read: result?.read && typeof result.read === 'object' ? result.read : null,
            game: result?.game && typeof result.game === 'object' ? result.game : null,
            why: String(result?.why || ''),
            temp: Array.isArray(result?.temp) ? result.temp : [],
          })
          setMapping(previous => {
            const next = { ...previous }
            // 先认角色素材里已经存下来的音色，没有才用按性别猜的建议 ——
            // 以前只用 suggested，重开面板选过的音色看起来全变回「默认女」了。
            for (const item of list) if (!next[item.name]) next[item.name] = item.voice || item.suggested || ''
            // 临时角色（只在台词里出现的人）也一样：存过音色的要显示出来（2.6.14）
            for (const item of (Array.isArray(result?.temp) ? result.temp : [])) {
              if (!next[item.name]) next[item.name] = item.voice || item.suggested || ''
            }
            return next
          })
          // 这一局玩家自己绑过什么（改过的性别 / 删掉的人 / 手动补的人）
          setBindingPeople(result?.binding?.people && typeof result.binding.people === 'object'
            ? result.binding.people
            : {})
        } catch (error) {
          setCharError(String(error?.message || error))
        } finally {
          setCharLoading(false)
        }
      }, [cardId])

      /**
       * 手动绑定只改**草稿**，按「保存」才写盘（见 saveBindings）。
       * 这样手滑点一下 ✕ 不等于把人删了，关掉面板也等于什么都没改。
       */
      const draftGender = useCallback((name, gender) => {
        setBindDraft(previous => ({ ...previous, gender: { ...previous.gender, [name]: gender } }))
      }, [])

      const draftHide = useCallback((name, hidden) => {
        setBindDraft(previous => ({ ...previous, hidden: { ...previous.hidden, [name]: hidden } }))
      }, [])

      const draftAdd = useCallback((name, gender) => {
        const who = String(name || '').trim()
        if (!who) return
        setBindDraft(previous => ({
          ...previous,
          // 之前删掉过同名的人：补回来就等于放回，不用再挂着「已删除」
          hidden: { ...previous.hidden, [who]: false },
          // 性别也记在性别草稿里，行上的下拉才能显示刚选的值
          gender: { ...previous.gender, [who]: String(gender || '女') },
          added: [...previous.added.filter(item => item.name !== who), { name: who, gender: String(gender || '女') }],
        }))
      }, [])

      const draftReset = useCallback(() => {
        // 「清空本局手改」也走草稿：保存后才真的清空
        setBindDraft({ gender: {}, hidden: {}, added: [], clear: true })
      }, [])

      // 草稿里现在「这个人应该是什么样」——已保存的绑定打底，草稿压在上面
      const savedPeople = bindDraft.clear ? {} : (bindingPeople || {})
      const personOf = useCallback(name => {
        const base = (savedPeople && savedPeople[name]) || {}
        const out = { ...base }
        if (bindDraft.gender[name] !== undefined) out.gender = bindDraft.gender[name]
        if (bindDraft.hidden[name] !== undefined) out.hidden = bindDraft.hidden[name]
        return out
      }, [savedPeople, bindDraft])

      /**
       * 保存：一次性把「这一局应该是谁、谁被删了、男女怎么定」交给服务端整份替换，
       * 再把改过音色的那几个人写进角色素材。只有按这个按钮才会动磁盘。
       */
      const saveBindings = useCallback(async () => {
        if (!host || bindBusy) return
        const gameId = gameSel || charMeta.gameId
        if (!gameId) { setMessage({ kind: 'error', text: '还没选「哪一局」，先选一局再改' }); return }
        setBindBusy('save')
        try {
          const base = bindDraft.clear ? {} : { ...(bindingPeople || {}) }
          const names = new Set([
            ...Object.keys(base),
            ...Object.keys(bindDraft.gender),
            ...Object.keys(bindDraft.hidden),
            ...bindDraft.added.map(item => item.name),
          ])
          const nextPeople = {}
          const addedNames = new Set(bindDraft.added.map(item => item.name))
          for (const name of names) {
            const current = { ...(base[name] || {}) }
            if (bindDraft.gender[name] !== undefined) current.gender = bindDraft.gender[name]
            if (bindDraft.hidden[name] !== undefined) current.hidden = bindDraft.hidden[name]
            const gender = String(current.gender || '')
            // 草稿里补的人一律标「手动」：以后变量里还是没有他，也能靠这条念对声音
            const added = Boolean(current.added) || addedNames.has(name)
            const hidden = Boolean(current.hidden)
            // 什么都没填、又不是手动补的人、也没标删掉 → 当作没这条
            if (!gender && !added && !hidden) continue
            nextPeople[name] = { gender, added, hidden }
          }
          const result = await host.call('save-binding', { card: cardId, gameId, action: 'apply', people: nextPeople })

          // 音色：只写这一轮真的改过的那几个，别拿建议值把整张卡覆盖一遍
          // 2.6.14：按 voiceTouched 的名单取，不再只认 characters —— 临时角色和刚补的人
          // 不在 characters 里，以前给他们选了音色按保存会被直接丢掉。
          const voicePayload = {}
          for (const name of Object.keys(voiceTouched)) {
            if (!voiceTouched[name]) continue
            const voice = String(mapping[name] || '').trim()
            if (voice) voicePayload[name] = voice
          }
          let failed = 0
          if (Object.keys(voicePayload).length) {
            const written = await host.call('assign', { card: cardId, mapping: voicePayload })
            failed = written?.failed?.length || 0
          }

          // 「人事」到底动了几条：只有真和已保存的不一样的才算
          let peopleChanged = 0
          for (const name of Object.keys(nextPeople)) {
            const before = base[name] || {}
            const after = nextPeople[name]
            if (String(before.gender || '') !== after.gender
              || Boolean(before.added) !== after.added
              || Boolean(before.hidden) !== after.hidden) peopleChanged += 1
          }
          for (const name of Object.keys(base)) if (!nextPeople[name]) peopleChanged += 1

          const bits = []
          if (peopleChanged) bits.push('性别 / 删人 / 补人 ' + peopleChanged + ' 条')
          if (Object.keys(voicePayload).length) bits.push('音色 ' + (Object.keys(voicePayload).length - failed) + ' 个')
          if (result?.people) setBindingPeople(result.people)
          setBindDraft({ gender: {}, hidden: {}, added: [], clear: false })
          setVoiceTouched({})
          await loadCharacters()
          setMessage({
            kind: failed ? 'error' : 'ok',
            text: failed
              ? '人事已保存；有 ' + failed + ' 个音色没写进去（角色素材里可能没这个角色）'
              : (bits.length ? '已保存：' + bits.join('，') + '——刷新、切楼层都不会丢' : '没有要保存的改动'),
          })
        } catch (error) {
          setMessage({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setBindBusy('')
        }
      }, [host, bindBusy, gameSel, charMeta.gameId, bindDraft, bindingPeople, characters, mapping, voiceTouched, cardId, loadCharacters])

      // 放弃这一轮的改动：草稿全丢，音色退回角色素材里存着的那份
      const discardDraft = useCallback(() => {
        setBindDraft({ gender: {}, hidden: {}, added: [], clear: false })
        setVoiceTouched({})
        setMapping(previous => {
          const next = { ...previous }
          for (const item of characters) next[item.name] = item.voice || item.suggested || ''
          // 临时角色也退回已保存的音色（没存过就是按称呼猜的建议）
          for (const item of (charMeta.temp || [])) {
            next[item.name] = item.voice || item.suggested
              || (item.guess === '女' ? '默认女' : item.guess === '男' ? '默认男' : '')
          }
          return next
        })
        setMessage(null)
      }, [characters, charMeta.temp])

      // 换卡就先丢掉上一张卡的局号，否则会拿别的卡那局的变量来凑人（这正是"切了卡还是原来那批人"的原因）
      useEffect(() => {
        gameRef.current = ''
        setGameSel('')
        setGames([])
        // 换了卡，上一张卡没保存的草稿一律作废
        setBindDraft({ gender: {}, hidden: {}, added: [], clear: false })
        setVoiceTouched({})
      }, [cardId])

      useEffect(() => { loadCharacters() }, [loadCharacters])

      useEffect(() => { loadClone() }, [loadClone])

      useEffect(() => { loadCache() }, [loadCache])

      useEffect(() => { loadModels() }, [loadModels])

      useEffect(() => { loadCaps() }, [loadCaps])

      useEffect(() => { loadProvider() }, [loadProvider])

      // 页签能用不能用只看这一份：自定义 API 固定只有读台词，其余看模型自己的能力。
      // 还没读到能力时是 null —— 那时候不隐藏任何页签，也不弹人。
      const capsView = provider === 'openai'
        ? { tts: true, design: false, clone: false }
        : (caps && caps.caps) || null

      // 页签不再自动弹走：模型用不了的页照样能点进去，里面用红字说明为什么用不了
      const blocked = tabBlockReason(tab, capsView)

      useEffect(() => {
        refresh()
        return () => {
          try { audioRef.current?.pause() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:3115）：', __err) }
          if (objectUrlRef.current) {
            try { URL.revokeObjectURL(objectUrlRef.current) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:3117）：', __err) }
            objectUrlRef.current = ''
          }
        }
      }, [refresh])

      // voiceName 是交给合成器的东西（预设名或一整段自定义描述）；
      // sampleText 不给就用这个预设自带的试听台词；key 只用来标记「谁在响」。
      // speaker 给了就走这个角色的克隆参考。
      // design（2.6.15）：voiceName 是「声音设计」里刚敲的描述文本、还没存进音色库，
      // 要让后端把它当描述用，别当不存在的人名兜底成默认音色。
      const play = useCallback(async (voiceName, sampleText, key, speaker, design) => {
        if (!host || busy) return
        const tag = key || voiceName || speaker
        setBusy(tag)
        setPlaying(tag)
        setMessage(null)
        try {
          const result = await host.call('preview', {
            voice: voiceName || undefined,
            speaker: speaker || undefined,
            emotion: 'neutral',
            text: sampleText || undefined,
            ...(design ? { design: true } : {}),
          })
          try { audioRef.current?.pause() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:3142）：', __err) }
          if (objectUrlRef.current) {
            try { URL.revokeObjectURL(objectUrlRef.current) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:3144）：', __err) }
          }
          const blob = base64ToBlob(result.base64, result.mediaType)
          const url = URL.createObjectURL(blob)
          objectUrlRef.current = url
          const audio = new Audio(url)
          audio.volume = voiceVolume()
          audioRef.current = audio
          audio.onended = () => setPlaying('')
          audio.onerror = () => {
            setPlaying('')
            setMessage({ kind: 'error', text: '音频播放失败' })
          }
          await audio.play()
          setMessage({
            kind: 'ok',
            text: `${result.cloned ? '克隆' : '文本'}「${tag === '__draft__' ? '声音设计试听' : tag}」合成 ${formatBytes(result.bytes)}，耗时 ${result.ms} 毫秒`,
          })
        } catch (error) {
          setPlaying('')
          setMessage({ kind: 'error', text: '合成失败：' + (error?.message || error) })
        } finally {
          setBusy('')
        }
      }, [busy])

      const applyMapping = useCallback(async () => {
        if (!host || !cardId || busy) return
        setBusy('assign')
        setMessage(null)
        try {
          // 只写这张卡角色表里的名字，换过卡留下的旧名字不写
          const payload = {}
          for (const item of characters) {
            const voice = String(mapping[item.name] || '').trim()
            if (voice) payload[item.name] = voice
          }
          const result = await host.call('assign', { card: cardId, mapping: payload })
          const ok = result?.applied?.length || 0
          const bad = result?.failed?.length || 0
          if (bad) {
            setMessage({
              kind: 'error',
              text: `写入 ${ok} 个，失败 ${bad} 个：` + result.failed.map(item => item.name + '（' + item.error + '）').join('；'),
            })
          } else {
            setMessage({ kind: 'ok', text: `已把 ${ok} 个角色的声音写进这张卡，去舞台页「角色素材」能看到` })
          }
        } catch (error) {
          setMessage({ kind: 'error', text: '写入失败：' + (error?.message || error) })
        } finally {
          setBusy('')
        }
      }, [busy, cardId, mapping, characters])

      const saveFallback = useCallback(async () => {
        if (!host || busy) return
        setBusy('fallback')
        setMessage(null)
        try {
          const result = await host.call('save-defaults', fallback)
          setFallback({ female: result?.female || '', male: result?.male || '' })
          setMessage({ kind: 'ok', text: '默认音色已保存：没单独配声音的角色会按变量里的性别用它们' })
        } catch (error) {
          setMessage({ kind: 'error', text: '保存失败：' + (error?.message || error) })
        } finally {
          setBusy('')
        }
      }, [busy, fallback])

      // 声音设计：把「名字 + 描述」存进插件自己的音色库，之后所有下拉框都能选
      const saveVoice = useCallback(async () => {
        if (!host || busy) return
        const key = draftName.trim()
        if (!key) { setMessage({ kind: 'error', text: '先给这个音色起个名字' }); return }
        setBusy('voice')
        setMessage(null)
        try {
          await host.call('save-voice', { name: key, description: draftDesc.trim() })
          await refresh()
          setDraftName('')
          setDraftDesc('')
          setMessage({ kind: 'ok', text: `「${key}」已存进音色库，下面所有下拉框里都能选了` })
        } catch (error) {
          setMessage({ kind: 'error', text: '保存音色失败：' + (error?.message || error) })
        } finally {
          setBusy('')
        }
      }, [busy, draftName, draftDesc, refresh])

      const removeVoice = useCallback(async (key) => {
        if (!host || busy) return
        setBusy('voice')
        setMessage(null)
        try {
          await host.call('remove-voice', { name: key })
          await refresh()
          setMessage({ kind: 'ok', text: `「${key}」已从音色库删除` })
        } catch (error) {
          setMessage({ kind: 'error', text: '删除失败：' + (error?.message || error) })
        } finally {
          setBusy('')
        }
      }, [busy, refresh])

      const voices = presets?.voices || []
      const voiceNames = voices.map(item => item.name)

      // 主角单独拎出来钉在最上面（其余人再按「本轮新出现 → 这次游玩变量 → 卡里」排）
      const selfCharacters = characters.filter(item => item.self)
      const otherCharacters = characters.filter(item => !item.self)
      const orderedCharacters = [
        ...otherCharacters.filter(item => item.fresh),
        ...otherCharacters.filter(item => !item.fresh && item.from === 'live'),
        ...otherCharacters.filter(item => !item.fresh && item.from !== 'live'),
      ]

      // 这一局被手动删掉的人：要留个地方放回来，否则手一滑就找不回了
      const hiddenNames = Object.keys(bindingPeople || {}).filter(name => bindingPeople[name] && bindingPeople[name].hidden)

      // 草稿里补的人还不能从 characters 里读出来，单独排在最前面显示
      const pendingAdds = (bindDraft.added || [])
        .filter(item => !characters.some(one => one.name === item.name))
        .map(item => ({
          name: item.name,
          gender: String(item.gender || ''),
          voice: '',
          suggested: '',
          layers: ['live'],
          from: 'live',
          manual: true,
          pending: true,
        }))

      // 正文里临时出现的人（变量里没有、卡里也没有，只在台词里说过话）。
      // 列在最下面：不给它们一个位置，面板上就没法指定性别，只能一直按中性念。
      const tempRows = (charMeta.temp || [])
        .filter(item => item && item.name)
        .filter(item => !characters.some(one => one.name === item.name))
        .filter(item => !(bindDraft.added || []).some(one => one.name === item.name))
        .map(item => ({
          name: item.name,
          gender: '',
          // 2.6.14：临时角色也可能已经配过音色（存过就带出来，不再一律当「没配」）
          voice: String(item.voice || ''),
          suggested: String(item.suggested || (item.guess === '女' ? '默认女' : item.guess === '男' ? '默认男' : '')),
          layers: [],
          from: 'temp',
          manual: false,
          temp: true,
          guess: String(item.guess || ''),
          lines: Number(item.lines) || 0,
        }))

      const rows = [...selfCharacters, ...pendingAdds, ...orderedCharacters, ...tempRows]

      // 每列固定宽度：两个下拉、两个按钮在每一行都对齐；名字那一列吃掉剩余宽度并截断
      const COL = {
        name: { flex: '1 1 auto', minWidth: '0' },
        gender: { flex: '0 0 84px', minWidth: '0' },
        voice: { flex: '0 0 220px', minWidth: '0' },
        play: { flex: '0 0 40px' },
        del: { flex: '0 0 30px' },
      }
      // 行左侧那 9px（3px 边框 + 6px 内边距）是给主角的色条留的位置，所有行都留，列才对得齐
      const ROW_INDENT = { borderLeft: '3px solid transparent', paddingLeft: '6px' }

      // 「已删掉」那一排要同时显示：已保存的删除、还没保存的删除、还没保存的放回
      const hiddenChips = []
      for (const name of new Set([...hiddenNames, ...Object.keys(bindDraft.hidden)])) {
        const savedHidden = hiddenNames.includes(name)
        const draft = bindDraft.hidden[name]
        if (draft === undefined && savedHidden) hiddenChips.push({ name, mode: 'saved' })
        else if (draft === true) hiddenChips.push({ name, mode: 'pending' })
        else if (draft === false && savedHidden) hiddenChips.push({ name, mode: 'restore' })
      }

      // 还有多少处没保存（性别改动 / 删人 / 补人 / 音色 / 清空）
      const unsavedCount =
        Object.keys(bindDraft.gender).filter(name => String(bindDraft.gender[name] || '') !== String((savedPeople[name] && savedPeople[name].gender) || '')).length
        + Object.keys(bindDraft.hidden).filter(name => Boolean(bindDraft.hidden[name]) !== Boolean(savedPeople[name] && savedPeople[name].hidden)).length
        + pendingAdds.length
        + (bindDraft.clear ? 1 : 0)
        + Object.keys(voiceTouched).filter(name => {
            // 2.6.14：按「表里所有行」找（缺了临时角色 / 刚补的人 → 找不到 → 不算改动，
            // 于是行上标着「·未存」、底下却写「没有未保存的改动」、保存按钮按不动）
            const item = rows.find(one => one.name === name)
            return item && String(mapping[name] || '').trim() !== String(item.voice || '').trim()
          }).length

      // 一个「下拉选音色 + 需要时手写描述」的组合控件；width 传固定宽度（角色表按列对齐用）
      // 自定义 API 那条路上音色只能是服务给的 id，没有「写一段中文描述」这一档，所以不给那个选项。
      const apiMode = presets?.api === true
      const picker = (value, onChange, rowKey, width) => {
        const text = value || ''
        const isCustom = !apiMode && (Boolean(customMode[rowKey]) || (text !== '' && !voiceNames.includes(text)))
        // API 模式下万一存着一份列表里没有的值（切换来源前的残留），单独列一条并标清楚，
        // 不能静默显示成「（不配）」—— 那样用户以为没配，其实是配了个接口不认的名字。
        const orphan = apiMode && text !== '' && !voiceNames.includes(text) ? text : ''
        return h('div', { style: { display: 'flex', gap: '6px', flex: width || '1 1 auto', minWidth: '0' } },
          h('select', {
            style: { ...selectStyle, flex: isCustom ? '0 0 118px' : '1 1 auto', minWidth: '0' },
            value: isCustom ? '__custom__' : (orphan || text),
            onChange: event => {
              const next = event.target.value
              setCustomMode(previous => ({ ...previous, [rowKey]: next === '__custom__' }))
              if (next !== '__custom__') onChange(next)
            },
          },
            h('option', { value: '' }, '（不配）'),
            voices.map(item => h('option', { key: item.name, value: item.name }, item.custom ? item.name + ' ✎' : item.name)),
            orphan ? h('option', { value: orphan }, orphan + '（列表里没有，请重选）') : null,
            apiMode ? null : h('option', { value: '__custom__' }, '自定义描述…'),
          ),
          isCustom
            ? h('input', {
                style: { ...inputStyle, flex: '1 1 auto', minWidth: '0' },
                value: text,
                placeholder: '自己写一段音色描述',
                onChange: event => onChange(event.target.value),
              })
            : null,
        )
      }

      const healthy = status?.healthy

      // 下拉框里选了但还没保存：先用 /models 每一行自带的能力，预览「切过去会变成什么样」。
      // 免得保存完才发现某个页签变红，再切回来。
      const picked = modelPick && models && Array.isArray(models.models)
        ? models.models.find(item => item.id === modelPick)
        : null
      const preview = picked && picked.id !== (models && models.current) ? picked : null
      const previewCaps = preview
        ? {
            tts: Boolean(preview.caps && preview.caps.tts),
            design: Boolean(preview.caps && preview.caps.design),
            clone: Boolean(preview.caps && preview.caps.clone),
          }
        : null
      const previewBlocked = previewCaps
        ? TABS.filter(entry => tabBlockReason(entry.id, previewCaps)).map(entry => entry.label)
        : []

      return h('div', null,

        // 分页栏：横排全摊开 —— 五页一目了然，收进下拉别人会以为只有一页。
        // 位置仍在内容最前面，但改成 sticky：滚正文时它贴着面板顶不动，
        // 只有下面这一块在换。margin 负值把滚动区的内边距抵掉，贴到面板两侧。
        h('div', {
          style: {
            position: 'sticky',
            top: '-14px',
            zIndex: 3,
            display: 'flex',
            gap: '4px',
            margin: '-14px -20px 14px',
            padding: '10px 20px 8px',
            background: '#161a22',
            borderBottom: '1px solid rgba(255,255,255,.08)',
          },
        },
          tabList().map(item => {
            // 当前模型用不了的页：页签标红 + 一个 ⚠，点进去有红字说明
            const why = tabBlockReason(item.id, capsView)
            return h('button', {
              key: item.id,
              type: 'button',
              title: why ? item.hint + '（' + why + '）' : item.hint,
              onClick: () => { saveTabPref(item.id); setTab(item.id) },
              style: {
                flex: '1 1 0',
                padding: '6px 2px',
                fontSize: '12.5px',
                fontWeight: tab === item.id ? 600 : 400,
                color: why ? '#f87171' : (tab === item.id ? '#e6edf6' : '#8b97a8'),
                background: tab === item.id
                  ? (why ? 'rgba(248,113,113,.14)' : 'rgba(120,170,255,.16)')
                  : 'transparent',
                border: '1px solid ' + (tab === item.id
                  ? (why ? 'rgba(248,113,113,.55)' : 'rgba(120,170,255,.38)')
                  : (why ? 'rgba(248,113,113,.28)' : 'transparent')),
                borderRadius: '6px',
                cursor: 'pointer',
              },
            }, item.label + (why ? ' ⚠' : '') + (item.id === 'status' && status && status.healthy === false ? ' ●' : ''))
          }),
        ),

        // 宿主侧还是旧代码：所有新接口都会报「没有名为 … 的处理函数」，先说清楚
        hostVersion !== null && hostVersion !== EXPECTED_HOST
          ? h('div', {
              style: {
                marginBottom: '14px',
                padding: '10px 12px',
                borderRadius: '10px',
                border: '1px solid rgba(248,113,113,.5)',
                background: 'rgba(248,113,113,.12)',
                color: '#fca5a5',
                fontSize: '13px',
                lineHeight: '1.7',
              },
            },
              h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '插件刚更新，还差一步'),
              h('div', null,
                '请从系统托盘「退出 DeepSeek Harness」再重新打开一次，新功能才会生效——只刷新页面没用。重开后这一条会消失。',
              ),
            )
          : null,

        // 总开关：放在所有页签之上。以前「关掉配音」得去两个地方（这边整层朗读、视觉小说逐句朗读），
        // 这里一个钳子全掐掉。关掉之后连服务端一起串：config.json 的 enabled 是合成前的那道闸。
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            marginBottom: '12px',
            padding: '10px 12px',
            borderRadius: '10px',
            border: '1px solid ' + (enabled ? 'rgba(110,168,255,.38)' : 'rgba(148,163,184,.34)'),
            background: enabled ? 'rgba(110,168,255,.10)' : 'rgba(148,163,184,.10)',
          },
        },
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            h('div', {
              style: { color: enabled ? '#dfe4ec' : '#9aa5b5', fontSize: '13.5px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' },
            }, enabled ? '🔊 配音已开启' : '🔇 配音已关闭'),
            h('div', {
              style: { color: enabled ? '#8da2bb' : '#8b97a8', fontSize: '11.5px', lineHeight: '1.7', marginTop: '3px' },
            }, enabled
              ? '台词会合成成语音念出来。关掉后整个插件不合成、不预热、不朗读。'
              : '现在不合成也不朗读。视觉小说正文上会挂一条「配音已关闭」，那边点了朗读也没声音。'),
          ),
          h('button', {
            type: 'button',
            disabled: enabledBusy,
            title: enabled
              ? '关掉：停止合成与朗读（视觉小说那边也会跟着安静）'
              : '打开：允许合成与朗读',
            onClick: () => { toggleEnabled(!enabled) },
            style: {
              ...btn(!enabled, enabledBusy),
              flex: '0 0 auto',
              padding: '8px 16px',
              fontWeight: 600,
              border: '1px solid ' + (!enabled ? 'rgba(110,168,255,.55)' : 'rgba(248,113,113,.45)'),
              background: !enabled ? 'rgba(110,168,255,.20)' : 'rgba(248,113,113,.14)',
              color: !enabled ? '#bfdbfe' : '#fca5a5',
            },
          }, enabledBusy ? '…' : (enabled ? '关闭配音' : '开启配音')),
        ),

        // 分页栏：原来这一排在内容顶上，切一页整块往下挪一次。
        // 现在挪到外壳标题栏右侧的下拉里了，这里只剩「当前页缺能力」的红条说明。

        // 当前模型缺这一页要的能力：点进来这里标红说清楚
        blocked
          ? h(React.Fragment, null,
              h('div', { style: { ...sectionTitle, marginTop: 0, color: '#f87171' } }, '⚠ 这一页当前模型用不了'),
              h('div', { style: cardStyle },
                h('div', { style: { color: '#f87171', fontSize: '13px', lineHeight: '1.8' } }, blocked + '。'),
                h('div', { style: { color: '#c8d0dc', fontSize: '12px', lineHeight: '1.8', marginTop: '6px' } },
                  '当前模型：' + (caps && caps.name ? caps.name : '未知')
                  + (caps && caps.family ? '（' + caps.family + '）' : '')
                  + '。要用这个功能就把「模型」换成支持它的，breeze_tts、qwen3_tts、cosyvoice3、fireredtts3、voxcpm2 都支持参考音频克隆。'),
                h('div', { style: { color: '#6b7688', fontSize: '11.5px', lineHeight: '1.7', marginTop: '6px' } },
                  '不换模型也行：到「音色」页用文字描述给每个角色设计声音，一样是一人一个声音。'),
              ),
            )
          : null,

        tab === 'status' && !blocked ? h(React.Fragment, null,
        // 配音来源：本地 audio.cpp / 自定义 API
        h('div', { style: { ...sectionTitle, marginTop: 0 } }, '配音来源'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: seg(provider === 'audiocpp'), disabled: providerBusy === 'save', onClick: () => { void switchProvider('audiocpp') } }, '本地 audio.cpp'),
            h('button', { type: 'button', style: seg(provider === 'openai'), disabled: providerBusy === 'save', onClick: () => { void switchProvider('openai') } }, '自定义 API'),
          ),
          h('div', { style: { color: '#6b7688', marginTop: '6px', fontSize: '11.5px' } },
            provider === 'audiocpp'
              ? '本机运行的 audio.cpp 服务（Breeze TTS / Qwen3 TTS 等它支持的模型）：音色是中文描述，情绪由台词标注决定，部分模型支持参考音频克隆。'
              : '任何 OpenAI 兼容的 /v1/audio/speech：音色就是服务那边的 voice id，没有描述也没有参考音频克隆。',
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', color: '#c6d0de', fontSize: '12px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: clearOnModel,
              disabled: providerBusy === 'save',
              onChange: event => {
                const next = Boolean(event.target.checked)
                setClearOnModel(next)
                try { localStorage.setItem(MODEL_CLEAR_KEY, next ? '1' : '0') } catch (error) { /* 存不了就只在本次页面有效 */ }
              },
            }),
            '换来源 / 换模型时清空语音缓存（默认不清，旧音频留着就行）',
          ),
          providerMsg
            ? h('div', { style: { color: providerMsg.kind === 'error' ? '#f87171' : '#4ade80', marginTop: '6px', fontSize: '11.5px' } }, providerMsg.text)
            : null,
        ),

        provider === 'openai' ? h(React.Fragment, null,
          h('div', { style: sectionTitle }, '自定义 API'),
          h('div', { style: cardStyle },
            field('显示名称', h('input', {
              style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
              value: apiForm.name,
              placeholder: '随便起个名字，只显示给自己看',
              onChange: event => setApiForm(previous => ({ ...previous, name: event.target.value })),
            })),
            field('API 地址', h('input', {
              style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
              value: apiForm.baseUrl,
              placeholder: 'https://gateway.example.com/v1',
              onChange: event => setApiForm(previous => ({ ...previous, baseUrl: event.target.value })),
            }), '填到 /v1 为止，插件自己接 /audio/speech'),
            field('API 密钥', h('input', {
              style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
              type: 'password',
              value: apiKey,
              placeholder: apiForm.hasKey ? '已填写，留空表示不改' : '粘贴密钥',
              onChange: event => setApiKey(event.target.value),
            }),
              h('span', null,
                apiForm.hasKey
                  ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer', color: '#9aa6b6' } },
                      h('input', {
                        type: 'checkbox',
                        checked: apiForm.clearKey === true,
                        onChange: event => setApiForm(previous => ({ ...previous, clearKey: Boolean(event.target.checked) })),
                      }),
                      '清空已存的密钥',
                    )
                  : '密钥只存在本机插件目录，界面不会回显',
              )),
            field('模型', h('input', {
              style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
              value: apiForm.model,
              placeholder: 'tts-1 / gpt-4o-mini-tts / CosyVoice2',
              onChange: event => setApiForm(previous => ({ ...previous, model: event.target.value })),
            }), '服务那边要求的模型名，照它文档抄'),
            field('音色列表',
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                h('input', {
                  style: { ...inputStyle, flex: '1 1 auto', minWidth: '0', boxSizing: 'border-box' },
                  value: apiForm.voices,
                  placeholder: 'alloy, echo, nova, onyx',
                  onChange: event => setApiForm(previous => ({ ...previous, voices: event.target.value })),
                }),
                h('button', {
                  type: 'button',
                  style: btn(false, voicesBusy),
                  disabled: voicesBusy,
                  title: '向这个服务问一次「你有哪些音色」；读不到就给一份内置参考表',
                  onClick: fetchVoices,
                }, voicesBusy ? '读取中…' : '刷新'),
              ),
              h('span', null,
                '逗号分隔，「音色」页和角色表的下拉框就用这些。',
                voicesMsg
                  ? h('span', {
                      style: { display: 'block', marginTop: '4px', color: voicesMsg.kind === 'error' ? '#f87171' : '#4ade80' },
                    }, voicesMsg.text)
                  : null,
              )),
            field('默认音色', h('select', {
              style: { ...selectStyle, width: '100%' },
              value: apiForm.voice,
              onChange: event => setApiForm(previous => ({ ...previous, voice: event.target.value })),
            },
              (apiForm.voices || '').split(/[,，\r\n]+/).map(item => item.trim()).filter(Boolean)
                .map(id => h('option', { key: id, value: id }, id)),
              apiForm.voice && !(apiForm.voices || '').split(/[,，\r\n]+/).map(s => s.trim()).includes(apiForm.voice)
                ? h('option', { value: apiForm.voice }, apiForm.voice + '（不在列表里）')
                : null,
            ), '旁白和没单独配声音的角色用它'),
            field('响应格式', h('select', {
              style: { ...selectStyle, width: '100%' },
              value: apiForm.format,
              onChange: event => setApiForm(previous => ({ ...previous, format: event.target.value })),
            }, ['mp3', 'wav', 'opus', 'aac', 'flac'].map(id => h('option', { key: id, value: id }, id)))),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', color: '#c6d0de', fontSize: '12px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: apiForm.instructions === true,
                onChange: event => setApiForm(previous => ({ ...previous, instructions: Boolean(event.target.checked) })),
              }),
              '把情绪写进 instructions（只有 gpt-4o-mini-tts 这类模型认，别的会报 400）',
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
              h('button', { type: 'button', style: btn(false, providerBusy === 'save'), disabled: providerBusy === 'save', onClick: () => saveProvider('openai') },
                providerBusy === 'save' ? '保存中…' : '保存'),
              h('span', { style: { color: '#6b7688', fontSize: '11.5px' } }, '保存后到「音色」页点试听验证'),
            ),
          ),
        ) : null,

        provider === 'audiocpp' ? h(React.Fragment, null,
        // 状态
        h('div', { style: sectionTitle }, '服务状态'),
        h('div', { style: cardStyle },
          status
            ? h('div', null,
                h('div', null,
                  h('span', { style: { color: healthy ? '#4ade80' : '#f87171' } }, healthy ? '● 正常' : '● 未连接'),
                  h('span', { style: { color: '#8b97a8', marginLeft: '10px' } }, status.baseUrl),
                ),
                h('div', { style: { color: '#8b97a8', marginTop: '4px' } },
                  healthy
                    ? `语音服务已加载 ${status.loadedModels} 个模型`
                    : (status.error || '服务未响应'),
                ),
                h('div', { style: { color: '#6b7688', marginTop: '4px', fontSize: '12px' } },
                  `渠道 ${status.providerId}　模型 ${status.model}　引导强度 ${status.guidanceScale}　种子 ${status.seed}　版本 ${status.version}`,
                ),
                status.warm
                  ? h('div', { style: { color: '#6b7688', marginTop: '2px', fontSize: '11.5px' } },
                      `上一轮预生成 ${status.warm.total} 句　新合成 ${status.warm.slow}　命中缓存 ${status.warm.hits}`
                      + (status.warm.avgMs ? `　平均 ${(status.warm.avgMs / 1000).toFixed(1)} 秒/句` : '')
                      + (status.warm.aborted ? `　中断：${status.warm.aborted}` : ''),
                    )
                  // 没跑过预生成时以前整行不渲染 —— 于是「配音到底合成没成功」在这一页上
                  // 一点痕迹都没有（用户找的就是这一行）。现在改成常驻：没记录就说没记录，
                  // 免得跟「服务坏了、压根没跑」混成同一个「什么都没有」。
                  : h('div', { style: { color: '#6b7688', marginTop: '2px', fontSize: '11.5px' } },
                      '还没有预生成记录 —— 开着「逐句朗读」出新楼层时会自动跑；想单独验证服务能不能出声，点下面「试跑预生成（1 句）」。',
                    ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
                  h('button', { type: 'button', style: btn(false, warmBusy), disabled: warmBusy, onClick: testWarm },
                    warmBusy ? '测试中…' : '试跑预生成（1 句）'),
                  status.warm && status.warm.sample && status.warm.sample.url
                    ? h('button', { type: 'button', style: btn(false, false), onClick: () => playSampleUrl(status.warm.sample.url) }, '再听一次')
                    : null,
                  warmTest ? h('span', { style: { color: '#8b97a8', fontSize: '11.5px' } }, warmTest) : null,
                ),
              )
            : h('div', { style: { color: '#8b97a8' } }, '读取中…'),
          h('div', { style: { marginTop: '10px', borderTop: '1px solid rgba(255,255,255,.08)', paddingTop: '8px' } },
            h('div', { style: { color: '#c6d0de', fontSize: '12px' } }, '服务地址（一般不用改）'),
            h('div', { style: { color: '#6b7688', fontSize: '11.5px', marginTop: '2px', lineHeight: 1.7 } },
              '本地 audio.cpp 的默认端口是 8080；装在别的端口或另一台机器上的服务，改成它实际监听的 http 地址就行。',
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap' } },
              h('input', {
                style: { ...inputStyle, flex: '1 1 220px', boxSizing: 'border-box' },
                value: svcForm,
                placeholder: 'http://127.0.0.1:8080',
                onChange: event => setSvcForm(event.target.value),
              }),
              h('button', { type: 'button', style: btn(false, svcBusy === 'save'), disabled: Boolean(svcBusy), onClick: () => { void saveServer() } },
                svcBusy === 'save' ? '保存中…' : '保存并测试'),
            ),
            svcMsg
              ? h('div', { style: { color: svcMsg.kind === 'error' ? '#f87171' : '#4ade80', fontSize: '11.5px', marginTop: '6px' } }, svcMsg.text)
              : null,
          ),
        ),

        // 模型：服务上有几个就列几个，选完写进 config.json
        h('div', { style: sectionTitle }, '模型'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('select', {
              style: { ...selectStyle, flex: '1 1 220px' },
              value: modelPick,
              disabled: modelBusy === 'save',
              onChange: event => { setModelPick(event.target.value); setModelMsg(null) },
            },
              (models?.models || []).length
                ? models.models.map(item => {
                    // 不能把文字读成声音的模型（只有设计/克隆）配音用不上，直接不让选
                    const useless = item.caps && item.caps.tts === false && item.id !== models.current
                    return h('option', {
                      key: item.id,
                      value: item.id,
                      disabled: useless,
                    },
                      item.id
                      + (item.family ? '（' + item.family + (item.task ? ' · ' + item.task : '') + '）' : '')
                      + (item.sizeBytes ? ' · ' + formatBytes(item.sizeBytes) : '')
                      + (item.loaded ? ' · 已加载' : '')
                      + (useless ? ' · 不能配音，用不上' : '')
                      + (item.missing ? ' · 服务里没有这个 id' : ''),
                    )
                  })
                : h('option', { value: modelPick || '' }, modelPick || '（还没读到模型列表）'),
            ),
            h('button', { type: 'button', style: btn(false, modelBusy === 'load'), disabled: Boolean(modelBusy), onClick: loadModels },
              modelBusy === 'load' ? '读取中…' : '刷新'),
          ),
          // audio.cpp 安装目录：填了以后自动读它的 model_specs，装了新模型不用等插件更新
          provider !== 'openai'
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
                h('input', {
                  style: { ...inputStyle, flex: '1 1 220px', boxSizing: 'border-box' },
                  value: dirForm,
                  placeholder: 'audio.cpp 安装目录（可留空，留空只用内置模型表）',
                  onChange: event => setDirForm(event.target.value),
                }),
                h('button', { type: 'button', style: btn(false, dirBusy === 'save'), disabled: Boolean(dirBusy), onClick: saveDir },
                  dirBusy === 'save' ? '扫描中…' : '扫描规格'),
                dirMsg
                  ? h('span', { style: { color: dirMsg.kind === 'error' ? '#f87171' : '#4ade80', fontSize: '11.5px' } }, dirMsg.text)
                  : null,
              )
            : null,
          // 这个模型能干什么：徽章 + 音色来源。后面几页显不显示、哪些块出现，全看它
          caps
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '8px' } },
                h('span', { style: { color: '#6b7688', fontSize: '11.5px' } }, '家族 ' + (caps.family || '（未知）')),
                capBadge('能读台词', Boolean(caps.caps && caps.caps.tts)),
                capBadge('音色设计', Boolean(caps.caps && caps.caps.design)),
                capBadge('参考音频克隆', Boolean(caps.caps && caps.caps.clone)),
                caps.voiceSources && caps.voiceSources.length
                  ? h('span', { style: { color: '#6b7688', fontSize: '11.5px' } }, '音色来源：' + caps.voiceSources.join(' / '))
                  : null,
              )
            : null,
          // 还没保存、但下拉框已经换了：先把切过去以后的能力摊开给你看
          preview
            ? h('div', {
                style: {
                  marginTop: '8px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: '1px dashed rgba(251,191,36,.45)',
                  background: 'rgba(251,191,36,.08)',
                  fontSize: '11.5px',
                  lineHeight: 1.8,
                  color: '#c6d0de',
                },
              },
                h('div', { style: { color: '#fbbf24', fontWeight: 600 } },
                  '选中了 ' + preview.id + '，还没保存——切过去以后是这样：'),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '2px' } },
                  h('span', { style: { color: '#6b7688' } }, '家族 ' + (preview.family || '（未知）')),
                  capBadge('能读台词', previewCaps.tts),
                  capBadge('音色设计', previewCaps.design),
                  capBadge('参考音频克隆', previewCaps.clone),
                  preview.voiceSources && preview.voiceSources.length
                    ? h('span', { style: { color: '#6b7688' } }, '音色来源：' + preview.voiceSources.join(' / '))
                    : h('span', { style: { color: '#f87171' } }, '没有任何音色来源'),
                ),
                h('div', null,
                  previewBlocked.length
                    ? '会变红不可用的页签：' + previewBlocked.join('、')
                    : '所有页签都能用',
                ),
                preview.known === false
                  ? h('div', { style: { color: '#fbbf24' } },
                      '认不出这个家族的参数表，切过去只能按通用方式发「音色描述 + 随机种子」。')
                  : null,
                previewCaps.tts === false
                  ? h('div', { style: { color: '#f87171' } }, '这个模型不能把文字读成声音，配音用不上。')
                  : null,
              )
            : null,
          h('div', { style: { color: '#6b7688', marginTop: '4px', fontSize: '11.5px' } },
            '这里的「模型」请填服务提供的模型 ID（不是 gguf 文件名），填错时服务会提示找不到模型。'
            + (models?.baseUrl ? '　地址 ' + models.baseUrl : ''),
          ),
          caps && caps.known === false
            ? h('div', { style: { color: '#fbbf24', marginTop: '2px', fontSize: '11.5px' } },
                `认不出「${caps.family || '这个家族'}」的参数表，只会按通用方式发「音色描述 + 随机种子」。`
                + '把 audio.cpp 的安装目录填对（下面参数区），或往它的 model_specs 里补一份规格，下次打开就自动认。',
              )
            : null,
          caps && caps.hint && caps.hint.voice
            ? h('div', { style: { color: '#fbbf24', marginTop: '2px', fontSize: '11.5px' } }, caps.hint.voice)
            : null,
          h('div', { style: { color: '#6b7688', marginTop: '2px', fontSize: '11.5px' } },
            '换模型只换「用哪个模型文件」。能不能用文字描述音色、能不能用参考音频克隆，取决于模型本身——上面三个徽章显示它当前支持什么，不支持的功能对应页面会自动隐藏。',
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: btn(false, modelBusy === 'save' || !modelPick),
              disabled: Boolean(modelBusy) || !modelPick,
              onClick: saveModel,
            }, modelBusy === 'save' ? '保存中…' : '保存并切换'),
            modelMsg
              ? h('span', { style: { color: modelMsg.kind === 'error' ? '#f87171' : '#4ade80', fontSize: '11.5px' } }, modelMsg.text)
              : null,
          ),
          models && models.error
            ? h('div', { style: { color: '#f87171', marginTop: '4px', fontSize: '11.5px' } }, models.error)
            : null,
        ),

        // 模型参数：照当前模型的规格自动生成，只列它认的那些
        provider !== 'openai' && caps && caps.options && caps.options.length
          ? h(React.Fragment, null,
              h('div', { style: sectionTitle }, '模型参数'),
              h('div', { style: cardStyle },
                h('div', { style: { color: '#6b7688', fontSize: '11.5px', marginBottom: '8px' } },
                  `${caps.name || caps.family} 认 ${caps.options.length} 个参数。这里只生成它认的那些——`
                  + 'audio.cpp 对参数是严格校验的，多发一个不认识的会被整条拒掉（HTTP 500 unknown option）。',
                ),
                (() => {
                  // instruct 和 reference_text 不在这里给改：前者由「音色 / 角色」两页决定
                  // （角色写了描述就用角色的），后者是克隆参考音频的逐字稿，都在各自页面上。
                  // 放这儿只会让人改了以为生效。
                  const OWNED_ELSEWHERE = ['instruct', 'reference_text']
                  const editable = caps.options.filter(item => !OWNED_ELSEWHERE.includes(item.name))
                  const basic = editable.filter(item => item.group === 'basic')
                  const advanced = editable.filter(item => item.group !== 'basic')
                  const row = item => h(React.Fragment, { key: item.name },
                    field(
                      optionLabel(item.name) + '（' + item.name + '）',
                      optionControl(item, optForm[item.name], value => setOptForm(prev => ({ ...prev, [item.name]: value }))),
                      optionHint(item.name) || (item.specDefault !== null && item.specDefault !== undefined && item.specDefault !== ''
                        ? '模型默认值 ' + String(item.specDefault)
                        : ''),
                    ),
                  )
                  return [
                    ...basic.map(row),
                    advanced.length
                      ? h('button', {
                          key: '__adv',
                          type: 'button',
                          style: { ...btn(false, false), marginBottom: '8px' },
                          onClick: () => setShowAdvanced(value => !value),
                        }, showAdvanced ? '收起高级参数' : '展开高级参数（' + advanced.length + ' 个）')
                      : null,
                    showAdvanced ? advanced.map(row) : null,
                    h('div', { key: '__save', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
                      h('button', { type: 'button', style: btn(false, optBusy === 'save'), disabled: Boolean(optBusy), onClick: saveOptions },
                        optBusy === 'save' ? '保存中…' : '保存参数'),
                      optMsg
                        ? h('span', { style: { color: optMsg.kind === 'error' ? '#f87171' : '#4ade80', fontSize: '11.5px' } }, optMsg.text)
                        : null,
                    ),
                    h('div', { key: '__where', style: { color: '#6b7688', fontSize: '11.5px', marginTop: '6px', lineHeight: '1.7' } },
                      '音色描述（instruct）不在这里改——去「角色」页给每个角色选声音，或到「音色」页自己设计一个；'
                      + '角色没配声音时才用音色库里的声音。参考音频对应的文字稿在「克隆」页。',
                    ),
                  ]
                })(),
              ),
            )
          : null,
        ) : null,
        ) : null,

        tab === 'voice' && !blocked ? h(React.Fragment, null,
        // 试听台词：放在最上面，下面所有「听」「试听」都用这一句
        h('div', { style: sectionTitle }, '试听台词（下面所有「听」和「试听」都念这一句）'),
        h('div', { style: cardStyle },
          h('input', {
            style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
            value: sampleLine,
            placeholder: '写一句让角色念的话',
            onChange: event => setSampleLine(event.target.value),
          }),
          h('div', { style: { color: '#8b97a8', marginTop: '6px', fontSize: '12px' } },
            '当前试听念的是：' + (sampleLine.trim() || '（空，会退回内置默认台词）'),
          ),
        ),

        // 试听
        h('div', { style: sectionTitle }, '音色试听（点一下合成并播放）'),
        h('div', { style: { ...cardStyle, display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          voices.length
            ? voices.map(item => h('button', {
                key: item.name,
                style: btn(playing === item.name, Boolean(busy) && busy !== item.name),
                disabled: Boolean(busy) && busy !== item.name,
                onClick: () => play(item.name, sampleLine, item.name),
                title: item.preview || item.description,
              }, (playing === item.name ? '⏵ ' : '') + item.name + (item.custom ? ' ✎' : '')))
            : h('div', { style: { color: '#8b97a8' } }, '读取中…'),
        ),
        h('div', { style: { color: '#6b7688', marginTop: '6px', fontSize: '12px' } },
          '带 ✎ 的是你自己设计并存下来的音色。',
        ),

        // 当前模型不支持文字描述音色：设计这一整块换成一句标红提示，不给用
        provider === 'audiocpp' && caps && !caps.caps.design
          ? h('div', { style: { ...cardStyle, borderColor: 'rgba(248,113,113,.45)' } },
              h('div', { style: { color: '#f87171', fontSize: '12.5px', marginBottom: '4px' } },
                '⚠ 这个模型不能用文字描述设计音色'),
              h('div', { style: { color: '#8b97a8', fontSize: '11.5px' } }, caps.hint.design || ''),
              h('div', { style: { color: '#6b7688', fontSize: '11.5px', marginTop: '4px' } },
                '要用描述设计音色，把「模型」换成支持音色设计的（比如 breeze_tts、qwen3_tts、cosyvoice3、fireredtts3）。',
              ),
            )
          : null,
        // 声音设计：设计好就留在音色库里，下次所有下拉框直接选
        // 整块（含小标题）包在 section 里，底色由 effect 用 !important 压死
        // 自定义 API 的音色是服务那边的固定 id，没有「描述」这一层，整块隐藏
        provider === 'audiocpp' && caps && caps.caps.design ? h('section', { ref: formRef, className: 'dsh-breeze-darkform', style: formCard },
          // 自己铺一层深色底：宿主若用 inset 阴影或伪元素刷白底面，这层能盖住它
          h('div', {
            key: 'skin',
            'aria-hidden': true,
            style: {
              position: 'absolute', inset: 0, zIndex: 0, pointerEvents: 'none',
              background: '#151b24', borderRadius: '10px',
            },
          }),
          h('div', { key: 'body', style: { position: 'relative', zIndex: 1 } },
          h('div', { style: { ...sectionTitle, marginTop: 0 } }, '声音设计（存进音色库，之后下拉框里直接选）'),
          h('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px', alignItems: 'center' } },
            h('input', {
              style: { ...inputStyle, flex: '0 0 150px' },
              value: draftName,
              placeholder: '音色名，如「奶音小恶魔」',
              onChange: event => setDraftName(event.target.value),
            }),
            h('button', {
              style: formBtn(Boolean(busy) || !draftName.trim() || !draftDesc.trim()),
              disabled: Boolean(busy) || !draftName.trim() || !draftDesc.trim(),
              title: draftDesc.trim() ? '念这一句：' + sampleLine : '先写音色描述',
              onClick: () => play(draftDesc.trim(), sampleLine, '__draft__', undefined, true),
            }, playing === '__draft__' ? '⏵ 试听中' : '试听'),
            h('button', {
              style: formBtn(Boolean(busy) || !draftName.trim() || !draftDesc.trim()),
              disabled: Boolean(busy) || !draftName.trim() || !draftDesc.trim(),
              onClick: saveVoice,
            }, busy === 'voice' ? '保存中…' : '保存音色'),
            h('span', { style: { color: '#8b97a8', fontSize: '12px', flex: '1 1 auto', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              '试听念：' + (sampleLine.trim() || '（默认台词）')),
          ),
          h('textarea', {
            style: { ...inputStyle, width: '100%', boxSizing: 'border-box', minHeight: '58px', lineHeight: '1.6', resize: 'vertical' },
            value: draftDesc,
            placeholder: '音色描述：写性别、年龄感、音调高低、语速、气息、尾音怎么收。例如「一个嗓音偏高的少女，带鼻音，说话黏连，尾音上扬，语速偏快」',
            onChange: event => setDraftDesc(event.target.value),
          }),
          voices.filter(item => item.custom).length
            ? h('div', { style: { marginTop: '10px' } },
                h('div', { style: { color: '#9fb0c8', marginBottom: '6px' } }, '音色库里你自己设计的'),
                voices.filter(item => item.custom).map(item => h('div', {
                  key: item.name,
                  style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' },
                },
                  h('span', { style: { color: '#c6d0de', minWidth: '88px' } }, item.name),
                  h('span', {
                    style: { color: '#6b7688', fontSize: '12px', flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                    title: item.description,
                  }, item.description),
                  h('button', {
                    style: { ...btn(playing === item.name, Boolean(busy) && busy !== item.name), padding: '4px 10px' },
                    disabled: Boolean(busy) && busy !== item.name,
                    onClick: () => play(item.name, sampleLine, item.name),
                  }, playing === item.name ? '⏵' : '听'),
                  h('button', {
                    style: { ...btn(false, Boolean(busy)), padding: '4px 10px' },
                    disabled: Boolean(busy),
                    onClick: () => removeVoice(item.name),
                  }, '删'),
                )),
              )
            : h('div', { style: { color: '#8b97a8', marginTop: '8px', fontSize: '12px' } },
                '还没有自己设计的音色。起个名字、写一段描述，点「试听」听满意了再「保存音色」。',
              ),
          h('div', { style: { color: '#8b97a8', marginTop: '8px', fontSize: '12px', lineHeight: '1.7' } },
            '「默认声音」和「旁白声音」在「设置 → DSH Tavern → 显示与交互 → 配音」里设置。',
          ),
          skinDiag
            ? h('div', { style: { color: '#fbbf24', marginTop: '6px', fontSize: '11px', lineHeight: '1.6', wordBreak: 'break-all' } }, skinDiag)
            : null,
          ),
        ) : null,
        ) : null,

        tab === 'clone' && !blocked ? h(React.Fragment, null,
        // 克隆参考音频：有 <名字>.wav + <名字>.txt 的角色走克隆，音色钉死
        h('div', { style: sectionTitle }, '克隆音色（有参考音频的角色，音色钉死）'),
        h('div', { style: cardStyle }, (() => {
          const data = clone || {}
          const entries = Array.isArray(data.entries) ? data.entries : []
          const enabledCount = entries.filter(item => item.enabled).length
          const head = cloneLoading && !clone
            ? '正在读参考音频…'
            : data.error
              ? '读参考音频失败：' + data.error
              : entries.length
                ? `已识别 ${entries.length} 个参考音频，${enabledCount} 个在用`
                : '还没有参考音频。放进去 <角色名>.wav + <角色名>.txt 就会自动生效。'
          const shown = showCloneAll ? entries : entries.slice(0, 3)
          const hidden = entries.length - shown.length
          const dirText = String(data.displayDir || '插件目录\\音色')
          // 「添加」那一块里的人名候选：这一局出现过的人，名字和正文一致
          const nameOptions = Array.from(new Set(
            (Array.isArray(characters) ? characters : [])
              .map(item => String((item && item.name) || '').trim())
              .filter(Boolean),
          ))
          return [
            h('div', { key: 'head', style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap' } },
              h('span', { style: { color: '#c6d0de', fontSize: '13px' } }, head),
              h('button', {
                style: { ...btn(refOpen, Boolean(refBusy)), padding: '4px 10px', marginLeft: 'auto' },
                disabled: Boolean(refBusy),
                onClick: () => {
                  setRefMsg(null)
                  setRefOpen(value => !value)
                },
              }, refOpen ? '收起添加' : '＋ 添加音频'),
              entries.length > 3
                ? h('button', {
                    style: { ...btn(false, false), padding: '4px 10px' },
                    onClick: () => setShowCloneAll(value => !value),
                  }, showCloneAll ? '收起' : `展开全部（${entries.length}）`)
                : null,
              h('button', {
                style: { ...btn(false, false), padding: '4px 10px' },
                title: '在系统文件管理器里打开这个文件夹（要手工放 wav + txt 时用）',
                onClick: () => openRefDir(),
              }, '打开文件夹'),
              h('button', {
                style: { ...btn(false, cloneLoading), padding: '4px 10px' },
                disabled: cloneLoading,
                onClick: () => loadClone(),
              }, cloneLoading ? '读取中…' : '刷新'),
            ),
            h('div', { key: 'hint', style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginBottom: '8px' } },
              '两种放法：上面的「＋ 添加音频」直接选文件，名字和逐字稿在这一页填；或者放到 ',
              h('span', { style: { color: '#9fb0c8' } }, dirText),
              ' 里（一个角色两个文件：', h('span', { style: { color: '#9fb0c8' } }, '名字.wav'), ' + ',
              h('span', { style: { color: '#9fb0c8' } }, '名字.txt'), '，逐字稿要和音频一字不差）。',
              data.created ? h('span', { style: { color: '#5f9e6a' } }, '这个文件夹刚给你建好，现在是空的。') : null,
              h('br'),
              '勾上「克隆」＝ 用参考音频的音色，此时「角色素材」里选的音色不起作用；取消勾选＝ 改按那个选中的音色描述生成。',
            ),
            refOpen
              ? h('div', {
                  key: 'add',
                  style: {
                    border: '1px solid rgba(96,165,250,.35)', background: 'rgba(96,165,250,.06)',
                    borderRadius: '9px', padding: '10px 12px', marginBottom: '10px',
                  },
                },
                  h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
                    h('span', { style: { color: '#9fb0c8', fontSize: '12.5px', minWidth: '52px' } }, '角色名'),
                    h('input', {
                      value: refName,
                      list: 'dsh-voice-ref-names',
                      placeholder: '和正文里写的一致，全名或简称都行',
                      onChange: event => setRefName(event.target.value),
                      style: { ...inputStyle, minWidth: '220px', flex: '1 1 220px' },
                    }),
                    h('datalist', { id: 'dsh-voice-ref-names' },
                      nameOptions.map(name => h('option', { key: name, value: name }))),
                  ),
                  h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', margin: '6px 0 4px' } },
                    '逐字稿：这段录音说了什么，', h('span', { style: { color: '#fbbf24' } }, '一个字都不能差'),
                    '（错一个字音色就飘）。建议先写这段稿子，再照着它念，别录完再回头听写。'),
                  h('textarea', {
                    value: refText,
                    placeholder: '把这段录音里说的话原样贴进来…',
                    onChange: event => setRefText(event.target.value),
                    rows: 3,
                    style: {
                      width: '100%', boxSizing: 'border-box', resize: 'vertical', lineHeight: '1.7',
                      background: '#0f131a', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                      borderRadius: '8px', padding: '7px 9px', fontSize: '12.5px', fontFamily: 'inherit',
                    },
                  }),
                  h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '8px', flexWrap: 'wrap' } },
                    h('label', {
                      style: {
                        ...btn(false, Boolean(refBusy)), display: 'inline-flex', alignItems: 'center',
                        padding: '5px 11px', cursor: refBusy ? 'default' : 'pointer',
                      },
                    },
                      refBusy === 'decode' ? '转换中…' : (refPick ? '换一个文件' : '选择音频文件'),
                      h('input', {
                        type: 'file',
                        accept: 'audio/*,.wav,.mp3,.m4a,.ogg,.flac,.aac',
                        style: { display: 'none' },
                        disabled: Boolean(refBusy),
                        onChange: event => {
                          const input = event.target
                          const file = input.files && input.files[0]
                          input.value = ''
                          if (file) refReview(file)
                        },
                      }),
                    ),
                    refPick
                      ? h('span', { style: { color: '#8b97a8', fontSize: '12px' } },
                          refPick.file + '：' + refPick.seconds + ' 秒 · ' + formatBytes(refPick.bytes)
                            + '（' + refPick.rate + ' Hz / ' + refPick.channels + ' 声道 → 存成 24kHz 单声道）',
                          refPick.clipped
                            ? h('span', { style: { color: '#fbbf24' } },
                                '　只取前 ' + REF_MAX_SECONDS + ' 秒（原长 ' + Math.round(refPick.full) + ' 秒）')
                            : null)
                      : h('span', { style: { color: '#6b7688', fontSize: '12px' } }, '支持 wav / mp3 / m4a / ogg，10~30 秒、单人、无杂音最稳'),
                    h('button', {
                      style: { ...btn(true, Boolean(refBusy) || !refPick || !refText.trim() || !refName.trim()), padding: '5px 14px', marginLeft: 'auto' },
                      disabled: Boolean(refBusy) || !refPick || !refText.trim() || !refName.trim(),
                      onClick: saveRef,
                    }, refBusy === 'save'
                      ? '保存中…'
                      : (String(refBusy).startsWith('save ') ? '传 ' + String(refBusy).slice(5) : '保存')),
                    h('button', {
                      style: { ...btn(false, Boolean(refBusy)), padding: '5px 11px' },
                      disabled: Boolean(refBusy),
                      onClick: () => {
                        setRefOpen(false)
                        setRefPick(null)
                        setRefName('')
                        setRefText('')
                        setRefMsg(null)
                      },
                    }, '取消'),
                  ),
                  refMsg
                    ? h('div', {
                        style: {
                          marginTop: '8px', fontSize: '12px', lineHeight: '1.7',
                          color: refMsg.kind === 'ok' ? '#5f9e6a' : '#f87171',
                        },
                      }, refMsg.text)
                    : null,
                )
              : refMsg
                ? h('div', {
                    key: 'msg',
                    style: {
                      marginBottom: '8px', fontSize: '12px', lineHeight: '1.7',
                      color: refMsg.kind === 'ok' ? '#5f9e6a' : '#f87171',
                    },
                  }, refMsg.text)
                : null,
            ...shown.map(item => h('div', {
              key: item.name,
              style: {
                display: 'flex', gap: '8px', alignItems: 'center', padding: '5px 0',
                borderTop: '1px solid rgba(255,255,255,.06)',
              },
            },
              h('input', {
                type: 'checkbox',
                checked: Boolean(item.enabled),
                disabled: !item.usable || cloneToggling === item.name,
                title: item.usable
                  ? (item.enabled ? '正在用克隆音色，点一下改回音色描述' : '现在用的是音色描述，点一下改用克隆')
                  : '缺逐字稿，不能克隆',
                style: { accentColor: '#5b9dd9', cursor: item.usable ? 'pointer' : 'not-allowed', margin: 0 },
                onChange: () => toggleClone(item),
              }),
              h('span', {
                style: { color: item.enabled ? '#c6d0de' : '#7b8698', minWidth: '104px' },
              }, item.name),
              h('span', { style: { color: '#6b7688', fontSize: '12px', minWidth: '92px' } },
                (item.seconds ? item.seconds + ' 秒' : '时长未知') + '　' + formatBytes(item.bytes)),
              h('span', {
                style: { color: item.problems && item.problems.length ? '#fbbf24' : '#5f9e6a', fontSize: '12px', flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: item.problems && item.problems.length ? item.problems.join('；') : item.textPreview,
              }, item.problems && item.problems.length ? '⚠ ' + item.problems.join('；') : '✓ ' + (item.textPreview || '')),
              h('button', {
                style: { ...btn(false, Boolean(refDeleting)), padding: '4px 9px' },
                disabled: Boolean(refDeleting),
                title: '放这段参考音频本身，确认放对了人',
                onClick: () => listenRaw(item),
              }, '原音'),
              h('button', {
                style: { ...btn(playing === '克隆:' + item.name, Boolean(busy) && busy !== '克隆:' + item.name), padding: '4px 10px' },
                disabled: !item.usable || (Boolean(busy) && busy !== '克隆:' + item.name),
                title: '用这个音色合成一句，听听实际效果',
                onClick: () => play('', '这一句用来听听这个音色。', '克隆:' + item.name, item.name),
              }, playing === '克隆:' + item.name ? '⏵' : '听'),
              h('button', {
                style: { ...btn(false, Boolean(refDeleting)), padding: '4px 9px', color: refDeleting === item.name ? '#6b7688' : '#f87171' },
                disabled: Boolean(refDeleting),
                title: '删掉这两个文件（wav + txt）',
                onClick: () => removeRef(item),
              }, refDeleting === item.name ? '删除中' : '✕'),
            )),
            hidden > 0
              ? h('button', {
                  key: 'more',
                  style: { ...btn(false, false), padding: '5px 12px', marginTop: '6px', alignSelf: 'flex-start', color: '#9fb0c8' },
                  title: `把剩下的 ${hidden} 个参考音频也列出来`,
                  onClick: () => setShowCloneAll(true),
                }, `还有 ${hidden} 个没展开 —— 展开`)
              : null,
            entries.length
              ? null
              : h('div', { key: 'empty', style: { color: '#8b97a8', fontSize: '12px', lineHeight: '1.7' } },
                  '没有参考音频时，插件按音色描述现场生成——同一段描述每次出来的声音会有一点点漂，多人对话时辨识度不如克隆。'),
          ]
        })()),
        ) : null,

        tab === 'about' ? h(VoiceAboutPage, null) : null,

        tab === 'play' && !blocked ? h(React.Fragment, null,
        // 自动配音：勾上以后新楼层一出现就自己念，不用每层去点朗读
        h('div', { style: sectionTitle }, '自动配音'),
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: autoRead,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setAutoRead(next)
                saveAutoReadPref(next)
                // 关掉就立刻停，别让正在念的那一层继续
                if (!next) try { stopAuto() } catch (error) { void error }
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '新楼层自动开始朗读'),
          ),
          h('div', { style: { color: '#8a94a6', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '只管「这次打开之后新生成」的楼层。进 DSH 时已经在那儿的那一层不会自己念——想听就点楼层上的「🔊 重念这层」，或者在下面点「重念最新一层」。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '新出场的角色如果在变量里还没有，会先等这一轮结算（最多 ',
            h('span', { style: { color: '#9fb0c8' } }, '9 秒'), '），结算完再按正确性别念；结算完也查不到，就按「默认中性」念。'),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', marginTop: '10px' } },
            h('input', {
              type: 'checkbox',
              checked: narrationOn,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setNarrationOn(next)
                try { host && host.call('read-narration', { on: next }) } catch (error) { void error }
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '连旁白一起念'),
          ),
          h('button', {
            type: 'button',
            onClick: () => {
              try { window.dispatchEvent(new CustomEvent('dsh-voice-replay')) } catch (error) { void error }
            },
            style: {
              marginTop: '12px', padding: '6px 12px', fontSize: '12px', color: '#dfe4ec',
              background: 'rgba(110,168,255,.14)', border: '1px solid rgba(110,168,255,.35)',
              borderRadius: '6px', cursor: 'pointer',
            },
          }, '重念最新一层'),
          h('button', {
            type: 'button',
            onClick: loadReport,
            style: {
              marginTop: '12px', marginLeft: '8px', padding: '6px 12px', fontSize: '12px', color: '#dfe4ec',
              background: 'rgba(255,150,60,.14)', border: '1px solid rgba(255,150,60,.35)',
              borderRadius: '6px', cursor: 'pointer',
            },
          }, reportBusy ? '读取中…' : '看这层怎么念的'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '列出最新一层每句话：谁在说、什么情绪、用的哪个声音、声音从哪来、有没有缓存、合成花了多久。'
            + '谁的声音突然变成了「默认男 / 默认女」，看这张表就能找到原因。'),
          report ? h('div', {
            style: {
              marginTop: '8px', padding: '10px', borderRadius: '8px', fontSize: '12px', lineHeight: '1.6',
              background: 'rgba(255,255,255,.04)', border: '1px solid rgba(255,255,255,.08)',
              color: '#cfd6e2', maxHeight: '320px', overflowY: 'auto',
            },
          },
            report.error ? h('div', { style: { color: '#ff9b9b' } }, String(report.error)) : null,
            report.settle
              ? h('div', { style: { color: report.settle.settled ? '#6cc48a' : '#ffcf80', marginBottom: '4px' } },
                  report.settle.settled
                    ? '这一轮已结算：变量读得到，新出场的人能认出来'
                    : '这一轮还没结算（最新是第 ' + report.settle.turn + ' 层，'
                      + (report.settle.busy ? '酒馆还在生成 / 结算' : '酒馆这会儿没动静')
                      + '）—— 这会儿新出场的人在变量里还没有，只能先按中性念，结算完会自动补上')
              : null,
            report.dom
              ? h('div', {
                  style: {
                    color: report.dom.spans ? '#6cc48a' : '#ffcf80',
                    marginBottom: '6px',
                    cursor: 'help',
                  },
                  title: '页面上真正带小喇叭的句子数。为 0 而上面明明有几十句，就是标记没包上或被重渲染冲掉了——重开一次 DSH 会自愈。',
                },
                  '正文标记：页面上 ' + report.dom.spans + ' 句可点'
                  + '（上一轮包住 ' + report.dom.hit + ' 句 · ' + report.dom.rows + ' 个楼层'
                  + (report.dom.on ? '' : ' · 开关是关的') + '）')
              : null,
            report.people
              ? h('div', { style: { color: '#8a94a6', marginBottom: '6px' } },
                  '人物来源：卡里 ' + (report.people.read?.card || 0)
                  + ' · 档案 ' + (report.people.read?.archive || 0)
                  + ' · 上一轮 ' + (report.people.read?.prev || 0)
                  + ' · 本轮 ' + (report.people.read?.live || 0)
                  + '，合计 ' + report.people.total + ' 人')
              : null,
            report.total ? h('div', { style: { color: '#9fb0c8', marginBottom: '6px' } },
              '第 ' + report.turn + ' 层 · 共 ' + report.total + ' 句 · 已缓存 ' + report.cached
              + ' · 平均合成 ' + report.avgMs + ' 毫秒' + (report.maxMs ? '（最慢 ' + report.maxMs + '）' : '')
              + ' · ' + Object.keys(report.sources || {}).map(k => k + ' ' + report.sources[k]).join(' / ')) : null,
            (report.items || []).map(item => h('div', {
              key: item.index,
              style: { display: 'flex', gap: '6px', alignItems: 'baseline', padding: '2px 0', borderTop: '1px solid rgba(255,255,255,.05)' },
            },
              h('span', { style: { color: '#7c8798', minWidth: '22px' } }, String(item.index)),
              h('span', { style: { color: '#e6ebf3', minWidth: '76px' } }, item.speaker),
              h('span', { style: { color: '#8fa3bd', minWidth: '92px' } }, emotionText(item.emotion)),
              h('span', { style: { color: item.source === '查不到性别' ? '#ffcf80' : '#dfe4ec', minWidth: '116px' } }, item.voice),
              h('span', { style: { color: '#7c8798', minWidth: '92px' } },
                item.source + (item.gender ? '（' + item.gender + '·' + (GENDER_LAYER[item.genderFrom] || item.genderFrom || '?') + '）' : '')),
              h('span', { style: { color: item.cached ? '#6cc48a' : '#8a94a6', minWidth: '48px' } }, item.cached ? '有缓存' : '没缓存'),
              h('span', { style: { color: '#8a94a6' } }, item.ms ? item.ms + 'ms' : '—'),
            )),
          ) : null,
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '不管这一层刚才念没念过，都从头再念一遍。换了声音或想重听时点它。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '开启后，每出一层新正文就自动从头念到尾：台词用角色自己的声音，叙述和旁白用旁白声音。'
            + '关闭则只念台词，旁白不出声。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '旁白的声音在 ',
            h('span', { style: { color: '#9fb0c8' } }, '设置 → DSH Tavern → 显示与交互 → 配音 → 旁白声音'),
            ' 里设置；也可以在「克隆」页添加 ',
            h('span', { style: { color: '#9fb0c8' } }, '旁白.wav'), ' 和 ',
            h('span', { style: { color: '#9fb0c8' } }, '旁白.txt'),
            '，让旁白固定用这段参考音频来念（优先于设置里的旁白声音）。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '同一时间只念最新一层：新楼层出来，上一层自动停；手动点某一句，也会停掉自动朗读。'
            + '翻回旧楼层不会自动开口。'),
          h('div', { style: { color: '#8a94a6', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
            '如果自动朗读没有声音，可能是浏览器拦截了自动播放：点一下页面任意位置，下一层就会正常出声。'),
        ),

        // 台词标注：关掉 Tavern 的对话头像后由插件自己标，正文不再被拆成行
        h('div', { style: sectionTitle }, '台词标注'),
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: linesOn,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setLinesOn(next)
                setVoiceLinesOn(next)
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '标注台词并加朗读（点一句念一句）'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '开启后，每次结算时会标出每句台词是谁说的、什么情绪。正文里被标到的台词会带一层淡橙底，'
            + '句尾跟一个小喇叭，点一下就念这一句。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '如果你在 Tavern 里开着「对话头像」，每句台词会被拆成单独一行，楼层多了容易卡；'
            + '关掉它、改用这里的标注，正文整块显示更流畅，朗读照样分角色。'),
          h('div', { style: { color: '#8a94a6', fontSize: '12px', marginTop: '6px' } },
            '只对开启之后新生成的楼层生效，之前的楼层不会补标。'),
        ),

        // 提前合成：默认关。开着就是拿显卡换「点朗读立刻出声」。
        h('div', { style: sectionTitle }, '提前合成'),
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: prewarm,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setPrewarm(next)
                // 视觉小说那半边也读这个 key，两边保持一致
                try { localStorage.setItem('dsh-breeze-prewarm', next ? '1' : '0') } catch (error) { void error }
                // 真正的开关存在插件配置里：结算完自动预热发生在服务端，那边读不到浏览器的本地存储
                try { host && host.call('prewarm', { on: next }) } catch (error) { void error }
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '生成后立刻把这一层的语音合成好'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '默认关。开着的话，每一层标完台词，后台立刻把这一层要念的句子全部合成好；'
            + '之后不管是自动朗读还是你点一句，都是读缓存、立刻出声，不用等那几秒。'
            + '「连旁白一起念」开着时，旁白也在这一批里一起合成。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '注意：出完正文后的十几秒到几十秒显卡会一直忙，这期间界面会有点卡、拖不动。'
            + '接受不了就关掉它——关着的时候点一句现合成一句（约几秒），同一句再点就是缓存。'),
          h('div', { style: { color: '#8a94a6', fontSize: '12px', marginTop: '6px' } },
            '状态页底部会显示上一轮的预生成情况（预生成 X 句 · 新合成 Y · 命中缓存 Z）。'),
        ),
        h('div', { style: sectionTitle }, '语音缓存'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
              cache
                ? `共 ${cache.files} 个文件 · ${formatBytes(cache.bytes)}`
                : '读取中…'),
            h('button', {
              type: 'button',
              style: btn(false, Boolean(cacheBusy)),
              disabled: Boolean(cacheBusy),
              onClick: loadCache,
            }, '刷新'),
          ),
          cache && cache.dir
            ? h('div', { style: { color: '#6b7688', fontSize: '11.5px', marginTop: '6px', wordBreak: 'break-all' } }, cache.dir)
            : null,
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' } },
            h('button', {
              type: 'button',
              style: btn(false, Boolean(cacheBusy) || !cache || !cache.files),
              disabled: Boolean(cacheBusy) || !cache || !cache.files,
              onClick: () => cleanCache('keep', { keep: 50 }),
            }, cacheBusy === 'keep:50' ? '清理中…' : '只留最近 50 条'),
            h('button', {
              type: 'button',
              style: btn(false, Boolean(cacheBusy) || !cache || !cache.files),
              disabled: Boolean(cacheBusy) || !cache || !cache.files,
              onClick: () => cleanCache('days', { days: 7 }),
            }, cacheBusy === 'days:7' ? '清理中…' : '删 7 天前的'),
            h('button', {
              type: 'button',
              style: btn(false, Boolean(cacheBusy) || !cache || !cache.files),
              disabled: Boolean(cacheBusy) || !cache || !cache.files,
              onClick: () => cleanCache('days', { days: 30 }),
            }, cacheBusy === 'days:30' ? '清理中…' : '删 30 天前的'),
            h('button', {
              type: 'button',
              style: btn(cacheConfirm, Boolean(cacheBusy) || !cache || !cache.files),
              disabled: Boolean(cacheBusy) || !cache || !cache.files,
              onClick: () => {
                if (!cacheConfirm) {
                  setCacheConfirm(true)
                  setTimeout(() => setCacheConfirm(false), 5000)
                  return
                }
                cleanCache('all')
              },
            }, cacheBusy === 'all' ? '清理中…' : (cacheConfirm ? '再点一次确认清空' : '清空全部')),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '这里存的是已经合成过的台词音频。删除不影响音色、角色配音和任何设置，只是下次再念到同一句时会重新合成。清空需要点两次确认。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '「只留最近 50 条」按文件修改时间保留最新的 50 个，其余全删——长期玩下来缓存太大时定期压一次，常用的近几层还留着，翻回去照样直接出声。'),
        ),
        ) : null,

        tab === 'voice' && !blocked ? h(React.Fragment, null,
        // 默认音色：插件自己接管「没配声音」这一档
        h('div', { style: sectionTitle }, '默认音色（没单独配声音的角色按性别用）'),
        h('div', { style: cardStyle },
          h('div', { style: { color: '#6b7688', fontSize: '12px', marginBottom: '8px' } },
            apiMode
              ? '角色没配声音时，按角色性别选这里的声音。请从下拉里选；填了列表里没有的名字，那一句会没有声音。'
              : '角色没配声音时，按角色性别选这里的声音：男生用默认男声、女生用默认女声。可以填预设名，也可以直接写描述。',
          ),
          [
            { key: 'female', label: '默认女声', value: fallback.female },
            { key: 'male', label: '默认男声', value: fallback.male },
          ].map(row => h('div', {
            key: row.key,
            style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' },
          },
            h('span', { style: { color: '#c6d0de', minWidth: '72px' } }, row.label),
            picker(row.value, next => setFallback(previous => ({ ...previous, [row.key]: next })), row.key),
            h('button', {
              style: { ...btn(playing === row.key, Boolean(busy) && busy !== row.key), padding: '4px 10px' },
              disabled: Boolean(busy) && busy !== row.key,
              title: '用上面的试听台词听一下',
              onClick: () => play(row.value || '', sampleLine, row.key),
            }, playing === row.key ? '⏵' : '听'),
          )),
          h('button', {
            style: { ...btn(false, Boolean(busy)), marginTop: '4px' },
            disabled: Boolean(busy),
            onClick: saveFallback,
          }, busy === 'fallback' ? '保存中…' : '保存默认音色'),
        ),
        ) : null,

        tab === 'cast' && !blocked ? h(React.Fragment, null,
        // 写入
        h('div', { style: sectionTitle }, '写入角色素材'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: { color: '#9fb0c8' } }, '人物卡'),
            h('select', {
              style: selectStyle,
              value: cardId,
              onChange: event => setCardId(event.target.value),
            }, cards.length
              ? cards.map(item => h('option', { key: item.id, value: item.id }, item.name))
              : h('option', { value: '' }, '（没有可用人物卡）')),
            // 一张卡能开好几局，每局的人各走各的 —— 换卡之后这里得跟着换，不能沿用上一张卡那局
            h('span', { style: { color: '#9fb0c8', marginLeft: '4px' } }, '哪一局'),
            h('select', {
              style: selectStyle,
              value: gameSel,
              title: '读哪一局的变量。一张卡可以开好几局，各局的 NPC 不一样',
              onChange: event => {
                const picked = event.target.value
                gameRef.current = picked
                setGameSel(picked)
                setShowAll(false)
                // 换了一局，上一局没保存的手改一律作废（免得改到另一局去）
                setBindDraft({ gender: {}, hidden: {}, added: [], clear: false })
                setVoiceTouched({})
                // 记住「这张卡看的是哪一局」：重开插件还停在这一局
                if (host) host.call('pick-game', { card: cardId, gameId: picked }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:4544）：', __err) })
                void loadCharacters()
              },
            }, games.filter(item => item.gameId).length
              ? games.filter(item => item.gameId).map(item => h('option', { key: item.chatId, value: item.gameId }, item.label || item.chatId))
              : h('option', { value: '' }, games.length ? '（这些局还没接上局面）' : '（这张卡还没开过局）')),
            // 自定义 API 没有「推荐映射」（那是按中文音色描述配的）；
            // 当前模型不支持音色设计时也没有——写了描述它也不认
            provider === 'openai' || (presets && presets.api) || (caps && !caps.caps.design) ? null : h('button', {
              style: btn(false, Boolean(busy) || !cardId),
              disabled: Boolean(busy) || !cardId,
              onClick: applyMapping,
            }, busy === 'assign' ? '写入中…' : '一键套用推荐映射'),
            h('button', {
              style: btn(false, Boolean(busy) || charLoading || !cardId),
              disabled: Boolean(busy) || charLoading || !cardId,
              title: '重新读一次卡里的角色和这一局的运行时变量',
              onClick: loadCharacters,
            }, charLoading ? '读取中…' : '刷新角色表'),
          ),
          // 一张人都没读到的时候也要把「补一个人」露出来 —— 卡里没 initvar、
          // 这一轮变量还没结算（阿强那张卡就是这样）时，那个按钮才是唯一的出路。
          h('div', { style: { marginTop: '10px' } },
            h('div', { style: { color: '#6b7688', fontSize: '12px', marginBottom: '6px', lineHeight: '1.7' } },
                charMeta.game && charMeta.game.label
                  ? h('div', { style: { color: '#9fb0c8' } }, '正在读的局：' + charMeta.game.label + (charMeta.turn ? '（第 ' + charMeta.turn + ' 轮）' : ''))
                  : null,
                `共 ${characters.length} 个角色（来源：卡里 ${charMeta.read && charMeta.read.card || 0} 个` +
                `，这局变量 ${charMeta.read && charMeta.read.live || 0} 个` +
                (charMeta.read && charMeta.read.prev ? `，上一轮 ${charMeta.read.prev} 个` : '') +
                (charMeta.read && charMeta.read.archive ? `，人物档案 ${charMeta.read.archive} 个` : '') +
                '）' +
                (charMeta.added ? `，其中 ${charMeta.added} 个是这局新出现的` : '') +
                ((charMeta.temp || []).length ? `；另有 ${(charMeta.temp || []).length} 个只在正文台词里出现、变量里没有的人，列在最后（标「临时」）` : '') + '。',
                charMeta.live
                  ? ''
                  : charMeta.gameId
                    ? `这一局的变量暂时没读到：${charMeta.liveError || '原因不明'}。结算完成后再点「刷新角色表」。`
                    : '这一局还没读到变量，现在只显示了卡里的初值。换一个「哪一局」，或点「刷新角色表」。',
                charMeta.why
                  ? h('div', { style: { color: '#7a6a52', marginTop: '2px' } }, '细节：' + charMeta.why)
                  : null,
                (Object.keys(bindingPeople || {}).length || unsavedCount)
                  ? h('div', { style: { color: '#7fb3d5', marginTop: '2px' } },
                      [
                        Object.keys(bindingPeople || {}).length ? `这一局已保存 ${Object.keys(bindingPeople).length} 条手改` : '',
                        unsavedCount ? `${unsavedCount} 处改动还没保存（点下面的「保存修改」才生效，关掉面板就作废）` : '',
                      ].filter(Boolean).join('；') + '。')
                  : null,
              ),
              characters.length || pendingAdds.length
                ? null
                : h('div', { style: { color: charError ? '#fca5a5' : '#8b97a8', marginBottom: '6px', lineHeight: '1.7' } },
                    charError ? '读不到角色表：' + charError : '这一局还没读到人。可以下面手动补，或结算完再点「刷新角色表」。'),
              // 列名：不然两个下拉并排，谁也分不清哪个是性别、哪个是音色
              rows.length
                ? h('div', {
                    style: {
                      display: 'flex', alignItems: 'center', gap: '8px', margin: '8px 0 5px',
                      color: '#8b97a8', fontSize: '11.5px', letterSpacing: '.02em',
                      ...ROW_INDENT,
                    },
                  },
                    h('span', { style: { ...COL.name } }, '角色'),
                    h('span', { style: { ...COL.gender } }, '性别'),
                    h('span', { style: { ...COL.voice } }, '音色'),
                    h('span', { style: { ...COL.play, textAlign: 'center' } }, '试听'),
                    h('span', { style: { ...COL.del, textAlign: 'center' } }, '删'),
                  )
                : null,
              // 本轮新出现的一律显示；卡里的多了就折叠
              (rows.length ? (showAll ? rows : rows.slice(0, CHARACTER_ROW_LIMIT)) : []).map(item => {
                const person = personOf(item.name)
                const draftGenderOn = bindDraft.gender[item.name] !== undefined
                  && String(bindDraft.gender[item.name] || '') !== String((savedPeople[item.name] && savedPeople[item.name].gender) || '')
                const draftHiddenOn = bindDraft.hidden[item.name] !== undefined
                  && Boolean(bindDraft.hidden[item.name]) !== Boolean(savedPeople[item.name] && savedPeople[item.name].hidden)
                const voiceDirtyOn = Boolean(voiceTouched[item.name]) && item.voice !== undefined
                  && String(mapping[item.name] || '').trim() !== String(item.voice || '').trim()
                const rowDirty = draftGenderOn || draftHiddenOn || voiceDirtyOn || Boolean(item.pending)
                const hiddenNow = Boolean(person.hidden)
                return h('div', {
                key: item.name,
                style: {
                  display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px',
                  opacity: hiddenNow ? 0.45 : 1,
                  // 主角：左边一条金线 + 淡底，一眼能认出来（所有行都留同样的 9px，列不会错位）
                  ...ROW_INDENT,
                  borderLeft: '3px solid ' + (item.self ? '#f5c26b' : 'transparent'),
                  background: item.self ? 'rgba(245,194,107,.08)' : 'transparent',
                  borderRadius: '6px',
                },
              },
                // 名字这一列吃掉剩余宽度：超长就省略号，鼠标悬停看全名 + 来源
                h('span', {
                  style: { ...COL.name, display: 'flex', alignItems: 'center', gap: '4px', overflow: 'hidden' },
                  title: (item.self ? '主角 · ' : '')
                    + (item.gender ? '性别：' + item.gender + '（' + (item.layers || []).join(' + ') + '）' : '没读到性别——配音会退到「默认中性」')
                    + '\n' + item.name,
                },
                  h('span', {
                    style: {
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: '0',
                      color: item.self ? '#f5c26b' : '#c6d0de',
                      fontWeight: item.self ? 600 : 400,
                      textDecoration: hiddenNow ? 'line-through' : 'none',
                    },
                  }, item.name + (item.gender
                    ? '（' + item.gender + '）'
                    : item.guess
                      ? '（从称呼判断：' + item.guess + '）'
                      : '（性别未知）')),
                  // 来源标签：卡 = 人物卡初值里就有；变量 = 只在这次游玩的变量里；本轮 = 这一轮刚冒出来
                  item.self
                    ? h('span', { style: { color: '#f5c26b', fontSize: '10.5px', marginLeft: '2px', flexShrink: 0, border: '1px solid rgba(245,194,107,.5)', borderRadius: '4px', padding: '0 4px', lineHeight: '15px' }, title: '变量里的「主角 / 玩家 / 我」——这一局你扮演的人' }, '主角')
                    : null,
                  (item.layers || []).includes('card')
                    ? h('span', { style: { color: '#8b97a8', fontSize: '11px', flexShrink: 0 }, title: '人物卡的 <initvar> 里本来就有这个人' }, '卡')
                    : null,
                  item.temp
                    ? h('span', { style: { color: '#c39b6b', fontSize: '11px', flexShrink: 0 }, title: '只在正文的台词里出现过，变量里没有这个人（' + (item.lines || 0) + ' 句）。在这儿选个性别就会一直按它念 —— 要先按「保存修改」' }, '临时')
                    : item.pending
                    ? h('span', { style: { color: '#fbbf24', fontSize: '11px', flexShrink: 0 }, title: '刚补的，还没保存' }, '新增')
                    : item.fresh
                      ? h('span', { style: { color: '#fbbf24', fontSize: '11px', flexShrink: 0 }, title: '这一轮才出现（上一轮变量里没有，卡里也没有）' }, '本轮')
                      : item.manual
                        ? h('span', { style: { color: '#7fb3d5', fontSize: '11px', flexShrink: 0 }, title: '变量里没有这个人，是你手动补的；念到这个名字就按你给的性别走' }, '手动')
                        : (item.layers || []).includes('live')
                          ? h('span', { style: { color: '#6b7688', fontSize: '11px', flexShrink: 0 }, title: '在这一次游玩的变量里' }, '变量')
                          : null,
                  item.bound && !item.manual
                    ? h('span', { style: { color: '#7fb3d5', fontSize: '11px', flexShrink: 0 }, title: '性别被你手动改过，压过变量里的写法' }, '改')
                    : null,
                  rowDirty
                    ? h('span', { style: { color: '#fbbf24', fontSize: '11px', flexShrink: 0 }, title: '这一行有改动还没保存' }, '·未存')
                    : null,
                ),
                  // 性别：变量里查不到、或者查错了（男角被念成女声）就在这儿钉死。
                  // 空白 = 跟随变量；只是先记在草稿里，按「保存修改」才写进 cast-bindings.json。
                  h('select', {
                    style: { ...selectStyle, ...COL.gender },
                    value: String(person.gender || ''),
                    title: '这一局里这个人的性别。自动＝跟随变量；改了以后配音按这里的走（要先保存）',
                    onChange: event => draftGender(item.name, event.target.value),
                  },
                    h('option', { value: '' }, '自动'),
                    h('option', { value: '男' }, '男'),
                    h('option', { value: '女' }, '女'),
                  ),
                  picker(mapping[item.name] || '', next => {
                    setMapping(previous => ({ ...previous, [item.name]: next }))
                    setVoiceTouched(previous => ({ ...previous, [item.name]: true }))
                  }, item.name, COL.voice.flex),
                  h('button', {
                    style: { ...btn(playing === item.name, Boolean(busy) && busy !== item.name), ...COL.play, padding: '4px 0' },
                    disabled: Boolean(busy) && busy !== item.name,
                    title: '用上面那句台词试听',
                    onClick: () => play(mapping[item.name] || '', sampleLine, item.name),
                  }, playing === item.name ? '⏵' : '听'),
                  // 点 ✕ 只是先记在草稿里（行会变灰、名字划掉），按「保存修改」才真删。
                  // 再点一下 ＝ 撤销，手滑也不会把人删没。
                  h('button', {
                    style: {
                      ...btn(false, Boolean(bindBusy)),
                      ...COL.del,
                      padding: '4px 0',
                      color: hiddenNow ? '#fbbf24' : '#f0a0a0',
                    },
                    disabled: Boolean(bindBusy),
                    title: hiddenNow
                      ? '点一下放回这一局（也要按「保存修改」才生效）'
                      : '把这个人从这一局删掉——只是先记下来，按「保存修改」才真删，关掉面板就作废',
                    onClick: () => draftHide(item.name, !hiddenNow),
                  }, hiddenNow ? '↺' : '✕'),
                )})
                ,
                rows.length > CHARACTER_ROW_LIMIT
                  ? h('button', {
                      style: { ...btn(false, Boolean(busy)), padding: '4px 12px', marginTop: '4px' },
                      disabled: Boolean(busy),
                      onClick: () => setShowAll(previous => !previous),
                    }, showAll
                      ? `收起（只看前 ${CHARACTER_ROW_LIMIT} 个）`
                      : `展开其余 ${rows.length - CHARACTER_ROW_LIMIT} 个角色`)
                  : null,

                // 变量里根本没有、只在对白里出现过的角色（模型不给他俩建档案）：
                // 在这里补一条，配音才有性别可用。名字里的「·」拆开也能认（萝拉·格林 → 萝拉）。
                h('div', {
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                    marginTop: '10px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,.07)',
                  },
                },
                  h('span', { style: { color: '#9fb0c8', fontSize: '12px' } }, '补一个人'),
                  h('input', {
                    style: { ...selectStyle, minWidth: '150px' },
                    value: newName,
                    placeholder: '名字，例如 萝拉·格林',
                    onChange: event => setNewName(event.target.value),
                  }),
                  h('select', {
                    style: { ...selectStyle, minWidth: '86px' },
                    value: newGender,
                    onChange: event => setNewGender(event.target.value),
                  },
                    h('option', { value: '女' }, '女'),
                    h('option', { value: '男' }, '男'),
                  ),
                  h('button', {
                    style: btn(false, Boolean(bindBusy) || !newName.trim()),
                    disabled: Boolean(bindBusy) || !newName.trim(),
                    title: '只记在这一局里：念到这个名字就用这个性别。改完按「保存修改」才会保存',
                    onClick: () => {
                      const who = newName.trim()
                      if (!who) return
                      setNewName('')
                      draftAdd(who, newGender)
                    },
                  }, '加上'),
                  hiddenNames.length || Object.keys(bindingPeople || {}).length || bindDraft.clear
                    ? h('button', {
                        style: {
                          ...btn(false, Boolean(bindBusy)),
                          marginLeft: 'auto', padding: '4px 10px',
                          color: bindDraft.clear ? '#fbbf24' : undefined,
                        },
                        disabled: Boolean(bindBusy),
                        title: '把这一局手动删掉的角色、改过的性别全部清空，回到变量说了算（也要按「保存修改」才生效）',
                        onClick: () => {
                          // 已经是「待清空」时再点一下就是撤销
                          if (bindDraft.clear) setBindDraft(previous => ({ ...previous, clear: false }))
                          else draftReset()
                        },
                      }, bindDraft.clear ? '待清空（撤销）' : '清空本局手改')
                    : null,
                ),
                // 已保存的删除项 + 草稿里刚点的删除项，都在这儿能点回来
                //   saved   = 之前保存过的删除
                //   pending = 刚点 ✕、还没保存
                //   restore = 之前删过、现在还没保存地放回来了
                hiddenChips.length
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '8px', color: '#6b7688', fontSize: '12px' } },
                      h('span', null, '已删掉：'),
                      hiddenChips.map(chip => h('button', {
                        key: 'hidden-' + chip.name,
                        style: {
                          ...btn(false, Boolean(bindBusy)),
                          padding: '2px 8px', fontSize: '11.5px',
                          color: chip.mode === 'pending' ? '#fbbf24' : chip.mode === 'restore' ? '#9fe8b0' : undefined,
                          borderStyle: chip.mode === 'saved' ? 'solid' : 'dashed',
                        },
                        disabled: Boolean(bindBusy),
                        title: chip.mode === 'restore'
                          ? '还没保存的放回——再点一下还是删掉'
                          : chip.mode === 'pending'
                            ? '还没保存的删除——点一下撤销'
                            : '点一下放回角色表（放回也要按「保存修改」）',
                        onClick: () => draftHide(chip.name, chip.mode === 'restore'),
                      }, chip.name + (chip.mode === 'pending' ? ' ✕未存' : chip.mode === 'restore' ? ' ↺待放回' : ' ↺')),
                      ),
                    )
                  : null,
                // 保存条：所有改动都先攒在草稿里，按这里才落盘
                h('div', {
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                    marginTop: '10px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,.07)',
                  },
                },
                  h('button', {
                    style: {
                      ...btn(false, Boolean(bindBusy) || !unsavedCount),
                      padding: '6px 16px',
                      color: unsavedCount ? '#9fe8b0' : undefined,
                    },
                    disabled: Boolean(bindBusy) || !unsavedCount,
                    title: '把这几处改动写进这一局的档案（改性别 / 删人 / 补人 / 音色）',
                    onClick: saveBindings,
                  }, bindBusy === 'save' ? '保存中…' : '保存修改'),
                  h('button', {
                    style: { ...btn(false, Boolean(bindBusy) || !unsavedCount), padding: '6px 14px' },
                    disabled: Boolean(bindBusy) || !unsavedCount,
                    title: '把这些改动全部丢掉，回到上次保存的样子',
                    onClick: discardDraft,
                  }, '放弃修改'),
                  h('span', { style: { color: unsavedCount ? '#fbbf24' : '#6b7688', fontSize: '12px' } },
                    unsavedCount ? `${unsavedCount} 处改动未保存 —— 不按保存就关面板，等于没改过` : '没有未保存的改动'),
                ),
              )
        ),
        ) : null,

        // 提示：贴在面板底部，内容再长也不跟着跑
        message
          ? h('div', {
              style: {
                position: 'sticky',
                bottom: 0,
                // 抵掉滚动区那 16px 下内边距，滚到底不漏缝
                marginBottom: '-16px',
                marginTop: '12px',
                padding: '6px 0 10px',
                background: '#161a22',
                borderTop: '1px solid rgba(255,255,255,.08)',
                color: message.kind === 'error' ? '#f87171' : '#4ade80',
                fontSize: '12.5px',
                wordBreak: 'break-all',
              },
            }, message.text)
          : null,
      )
    }

    // ---------- 浮层外壳 ----------

    function ConsoleOverlay(props) {
      const [open, setOpen] = useState(props && props.initialOpen === true)
      // 当前是哪一页：放在外壳里，标题栏的下拉和里面的 ConsoleBody 共用一份
      const [tab, setTab] = useState(() => tabPref())
      const rootRef = useRef(null)

      useEffect(() => {
        const onOpen = () => setOpen(true)
        window.addEventListener(OPEN_EVENT, onOpen)
        return () => window.removeEventListener(OPEN_EVENT, onOpen)
      }, [])

      // openOverlay 那层自带不透明底色（框架样式 .dsh-tavern-plugin-overlay）。
      // 容器是每次 openOverlay 新建的，所以只改我们这一次那层，不牵连别的插件。
      useEffect(() => {
        let node = rootRef.current
        while (node && !(node.classList && node.classList.contains('dsh-tavern-plugin-overlay'))) node = node.parentElement
        if (!node) return undefined
        const saved = node.style.background
        node.style.background = 'transparent'
        return () => { node.style.background = saved }
      }, [open])

      if (!open) return null

      return h('div', {
        // 不铺底色：openOverlay 本身就是那一层，再刷一层半透明黑会把整页糊住
        ref: rootRef,
        // 给「从别处打开」用的记号：视觉小说面板点「打开配音控制台」时派事件过来，
        // 那边靠这个属性判断是不是已经开着了，免得叠出第二层
        'data-dsh-tavern-voice-console': '1',
        style: {
          position: 'fixed',
          inset: 0,
          background: 'transparent',
          zIndex: 9998,
          // 跟视觉小说那边一样：容器撑满、面板居中
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        },
        onClick: () => { setOpen(false); try { if (props && props.onClose) props.onClose() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:4901）：', __err) } },
      },
        h('div', {
          onClick: event => event.stopPropagation(),
          style: {
            width: 'min(1080px, calc(100vw - 64px))',
            height: 'min(880px, calc(100vh - 80px))',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            background: '#161a22',
            color: '#dfe4ec',
            border: '1px solid rgba(255,255,255,.14)',
            borderRadius: '14px',
            boxShadow: '0 24px 64px rgba(0,0,0,.55)',
            fontSize: '13px',
            lineHeight: 1.6,
            zIndex: 9999,
          },
        },
          // 标题栏：固定在顶上。切页、内容变长都不动 —— 跟视觉小说那边同一套
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              flex: '0 0 auto',
              padding: '13px 20px',
              borderBottom: '1px solid rgba(255,255,255,.10)',
            },
          },
            h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '酒馆配音'),
            h('span', {
              title: '装的是哪一版（与 index.mjs 的 PLUGIN_VERSION 同步）',
              style: { fontSize: '11px', lineHeight: '16px', padding: '1px 6px', borderRadius: '6px', color: '#9aa6b8', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.10)', fontFamily: 'ui-monospace, Consolas, monospace' },
            }, 'v' + EXPECTED_HOST),
            h('button', {
              style: { marginLeft: 'auto', background: 'transparent', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.2)', borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontFamily: 'inherit' },
              onClick: () => { setOpen(false); try { if (props && props.onClose) props.onClose() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:4939）：', __err) } },
            }, '关闭 ✕'),
          ),
          // 中间：只有这一块在滚（横排页签在 ConsoleBody 里，sticky 贴在这块顶部）
          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: '14px 20px 16px' } },
            h(ConsoleBody, { gameId: props && props.gameId, tab, onTab: setTab }),
          ),
        ),
      )
    }

    // ============================================================
    //  设置页（DSH 设置 → 配音）
    // ============================================================
    //
    // 跟视觉小说是**两个独立插件、两个独立页面**：各自能单独装、单独用，谁也不依赖谁。
    // 只有「自动配音」「提前合成」两个开关共用同一组 localStorage 键，那是刻意的 ——
    // 同一个人在两个面板里改，看到的应该是同一个状态。
    //
    // 别跟宿主设置里那页「配音」搞混：那页是宿主自己的语音渠道设置，我们只是往里
    // 注册了一个 provider（`本地配音（audio.cpp）`，id 为 local）。这一页才是
    // 我们插件自己的入口，管的是这个插件的行为。
    function VoiceSettingsSection() {
      const [enabled, setEnabled] = useState(() => voiceOnPref())
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const [autoRead, setAutoRead] = useState(() => autoReadPref())
      const [prewarm, setPrewarm] = useState(() => {
        try { return localStorage.getItem('dsh-breeze-prewarm') === '1' } catch { return false }
      })
      const [clearOnModel, setClearOnModel] = useState(() => {
        try { return localStorage.getItem(MODEL_CLEAR_KEY) === '1' } catch { return false }
      })
      // 台词音量：跟视觉小说「配乐」页那根滑条是同一个 key
      const [voiceVol, setVoiceVol] = useState(() => voiceVolumePref())

      const muted = { display: 'block', opacity: 0.62, fontSize: '12px', lineHeight: '1.75', marginTop: '4px' }
      const groupTitle = { fontSize: '13.5px', fontWeight: 600, marginBottom: '4px' }
      const group = { paddingTop: '14px', borderTop: '1px solid rgba(128,128,128,.22)' }
      const row = { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', margin: '6px 0' }
      const button = {
        background: 'rgba(128,128,128,.14)',
        color: 'inherit',
        border: '1px solid rgba(128,128,128,.3)',
        borderRadius: '7px',
        padding: '5px 12px',
        fontSize: '12.5px',
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const toggle = (title, help, checked, onChange, disabled) => h('label', {
        style: { ...row, alignItems: 'flex-start', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.55 : 1 },
      },
        h('input', {
          type: 'checkbox',
          checked,
          disabled: Boolean(disabled),
          style: { marginTop: '3px', cursor: disabled ? 'default' : 'pointer' },
          onChange: (event) => { if (!disabled) onChange(event.target.checked) },
        }),
        h('span', { style: { flex: '1 1 200px' } }, h('span', null, title), h('span', { style: muted }, help)),
      )

      // 打开控制台：跟侧栏那个按钮走同一条路（有 openOverlay 就开浮层，没有就派事件）
      const openConsole = () => {
        try { if (document.querySelector('[data-dsh-tavern-voice-console]')) return } catch (error) { void error }
        try {
          const api = tavernUiRef
          if (api && typeof api.openOverlay === 'function') {
            api.openOverlay({
              // 2.6.14：把「本局」局号递进去，宿主原样回给 render，面板就知道正在读哪一局
              gameId: currentGameHint(),
              render: ({ gameId, close }) => h(ConsoleOverlay, { initialOpen: true, gameId, onClose: close }),
            })
            return
          }
        } catch (error) { void error }
        try { window.dispatchEvent(new CustomEvent(OPEN_EVENT)) } catch (error) { void error }
      }

      async function toggleEnabled(next) {
        if (busy) return
        setBusy(true)
        setMessage('')
        // 先动界面（点了就有反应），再串到服务端；服务端那份才是真闸
        setEnabled(next)
        saveVoiceOnPref(next)
        try {
          await host.call('set-enabled', { enabled: next })
          setMessage(next ? '已开启，下一句开始会合成' : '已关闭，之后不再合成，正在念的那层也停了')
        } catch (error) {
          setMessage('保存失败：' + (error && error.message ? error.message : error))
          setEnabled(!next)
          saveVoiceOnPref(!next)
        } finally {
          setBusy(false)
        }
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '13px', lineHeight: '1.7', color: 'inherit' } },
        h('div', null,
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '酒馆配音',
            h('span', {
              title: '装的是哪一版（与 index.mjs 的 PLUGIN_VERSION 同步）',
              style: { marginLeft: '8px', fontSize: '11px', fontWeight: 400, padding: '1px 6px', borderRadius: '6px', color: '#9aa6b8', background: 'rgba(255,255,255,.06)', border: '1px solid rgba(255,255,255,.10)', fontFamily: 'ui-monospace, Consolas, monospace' },
            }, 'v' + EXPECTED_HOST)),
          h('div', { style: muted }, '给正文里的台词和旁白配音，每句按说话人和情绪挑声音。'
            + '这个插件单独可用 —— 不装视觉小说，也能在正文工具栏里逐句念。'),
        ),

        h('div', { style: row },
          h('button', {
            type: 'button',
            style: { ...button, background: 'rgba(91,141,239,.16)', borderColor: 'rgba(91,141,239,.5)' },
            onClick: openConsole,
          }, '打开配音控制台'),
          h('span', { style: { ...muted, marginTop: 0 } }, '服务状态、音色试听、写进角色素材都在面板里'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '总开关'),
          toggle('配音已开启', '关掉以后整个插件都不合成、也不预热：正文的喇叭变灰，视觉小说那边也不再出声。'
            + '这个开关存在插件配置里，重启也还在。', enabled, toggleEnabled, busy),
          message ? h('div', { style: { fontSize: '12px', opacity: 0.8, marginTop: '2px' } }, message) : null,
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '朗读'),
          toggle('自动配音', '新楼层一出现就自己开始念。关掉后仍可点正文下方的「🔊 朗读」。', autoRead, (next) => { saveAutoReadPref(next); setAutoRead(next) }),
          toggle('提前合成（预热）', '正文还在流式输出时先把台词合好，翻页就不用等；代价是提前用掉一点语音合成额度。', prewarm, (next) => {
            try { localStorage.setItem('dsh-breeze-prewarm', next ? '1' : '0') } catch (error) { void error }
            setPrewarm(next)
            try { Promise.resolve(host && host.call('prewarm', { on: next })).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5071）：', __err) }) } catch (error) { void error }
          }),
          h('div', { style: muted }, '这两个开关跟视觉小说共用同一个值：在哪边改，另一边下次读就是新状态。'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '音量'),
          h('div', { style: row },
            h('span', { style: { minWidth: '64px' } }, '台词'),
            h('input', {
              type: 'range', min: 0, max: 100, step: 1, value: voiceVol,
              style: { flex: '1 1 200px', accentColor: '#6ea8ff', cursor: 'pointer' },
              onChange: (event) => {
                const next = saveVoiceVolumePref(Number(event.target.value))
                setVoiceVol(next)
              },
            }),
            h('span', { style: { minWidth: '34px', textAlign: 'right' } }, String(voiceVol)),
          ),
          h('div', { style: muted }, '这条跟视觉小说「配乐」页里那根「台词」滑条是同一个值：'
            + '在哪边拖都立刻生效，正在念的那一句也会跟着变。'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '缓存'),
          toggle('换来源 / 换模型时清空语音缓存', '默认不清 —— 旧音频留着还能放。清了以后每句都要重新合成。', clearOnModel, (next) => {
            try { localStorage.setItem(MODEL_CLEAR_KEY, next ? '1' : '0') } catch (error) { void error }
            setClearOnModel(next)
          }),
        ),

        h('div', { style: { ...muted, paddingTop: '4px' } },
          '这些存在本机浏览器里（总开关另外还写进插件配置）。音色、模型、API 地址这类要联网的设置有状态，去控制台改。'),
      )
    }

    // ---------- 侧栏入口 ----------

    function Launcher(props) {
      const wide = props?.wide !== false
      const [hover, setHover] = useState(false)
      // 真正开浮层这一步。和下面「事件退路」分开写：监听器只调它，
      // 不然监听 → open → 退路派事件 → 又监听，没有 openOverlay 时会自己转圈。
      const openOverlayNow = () => {
        // 已经开着一层就别再开第二层：别的插件（视觉小说）也能派同一个事件过来，
        // 用户连点两下 / 一边开着一边点，都不该叠罗汉。
        try {
          if (document.querySelector('[data-dsh-tavern-voice-console]')) return true
        } catch { /* 没有 DOM 就当没开过 */ }
        // Tavern 官方的浮层接口：点侧栏按钮直接开一层盖住整页的界面
        try {
          const api = tavernUiRef
          if (api && typeof api.openOverlay === 'function') {
            api.openOverlay({
              // 2.6.14：把「本局」局号递进去，宿主原样回给 render，面板就知道正在读哪一局
              gameId: currentGameHint(),
              render: ({ gameId, close }) => h(ConsoleOverlay, { initialOpen: true, gameId, onClose: close }),
            })
            return true
          }
        } catch (error) {
          try { console.warn('[dsh-tavern-voice] openOverlay 失败:', error && error.message) } catch {}
        }
        return false
      }
      const open = () => {
        if (openOverlayNow()) return
        // 老退路：宿主没有 openOverlay 时走事件（由已挂载的浮层自己接）
        try { window.dispatchEvent(new CustomEvent(OPEN_EVENT)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5139）：', __err) }
      }

      // 别的插件也能派 OPEN_EVENT 把控制台叫起来（视觉小说的「打开配音控制台」）。
      // 以前只有开着的那层 ConsoleOverlay 在听，没开的时候派了等于没派。
      useEffect(() => {
        const onAsk = () => { openOverlayNow() }
        window.addEventListener(OPEN_EVENT, onAsk)
        return () => window.removeEventListener(OPEN_EVENT, onAsk)
      }, [])

      return h('button', {
        type: 'button',
        title: '酒馆配音控制台（试听音色、克隆声音、写入角色素材）',
        'aria-label': '酒馆配音',
        onClick: open,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          justifyContent: wide ? 'flex-start' : 'center',
          width: '100%',
          margin: '2px 0',
          background: hover ? 'rgba(255,255,255,.07)' : 'transparent',
          border: 'none',
          color: 'inherit',
          cursor: 'pointer',
          padding: wide ? '8px 10px' : '8px 0',
          borderRadius: '8px',
          fontSize: '13px',
          textAlign: 'left',
          fontFamily: 'inherit',
        },
      },
        h('span', { style: { fontSize: '15px', lineHeight: 1 } }, '🔊'),
        wide ? h('span', null, '酒馆配音') : null,
      )
    }

    /** 侧栏第二个入口：视觉小说。点开直接落在「显示」页。 */
    // ---------- 右侧栏面板（插槽不可用时的退路）----------

    function ConsolePanel(props) {
      return h('div', { style: { padding: '4px 2px', fontSize: '13px', lineHeight: 1.6 } },
        h('div', { style: { fontSize: '14px', fontWeight: 600, marginBottom: '2px' } }, '🔊 Breeze 配音'),
        h(ConsoleBody, { gameId: props && props.gameId }),
      )
    }

    // ---------- 启动 ----------

    // ---------- 只给最新楼层显示对话头像 ----------
    // Tavern 的「对话头像」把每条台词拆成独立一行，每行一个头像/名字/情绪/朗读按钮子树。
    // 十几轮叠起来 DOM 节点翻好几倍，正文就卡到拖不动。这里只让最新一层保留头像行，
    // 历史楼层退回普通段落（视觉上等同关掉对话头像）。
    //
    // 关键：判定「最新」靠框架自己的 data-chat-flow-key / data-chat-turn，
    // 不靠我们自己加的 class —— React 重渲染会把 className 写回去，class 说没就没，
    // 而框架这些属性不会变。class 只当兜底。
    const CAST_LATEST_KEY = 'dsh-tavern-voice-cast-latest'
    const CAST_NEW_CLASS = 'dsh-voice-cast-new'
    const CAST_OLD_CLASS = 'dsh-voice-cast-old'
    const CAST_ON_CLASS = 'dsh-voice-cast-on'
    const CAST_STYLE_ID = 'dsh-tavern-voice-cast-latest-style'

    let castLatestInfo = { turns: 0, lines: 0, latestLines: 0, latestAvatars: 0, marked: false }
    // 上一次算出来的「最新层」长什么样。一样就跳过，连 class 都不碰。
    let castLatestSignature = ''

    // 默认关。这个功能只是把历史楼层的头像行隐藏掉，DOM 节点一个没少，
    // 实测既没解决滚动卡，还会让历史楼层的头像显示错乱。
    // 想试就在配音面板「播放」页手动打开（值写 1 才开）。
    function castLatestPref() {
      try { return localStorage.getItem(CAST_LATEST_KEY) === '1' } catch { return false }
    }

    function castLatestStatus() {
      return castLatestInfo
    }

    function castStyleEl() {
      if (typeof document === 'undefined' || !document.head) return null
      let el = document.getElementById(CAST_STYLE_ID)
      if (!el) { el = document.createElement('style'); el.id = CAST_STYLE_ID; document.head.appendChild(el) }
      return el
    }

    function writeCastStyle(text) {
      const el = castStyleEl()
      if (el && el.textContent !== text) el.textContent = text
    }

    // 规则写成固定的一份，只写一次，之后靠增删 class 控制谁生效。
    // 旧做法每次都按当前楼层拼一串 :not([data-chat-flow-key="…"] *)：
    // 楼层越多那条规则越长，而且每次滚动都重写整张样式表，浏览器就要
    // 做一次全页面样式重算 —— 省下的远少于新增的，反而更卡。
    const CAST_LATEST_RULES = [
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + ' .dsh-tavern-cast-avatar{display:none!important}',
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + ' .dsh-tavern-cast-head{display:none!important}',
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + ' .dsh-tavern-cast-line{display:block!important;margin:0!important}',
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + ' .dsh-tavern-cast-body{display:block!important;padding:0!important}',
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + ' .dsh-tavern-cast-line+.dsh-tavern-cast-line{margin-top:.55em!important}',
      // 历史楼层整块跳过离屏布局与绘制：这才是滚动卡的正解
      'body.' + CAST_ON_CLASS + ' .' + CAST_OLD_CLASS + '{content-visibility:auto;contain-intrinsic-size:auto 900px}',
    ].join('\n')

    let castStyleWritten = false

    function ensureCastStyle() {
      if (castStyleWritten) return
      const el = castStyleEl()
      if (!el) return
      el.textContent = CAST_LATEST_RULES
      castStyleWritten = true
    }

    function clearCastLatest() {
      if (typeof document === 'undefined' || !document.querySelectorAll) return
      // 规则都以 body.dsh-voice-cast-on 打头，摘掉这个 class 就整份失效，不用清空样式表
      try { document.body.classList.remove(CAST_ON_CLASS) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5260）：', __err) }
      for (const el of document.querySelectorAll('.' + CAST_NEW_CLASS)) el.classList.remove(CAST_NEW_CLASS)
      for (const el of document.querySelectorAll('.' + CAST_OLD_CLASS)) el.classList.remove(CAST_OLD_CLASS)
      castLatestInfo = { turns: 0, lines: 0, latestLines: 0, latestAvatars: 0, marked: false }
      castLatestSignature = ''
    }

    // 只认聊天流里的行。找不到就放弃，绝不拿别的元素凑数。
    function castLineBox(line) {
      try { return line.closest('[data-chat-flow-kind]') || line.closest('[data-chat-turn]') || null } catch { return null }
    }

    // 这一行属于第几层。框架的 key 形如 "turn-tail:10"，取冒号后面那段。
    function boxTurn(box) {
      try {
        const direct = box.getAttribute('data-chat-turn') || box.getAttribute('data-turn-tail')
        if (direct && /^\d+$/.test(String(direct))) return Number(direct)
        const kind = box.getAttribute('data-chat-flow-kind') || ''
        const key = box.getAttribute('data-chat-flow-key') || ''
        if (kind && key.startsWith(kind + ':')) {
          const rest = key.slice(kind.length + 1)
          if (/^\d+$/.test(rest)) return Number(rest)
        }
        const tail = box.querySelector && box.querySelector('[data-turn-tail]')
        const value = tail && tail.getAttribute('data-turn-tail')
        if (value && /^\d+$/.test(String(value))) return Number(value)
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5286）：', __err) }
      return null
    }

    // 生成不依赖 class 的选择器
    function stableSelector(box) {
      try {
        for (const attr of ['data-chat-flow-key', 'data-chat-turn', 'data-turn-tail']) {
          const value = box.getAttribute && box.getAttribute(attr)
          if (value) return '[' + attr + '="' + String(value).replace(/["\\]/g, '\\$&') + '"]'
        }
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5297）：', __err) }
      return null
    }

    function markCastLatest() {
      if (typeof document === 'undefined' || !document.querySelectorAll || !document.body) return
      if (!castLatestPref()) { clearCastLatest(); return }
      const lines = document.querySelectorAll('.dsh-tavern-cast-line')
      if (!lines.length) { clearCastLatest(); return }

      const boxes = []
      const seen = new Set()
      for (const line of lines) {
        const box = castLineBox(line)
        if (!box || seen.has(box)) continue
        seen.add(box)
        boxes.push(box)
      }
      if (!boxes.length) { clearCastLatest(); return }

      // 一层可能拆成好几行，所以按「层号」认，不按「最后一行」认
      let maxTurn = null
      for (const box of boxes) {
        const turn = boxTurn(box)
        if (turn !== null && (maxTurn === null || turn > maxTurn)) maxTurn = turn
      }
      const newest = maxTurn === null ? [boxes[boxes.length - 1]] : boxes.filter(box => boxTurn(box) === maxTurn)
      const isNew = new Set(newest)

      // 稳态直接跳过：最新层没换、class 也都还在，就什么都不做
      const signature = boxes.length + '|' + newest.map(stableSelector).join(',')
      let dirty = signature !== castLatestSignature
      if (!dirty) {
        for (const box of boxes) {
          const want = isNew.has(box) ? CAST_NEW_CLASS : CAST_OLD_CLASS
          if (!box.classList.contains(want)) { dirty = true; break }
        }
      }
      if (!dirty) {
        castLatestInfo = { ...castLatestInfo, turns: boxes.length, lines: lines.length }
        return
      }
      castLatestSignature = signature

      for (const box of boxes) {
        box.classList.toggle(CAST_NEW_CLASS, isNew.has(box))
        box.classList.toggle(CAST_OLD_CLASS, !isNew.has(box))
      }
      for (const el of document.querySelectorAll('.' + CAST_NEW_CLASS)) if (!seen.has(el)) el.classList.remove(CAST_NEW_CLASS)
      for (const el of document.querySelectorAll('.' + CAST_OLD_CLASS)) if (!seen.has(el)) el.classList.remove(CAST_OLD_CLASS)
      try { document.body.classList.add(CAST_ON_CLASS) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5347）：', __err) }
      ensureCastStyle()

      let latestLines = 0
      let latestAvatars = 0
      for (const box of newest) {
        latestLines += box.querySelectorAll('.dsh-tavern-cast-line').length
        latestAvatars += box.querySelectorAll('.dsh-tavern-cast-avatar').length
      }
      castLatestInfo = {
        turns: boxes.length,
        lines: lines.length,
        latestLines,
        latestAvatars,
        marked: newest.every(box => box.classList.contains(CAST_NEW_CLASS)),
      }
    }

    function watchCastLatest() {
      if (typeof document === 'undefined' || typeof MutationObserver !== 'function' || !document.body) return
      castStyleEl()
      let timer = null
      const run = () => {
        if (timer !== null) return
        timer = setTimeout(() => { timer = null; try { markCastLatest() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5371）：', __err) } }, 150)
      }
      // 只认聊天流里的增删。输入框、侧栏、浮层的变动跟这里无关。
      const touchesFlow = (node) => {
        if (!node || node.nodeType !== 1) return false
        try {
          if (node.matches && (node.matches('[data-chat-flow-kind]') || node.matches('.dsh-tavern-cast-line'))) return true
          return Boolean(node.querySelector && node.querySelector('.dsh-tavern-cast-line, [data-chat-flow-kind]'))
        } catch { return false }
      }
      try {
        new MutationObserver(function (records) {
          for (const record of records) {
            if (record.target && record.target.closest && record.target.closest('[data-chat-flow-kind]')) { run(); return }
            for (const node of record.addedNodes || []) if (touchesFlow(node)) { run(); return }
            for (const node of record.removedNodes || []) if (touchesFlow(node)) { run(); return }
          }
        }).observe(document.body, { childList: true, subtree: true })
      } catch { return }
      try { window.addEventListener('dsh-tavern-message-rendered', run) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5390）：', __err) }
      // 不再监听 scroll：滑动不改变「哪一层是最新」，旧代码却每次滚动都
      // 全页重扫一遍台词行再重写整张样式表 —— 那才是拖不动的直接原因。
      // 标注是异步逐层到的，靠上面的 observer + 下面启动后补几次就够收敛。
      run()
      let ticks = 0
      const tick = setInterval(function () {
        ticks += 1
        if (ticks > 10) { clearInterval(tick); return }
        try { markCastLatest() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5399）：', __err) }
      }, 3000)
    }

    function apply(ctx) {
      function currentTavernUi() {
        try { if (ctx?.tavernUi) return ctx.tavernUi } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5405）：', __err) }
        try { if (typeof ctx?.get === 'function') return ctx.get('tavernUi') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5406）：', __err) }
        return null
      }

      const tavernUi = currentTavernUi()
      tavernUiRef = tavernUi

      try {
        console.log('[dsh-tavern-voice] apply 开始', {
          hasSlots: Boolean(ctx?.slots),
          hasTavernUi: Boolean(tavernUi),
        })
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5418）：', __err) }

      // 装好插件就自带：只给最新楼层显示对话头像，历史楼层退回普通段落
      try { watchCastLatest() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-voice] 已忽略一处错误（client.js:5421）：', __err) }

      host = {
        call(name, args) {
          const api = currentTavernUi()
          if (!api || typeof api.callHost !== 'function') {
            return Promise.reject(new Error('暂时连不上插件，请刷新页面再试'))
          }
          return api.callHost(`${NS}/${name}`, args)
        },
      }

      // 台词朗读：读插件自己的标注，给台词套一层纯文本标记（关掉对话头像后用这个）
      try {
        watchVoiceLines()
      } catch (error) {
        try { console.warn('[dsh-tavern-voice] 台词朗读启动失败:', (error && error.message) || error) } catch {}
      }

      // 台词音量跟着视觉小说那边走：他拖完滑条会派事件，正在念的这句立刻改音量。
      // 另外再听一下 storage（另一个标签页改的），这里不会重复改值，只是同步一下在放的音频。
      try {
        window.addEventListener(VOICE_VOLUME_EVENT, applyVoiceVolumeNow)
        window.addEventListener('storage', (event) => {
          if (event && event.key === VOICE_VOLUME_KEY) applyVoiceVolumeNow()
        })
      } catch (error) { void error }

      let slots = null
      try { slots = ctx?.slots || null } catch { slots = null }
      if (!slots) {
        try { slots = typeof ctx?.get === 'function' ? ctx.get('slots') : null } catch { slots = null }
      }

      let seated = false
      try {
        if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
          slots.inject('sidebar.footer.action', () => slots.register({
            name: 'sidebar.footer.action',
            id: 'dsh-tavern-voice-launcher',
            order: 47.5,
            label: '酒馆配音',
          }, Launcher))
          seated = true
        } else {
          try { console.warn('[dsh-tavern-voice] 拿不到 slots 服务，侧栏入口无法注册') } catch {}
        }
      } catch (error) {
        try { console.warn('[dsh-tavern-voice] 侧栏插槽注册失败，改用右侧栏面板:', error?.message) } catch {}
      }

      // 设置 → 配音：插件自己的入口（跟视觉小说是两页，互不依赖）。
      // 宿主自带的「配音」页是语音渠道设置，不是这一页；我们只是往里注册了 provider。
      try {
        if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
          slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: 'dsh-tavern-voice',
            order: 114,
            label: () => '酒馆配音',
          }, VoiceSettingsSection))
        }
      } catch (error) {
        try { console.warn('[dsh-tavern-voice] 设置页注册失败:', error?.message) } catch {}
      }

      // 浮层走 Tavern 官方的 openOverlay。万一宿主没有这个接口，就退到插件面板
      // （面板在侧栏「＋」里，不在右侧栏）。
      if (!seated || !tavernUi || typeof tavernUi.openOverlay !== 'function') {
        try {
          if (tavernUi && typeof tavernUi.registerPanel === 'function') {
            tavernUi.registerPanel({
              id: 'voice',
              title: '酒馆配音',
              render: ({ gameId }) => h(ConsolePanel, { gameId }),
            })
          }
        } catch (error) {
          try { console.warn('[dsh-tavern-voice] 面板注册失败:', error?.message) } catch {}
        }
      }
    }

    return {
      name: 'dsh-tavern-voice',
      inject: ['slots', 'tavernUi'],
      apply,
    }
  },
})
