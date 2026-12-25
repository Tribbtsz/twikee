import type { Migration } from './runner'

/**
 * v3: 评论列表复合索引
 *
 * 全站最热的读路径是评论列表与计数：
 *   WHERE url = ? AND is_spam = 0 AND deleted = 0 ORDER BY top DESC, created_at DESC
 * 旧索引 idx_comments_url 只有 url 一列：命中后仍要回表逐行过滤 is_spam/deleted，
 * 再对满足条件的全部行按 top/created_at 排序——评论多的页面每次打开都要付这笔排序成本。
 * (url, is_spam, deleted, top, created_at) 让过滤与排序都走索引：
 * 等值列定位后剩余列天然有序，反向扫描即 ORDER BY top DESC, created_at DESC，
 * LIMIT/OFFSET 只需扫 pageSize 行；getCount 的 WHERE 也走同一索引。
 * 评论系统写少读多，多维护一个索引的写入成本远小于每次列表的排序开销。
 */
export const listIndex: Migration = {
  version: 3,
  name: 'comments-list-composite-index',
  sql: [`CREATE INDEX IF NOT EXISTS idx_comments_url_list ON comments(url, is_spam, deleted, top, created_at)`],
}
