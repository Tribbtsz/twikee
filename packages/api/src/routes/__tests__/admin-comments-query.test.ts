import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { createAdminRoutes } from '../admin'

function makeApp() {
  const listCalls: any[] = []
  const getList = async (query: any) => {
    listCalls.push(query)
    return { data: [], total: 0, page: query.page, pageSize: query.pageSize, totalPages: 0 }
  }
  const commentService: any = { getList }
  const db: any = {
    comments: { getList },
    config: { getAll: async () => ({}) },
  }
  const app = new Hono<{ Variables: { db: any; commentService: any; authService: any } }>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    c.set('commentService', commentService)
    c.set('authService', null)
    await next()
  })
  app.route('/', createAdminRoutes())
  return { app, listCalls }
}

describe('GET /admin/comments includeDeleted passthrough', () => {
  it('defaults to false and parses includeDeleted=true', async () => {
    const { app, listCalls } = makeApp()
    const res = await app.request('/comments?page=1')
    expect(res.status).toBe(200)
    expect(listCalls[0].includeDeleted).toBe(false)

    const res2 = await app.request('/comments?includeDeleted=true')
    expect(res2.status).toBe(200)
    expect(listCalls[1].includeDeleted).toBe(true)
  })

  it('/comments/all passes includeDeleted through too', async () => {
    const { app, listCalls } = makeApp()
    const res = await app.request('/comments/all?includeDeleted=true')
    expect(res.status).toBe(200)
    expect(listCalls[0].includeDeleted).toBe(true)
  })

  it('rejects values other than true/false instead of coercing', async () => {
    const { app, listCalls } = makeApp()
    const res = await app.request('/comments?includeDeleted=yes')
    expect(res.status).toBe(400)
    expect(listCalls).toHaveLength(0)
  })
})
