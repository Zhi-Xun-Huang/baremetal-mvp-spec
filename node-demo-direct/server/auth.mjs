import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const COOKIE_NAME = 'aidc_session'
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,64}$/
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 }

export function hashPassword(password, saltHex = randomBytes(16).toString('hex')) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 256 || /[\x00]/.test(password)) {
    throw new Error('密碼長度需為 8–256 字元')
  }
  const salt = Buffer.from(saltHex, 'hex')
  const derived = scryptSync(password, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  })
  return {
    algorithm: 'scrypt',
    salt: saltHex,
    hash: derived.toString('hex'),
    params: { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p },
  }
}

export function verifyPassword(password, record) {
  if (typeof password !== 'string' || !record || typeof record.salt !== 'string' || typeof record.hash !== 'string') {
    return false
  }
  try {
    const salt = Buffer.from(record.salt, 'hex')
    const expected = Buffer.from(record.hash, 'hex')
    if (!salt.length || !expected.length) return false
    const N = record.params?.N ?? SCRYPT_PARAMS.N
    const r = record.params?.r ?? SCRYPT_PARAMS.r
    const p = record.params?.p ?? SCRYPT_PARAMS.p
    const actual = scryptSync(password, salt, expected.length, { N, r, p })
    if (actual.length !== expected.length) return false
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export function parseCookies(cookieHeader) {
  const out = {}
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return out
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key) out[key] = val
  }
  return out
}

export function formatSessionCookie(token, { maxAgeSeconds = 12 * 3600, secure = false } = {}) {
  const attrs = [
    `${COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (secure) attrs.push('Secure')
  return attrs.join('; ')
}

export class AuthStore {
  constructor({
    usersFile,
    folder,
    sessionTtlMs = 12 * 60 * 60 * 1000,
    rateLimitMax = 5,
    rateLimitWindowMs = 60 * 1000,
    now = () => Date.now(),
  } = {}) {
    const baseFolder = folder || (usersFile ? dirname(usersFile) : resolve(process.cwd(), '.state'))
    this.usersFile = usersFile || resolve(baseFolder, 'users.json')
    this.sessionTtlMs = sessionTtlMs
    this.rateLimitMax = rateLimitMax
    this.rateLimitWindowMs = rateLimitWindowMs
    this.now = now
    this.sessions = new Map()
    this.failures = new Map()
  }

  _readUsersDoc() {
    if (!existsSync(this.usersFile)) return { version: 1, users: {} }
    try {
      const raw = readFileSync(this.usersFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || typeof parsed.users !== 'object' || Array.isArray(parsed.users)) {
        return { version: 1, users: {} }
      }
      return parsed
    } catch {
      return { version: 1, users: {} }
    }
  }

  _writeUsersDoc(doc) {
    const dir = dirname(this.usersFile)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.usersFile}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch {}
    renameSync(tmp, this.usersFile)
    try { chmodSync(this.usersFile, 0o600) } catch {}
  }

  upsertUser(username, password) {
    const cleanUser = typeof username === 'string' ? username.trim() : ''
    if (!USERNAME_RE.test(cleanUser)) {
      throw new Error('帳號格式不符（需為 2–64 字元之英數字、點、底線或連字號）')
    }
    const cred = hashPassword(password)
    const doc = this._readUsersDoc()
    const nowIso = new Date(this.now()).toISOString()
    doc.users[cleanUser] = {
      username: cleanUser,
      ...cred,
      updatedAt: nowIso,
      createdAt: doc.users[cleanUser]?.createdAt ?? nowIso,
    }
    this._writeUsersDoc(doc)
    return { username: cleanUser, updatedAt: nowIso }
  }

  listUsers() {
    const doc = this._readUsersDoc()
    return Object.keys(doc.users)
  }

  _pruneRateLimit(ip) {
    const now = this.now()
    const entry = this.failures.get(ip)
    if (!entry) return null
    entry.timestamps = entry.timestamps.filter(ts => now - ts < this.rateLimitWindowMs)
    if (!entry.timestamps.length) {
      this.failures.delete(ip)
      return null
    }
    return entry
  }

  isRateLimited(ip = 'unknown') {
    const entry = this._pruneRateLimit(ip)
    return Boolean(entry && entry.timestamps.length >= this.rateLimitMax)
  }

  recordFailure(ip = 'unknown') {
    const now = this.now()
    const entry = this._pruneRateLimit(ip) || { timestamps: [] }
    entry.timestamps.push(now)
    this.failures.set(ip, entry)
  }

  clearFailures(ip = 'unknown') {
    this.failures.delete(ip)
  }

  authenticate(username, password, ip = 'unknown') {
    if (this.isRateLimited(ip)) {
      return { ok: false, status: 429, error: '登入嘗試過於頻繁，請稍後再試' }
    }
    const cleanUser = typeof username === 'string' ? username.trim() : ''
    if (!cleanUser || typeof password !== 'string' || !password) {
      this.recordFailure(ip)
      return { ok: false, status: 401, error: '帳號或密碼錯誤' }
    }
    const doc = this._readUsersDoc()
    const record = doc.users[cleanUser]
    if (!record || !verifyPassword(password, record)) {
      this.recordFailure(ip)
      return { ok: false, status: 401, error: '帳號或密碼錯誤' }
    }
    this.clearFailures(ip)
    const token = randomBytes(32).toString('hex')
    const csrf = randomBytes(24).toString('hex')
    const now = this.now()
    const session = {
      token,
      username: cleanUser,
      csrf,
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    }
    this.sessions.set(token, session)
    return {
      ok: true,
      status: 200,
      token,
      username: cleanUser,
      csrf,
      maxAgeSeconds: Math.floor(this.sessionTtlMs / 1000),
    }
  }

  getSessionFromRequest(req) {
    const cookies = parseCookies(req?.headers?.cookie)
    const token = cookies[COOKIE_NAME]
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null
    const session = this.sessions.get(token)
    if (!session) return null
    if (this.now() >= session.expiresAt) {
      this.sessions.delete(token)
      return null
    }
    return session
  }

  revokeRequestSession(req) {
    const cookies = parseCookies(req?.headers?.cookie)
    const token = cookies[COOKIE_NAME]
    if (token) this.sessions.delete(token)
  }
}

export function createAuth(options = {}) {
  return new AuthStore(options)
}
