import { describe, expect, it } from 'vitest'
import { generateKeyPairSync, createPublicKey, verify as nodeVerify } from 'node:crypto'
import {
  NOON_API_BASE,
  NOON_EXPORT_CATEGORIES_PATH,
  NOON_LOGIN_PATH,
  NOON_USER_AGENT,
  NoonApiError,
  cookieHeaderFrom,
  loginToNoon,
  noonJson,
  parseExportCategories,
  parseExportCreated,
  parseExportStatus,
  parseNoonKeyFile,
  signNoonLoginToken,
  verifyNoonCredential,
} from '../../../supabase/functions/_shared/noonApi'

// Synthetic keys generated per run; no real credential is used.
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pkcs8Pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const pkcs1Pem = pair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
const publicKey = createPublicKey(pair.privateKey)

function keyFile(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ key_id: 'fixture-key-id', private_key: pkcs8Pem, project_code: 'PRJ_FIXTURE', ...overrides })
}

function decodeSegment(segment: string) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

function verifies(token: string) {
  const [header, payload, signature] = token.split('.')
  return nodeVerify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))
}

describe('parseNoonKeyFile', () => {
  it('reads the three fields of a service-account key file', () => {
    const credential = parseNoonKeyFile(`﻿${keyFile({ extra_field: 'ignored' })}`)
    expect(credential).toEqual({ keyId: 'fixture-key-id', privateKey: pkcs8Pem.trim(), projectCode: 'PRJ_FIXTURE' })
  })

  it('accepts escaped newlines in the private key', () => {
    const escaped = keyFile({ private_key: pkcs8Pem.trim().replace(/\n/g, '\\n') })
    expect(parseNoonKeyFile(JSON.parse(JSON.stringify(escaped))).privateKey).toContain('\n')
  })

  it.each([
    ['empty', ''],
    ['not JSON', 'hello'],
    ['array', '[]'],
    ['missing project', keyFile({ project_code: '' })],
    ['bad project code', keyFile({ project_code: 'PRJ 1;drop' })],
    ['not a PEM', keyFile({ private_key: 'secret' })],
    ['oversized', 'x'.repeat(20_001)],
  ])('rejects %s without echoing contents', (_label, input) => {
    try {
      parseNoonKeyFile(input)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(NoonApiError)
      expect((error as Error).message).not.toContain('PRIVATE KEY')
      expect((error as Error).message).not.toContain('fixture-key-id')
    }
  })
})

describe('signNoonLoginToken', () => {
  it('signs RS256 with sub, whole-second iat and a jti', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const token = await signNoonLoginToken(credential, new Date('2026-12-07T10:00:00.900Z'), 'fixed-jti')
    const [header, payload] = token.split('.')
    expect(decodeSegment(header)).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decodeSegment(payload)).toEqual({ sub: 'fixture-key-id', iat: 1796637600, jti: 'fixed-jti' })
    expect(verifies(token)).toBe(true)
  })

  it('also accepts a PKCS#1 key', async () => {
    const credential = parseNoonKeyFile(keyFile({ private_key: pkcs1Pem }))
    expect(verifies(await signNoonLoginToken(credential))).toBe(true)
  })

  it('uses a fresh jti for every login', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const a = decodeSegment((await signNoonLoginToken(credential)).split('.')[1])
    const b = decodeSegment((await signNoonLoginToken(credential)).split('.')[1])
    expect(a.jti).not.toBe(b.jti)
  })
})

type Call = { url: string; init: RequestInit }

function fakeNoon(routes: Record<string, () => Response>) {
  const calls: Call[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const path = url.slice(NOON_API_BASE.length)
    const route = routes[path]
    if (!route) return new Response('{}', { status: 404 })
    return route()
  }
  return { calls, fetcher }
}

function loggedIn() {
  const headers = new Headers()
  headers.append('Set-Cookie', 'session=abc; Path=/; HttpOnly; Secure')
  headers.append('Set-Cookie', 'csrf=def; Path=/; Secure')
  return new Response('{}', { status: 200, headers })
}

describe('Noon HTTP', () => {
  it('logs in with the token and project, sending a User-Agent', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const { calls, fetcher } = fakeNoon({ [NOON_LOGIN_PATH]: loggedIn })
    expect(await loginToNoon(credential, fetcher)).toBe('session=abc; csrf=def')
    expect(calls).toHaveLength(1)
    expect(calls[0].init.method).toBe('POST')
    expect((calls[0].init.headers as Record<string, string>)['User-Agent']).toBe(NOON_USER_AGENT)
    const sent = JSON.parse(String(calls[0].init.body))
    expect(sent.default_project_code).toBe('PRJ_FIXTURE')
    expect(verifies(sent.token)).toBe(true)
    expect(calls[0].init.redirect).toBe('error')
  })

  it('maps a rejected login to a safe message', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const { fetcher } = fakeNoon({ [NOON_LOGIN_PATH]: () => new Response('{"message":"key fixture-key-id revoked"}', { status: 401 }) })
    const error = await loginToNoon(credential, fetcher).catch(e => e)
    expect(error).toBeInstanceOf(NoonApiError)
    expect(error.kind).toBe('auth')
    expect(error.message).not.toContain('fixture-key-id')
  })

  it('reports rate limiting and outages distinctly', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const limited = await loginToNoon(credential, fakeNoon({ [NOON_LOGIN_PATH]: () => new Response('', { status: 429 }) }).fetcher).catch(e => e)
    expect(limited.kind).toBe('rate_limit')
    const down = await loginToNoon(credential, fakeNoon({ [NOON_LOGIN_PATH]: () => new Response('', { status: 503 }) }).fetcher).catch(e => e)
    expect(down.kind).toBe('unavailable')
    const thrown = await loginToNoon(credential, async () => { throw new TypeError('network') }).catch(e => e)
    expect(thrown.kind).toBe('unavailable')
  })

  it('fails when login returns no session', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const error = await loginToNoon(credential, fakeNoon({ [NOON_LOGIN_PATH]: () => new Response('{}') }).fetcher).catch(e => e)
    expect(error).toBeInstanceOf(NoonApiError)
  })

  it('only calls allow-listed paths', async () => {
    await expect(noonJson(fakeNoon({}).fetcher, 'c=1', '/anything/else')).rejects.toThrow('Unsupported Noon path')
  })

  it('combines Set-Cookie headers when getSetCookie is unavailable', () => {
    const headers = { get: () => 'a=1; Path=/, b=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT' } as unknown as Headers
    expect(cookieHeaderFrom(headers)).toBe('a=1; b=2')
  })
})

describe('verifyNoonCredential', () => {
  const categories = (codes: string[]) => () => new Response(JSON.stringify({
    export_categories: codes.map(code => ({ export_category_code: code, params: {} })),
  }))

  it('requires the orders report and records finance availability', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const { calls, fetcher } = fakeNoon({
      [NOON_LOGIN_PATH]: loggedIn,
      [NOON_EXPORT_CATEGORIES_PATH]: categories(['noon_noonoms_ordersexport', 'noon_financeweb_transactionviewreportonitemlevel']),
    })
    expect(await verifyNoonCredential(credential, fetcher)).toEqual({
      projectCode: 'PRJ_FIXTURE',
      reports: { orders: true, transactions: true, invoices: false },
    })
    expect(calls[1].init.method).toBe('GET')
    expect((calls[1].init.headers as Record<string, string>).Cookie).toBe('session=abc; csrf=def')
  })

  it('refuses a credential without the orders report', async () => {
    const credential = parseNoonKeyFile(keyFile())
    const { fetcher } = fakeNoon({
      [NOON_LOGIN_PATH]: loggedIn,
      [NOON_EXPORT_CATEGORIES_PATH]: categories(['noon_financeweb_invoicesandcreditnotes']),
    })
    const error = await verifyNoonCredential(credential, fetcher).catch(e => e)
    expect(error).toBeInstanceOf(NoonApiError)
    expect(error.status).toBe(403)
  })
})

describe('export responses', () => {
  it('parses and de-duplicates categories, ignoring malformed entries', () => {
    expect(parseExportCategories({ export_categories: [
      { export_category_code: 'b_report' }, { export_category_code: 'a_report' }, { export_category_code: 'a_report' },
      { export_category_code: 'Bad Code' }, null, {},
    ] })).toEqual(['a_report', 'b_report'])
    expect(() => parseExportCategories({})).toThrow(NoonApiError)
  })

  it('reads the export code', () => {
    expect(parseExportCreated({ export_code: ' EXP-1 ' })).toBe('EXP-1')
    expect(() => parseExportCreated({})).toThrow(NoonApiError)
  })

  it('classifies export status and accepts HTTPS downloads only', () => {
    expect(parseExportStatus({ export_code: 'E', export_status: 'PROCESSING' }).state).toBe('working')
    expect(parseExportStatus({ export_code: 'E', export_status: 'COMPLETED', download_url: 'https://files.noon.example/x.csv' }))
      .toEqual({ exportCode: 'E', state: 'ready', downloadUrl: 'https://files.noon.example/x.csv' })
    expect(parseExportStatus({ export_status: 'COMPLETED', download_url: 'http://insecure.example/x' }).state).toBe('working')
    expect(parseExportStatus({ export_status: 'FAILED', download_url: 'https://x.example' })).toMatchObject({ state: 'failed', downloadUrl: null })
  })
})
