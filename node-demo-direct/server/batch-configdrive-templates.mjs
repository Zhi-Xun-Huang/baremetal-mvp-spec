import { createHash, randomUUID } from 'node:crypto'
import { batchError, only, uuid } from './batch-core.mjs'
import { batchTemplateIsValid } from './batch-configdrive.mjs'
import { configDriveLimit } from './configdrive.mjs'

const limit = 50
const sha256 = text => createHash('sha256').update(text).digest('hex')
const issue = (status, code, message) => batchError(status, 'BATCH_TEMPLATE_' + code, message)
const invalid = () => issue(400, 'INVALID', '請核對範本名稱與內容格式。')
const missing = () => issue(404, 'NOT_FOUND', '找不到指定的 ConfigDrive 範本。')
const metadata = ({ text, lastUsed, ...record }) => record
const summaryColumns = 'id, name, sha256, created_at AS createdAt, updated_at AS updatedAt, last_used AS lastUsed'

export function ensureBatchTemplateSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS batch_configdrive_templates (
    id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, text TEXT NOT NULL,
    sha256 TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    last_used INTEGER NOT NULL DEFAULT 0 CHECK(last_used IN (0,1)));
    CREATE UNIQUE INDEX IF NOT EXISTS batch_configdrive_last_used
    ON batch_configdrive_templates(last_used) WHERE last_used=1;`)
}

// Called inside the same transaction that records a newly accepted execute.
export function markBatchTemplateUsed(db, text) {
  if (typeof text !== 'string') return
  const match = db.prepare(`SELECT id, last_used FROM batch_configdrive_templates
    WHERE sha256=? AND text=? ORDER BY last_used DESC, rowid LIMIT 1`).get(sha256(text), text)
  if (!match || match.last_used) return
  db.prepare('UPDATE batch_configdrive_templates SET last_used=0 WHERE last_used=1').run()
  db.prepare('UPDATE batch_configdrive_templates SET last_used=1 WHERE id=?').run(match.id)
}

function validName(raw) {
  const name = typeof raw === 'string' ? raw.trim().normalize('NFC') : ''
  if (!name || [...name].length > 60 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw issue(400, 'NAME_INVALID', '範本名稱須為 1 至 60 字且不能含控制字元。')
  return name
}

function validText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > configDriveLimit)
    throw issue(400, 'SIZE_INVALID', '範本內容必須為文字且不得超過 256 KiB。')
  if (!batchTemplateIsValid(text))
    throw issue(400, 'CONTENT_INVALID', '範本未通過 cloud-config 驗證。請核對格式、帳號、登入設定及網路欄位。')
  return text
}

export class BatchConfigDriveTemplates {
  constructor(db) {
    this.db = db
    ensureBatchTemplateSchema(db)
  }

  list() {
    const rows = this.db.prepare(`SELECT ${summaryColumns} FROM batch_configdrive_templates ORDER BY name, id`).all()
    return { templates: rows.map(metadata), lastUsedId: rows.find(row => row.lastUsed)?.id ?? null }
  }

  get(id) {
    const row = uuid(id) && this.db.prepare(`SELECT ${summaryColumns}, text FROM batch_configdrive_templates WHERE id=?`).get(id)
    if (!row) throw missing()
    return row
  }

  read(id) {
    const { lastUsed, ...record } = this.get(id)
    return record
  }

  assertUnique(name, id) {
    const prior = this.db.prepare('SELECT id FROM batch_configdrive_templates WHERE name=?').get(name)
    if (prior && prior.id !== id) throw issue(409, 'NAME_EXISTS', '此範本名稱已存在。')
  }

  mutate(operation, id, value) {
    const keys = { create: ['name', 'text'], rename: ['name'], update: ['text', 'expectedSha256'], delete: [] }
    if (!Object.hasOwn(keys, operation) || !only(value, keys[operation])) throw invalid()
    const name = operation === 'create' || operation === 'rename' ? validName(value.name) : undefined
    const text = operation === 'create' || operation === 'update' ? validText(value.text) : undefined
    const now = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (operation === 'create') {
        this.assertUnique(name)
        const { count } = this.db.prepare('SELECT count(*) AS count FROM batch_configdrive_templates').get()
        if (count >= limit) throw issue(409, 'LIMIT', '已達 50 份範本上限。')
        id = randomUUID()
        this.db.prepare(`INSERT INTO batch_configdrive_templates(id,name,text,sha256,created_at,updated_at)
          VALUES(?,?,?,?,?,?)`).run(id, name, text, sha256(text), now, now)
      } else {
        const existing = this.get(id)
        if (operation === 'rename') {
          this.assertUnique(name, id)
          this.db.prepare('UPDATE batch_configdrive_templates SET name=?,updated_at=? WHERE id=?').run(name, now, id)
        } else if (operation === 'update') {
          if (existing.sha256 !== value.expectedSha256) throw issue(409, 'CHANGED', '範本內容已變更，請重新選取後再更新。')
          this.db.prepare('UPDATE batch_configdrive_templates SET text=?,sha256=?,updated_at=? WHERE id=?').run(text, sha256(text), now, id)
        } else {
          this.db.prepare('DELETE FROM batch_configdrive_templates WHERE id=?').run(id)
        }
      }
      const result = operation === 'delete' ? { deleted: true } : metadata(this.get(id))
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
