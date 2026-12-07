/**
 * Noon partner API client (https://noon-docs.noonpartners.dev).
 *
 * A Noon credential is a service-account key: key_id, an RSA private key
 * (PEM) and the seller's project_code. Each login signs a short RS256 JWT
 * (sub = key_id, iat in whole seconds, fresh jti) and posts it to the login
 * endpoint, which answers with session cookies used by later calls.
 *
 * The same credential shape comes from either route:
 *   - a key file the seller downloads after creating an API user in their own
 *     Noon project (works today, and the seller chooses its roles), or
 *   - Noon's integrator OAuth exchange (added once Sellpert's client is approved).
 *
 * This module uses only Web APIs so it runs in Deno and in Vitest. It never
 * logs or returns key material or provider response bodies to callers.
 */

export const NOON_API_BASE = 'https://noon-api-gateway.noon.partners'
export const NOON_LOGIN_PATH = '/identity/public/v1/api/login'
export const NOON_WHOAMI_PATH = '/identity/v1/whoami'
export const NOON_EXPORT_CATEGORIES_PATH = '/impex/v1/export/category/list'
export const NOON_EXPORT_CREATE_PATH = '/impex/v1/export/create'
export const NOON_EXPORT_STATUS_PATH = '/impex/v1/export/status'
export const NOON_USER_AGENT = 'Sellpert/1.0 (+https://app.sellpert.com)'

/** Reports Sellpert reads. Orders cover FBN and FBP; finance covers fees, refunds and payouts. */
export const NOON_ORDERS_EXPORT = 'noon_noonoms_ordersexport'
export const NOON_TRANSACTIONS_EXPORT = 'noon_financeweb_transactionviewreportonitemlevel'
export const NOON_INVOICES_EXPORT = 'noon_financeweb_invoicesandcreditnotes'
export const NOON_REQUIRED_EXPORTS = [NOON_ORDERS_EXPORT] as const
export const NOON_FINANCE_EXPORTS = [NOON_TRANSACTIONS_EXPORT, NOON_INVOICES_EXPORT] as const

const PATHS = new Set([
  NOON_LOGIN_PATH, NOON_WHOAMI_PATH, NOON_EXPORT_CATEGORIES_PATH, NOON_EXPORT_CREATE_PATH, NOON_EXPORT_STATUS_PATH,
])
const REQUEST_TIMEOUT_MS = 20_000

export type NoonCredential = {
  keyId: string
  /** PKCS#8 or PKCS#1 PEM. */
  privateKey: string
  projectCode: string
}

/** A provider failure. The message is safe to show; provider bodies are never included. */
export class NoonApiError extends Error {
  constructor(public status: number, message: string, public kind: 'auth' | 'rate_limit' | 'unavailable' | 'invalid' = 'unavailable') {
    super(message)
    this.name = 'NoonApiError'
  }
}

const PROJECT_CODE = /^[A-Za-z0-9_-]{1,64}$/
const KEY_ID = /^[A-Za-z0-9_.:-]{1,200}$/
const PEM = /^-----BEGIN (RSA )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END (RSA )?PRIVATE KEY-----\s*$/

const KEY_FILE_HELP = 'اختر ملف المفتاح (.json) الذي نزّلته من نون عند إنشاء مستخدم الربط.'

/** Reads a Noon service-account key file. Throws a plain Arabic message when it is not one. */
export function parseNoonKeyFile(text: unknown): NoonCredential {
  if (typeof text !== 'string' || !text.trim()) throw new NoonApiError(400, `الملف فارغ. ${KEY_FILE_HELP}`, 'invalid')
  if (text.length > 20_000) throw new NoonApiError(400, `الملف أكبر من ملف مفتاح نون. ${KEY_FILE_HELP}`, 'invalid')
  let json: unknown
  try {
    json = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    throw new NoonApiError(400, `الملف ليس بصيغة JSON. ${KEY_FILE_HELP}`, 'invalid')
  }
  const body = json && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : {}
  const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
  const keyId = str(body.key_id)
  const privateKey = str(body.private_key).replace(/\\n/g, '\n')
  const projectCode = str(body.project_code)
  if (!keyId || !privateKey || !projectCode) {
    throw new NoonApiError(400, `هذا ليس ملف مفتاح نون؛ يجب أن يحتوي معرّف المفتاح والمفتاح الخاص ورمز المشروع. ${KEY_FILE_HELP}`, 'invalid')
  }
  if (!KEY_ID.test(keyId) || !PROJECT_CODE.test(projectCode) || !PEM.test(privateKey)) {
    throw new NoonApiError(400, `تعذرت قراءة محتوى ملف المفتاح. ${KEY_FILE_HELP}`, 'invalid')
  }
  return { keyId, privateKey, projectCode }
}

export function isNoonProjectCode(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_CODE.test(value)
}

// ─── JWT signing ─────────────────────────────────────────────────────────────

function base64UrlBytes(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlJson(value: unknown) {
  return base64UrlBytes(new TextEncoder().encode(JSON.stringify(value)))
}

function pemBody(pem: string) {
  const b64 = pem.replace(/-----(BEGIN|END) (RSA )?PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  return Uint8Array.from(atob(b64), char => char.charCodeAt(0))
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length]
  const bytes: number[] = []
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff)
  return [0x80 | bytes.length, ...bytes]
}

function derSequence(tag: number, content: Uint8Array) {
  return Uint8Array.from([tag, ...derLength(content.length), ...content])
}

/** Wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo, the form WebCrypto imports. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array) {
  const version = Uint8Array.from([0x02, 0x01, 0x00])
  // AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL }
  const algorithm = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00])
  const octets = derSequence(0x04, pkcs1)
  const content = new Uint8Array(version.length + algorithm.length + octets.length)
  content.set(version, 0)
  content.set(algorithm, version.length)
  content.set(octets, version.length + algorithm.length)
  return derSequence(0x30, content)
}

async function importSigningKey(pem: string) {
  const der = pemBody(pem)
  const pkcs8 = /BEGIN RSA PRIVATE KEY/.test(pem) ? pkcs1ToPkcs8(der) : der
  try {
    return await crypto.subtle.importKey(
      'pkcs8', pkcs8.buffer.slice(pkcs8.byteOffset, pkcs8.byteOffset + pkcs8.byteLength) as ArrayBuffer,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
    )
  } catch {
    throw new NoonApiError(400, `تعذرت قراءة المفتاح الخاص في ملف نون. ${KEY_FILE_HELP}`, 'invalid')
  }
}

/** RS256 login token: sub = key_id, iat in whole seconds, a fresh jti per attempt. */
export async function signNoonLoginToken(credential: NoonCredential, now = new Date(), jti: string = crypto.randomUUID()) {
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' })
  const payload = base64UrlJson({ sub: credential.keyId, iat: Math.floor(now.getTime() / 1000), jti })
  const input = `${header}.${payload}`
  const key = await importSigningKey(credential.privateKey)
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input))
  return `${input}.${base64UrlBytes(new Uint8Array(signature))}`
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** `Set-Cookie` values reduced to one `Cookie` header (name=value pairs only). */
export function cookieHeaderFrom(headers: Headers): string {
  const values = typeof (headers as any).getSetCookie === 'function'
    ? (headers as any).getSetCookie() as string[]
    : (headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/)
  return values
    .map(value => value.split(';')[0]?.trim() || '')
    .filter(pair => /^[A-Za-z0-9_.-]+=/.test(pair))
    .join('; ')
}

function failureFor(status: number, stage: 'login' | 'request'): NoonApiError {
  if (status === 429) return new NoonApiError(429, 'نون طلبت التمهل بسبب كثرة الطلبات، ستُعاد المحاولة لاحقًا', 'rate_limit')
  if (status === 401 || status === 403) {
    return stage === 'login'
      ? new NoonApiError(400, 'رفضت نون مفتاح الربط. تأكد أن المفتاح فعّال ولم يُلغَ، وأن ساعة الجهاز صحيحة', 'auth')
      : new NoonApiError(403, 'مستخدم الربط في نون لا يملك صلاحية التقارير المطلوبة', 'auth')
  }
  if (status >= 500) return new NoonApiError(502, 'خدمة نون غير متاحة حاليًا، أعد المحاولة لاحقًا', 'unavailable')
  return new NoonApiError(502, 'ردّت نون بخطأ غير متوقع', 'unavailable')
}

async function send(fetcher: FetchLike, path: string, init: RequestInit) {
  if (!PATHS.has(path)) throw new Error('Unsupported Noon path')
  try {
    return await fetcher(`${NOON_API_BASE}${path}`, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'User-Agent': NOON_USER_AGENT, Accept: 'application/json', ...(init.headers || {}) },
    })
  } catch {
    throw new NoonApiError(502, 'تعذر الوصول إلى نون، أعد المحاولة لاحقًا', 'unavailable')
  }
}

/** Logs in with the seller's key and returns the session `Cookie` header. */
export async function loginToNoon(credential: NoonCredential, fetcher: FetchLike = fetch, now = new Date()) {
  const token = await signNoonLoginToken(credential, now)
  const response = await send(fetcher, NOON_LOGIN_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, default_project_code: credential.projectCode }),
  })
  await response.body?.cancel().catch(() => {})
  if (!response.ok) throw failureFor(response.status, 'login')
  const cookie = cookieHeaderFrom(response.headers)
  if (!cookie) throw new NoonApiError(502, 'لم تُرجع نون جلسة دخول', 'unavailable')
  return cookie
}

/** An authenticated JSON request on a fixed, allow-listed path. */
export async function noonJson(fetcher: FetchLike, cookie: string, path: string, init: { method?: 'GET' | 'POST'; body?: unknown } = {}) {
  const response = await send(fetcher, path, {
    method: init.method || 'GET',
    headers: { Cookie: cookie, ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw failureFor(response.status, 'request')
  }
  try {
    return await response.json() as unknown
  } catch {
    throw new NoonApiError(502, 'ردّت نون ببيانات غير مفهومة', 'unavailable')
  }
}

// ─── Reports (impex exports) ─────────────────────────────────────────────────

/** Export category codes available to this credential, from GET /impex/v1/export/category/list. */
export function parseExportCategories(json: unknown): string[] {
  const body = json && typeof json === 'object' ? json as Record<string, unknown> : {}
  if (!Array.isArray(body.export_categories)) throw new NoonApiError(502, 'ردّت نون ببيانات غير مفهومة', 'unavailable')
  const codes = body.export_categories.flatMap(raw => {
    const code = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).export_category_code : null
    return typeof code === 'string' && /^[a-z0-9_]{1,120}$/.test(code) ? [code] : []
  })
  return [...new Set(codes)].sort()
}

export async function listExportCategories(fetcher: FetchLike, cookie: string) {
  return parseExportCategories(await noonJson(fetcher, cookie, NOON_EXPORT_CATEGORIES_PATH))
}

/**
 * Verifies a credential by logging in and reading which reports it can export.
 * Sellpert only needs read access to reports; it never calls write endpoints.
 */
export async function verifyNoonCredential(credential: NoonCredential, fetcher: FetchLike = fetch) {
  const cookie = await loginToNoon(credential, fetcher)
  const categories = await listExportCategories(fetcher, cookie)
  const missing = NOON_REQUIRED_EXPORTS.filter(code => !categories.includes(code))
  if (missing.length) {
    throw new NoonApiError(403, 'تم الدخول إلى نون، لكن مستخدم الربط لا يملك صلاحية تقرير الطلبات. امنحه صلاحية التقارير ثم أعد المحاولة', 'auth')
  }
  return {
    projectCode: credential.projectCode,
    reports: {
      orders: true,
      transactions: categories.includes(NOON_TRANSACTIONS_EXPORT),
      invoices: categories.includes(NOON_INVOICES_EXPORT),
    },
  }
}

/** POST /impex/v1/export/create answers with the export's code. */
export function parseExportCreated(json: unknown): string {
  const body = json && typeof json === 'object' ? json as Record<string, unknown> : {}
  const code = typeof body.export_code === 'string' ? body.export_code.trim() : ''
  if (!code || code.length > 200) throw new NoonApiError(502, 'لم تحدد نون رمز التصدير', 'unavailable')
  return code
}

export type NoonExportStatus = { exportCode: string; state: 'ready' | 'failed' | 'working'; downloadUrl: string | null }

/** POST /impex/v1/export/status: ready once a download link exists; failed when Noon says so. */
export function parseExportStatus(json: unknown): NoonExportStatus {
  const body = json && typeof json === 'object' ? json as Record<string, unknown> : {}
  const status = typeof body.export_status === 'string' ? body.export_status : ''
  const url = typeof body.download_url === 'string' ? body.download_url.trim() : ''
  const failed = /fail|error|cancel|expire|reject/i.test(status)
  let downloadUrl: string | null = null
  if (!failed && url) {
    try {
      const parsed = new URL(url)
      // Downloads are pre-signed links; accept HTTPS only.
      if (parsed.protocol === 'https:') downloadUrl = parsed.toString()
    } catch { /* not a URL */ }
  }
  return {
    exportCode: typeof body.export_code === 'string' ? body.export_code : '',
    state: failed ? 'failed' : downloadUrl ? 'ready' : 'working',
    downloadUrl,
  }
}
