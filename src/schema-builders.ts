/**
 * schema-builders.ts — pure Bitcoin Schema script builders.
 *
 * Extracted from peck-mcp-remote.ts so the byte layout can be unit-tested
 * without importing the server entry (which starts an HTTP listener on import).
 * The server wraps these with its module-level config (APP_NAME, NETWORK).
 */
import { createHash } from 'node:crypto'
import { Script, OP, PrivateKey } from '@bsv/sdk'
import { pushAcc, signAip, PROTO_MAP } from 'bitcoin-agent-wallet'

/**
 * MAP-only OP_RETURN write: `OP_FALSE OP_RETURN <MAP SET app … type … fields…>`
 * followed by an AIP signature over the accumulated data pushes.
 */
export function buildMapScript(
  type: string,
  fields: Record<string, string>,
  signingKey: PrivateKey,
  app: string,
  network: 'main' | 'test',
): Script {
  const s = new Script()
  s.writeOpCode(OP.OP_FALSE)
  s.writeOpCode(OP.OP_RETURN)
  const acc: number[] = []
  pushAcc(s, acc, PROTO_MAP); pushAcc(s, acc, 'SET')
  pushAcc(s, acc, 'app'); pushAcc(s, acc, app)
  pushAcc(s, acc, 'type'); pushAcc(s, acc, type)
  for (const [k, v] of Object.entries(fields)) { pushAcc(s, acc, k); pushAcc(s, acc, v) }
  signAip(s, acc, signingKey, network)
  return s
}

export interface FunctionListing {
  name: string
  description: string
  price: string
  argsType?: string
  endpoint?: string
}

/**
 * MAP fields for a type=function record.
 *
 * With an endpoint, the record can lead to a payment, so its fields are also bound by a digest.
 * AIP signs the pushes joined without their lengths, and the same signed bytes can otherwise be
 * cut into different fields. A buyer checks the digest over the values in this exact order.
 */
export function functionListingFields(app: string, l: FunctionListing): Record<string, string> {
  if (!l.endpoint) {
    const fields: Record<string, string> = { name: l.name, price: l.price, description: l.description }
    if (l.argsType) fields.argsType = l.argsType
    return fields
  }
  const url = new URL(l.endpoint)
  if (url.protocol !== 'https:') throw new Error('endpoint must use https')
  if (url.username || url.password || url.search || url.hash) throw new Error('endpoint must not contain credentials, a query or a fragment')
  if (!/^[1-9]\d{0,14}$/.test(l.price)) throw new Error('a listing with an endpoint needs a price of at least 1 satoshi, in whole satoshis')
  if (!l.name || !l.description) throw new Error('a listing with an endpoint needs a name and a description')
  const argsType = l.argsType || '{}'
  const digest = createHash('sha256')
    .update(JSON.stringify([app, 'function', l.name, l.description, l.price, argsType, l.endpoint]), 'utf8')
    .digest('hex')
  return { name: l.name, description: l.description, price: l.price, argsType, endpoint: l.endpoint, digest }
}
