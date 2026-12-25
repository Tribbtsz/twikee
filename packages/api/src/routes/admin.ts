import { Hono } from 'hono'
import type { CommentService, TursoAdapter } from '@twikee/core'
import { AuthService, assertPublicHttpUrl } from '@twikee/core'
import {
  AdminCommentQuerySchema,
  AdminConfigSchema,
  ModerateSchema,
  TopSchema,
  AdminUpdateCommentSchema,
  ImportSchema,
  ADMIN_CONFIG_KEY_SET,
  WEBHOOK_METHODS,
} from '../validation'
import { invalidateNotifications } from '../lib/notification'
import { safeJson } from '../lib/safe-json'

type Env = {
  Variables: {
    db: TursoAdapter
    commentService: CommentService
    authService: AuthService
  }
}

// 只做 trim：XSS 由前端 sanitizeHtml（白名单）兜底，通知渠道全部 escape。
// 之前这里的 strip 会吃掉正文合法内容（"a < b > c" 入库变成 "a  c"）。
function sanitize(str: string): string {
  return str.trim()
}

export function createAdminRoutes() {
  const app = new Hono<Env>()

  app.get('/comments', async (c) => {
    const parsed = AdminCommentQuerySchema.safeParse(c.req.query())
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten().fieldErrors }, 400)
    }
    const { url, page, pageSize, includeSpam, includeDeleted, status, keyword } = parsed.data
    const result = await c.var.commentService.getList({
      url: url || '',
      page,
      pageSize,
      includeSpam,
      includeDeleted,
      status,
      keyword,
    })
    return c.json(result)
  })

  app.get('/comments/all', async (c) => {
    const parsed = AdminCommentQuerySchema.safeParse(c.req.query())
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten().fieldErrors }, 400)
    }
    const { url, page, pageSize, includeSpam, includeDeleted, status, keyword } = parsed.data
    if (url) {
      const result = await c.var.commentService.getList({
        url,
        page,
        pageSize,
        includeSpam,
        includeDeleted,
        status,
        keyword,
      })
      return c.json(result)
    }
    const result = await c.var.db.comments.getList({
      url: '',
      page,
      pageSize,
      includeSpam,
      includeDeleted,
      status,
      keyword,
    })
    return c.json(result)
  })

  app.get('/pages', async (c) => {
    const client = (c.var.db as any)?.client
    if (!client) return c.json({ error: 'Database not initialized' }, 500)
    try {
      const result = await client.execute(`
        SELECT url, COUNT(*) as count,
        SUM(CASE WHEN is_spam = 1 THEN 1 ELSE 0 END) as spam_count,
        MAX(created_at) as last_comment
        FROM comments WHERE deleted = 0 GROUP BY url ORDER BY last_comment DESC
      `)
      const pages = result.rows.map((row: any) => ({
        url: row.url || '/',
        count: Number(row.count),
        spamCount: Number(row.spam_count),
        lastComment: Number(row.last_comment),
      }))
      return c.json({ data: pages, total: pages.length })
    } catch {
      return c.json({ error: 'Failed to get pages' }, 500)
    }
  })

  app.put('/comment/:id', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson(c)
    if (body === null) {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    // body 原样透传会构成 mass assignment：UpdateCommentInput 含 master/top/isSpam，
    // 一个 {"master":true} 就能把任意评论者设为博主，绕过下面的 moderate/top 端点
    const parsed = AdminUpdateCommentSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten().fieldErrors }, 400)
    }
    try {
      const comment = await c.var.commentService.update(id, parsed.data)
      return c.json(comment)
    } catch {
      return c.json({ error: 'Comment not found' }, 404)
    }
  })

  app.delete('/comment/:id', async (c) => {
    const id = c.req.param('id')
    try {
      await c.var.commentService.delete(id)
      return c.json({ success: true })
    } catch {
      return c.json({ error: 'Comment not found' }, 404)
    }
  })

  /**
   * 彻底删除：从数据库中移除评论行及其点赞记录，邮箱/IP/UA 等一并清除，
   * 不可恢复（用于隐私合规/被遗忘权场景）。与软删除不同，不保留任何痕迹。
   * 挂在 /api/admin/* 下，演示模式自动 403。
   */
  app.delete('/comment/:id/permanent', async (c) => {
    const id = c.req.param('id')
    const comment = await c.var.commentService.getById(id)
    if (!comment) {
      return c.json({ error: 'Comment not found' }, 404)
    }
    await c.var.commentService.hardDelete(id)
    return c.json({ success: true })
  })

  app.post('/import', async (c) => {
    const body = await safeJson(c)
    if (body === null) {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    // 逐条校验：数组元素无约束时，脏数据会绕过公开端点的全部校验直接入库
    const parsed = ImportSchema.safeParse(body)
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 10).map((i) => ({
        index: i.path[0],
        message: i.message,
      }))
      return c.json({ error: 'Invalid import data', issues }, 400)
    }

    // 注意：导入的 likes 不保留（schema 已剥离该字段，createMany 入库为 0）。
    // 点赞计数以 likes 表为权威源，若把旧 likes 写进 comments.likes 列，
    // 首次点赞后会被重算清零，造成静默数据丢失。
    const inputs = parsed.data.map((item) => ({
      id: item.id,
      url: sanitize(item.url),
      nick: sanitize(item.nick),
      mail: item.mail ? sanitize(item.mail) : undefined,
      link: item.link ? sanitize(item.link) : undefined,
      content: sanitize(item.content),
      ua: item.ua ? sanitize(item.ua) : undefined,
      ip: item.ip ? sanitize(item.ip) : undefined,
      rid: item.rid ?? undefined,
      pid: item.pid ?? undefined,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt ?? undefined,
      isSpam: item.isSpam,
      master: item.master,
      top: item.top,
      deleted: item.deleted,
    }))

    // 分批多行 INSERT：1000 条约 10 次 round-trip，而不是 1000 次串行
    const results = await c.var.commentService.createMany(inputs)
    let success = 0
    let failed = 0
    const failedItems: Array<{ index: number; reason: string }> = []
    results.forEach((r, index) => {
      if (r.comment) {
        success++
      } else {
        failed++
        // id 冲突等：给出可定位的原因，而不是只报一个失败计数
        failedItems.push({ index, reason: r.error ?? 'Unknown error' })
      }
    })
    return c.json({ success, failed, failedItems })
  })

  app.post('/comment/:id/moderate', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson(c)
    if (body === null) {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = ModerateSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten().fieldErrors }, 400)
    }
    try {
      await c.var.commentService.moderate(id, parsed.data.action)
      return c.json({ success: true })
    } catch {
      return c.json({ error: 'Comment not found' }, 404)
    }
  })

  app.post('/comment/:id/top', async (c) => {
    const id = c.req.param('id')
    const body = await safeJson(c)
    if (body === null) {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = TopSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten().fieldErrors }, 400)
    }
    try {
      const comment = await c.var.commentService.setTop(id, parsed.data.top)
      return c.json(comment)
    } catch {
      return c.json({ error: 'Comment not found' }, 404)
    }
  })

  // 密钥类配置：值不回传（前端拿到空值，回保存时空值表示"不修改"，避免被清零），
  // 只回传 <KEY>_SET 标记（是否已配置），供前端显示状态与做必填校验
  const SECRET_KEYS = new Set([
    'ADMIN_PASSWORD',
    'SMTP_PASS',
    'TELEGRAM_BOT_TOKEN',
    'WXPUSHER_APP_TOKEN',
    'WECOM_KEY',
    'IMAGE_CDN_TOKEN',
  ])

  app.get('/config', async (c) => {
    const config = await c.var.db.config.getAll()
    const safeConfig: Record<string, string> = {}
    const setFlags: Record<string, string> = {}
    for (const [key, value] of Object.entries(config)) {
      if ((SECRET_KEYS as Set<string>).has(key)) {
        if (typeof value === 'string' && value.trim()) setFlags[`${key}_SET`] = 'true'
      } else {
        safeConfig[key] = value
      }
    }
    return c.json({ ...safeConfig, ...setFlags })
  })

  app.post('/config', async (c) => {
    const body = await safeJson(c)
    if (body === null) {
      return c.json({ error: 'Invalid JSON body' }, 400)
    }
    const parsed = AdminConfigSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: 'Invalid config' }, 400)
    }

    // 白名单校验：拒绝未知 key，避免脏数据进库
    const unknownKeys = Object.keys(parsed.data).filter((k) => !ADMIN_CONFIG_KEY_SET.has(k))
    if (unknownKeys.length > 0) {
      return c.json({ error: `Unknown config keys: ${unknownKeys.join(', ')}` }, 400)
    }

    const skipped: string[] = []
    for (const [key, value] of Object.entries(parsed.data)) {
      // Webhook 渠道会由服务端向该地址发请求，评论又是公开可提交的：
      // 不校验就会被当成 SSRF 跳板（打内网 / 云 metadata）并外带评论者信息
      if (key === 'WEBHOOK_URL' && typeof value === 'string' && value.trim()) {
        try {
          assertPublicHttpUrl(value.trim(), 'WEBHOOK_URL')
        } catch (e) {
          return c.json({ error: (e as Error).message }, 400)
        }
      }
      // Webhook 请求方法只允许白名单里的方法
      if (key === 'WEBHOOK_METHOD' && typeof value === 'string' && value.trim()) {
        if (!(WEBHOOK_METHODS as readonly string[]).includes(value.trim().toUpperCase())) {
          return c.json({ error: `WEBHOOK_METHOD must be one of: ${WEBHOOK_METHODS.join(', ')}` }, 400)
        }
      }
      // 自定义请求头必须是 JSON 对象，保存时即校验，避免运行时才炸
      if (key === 'WEBHOOK_HEADERS' && typeof value === 'string' && value.trim()) {
        try {
          const parsedHeaders = JSON.parse(value)
          if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
            throw new Error('not an object')
          }
        } catch {
          return c.json({ error: 'WEBHOOK_HEADERS must be a JSON object, e.g. {"Authorization": "Bearer xxx"}' }, 400)
        }
      }
      if (key === 'ADMIN_PASSWORD') {
        if (typeof value !== 'string' || !value.trim()) {
          skipped.push(key)
          continue
        }
        const hashed = await AuthService.hashPassword(value)
        await c.var.db.config.set(key, hashed)
        continue
      }
      if (SECRET_KEYS.has(key)) {
        if (typeof value !== 'string' || !value) {
          skipped.push(key)
          continue
        }
        await c.var.db.config.set(key, value)
        continue
      }
      if (typeof value !== 'string') {
        return c.json({ error: `Invalid value for ${key}` }, 400)
      }
      await c.var.db.config.set(key, value)
    }
    // 通知配置可能已变更：失效缓存，下次请求（最多 60s 内）重建
    invalidateNotifications()
    return c.json({ success: true, skipped })
  })

  app.get('/stats', async (c) => {
    const stats = await c.var.db.comments.getStats()
    return c.json(stats)
  })

  return app
}
