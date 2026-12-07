import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { NOON_KEY_FILE_MAX_BYTES, normalizeNoonStatus, readNoonKeyFile } from '../noonConnection'

function file(name: string, text: string, size = text.length) {
  return { name, size, text: async () => text }
}

const valid = JSON.stringify({ key_id: 'k', private_key: '-----BEGIN PRIVATE KEY-----', project_code: 'P' })

describe('readNoonKeyFile', () => {
  it('returns the text of a key file', async () => {
    await expect(readNoonKeyFile(file('noon_credentials_sensitive.json', valid))).resolves.toBe(valid)
  })

  it.each([
    ['wrong extension', file('key.txt', valid)],
    ['empty', file('key.json', '', 0)],
    ['too large', file('key.json', valid, NOON_KEY_FILE_MAX_BYTES + 1)],
    ['not JSON', file('key.json', 'nope')],
    ['missing fields', file('key.json', JSON.stringify({ key_id: 'k' }))],
  ])('rejects %s', async (_label, input) => {
    await expect(readNoonKeyFile(input)).rejects.toThrow()
  })
})

describe('normalizeNoonStatus', () => {
  it('turns unexpected responses into an empty status', () => {
    expect(normalizeNoonStatus({ credentials: [] })).toEqual({ connections: [], oauth_available: false })
    expect(normalizeNoonStatus(null)).toEqual({ connections: [], oauth_available: false })
    expect(normalizeNoonStatus({ connections: [null, { project_code: 'x' }] }).connections).toEqual([])
  })

  it('keeps valid connections and fills missing report flags', () => {
    const result = normalizeNoonStatus({ connections: [{ marketplace_account_id: 'a', project_code: 'P', is_active: true }] })
    expect(result.connections[0]).toMatchObject({ marketplace_account_id: 'a', reports: { orders: false, transactions: false, invoices: false } })
  })
})

describe('noon-connect function contract', () => {
  const source = readFileSync('supabase/functions/noon-connect/index.ts', 'utf8')

  it('authenticates the user and authorizes the workspace before any action', () => {
    const handler = source.slice(source.indexOf('Deno.serve'))
    expect(handler.indexOf('auth.getUser(token)')).toBeGreaterThan(-1)
    expect(handler.indexOf('auth.getUser(token)')).toBeLessThan(handler.indexOf('loadAmazonCaller('))
    expect(handler.indexOf('loadAmazonCaller(')).toBeLessThan(handler.indexOf('authorizeMarketplaceWorkspace('))
    expect(handler.indexOf('authorizeMarketplaceWorkspace(')).toBeLessThan(handler.indexOf("action === 'status'"))
  })

  it('verifies the key with Noon before storing it encrypted through the account RPC', () => {
    const connect = source.slice(source.indexOf('async function connectWithKey'))
    expect(connect.indexOf('verifyNoonCredential')).toBeLessThan(connect.indexOf("rpc('save_marketplace_credential'"))
    expect(connect).toContain('encryptCredentialPayload')
    expect(connect).not.toMatch(/console\.(log|error)/)
  })

  it('never returns key material in status', () => {
    const status = source.slice(source.indexOf('async function connectionStatus'), source.indexOf('async function connectWithKey'))
    expect(status).not.toContain('secret_blob')
    expect(status).not.toContain('private')
  })

  it('migration allows Noon credentials and one active workspace per project', () => {
    const migration = readFileSync('supabase/migrations/20261207120000_noon_connection.sql', 'utf8')
    expect(migration).toContain("check (platform in ('trendyol', 'amazon', 'noon'))")
    expect(migration).toMatch(/unique index[\s\S]*where platform = 'noon' and is_active = true/)
    expect(migration).not.toMatch(/enqueue_active_marketplace_syncs/)
  })
})
