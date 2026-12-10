#!/usr/bin/env node
/**
 * 同花顺动态监控
 *
 * 盯一个用户发的帖子，有新动态就生成一封邮件（mail.html / mail_subject.txt），
 * 交给 scripts/sendmail.py 发送。
 *
 * 接口是页面自己调的，实测不需要登录、不需要 cookie、也不需要 hexin-v 反爬头：
 *   POST https://c.10jqka.com.cn/user_center/open/api/content/v2/get_by_uid
 *   body: {"user_code":"..."}   → data.contents[]（最新 10 条）
 *
 * 状态存在 .ths-last，只有真的发现了新动态才更新 —— 平时不会产生提交。
 */
import fs from 'node:fs'

const USER_CODE = '1179giyc4jr06d6785e69e'
const NICKNAME = '重生之散户一哥'
const PROFILE = `https://c.10jqka.com.cn/lgt/user_page/?user_code=${USER_CODE}`

const API = 'https://c.10jqka.com.cn/user_center/open/api/content/v2/get_by_uid'
const STATE_FILE = '.ths-last'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const force = process.argv.includes('--force') || String(process.env.FORCE || '').trim() !== ''

const timeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function fmtTime(ms) {
  return timeFmt.format(new Date(ms)).replace(/\//g, '-')
}

/** 帖子正文里带 HTML 标签（$股票$ 是 <span>），转成纯文本 */
function plain(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return { lastCtime: Number(s.lastCtime) || 0, ids: Array.isArray(s.ids) ? s.ids : [] }
  } catch {
    return null // 没有状态 = 第一次跑
  }
}

function writeState(posts) {
  const lastCtime = Math.max(0, ...posts.map(p => p.info.ctime))
  const ids = posts.map(p => p.info.id).slice(0, 60)
  fs.writeFileSync(STATE_FILE, JSON.stringify({ lastCtime, ids, updatedAt: new Date().toISOString() }, null, 1))
}

async function fetchPosts() {
  const resp = await fetch(API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      Referer: 'https://c.10jqka.com.cn/',
    },
    body: JSON.stringify({ user_code: USER_CODE }),
  })
  if (!resp.ok) throw new Error(`接口 HTTP ${resp.status}`)
  const data = await resp.json()
  if (data.status_code !== 0) throw new Error(`接口返回 ${data.status_code} ${data.status_msg}`)
  return data?.data?.contents || []
}

function buildMail(posts, isFirstRun) {
  const rows = posts
    .map(p => {
      const t = fmtTime(p.info.ctime)
      const text = esc(plain(p.abstract?.content || p.abstract?.title || ''))
      const stocks = (p.tag?.tags || [])
        .filter(x => x.type === 'stock')
        .map(x => `<span style="display:inline-block;padding:1px 7px;margin:0 4px 4px 0;border-radius:9px;background:#fdecef;color:#c62828;font-size:12px;">${esc(x.name)}</span>`)
        .join('')
      const url = p.info.jump_url || p.info.client_url || ''
      const st = p.stat || {}
      return `
      <tr><td style="padding:0 0 18px 0;">
        <div style="border:1px solid #e6e8eb;border-radius:10px;padding:14px 16px;background:#fff;">
          <div style="font-size:12px;color:#8a93a0;margin-bottom:8px;">${t}${p.info.top ? ' · 置顶' : ''}</div>
          <div style="font-size:15px;line-height:1.65;color:#1a1a1a;white-space:pre-wrap;">${text}</div>
          ${stocks ? `<div style="margin-top:10px;">${stocks}</div>` : ''}
          <div style="margin-top:10px;font-size:12px;color:#98a2b3;">👍 ${st.like_num ?? 0} · 💬 ${st.comment_num ?? 0}</div>
          ${url ? `<div style="margin-top:8px;"><a href="${esc(url)}" style="color:#c62828;font-size:13px;text-decoration:none;">查看原文 →</a></div>` : ''}
        </div>
      </td></tr>`
    })
    .join('')

  const title = isFirstRun ? '已开始监控' : `新动态 ${posts.length} 条`
  return `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:20px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:640px;margin:0 auto;">
    <div style="font-size:17px;font-weight:700;color:#1a1a1a;margin-bottom:4px;">${esc(NICKNAME)}</div>
    <div style="font-size:13px;color:#8a93a0;margin-bottom:16px;">
      ${isFirstRun ? '监控已启动，以后有新动态会自动发到这里。下面是最近一条：' : `有 ${posts.length} 条新动态`}
      · <a href="${PROFILE}" style="color:#c62828;text-decoration:none;">主页</a>
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>
  </div>
</body></html>`
}

const CHECK_INTERVAL_MS = 15_000
const MAX_CHECKS = 4

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 抓一次并比对；发出邮件就返回 true */
async function runCheck(round) {
  const posts = await fetchPosts()
  if (!posts.length) {
    console.log(`[${round}] 接口返回 0 条`)
    return false
  }

  const state = readState()
  const isFirstRun = !state

  let fresh
  if (isFirstRun) {
    fresh = posts.filter(p => !p.info.top).slice(0, 1) // 首次只发最近一条，验证通路
  } else {
    const known = new Set(state.ids)
    fresh = posts
      .filter(p => p.info.ctime > state.lastCtime && !known.has(p.info.id) && !p.info.top)
      .sort((a, b) => a.info.ctime - b.info.ctime)
      .slice(0, 10)
  }

  const toSend = fresh.length ? fresh : force ? posts.filter(p => !p.info.top).slice(0, 1) : []
  if (!toSend.length) {
    console.log(`[${round}] 无新动态`)
    return false
  }

  fs.writeFileSync('mail.html', buildMail(toSend, isFirstRun), 'utf8')
  fs.writeFileSync('mail_subject.txt', `【同花顺】${NICKNAME} ${isFirstRun ? '已开始监控' : `发了 ${toSend.length} 条新动态`}`, 'utf8')
  writeState(posts)
  console.log(`[${round}] 新动态 ${toSend.length} 条，已生成邮件`)
  return true
}

/**
 * 一次运行内轮询多次。
 * cron 每分钟触发一次，每次运行里每 15 秒抓一次 —— 合起来等效每 15 秒看一次。
 * 抓到新动态立刻发信退出，不用傻等。
 */
async function main() {
  const started = Date.now()
  const rounds = force ? 1 : MAX_CHECKS // 强制测试只发一封，别刷屏

  for (let i = 0; i < rounds; i++) {
    if (i > 0) await sleep(CHECK_INTERVAL_MS)
    // 别拖过一分钟，否则会和下一次触发撞上
    if (Date.now() - started > 50_000) {
      console.log('到达时间上限，提前结束')
      break
    }
    try {
      if (await runCheck(i + 1)) return
    } catch (e) {
      console.error(`[${i + 1}] 出错:`, e.message)
    }
  }
  console.log('本轮结束，没有新动态')
}

main().catch(e => {
  console.error('失败:', e.message)
  process.exit(1)
})
