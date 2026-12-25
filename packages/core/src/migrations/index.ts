import type { Migration } from './runner'
import { initial } from './001-initial'
import { softDeleteTop } from './002-soft-delete-top'
import { listIndex } from './003-list-index'

export const migrations: Migration[] = [initial, softDeleteTop, listIndex]
