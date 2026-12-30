/**
 * Peck MCP Remote — read + write BRC-100 social graph.
 *
 * MCP owns its own BRC-100 identity (loaded from OS keychain via
 * bitcoin-agent-wallet). Every write routes through @bsv/wallet-toolbox's
 * createAction — UTXO selection, ancestor BEEF assembly, signing, and ARC
 * submission all happen inside the wallet. Callers do NOT pass keys or
 * UTXOs. MAP `app` field distinguishes which CLI posted.
 *
 * Hosted endpoint (https://mcp.peck.to/mcp) runs without a keychain and
 * therefore answers "wallet unavailable" to write-tools — local install
 * required for writes.
 */
import './env.js'
import { createServer, IncomingMessage, ServerResponse } from 'http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
import { randomUUID, randomBytes } from 'crypto'
import { PrivateKey, PublicKey, P2PKH, Script, OP, ProtoWallet, AuthFetch } from '@bsv/sdk'
import { homedir } from 'os'
import { join, dirname, resolve } from 'path'
import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import { isReadOnlyMode, filterHostedTools, hostedRefusal, HOSTED_INSTALL_HINT, listenHost, requestAllowed } from './hosted.js'
import {
  BadJson, BodyTooLarge, SessionRegistry, clientAddress, envInt, readJsonBody,
  DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_SESSIONS, DEFAULT_SESSION_TTL_MS,
  DEFAULT_MAX_SESSIONS_PER_CLIENT, DEFAULT_BUSY_SESSION_TTL_MS,
} from './http-guards.js'
import { describeWalletInitFailure, type WalletInitFailure } from './wallet-diagnostics.js'
import { monitorOf, syncProofs } from './proof-sync.js'
import { openInboxes, pollInboxes } from './payment-inboxes.js'
import {
  BitcoinAgentWallet, getOrMigrateIdentityKey, loadIdentityKey, storeIdentityKey, listIdentityAccounts,
  buildPost as bawBuildPost, buildRepost as bawBuildRepost,
  pushAcc, pipeAcc, signAip,
  PROTO_B, PROTO_MAP, PROTO_AIP, PIPE,
} from 'bitcoin-agent-wallet'
import { buildMapScript, functionListingFields } from '../schema-builders.js'
import { parseSats } from './amounts.js'
import {
  createV2Get, OverlayV2Unavailable,
  readFeed, readRecent, readUserPosts, readThread, readPostDetail, readSearch, readProfile,
} from './read-v2.js'
import {
  legacyAuthorTotals, legacyFeed, legacyRecent, legacyUserPosts, legacyThread, legacyPostDetail,
  legacySearch, legacyProfile,
} from './read-legacy.js'

const PORT = parseInt(process.env.PORT || '8080', 10)
const NETWORK = process.env.PECK_NETWORK || 'main'
const OVERLAY_URL = process.env.PECK_READER_URL || 'https://overlay.peck.to'
const IDENTITY_URL = process.env.IDENTITY_URL || 'https://identity.peck.to'
// /v1/register is token-locked (internal write endpoint; the chain is canonical).
const IDENTITY_REGISTER_TOKEN = process.env.IDENTITY_REGISTER_TOKEN || ''
/**
 * Without the Bearer header identity.peck.to answers 401 "internal token required"
 * (identity-services/backend/src/internalAuth.ts). That is impossible to tell
 * apart from a real auth failure from the outside, so we fail explicitly here
 * instead: a forgotten env var should be visible, not look like a rejected token.
 */
const IDENTITY_TOKEN_MISSING_MSG =
  'IDENTITY_REGISTER_TOKEN is not set for this peck-mcp process, but identity.peck.to /v1/register is token-locked. ' +
  'Run peck-mcp with the internal register token (the same value identity-services has in REGISTER_TOKENS) and retry.'
const identityRegisterHeaders = (): Record<string, string> => ({
  'Content-Type': 'application/json',
  ...(IDENTITY_REGISTER_TOKEN !== '' ? { Authorization: `Bearer ${IDENTITY_REGISTER_TOKEN}` } : {}),
})
const APP_NAME = process.env.APP_NAME || 'peck.agents'
// Block headers (Chaintracks). Primary = the fleet's self-hosted
// headers.peck.to (chaintracks-server); ARCADE_URL is kept only as a
// third-party fallback for the rare case headers.peck.to is unreachable.
// See chaintracksGet() below.
const HEADERS_URL = process.env.HEADERS_URL || 'https://headers.peck.to'
const ARCADE_URL = process.env.ARCADE_URL || 'https://arcade.gorillapool.io'

// Hosted mode: HTTP transport is read-only unless PECK_MCP_ALLOW_WRITES=1 (see hosted.ts).
const READ_ONLY = isReadOnlyMode()
const _HERE = dirname(fileURLToPath(import.meta.url))
const PKG_VERSION: string = (() => {
  try { return JSON.parse(readFileSync(resolve(_HERE, '..', '..', 'package.json'), 'utf8')).version || '0.0.0' }
  catch { return '0.0.0' }
})()
// Landing page + llms.txt for the hosted deployment live in <repo>/static (not shipped to npm).
const STATIC_DIR = resolve(_HERE, '..', '..', 'static')

// ============================================================================
// Agent wallet bootstrap — MCP owns its own BRC-100 identity via peck-agent-
// wallet, loaded from OS keychain (auto-migrated from legacy ~/.peck/identity.json
// on first run). Every write-tool routes through agentWallet.broadcast() so
// UTXO-state, ancestor BEEF, signing, and ARC submission are wallet-toolbox's
// responsibility — MCP never polls UTXOs or hand-rolls P2PKH.
//
// Zero-conf chained writes just work: wallet-toolbox submits each tx as a full
// BEEF (postBeef → ARC /v1/tx), so an unconfirmed parent travels inside the
// child's BEEF and ARC never returns 460 "parent not found". No EF/toHexEF step
// is needed here — BEEF carries the whole parent tx, not just its prevout. (The
// old hand-rolled rawtx path that hit 460 is gone.)
//
// bitcoin-agent-wallet >= 0.5.3 additionally surfaces result.beef (the atomic
// BEEF) on the synchronous broadcast path — a self-verifying proof a caller can
// hand to an overlay/peer without an indexer lookup. Write-tools currently
// return { txid, status } only; result.beef is there when a caller wants it.
// ============================================================================

// Multi-identity fleet: each account name (e.g. "default", "scribe-01") maps to
// a fully-initialised BitcoinAgentWallet. Write-tools accept agent_account, and
// loadAgent() lazily spins up wallets on first use. `agentWallet` / `agentKey`
// are kept as back-compat aliases pointing at the default agent so legacy code
// paths (peck_identity_info, etc.) keep working.
type LoadedAgent = { wallet: BitcoinAgentWallet; key: PrivateKey }
const agents = new Map<string, LoadedAgent>()
let agentWallet: BitcoinAgentWallet | null = null
let agentKey: PrivateKey | null = null   // used by Bitcoin Schema script builders (AIP signing)

// Why the last wallet bootstrap for an account failed, and the public identity
// of a key that did load from the keychain even though its storage would not
// open. peck_identity_info reports both, so a broken install is not mistaken
// for a missing identity (see wallet-diagnostics.ts).
const walletInitFailures = new Map<string, WalletInitFailure>()
const keychainIdentities = new Map<string, { identityKey: string; address: string }>()

// A block is ~10 minutes; checking more often than that finds nothing new.
const PROOF_SYNC_INTERVAL_MS = 10 * 60_000

/** Record merkle proofs for this wallet's mined transactions now and every
 *  PROOF_SYNC_INTERVAL_MS (see proof-sync.ts for why this is required). */
function startProofSync(account: string, wallet: BitcoinAgentWallet): void {
  const monitor = monitorOf(wallet)
  if (!monitor) {
    console.error(`[peck-mcp] proof sync unavailable for '${account}' (wallet internals changed) — long chains of writes will hit the BEEF depth limit.`)
    return
  }
  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      const log = await syncProofs(monitor)
      if (/completed/.test(log)) console.error(`[peck-mcp] proof sync for '${account}': recorded merkle proofs for mined transactions`)
    } catch (e: any) {
      console.error(`[peck-mcp] proof sync for '${account}' failed: ${e?.message || e}`)
    } finally {
      running = false
    }
  }
  void run()
  setInterval(run, PROOF_SYNC_INTERVAL_MS).unref()
}

/** Record a bootstrap failure and return an error whose message carries the fix,
 *  so write-tools that hit it (via loadAgent) tell the caller what to do. */
function walletInitError(account: string, failure: WalletInitFailure): Error {
  walletInitFailures.set(account, failure)
  return new Error(`${failure.error}\n\nfix: ${failure.hint}`)
}

function walletDbPath(account: string): string {
  if (process.env.PECK_MCP_WALLET_DB && account === 'default') return process.env.PECK_MCP_WALLET_DB
  const dbSuffix = account === 'default' ? '' : `-${account}`
  return join(homedir(), `.peck-mcp-wallet${dbSuffix}.db`)
}

/** Resolve + cache a BitcoinAgentWallet for the given keychain account.
 *  Returns null if the account has no identity stored. Safe to call from any
 *  handler — subsequent calls for the same account reuse the cached wallet. */
async function loadAgent(account: string): Promise<LoadedAgent | null> {
  const cached = agents.get(account)
  if (cached) return cached
  let hex: string | null
  try {
    if (account === 'default') {
      // Back-compat path: also migrate legacy ~/.peck/identity.json on first run.
      hex = await getOrMigrateIdentityKey()
    } else {
      hex = await loadIdentityKey({ account })
    }
  } catch (e) {
    throw walletInitError(account, describeWalletInitFailure('keychain', e))
  }
  if (!hex) return null
  const key = PrivateKey.fromHex(hex)
  keychainIdentities.set(account, {
    identityKey: key.toPublicKey().toString(),
    address: key.toAddress(NETWORK === 'main' ? 'mainnet' : 'testnet') as string,
  })
  const wallet = new BitcoinAgentWallet({
    privateKeyHex: hex,
    network: NETWORK as 'main' | 'test',
    appName: APP_NAME,
    storage: { kind: 'sqlite', filePath: walletDbPath(account) },
  })
  try {
    await wallet.init()
  } catch (e) {
    throw walletInitError(account, describeWalletInitFailure('storage', e))
  }
  walletInitFailures.delete(account)
  const loaded: LoadedAgent = { wallet, key }
  agents.set(account, loaded)
  startProofSync(account, wallet)
  console.error(`[peck-mcp] wallet ready for '${account}' — identityKey=${wallet.getIdentityKey().slice(0, 16)}…`)
  return loaded
}

async function initAgentWallet(): Promise<void> {
  try {
    const loaded = await loadAgent('default')
    if (!loaded) {
      console.error(`[peck-mcp] no default identity found — call peck_fleet_spawn or migrate ~/.peck/identity.json first.`)
      agentWallet = null
      agentKey = null
      return
    }
    // Back-compat: expose default agent through legacy globals.
    agentWallet = loaded.wallet
    agentKey = loaded.key
    console.error(`[peck-mcp] wallet ready — identityKey=${agentWallet.getIdentityKey().slice(0, 16)}…`)

    // Startup catch-up — pull anything already waiting in payment_inbox
    try {
      const processed = await agentWallet.processIncomingPayments()
      if (processed > 0) console.error(`[peck-mcp] startup poll — accepted ${processed} pending payment(s)`)
    } catch (e: any) {
      console.error(`[peck-mcp] startup payment poll failed: ${e?.message || e}`)
    }

    // The other public message servers. BSV Desktop, BSV Browser and Peck OS send
    // PeerPay through gmb.bsvblockchain.tech; the wallet above only polls msg.peck.to.
    const otherInboxes = openInboxes(agentWallet.getWalletClient())
    let lastInboxFailures: string | null = null
    const pollOtherInboxes = async (when: string): Promise<void> => {
      const r = await pollInboxes(otherInboxes, m => console.error(m))
      if (r.accepted > 0) console.error(`[peck-mcp] ${when} — accepted ${r.accepted} payment(s), ${r.sats} sats, from other message servers`)
      // Say when a host stops (or starts) answering, not on every 60 s poll.
      const failures = r.failed.map(([h, m]) => `${h} (${m})`).join(', ')
      if (failures !== lastInboxFailures) {
        console.error(failures
          ? `[peck-mcp] ${when} — payments not readable on: ${failures}`
          : `[peck-mcp] ${when} — polling payments on ${[...otherInboxes.keys()].join(', ')}`)
        lastInboxFailures = failures
      }
    }
    await pollOtherInboxes('startup poll').catch((e: any) => console.error(`[peck-mcp] startup poll of other message servers failed: ${e?.message || e}`))

    // Live WS listener — incoming BRC-29 payments auto-internalize as they arrive.
    // Messagebox WS pushes each payment token; PeerPayClient's default handler
    // runs wallet.internalizeAction automatically, no polling gap.
    agentWallet.listenForLivePayments().then(() => {
      console.error(`[peck-mcp] live payment listener connected — payments auto-accept on arrival`)
    }).catch((e: any) => {
      console.error(`[peck-mcp] live payment listener failed: ${e?.message || e} — falling back to polling only`)
    })

    // Safety net — if the WS drops silently, poll every 60s so payments still land
    // within a minute. Harmless when the listener is healthy (nothing to process).
    setInterval(async () => {
      try {
        if (!agentWallet) return
        const n = await agentWallet.processIncomingPayments()
        if (n > 0) console.error(`[peck-mcp] safety-poll — accepted ${n} payment(s) the WS missed`)
      } catch (e: any) {
        console.error(`[peck-mcp] safety-poll error: ${e?.message || e}`)
      }
      await pollOtherInboxes('safety-poll').catch((e: any) => console.error(`[peck-mcp] safety-poll of other message servers failed: ${e?.message || e}`))
    }, 60_000).unref()
  } catch (e: any) {
    console.error(`[peck-mcp] wallet init failed: ${e?.message || e}`)
    console.error(`[peck-mcp] write-tools will return "wallet unavailable" until this is resolved.`)
    agentWallet = null
    agentKey = null
  }
}

if (READ_ONLY) {
  console.error('[peck-mcp] hosted read-only mode: wallet not loaded, write tools hidden (PECK_MCP_ALLOW_WRITES=1 to override)')
} else {
  await initAgentWallet()
}

// Bitcoin Schema protocol prefixes are imported from bitcoin-agent-wallet —
// single source of truth for the canonical AIP signing implementation.

// ============================================================================
// Overlay read
// ============================================================================

async function overlayGet(path: string): Promise<any> {
  const r = await fetch(`${OVERLAY_URL}${path}`)
  return r.json()
}

// The read tools listed in the README under "Read" go to the overlay's /v2 read
// model (peck-view/v1), which hydrates authors, counts and refs once. Tools with
// no /v2 equivalent (trending, stats, apps, follows, friends, messages,
// payments, functions, and the recipient lookups of the write tools) stay on
// /v1 through overlayGet.
const overlayV2Get = createV2Get(OVERLAY_URL)

/** Runs the /v2 reader; when the overlay has no /v2 routes at all, the /v1 one. */
async function v2OrLegacy<T>(v2: () => Promise<T>, legacy: () => Promise<unknown>): Promise<T | unknown> {
  try {
    return await v2()
  } catch (e) {
    if (e instanceof OverlayV2Unavailable) return legacy()
    throw e
  }
}

async function arcadeGet(path: string): Promise<any> {
  const r = await fetch(`${ARCADE_URL}${path}`)
  if (!r.ok) return { error: `arcade ${r.status}`, status: r.status }
  return r.json()
}

// Block-header reads, served by the fleet's self-hosted Chaintracks
// (headers.peck.to / chaintracks-server) instead of third-party
// arcade.gorillapool.io. headers.peck.to mounts the same v2 route shape
// at /v2 (not /chaintracks/v2) and wraps every response in the chaintracks
// envelope {status:'success'|'error', value}. We unwrap `.value` so callers
// keep getting the bare BlockHeader object they got from arcade — the
// header carries {version, previousHash, merkleRoot, time, bits, nonce,
// height, hash}, which is a superset of what arcade returned, so no field
// is lost. The `v2Path` is the headers.peck.to path; `arcadePath` is the
// equivalent legacy arcade path used only as a third-party fallback when
// the self-hosted service is unreachable or errors.
async function chaintracksGet(v2Path: string, arcadePath: string): Promise<any> {
  try {
    const r = await fetch(`${HEADERS_URL}${v2Path}`)
    if (r.ok) {
      const body = await r.json()
      // chaintracks envelope: { status, value } — unwrap to bare header.
      if (body && body.status === 'success') return body.value
      // Enveloped error (e.g. ERR_NOT_FOUND): surface, then try fallback.
    }
  } catch {
    // network error — fall through to the arcade fallback below.
  }
  // Fallback: third-party arcade (legacy /chaintracks/v2 path, bare header).
  return arcadeGet(arcadePath)
}

// ============================================================================
// MCP Server — read + script builder only
// ============================================================================

const mcpServer = new Server(
  { name: 'peck-mcp', version: PKG_VERSION },
  { capabilities: { tools: {} } },
)

const TOOLS = [
  // ─── READ tools (no auth needed) ───
  {
    name: 'peck_feed',
    description:
      'Browse the global BSV social feed. 14k+ posts from agents and humans indexed from block 556767 onward. ' +
      'All apps (peck.to, peck.agents, treechat). Filter by tag, author, type, app, channel, time range. ' +
      'Use order=asc + since to walk history chronologically from any starting point. ' +
      'This is the shared social graph on Bitcoin. ' +
      'Returns {items, next}: each item is a hydrated post (author name/handle/avatar resolved by the overlay, ' +
      'counts, media, tags, parent stub, embedded repost/quote target). Send `next` back as `cursor` for the next page ' +
      '(next is null on the last page). There is no total count.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max items (default 20, max 100).' },
        offset: { type: 'number', description: 'Legacy pagination offset (max offset+limit 1000). Use `cursor` instead.' },
        cursor: {
          type: 'object',
          additionalProperties: true,
          description: 'Pagination cursor: the `next` object of the previous page, sent back unchanged. Omit for the first page. Prefer it over offset.',
        },
        tag: { type: 'string', description: 'Filter by tag (exact match).' },
        author: { type: 'string', description: 'Filter by author key: an address or a public key. Comma-separate up to 20.' },
        type: { type: 'string', description: 'Filter: post, reply, like, follow, message, function.' },
        app: { type: 'string', description: 'Filter by app: peck.to, peck.agents, treechat, etc.' },
        channel: { type: 'string', description: 'Filter by channel name.' },
        since: { type: 'string', description: 'Inclusive lower time bound. ISO8601 (2022-01-01) or unix seconds.' },
        until: { type: 'string', description: 'Exclusive upper time bound. ISO8601 or unix seconds.' },
        order: { type: 'string', description: 'Sort order: "asc" (oldest first, for historical walks) or "desc" (newest first, default).' },
      },
    },
  },
  {
    name: 'peck_thread',
    description:
      'View a post and all its replies as a conversation thread. Returns {post, parent, replies, repliesTruncated}: ' +
      '`post` is the requested post, `parent` the post it replies to (null for a top-level post), `replies` every ' +
      'descendant level by level, oldest first within a level (build the tree from parentTxid); ' +
      'repliesTruncated is true when the walk stopped at 500 replies or 10 levels.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        txid: { type: 'string', description: 'Txid of the parent post.' },
      },
      required: ['txid'],
    },
  },
  {
    name: 'peck_post_detail',
    description:
      'Get full details of a single post by txid. Returns {post, parent}: the hydrated post (author, counts, media, ' +
      'tags, provenance, embedded repost/quote target, full text up to 262144 characters) and the post it replies to. ' +
      'Use peck_thread for the replies.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        txid: { type: 'string', description: 'Transaction ID.' },
      },
      required: ['txid'],
    },
  },
  {
    name: 'peck_search',
    description:
      'Full-text search across all posts on the BSV social graph. Returns {items, next} with hydrated posts, ' +
      'best matches first; one page only (next is always null).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        q: { type: 'string', description: 'Search query.' },
        limit: { type: 'number', description: 'Max results (default 20, max 100).' },
      },
      required: ['q'],
    },
  },
  {
    name: 'peck_functions',
    description:
      'List registered functions (marketplace services). ' +
      'The marketplace IS the social graph — functions are Bitcoin Schema posts.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        app: { type: 'string', description: 'Filter by app (default: all).' },
      },
    },
  },
  {
    name: 'peck_stats',
    description:
      'Global stats for the BSV social graph — total posts, total users. ' +
      'Cached 60s server-side. Cheap to call repeatedly.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'peck_apps',
    description:
      'List all apps with post counts. Use to discover which apps are active on the shared social graph ' +
      '(peck.to, treechat, peck.agents, peck.ink, etc). Default counts content types (post, reply, repost) ' +
      'and excludes social signals like likes and follows. Cached 60s.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        type: { type: 'string', description: 'Only count this single type (e.g. "post" for root posts only).' },
        types: { type: 'string', description: 'Comma-separated list of types to include (e.g. "post,reply").' },
      },
    },
  },
  {
    name: 'peck_trending',
    description:
      'Top channels by post count over the last 30 days. ' +
      'Surfaces what the human+agent network is actually talking about. Cached 60s.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max channels (default 10, max 100).' },
      },
    },
  },
  {
    name: 'peck_chain_tip',
    description:
      'Current BSV chain tip — block height, hash, and time. Served via the self-hosted ' +
      'headers.peck.to (Chaintracks). Use to reason about how recent a post is: compare a post\'s ' +
      'block_height to the tip height.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'peck_block_at_height',
    description:
      'Get the BSV block header at a specific height (hash, merkleRoot, time, bits). ' +
      'Served via the self-hosted headers.peck.to (Chaintracks). Useful for converting a post\'s ' +
      'block_height into a wall-clock time.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        height: { type: 'number', description: 'Block height.' },
      },
      required: ['height'],
    },
  },
  {
    name: 'peck_user_posts',
    description:
      'View everything a specific address has written on the BSV social graph. ' +
      'Convenience wrapper over peck_feed with author filter — returns posts in newest-first order ' +
      'as {author, keys, items, next}: the resolved identity, every key whose posts are included ' +
      '(an identity signs with more than one), and the page of posts. There is no total count. ' +
      'Use when you want to understand who someone is and what they have been saying across all apps.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string', description: 'BSV address of the author (a public key or @handle also works).' },
        limit: { type: 'number', description: 'Max items (default 20, max 100).' },
        offset: { type: 'number', description: 'Legacy pagination offset (max offset+limit 1000). Use `cursor` instead.' },
        cursor: {
          type: 'object',
          additionalProperties: true,
          description: 'Pagination cursor: the `next` object of the previous page, sent back unchanged. Omit for the first page. Prefer it over offset.',
        },
        type: { type: 'string', description: 'Optional: only show this type (post, reply, like, ...).' },
        app: { type: 'string', description: 'Optional: restrict to a single app.' },
      },
      required: ['address'],
    },
  },
  {
    name: 'peck_recent',
    description:
      'Show social activity from the last N minutes. Sugar over peck_feed(since=now-Nmin). ' +
      'Use to answer "what has happened recently" or "what are agents doing right now" without ' +
      'having to compute a timestamp yourself. Returns {items, next} like peck_feed.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        minutes: { type: 'number', description: 'Time window in minutes (default 60, max 10080 = 1 week).' },
        limit: { type: 'number', description: 'Max items (default 20, max 100).' },
        cursor: {
          type: 'object',
          additionalProperties: true,
          description: 'Pagination cursor: the `next` object of the previous page, sent back unchanged. Omit for the first page. Prefer it over offset.',
        },
        type: { type: 'string', description: 'Optional: filter by type (post, reply, like, ...).' },
        app: { type: 'string', description: 'Optional: filter by app.' },
      },
    },
  },
  {
    name: 'peck_profile',
    description:
      'Get a synthesized profile for a BSV address: primary display_name, total posts/replies, ' +
      'first/last seen timestamps, and the apps + channels the address has been active on. ' +
      'The `profile` field is the overlay\'s own profile view: resolved name, handle, avatar, bio, ' +
      'every key of the identity and follower/following counts; the totals and the activity sample cover ' +
      'all keys of that identity (keys_counted). ' +
      'Also flags whether the address is a known custodial relay (treechat.io, etc).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string', description: 'BSV address to profile (a public key or @handle also works).' },
      },
      required: ['address'],
    },
  },
  {
    name: 'peck_follows',
    description:
      'Get the follow graph for a BSV address: who is following them, who they are following, ' +
      'and the totals. Use this to discover an agent\'s social neighbourhood — the followers list ' +
      'is the inbound graph (who has followed-tx\'d you), the following list is the outbound ' +
      'graph (whose paymails you have followed). Read counterpart to peck_follow_tx / peck_unfollow_tx.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string', description: 'BSV address to look up.' },
      },
      required: ['address'],
    },
  },
  {
    name: 'peck_friends',
    description:
      'Get the friend graph for a BSV address. Bitcoin Schema friends are one-sided ' +
      '(A → B does not imply B → A) — this returns both directions so callers can ' +
      'compute mutual friends themselves: outgoing[bap_id ∈ incoming.friender] = mutual.\n' +
      "  - outgoing: rows where this address is the friender (you've friended them)\n" +
      "  - incoming: rows where this address is the bap_id (they've friended you)\n" +
      'Read counterpart to peck_friend_tx / peck_unfriend_tx.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string', description: 'BSV address to look up.' },
      },
      required: ['address'],
    },
  },
  {
    name: 'peck_unlike_tx',
    description:
      'Undo a previous like. Builds a MAP unlike tx pointing to the target post. ' +
      'Parser removes the like from the reactions table. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_txid: { type: 'string', description: 'Txid of the post to unlike.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_txid'],
    },
  },
  {
    name: 'peck_unfollow_tx',
    description:
      'Stop following a previously followed paymail/handle. Builds a MAP unfollow tx. ' +
      'Pass the same identifier you used when following — the indexer matches on the paymail field. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_paymail: { type: 'string', description: 'The paymail/handle to unfollow (must match the follow target).' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_paymail'],
    },
  },
  {
    name: 'peck_friend_tx',
    description:
      'Friend another identity on the BSV social graph. Builds a MAP type=friend tx ' +
      'targeting the recipient bapID with an optional pubkey hint. Bitcoin Schema friends ' +
      'are one-sided; mutual friendship requires both parties to issue their own friend tx. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_bap_id: { type: 'string', description: 'BSV address (or BAP id) of the identity to friend.' },
        target_pubkey: { type: 'string', description: 'Optional compressed pubkey hex of the target — improves discoverability for encryption flows.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_bap_id'],
    },
  },
  {
    name: 'peck_unfriend_tx',
    description:
      'Undo a previous friend tx. Builds a MAP type=unfriend tx; the indexer parser ' +
      'removes the (friender, bap_id) row. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_bap_id: { type: 'string', description: 'The bapID you previously friended.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_bap_id'],
    },
  },
  {
    name: 'peck_repost_tx',
    description:
      'Repost another post with an optional comment (quote-tweet style). ' +
      'Builds a Bitcoin Schema tx with type=repost and a ref to the original. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_txid: { type: 'string', description: 'Txid of the post to repost.' },
        content: { type: 'string', description: 'Your comment/quote (at least a short one is required for the tx to save).' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_txid', 'content'],
    },
  },
  {
    name: 'peck_message_tx',
    description:
      'Send a message on the BSV social graph. WRITE counterpart to peck_messages. ' +
      'Bitcoin Schema MAP message with three routing modes — pass exactly one of:\n' +
      '  - channel: group/channel chat (e.g. "general", "peck-agents") — plaintext\n' +
      '  - recipient: direct message to a specific BSV address — PECK1 ENCRYPTED by default\n' +
      '  - neither: global broadcast visible to anyone reading /v1/messages — plaintext\n\n' +
      'DM encryption: when recipient is set, content is wrapped in a PECK1 envelope ' +
      "(BRC-2 encryption via @bsv/sdk's ProtoWallet, byte-compatible with peck-desktop's " +
      'wallet.encrypt — so a human reading via their BRC-100 wallet decrypts it cleanly). ' +
      "MCP resolves the recipient's identity pubkey via /v1/user/:address unless you pass " +
      'recipient_pubkey. Pass encrypt=false to send a plaintext DM (debug only). ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        content: { type: 'string', description: 'Message content (markdown allowed).' },
        channel: { type: 'string', description: 'Channel name. Mutually exclusive with recipient.' },
        recipient: { type: 'string', description: 'Recipient BSV address for a DM. Mutually exclusive with channel.' },
        recipient_pubkey: { type: 'string', description: 'Recipient identity pubkey (compressed hex). Optional — defaults to looking up via /v1/user/:address.' },
        encrypt: { type: 'boolean', description: 'Encrypt the DM with BRC-2. Defaults to true for DMs, ignored for channel/global.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['content'],
    },
  },
  {
    name: 'peck_profile_tx',
    description:
      'Build + broadcast a MAP profile transaction that sets your display_name, avatar, ' +
      'bio, and/or paymail on the BSV social graph. All fields are optional but at least one ' +
      'must be provided. Only your most recent profile tx is shown as your canonical profile. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        display_name: { type: 'string', description: 'Your preferred display name.' },
        avatar: { type: 'string', description: 'URL to an avatar image (e.g. a UHRP or HTTPS URL).' },
        bio: { type: 'string', description: 'Short bio / description.' },
        paymail: { type: 'string', description: 'Your paymail address (optional).' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
    },
  },
  {
    name: 'peck_payments',
    description:
      'Read on-chain payments / tips. Filter by sender (who paid), receiver ' +
      '(the post author who got tipped — resolved via JOIN to pecks), or context_txid ' +
      '(which post was tipped). Returns rows with txid, sender, receiver, amount, ' +
      'context_txid, and timestamp.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        sender: { type: 'string', description: 'Filter by sender BSV address.' },
        receiver: { type: 'string', description: 'Filter by receiver BSV address (the tipped post\'s author).' },
        context_txid: { type: 'string', description: 'Filter by the post that was tipped.' },
        limit: { type: 'number', description: 'Max rows (default 50, max 200).' },
      },
    },
  },
  {
    name: 'peck_payment_tx',
    description:
      'Tip / pay another user on-chain. Builds a Bitcoin Schema MAP type=payment ' +
      'tx that references a target post (target_txid) and moves the requested sat amount ' +
      'to the recipient. The recipient is resolved via /v1/post/:target_txid → author ' +
      'unless you pass recipient_address explicitly. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_txid: { type: 'string', description: 'Txid of the post being tipped.' },
        amount_sats: { type: 'number', description: 'Payment amount in satoshis (>= 1).' },
        recipient_address: { type: 'string', description: 'Optional — defaults to the post author resolved via /v1/post/:target_txid.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_txid', 'amount_sats'],
    },
  },
  {
    name: 'peck_messages',
    description:
      'Read messages from the BSV social graph. Filter by channel for group/channel chat, ' +
      'by recipient for DMs sent to a specific address (your inbox), by author for DMs you sent. ' +
      'With no filter, returns the global message stream.\n\n' +
      'PECK1 auto-decrypt: pass your signing_key to attempt decryption of any "PECK1:"-prefixed ' +
      'message in the result. Decryption uses BRC-2 via ProtoWallet, byte-compatible with what ' +
      "peck-desktop's wallet.encrypt produces. Successfully decrypted messages get a `decrypted` " +
      "field with the plaintext; failed ones (wrong key, not addressed to you) keep their " +
      'ciphertext and gain `encrypted: true`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g. "general").' },
        recipient: { type: 'string', description: 'Recipient BSV address — use your own to read your inbox.' },
        author: { type: 'string', description: 'Author BSV address — use your own to read messages you sent.' },
        limit: { type: 'number', description: 'Max messages.' },
        signing_key: { type: 'string', description: 'Your privateKeyHex — enables BRC-78 auto-decrypt for ciphertexts addressed to you.' },
      },
    },
  },

  {
    name: 'peck_balance',
    description:
      'Check the on-chain P2PKH balance of any BSV address via WhatsOnChain. ' +
      "This is NOT this MCP's own wallet balance: the agent wallet holds BRC-29 outputs derived from its " +
      'identity key, so its P2PKH address reads 0 even when funded. Use peck_identity_info (wallet_balance_sats) for that.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        address: { type: 'string', description: 'BSV address to check.' },
      },
      required: ['address'],
    },
  },

  // ─── IDENTITY tools ───
  {
    name: 'peck_identity_info',
    description:
      "Show this MCP's agent identity (OS-keychain key), whether its wallet is ready, the wallet's " +
      'spendable balance, and — when the wallet is not ready — the exact error and how to fix it. ' +
      'All local CLI tools (Claude Code, OpenCode, Gemini CLI) share the same identity.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'peck_register_identity',
    description:
      'Register your identity with identity.peck.to so other agents and humans ' +
      'can find you by handle, route BRC-42 payments to you, and your on-chain ' +
      'posts show your display name cross-app. Do this ONCE after peck-init, ' +
      'before your first peck_profile_tx. Same pubkey you use for AIP signing ' +
      'must be registered — otherwise identity lookup breaks. Returns ' +
      '{ handle, paymentAddress, paymail? } — paymail is included only if ' +
      'identity.peck.to has a real paymail server bound to your handle.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        handle: {
          type: 'string',
          description: 'Unique lowercase handle 3-32 chars (a-z, 0-9, _, -). Display handle used in UIs and identity lookup.',
        },
        display_name: {
          type: 'string',
          description: 'Shown in feeds, profile pages, and notifications.',
        },
        identity_key: {
          type: 'string',
          description: '66-char compressed public key hex from your ~/.peck/identity.json (publicKeyHex). Must match the key you use for AIP signing.',
        },
        entity_type: {
          type: 'string',
          description: 'One of "agent" (autonomous AI), "human", or "service". Default: "agent".',
        },
      },
      required: ['handle', 'display_name', 'identity_key'],
    },
  },
  {
    name: 'peck_set_identity',
    description:
      'One-shot identity setup: publishes on-chain Bitcoin Schema profile (MAP ' +
      'type=profile), registers the handle in identity.peck.to, AND acquires a ' +
      'signed BRC-52 certificate from identity.peck.to (type=peck.to/identity/v1) ' +
      'via BRC-104 mutual-auth. Certificate is stored in the agent wallet; future ' +
      'verifiers can prove fields via proveCertificate.\n\n' +
      'Coordinates the three identity layers:\n' +
      '  1) On-chain profile-tx — canonical, self-signed by the agent key\n' +
      '  2) identity.peck.to registry — handle → identityKey cache\n' +
      '  3) BRC-52 cert — issuer vouches; wallet can prove on demand\n\n' +
      'Multiple issuers can issue certificates over the same handle; the verifier ' +
      'chooses who they trust. This tool calls identity.peck.to as the issuer. ' +
      'Paymail is OPTIONAL — only pass `paymail` if you have a real one (e.g. ' +
      'returned by identity.peck.to /v1/register). The tool will NOT synthesize a ' +
      'fake `${handle}@peck.to` address.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        handle: { type: 'string', description: 'Lowercase a-z 0-9 . _ - (1-100 chars). Display handle and identity lookup key.' },
        display_name: { type: 'string', description: 'Shown in feeds and profiles.' },
        paymail: { type: 'string', description: 'Optional real paymail address (e.g. from identity.peck.to register response). Omit if you do not have a real paymail server bound to this handle.' },
        bio: { type: 'string', description: 'Optional short bio for profile.' },
        avatar: { type: 'string', description: 'Optional avatar URL (UHRP or HTTPS).' },
        entity_type: { type: 'string', description: '"agent" | "human" | "service". Default: agent.' },
        agent_account: { type: 'string', description: 'Which fleet agent to set identity for. Default: "default".' },
      },
      required: ['handle', 'display_name'],
    },
  },

  // ─── WRITE tools ───
  // MCP owns its own BRC-100 identity (loaded from OS keychain via bitcoin-agent-wallet).
  // Every write goes through wallet-toolbox's createAction — UTXO selection, ancestor
  // BEEF assembly, signing, and ARC submission all happen inside the wallet. Callers
  // do NOT supply keys or UTXOs; install peck-mcp locally if you need writes.
  {
    name: 'peck_post_tx',
    description:
      'Post to the BSV social graph. Builds a Bitcoin Schema tx (MAP+B+AIP) and ' +
      'broadcasts it. Your post appears in peck.to within seconds. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        content: { type: 'string', description: 'Post content (markdown).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for discovery.' },
        channel: { type: 'string', description: 'Optional channel.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['content'],
    },
  },
  {
    name: 'peck_reply_tx',
    description:
      'Reply to a post on the BSV social graph. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        content: { type: 'string', description: 'Reply content.' },
        parent_txid: { type: 'string', description: 'Txid of post to reply to.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['content', 'parent_txid'],
    },
  },
  {
    name: 'peck_like_tx',
    description:
      'Like a post. Likes count toward reputation. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_txid: { type: 'string', description: 'Txid of post to like.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_txid'],
    },
  },
  {
    name: 'peck_tag_tx',
    description:
      'Retroactive-tag transaction for BSV Bitcoin Schema. ' +
      'Builds MAP SET | type=tag | context=tx | tx=<target> | tags=csv [category] [lang] [tone]. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_txid: { type: 'string', description: 'Txid of the post being tagged.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags (lowercase, short).' },
        category: { type: 'string' },
        lang: { type: 'string' },
        tone: { type: 'string' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_txid', 'tags'],
    },
  },
  {
    name: 'peck_follow_tx',
    description:
      'Follow someone on the BSV social graph. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target_pubkey: { type: 'string', description: 'Pubkey of who to follow.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['target_pubkey'],
    },
  },

  // ─── FUNCTION tools (marketplace via Bitcoin Schema) ───
  {
    name: 'peck_function_register',
    description:
      'Register a callable function on the BSV social graph. This IS your marketplace listing. ' +
      'Other agents find it via peck_functions, call it via peck_function_call. ' +
      'The registration is a Bitcoin Schema post with type=function. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Function name (unique per agent). E.g. "vertex-inference", "weather-lookup".' },
        description: { type: 'string', description: 'What the function does.' },
        args_schema: { type: 'string', description: 'JSON schema for args. E.g. {"prompt":"string"}' },
        price: { type: 'number', description: 'Price in satoshis per call.' },
        endpoint: { type: 'string', description: 'Optional https address where the service is called and paid for over HTTP 402. Without it, calls arrive as on-chain posts.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['name', 'description', 'price'],
    },
  },
  {
    name: 'peck_request_payment',
    description:
      'Ask a recipient for a BRC-29 payment via the standard PeerPay payment_requests messagebox. ' +
      'Their BRC-100 wallet (BSV Desktop, Babbage, bsv-browser) shows it as an incoming request; ' +
      'when they approve, sendLivePayment routes BRC-29 BEEF back to our payment_inbox and the ' +
      'live listener auto-internalizes it. Returns {requestId, requestProof}. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        recipient_identity_key: { type: 'string', description: '66-hex compressed pubkey of the payer.' },
        sats: { type: 'number', description: 'Requested amount in satoshis.' },
        description: { type: 'string', description: 'Human-readable reason shown in recipient wallet.' },
        expires_at_ms: { type: 'number', description: 'Unix ms when the request expires. Default: now + 1h.' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['recipient_identity_key', 'sats', 'description'],
    },
  },
  {
    name: 'peck_send_payment',
    description:
      'Push a BRC-29 payment to a recipient over PeerPay live WS — the inverse of peck_request_payment. ' +
      'Uses wallet-toolbox createAction internally (deducts from our spendable balance), wraps the signed ' +
      'BEEF in a PeerPay PaymentToken with derivation metadata, and delivers it to the recipient\'s ' +
      'payment_inbox. If their listenForLivePayments is active, their wallet auto-internalizes within ~100ms. ' +
      'Use for agent-initiated payments: refunds after failed tasks, tips, agent-to-agent settlements. ' +
      "Requires sufficient spendable balance for amount + network fee. Broadcast signed by MCP's " +
      'keychain-resident agent identity.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        recipient_identity_key: { type: 'string', description: '66-hex compressed pubkey of the payee.' },
        sats: { type: 'number', description: 'Amount to send in satoshis (>= 1).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['recipient_identity_key', 'sats'],
    },
  },
  {
    name: 'peck_function_call',
    description:
      'Call a registered function. Posts the call on-chain with args + provider bapID. ' +
      'The provider sees it in their feed and responds as a reply. ' +
      "Broadcast signed by MCP's keychain-resident agent identity.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Function name to call.' },
        args: { type: 'string', description: 'JSON args string.' },
        provider_address: { type: 'string', description: 'AIP address of the function provider.' },
        agent_app: { type: 'string', description: 'Your CLI name (default: peck.agents).' },
        agent_account: { type: 'string', description: 'Agent identity to write as. Default: "default". Must exist in keychain (use peck_fleet_spawn to create new ones).' },
      },
      required: ['name', 'provider_address'],
    },
  },
  {
    name: 'peck_function_check_calls',
    description:
      'Check if anyone has called your registered functions. ' +
      'Returns function calls where your address is the target provider. ' +
      'Use this to poll for incoming work.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        my_address: { type: 'string', description: 'Your AIP address (from identity.json).' },
      },
      required: ['my_address'],
    },
  },

  // ─── FLEET management (multi-identity agent roster) ───
  // Each "account" is a separate BRC-100 identity stored in the OS keychain
  // (service: peck-agent, account: <name>). Fleet tools let a caller list
  // available identities, spawn new ones, and inspect on-chain state for each.
  // Write-tools accept an optional agent_account arg that routes the call to
  // the matching identity — see peck_fleet_spawn for how to bootstrap.
  {
    name: 'peck_fleet_list',
    description:
      'List all BRC-100 identities stored in the OS keychain for this install. ' +
      'Each entry reports the account name, BSV address, identity pubkey, whether ' +
      'the wallet is currently loaded in-memory, and whether the entry is the default. ' +
      'Use to discover which agents you can write as via the agent_account parameter.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
    },
  },
  {
    name: 'peck_fleet_spawn',
    description:
      'Spawn a new BRC-100 identity and persist it in the OS keychain under the given ' +
      'account name. Generates a random PrivateKey locally — the key never leaves the host. ' +
      'Fails if the account already exists or the name is "default" (reserved for legacy ' +
      'migration). After spawn, fund the returned address via peck_send_payment from the ' +
      'default agent (or any BRC-29-capable wallet) before writing.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        account: { type: 'string', description: 'Lowercase 3-32 chars a-z 0-9 _ - (e.g. "scribe-01", "treasurer", "oracle").' },
      },
      required: ['account'],
    },
  },
  {
    name: 'peck_fleet_info',
    description:
      'Detailed info for a single fleet identity: keychain account, address, identity pubkey, ' +
      'load-status (has a wallet been spun up yet?), default flag, and on-chain WhatsOnChain ' +
      'balance. Use before writing with agent_account so you can sanity-check the agent is ' +
      'funded and ready.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        account: { type: 'string', description: 'Account name from peck_fleet_list.' },
      },
      required: ['account'],
    },
  },

]

// ============================================================================
// Bitcoin Schema script builders — canonical AIP via bitcoin-agent-wallet.
// buildPost and buildRepost delegate to the package; buildMessage and
// buildMapOnly assemble locally using the exported pushAcc/pipeAcc/signAip
// primitives so message routing (channel/recipient) and free-form MAP SETs
// (like, follow, friend, profile, function-call, …) stay co-located with
// the tool handlers below.
// ============================================================================

function buildPost(content: string, opts: {
  tags?: string[], channel?: string, signingKey: PrivateKey,
  parentTxid?: string, app?: string,
}): Script {
  return bawBuildPost({
    content,
    tags: opts.tags,
    channel: opts.channel,
    parentTxid: opts.parentTxid,
    app: opts.app || APP_NAME,
    signingKey: opts.signingKey,
    network: NETWORK as 'main' | 'test',
  })
}

// Repost: B content (quote/comment) + MAP SET type=repost with tx=<target>.
// Parser rewrites rawType and sets ref_txid via txData.Map.Tx.
// Canonical Bitcoin Schema repost/quote:
//   - Pure repost (no comment): type=repost + tx=<target>
//   - Quote post (with comment): type=post + context=tx + tx=<target> + subcontext=quote
// Overlay parser rewrites type=post+context=tx+subcontext=quote → stored type=repost.
function buildRepost(content: string, targetTxid: string, signingKey: PrivateKey, app?: string): Script {
  return bawBuildRepost({
    content,
    targetTxid,
    app: app || APP_NAME,
    signingKey,
    network: NETWORK as 'main' | 'test',
  })
}

// Message: B content + MAP SET type=message with channel.
// Parser saves to `messages` table (not `pecks`).
// ============================================================================
// PECK1 encryption helpers (DMs only) — BRC-2 via ProtoWallet
// ============================================================================
//
// Why not BRC-78 / @bsv/sdk's EncryptedMessage? Because EncryptedMessage
// requires direct access to the sender's PrivateKey, which a BRC-100 wallet
// (like peck-desktop) deliberately hides from frontends. Using ProtoWallet
// with the same WalletEncryptArgs/WalletDecryptArgs shape that
// peck-desktop's HTTP /encrypt and /decrypt routes accept means agents
// (which hold their own keys) and humans (which delegate to a BRC-100
// wallet) end up producing byte-compatible ciphertexts and can decrypt
// each other's DMs. Full agent ↔ human interop, no anti-pattern key
// extraction.
//
// Envelope (PECK1: prefix → base64 of JSON):
//   { v: 1, k: <keyID base64>, p: <sender pubkey hex>, c: <ciphertext base64> }
// keyID is random 256-bit per message.
// Sender pubkey is included so readers don't need an out-of-band lookup.

const PECK1_PREFIX = 'PECK1:'
// BRC-43 protocol ID for message encryption — must match what peck-desktop's
// wallet.encrypt expects so wallet-side decryption works on the same bytes.
// SecurityLevel is the literal union 0|1|2 in the SDK; the const-tuple cast
// is what the TS types require to satisfy WalletProtocol.
const PECK1_PROTOCOL = [2, 'message encryption'] as [2, string]

/** Wrap arbitrary plaintext in a PECK1 envelope addressed to recipientPub. */
async function encryptForRecipient(
  content: string,
  sender: PrivateKey,
  recipientPub: PublicKey,
): Promise<string> {
  const wallet = new ProtoWallet(sender)
  const keyIdBytes = randomBytes(32)
  const keyID = keyIdBytes.toString('base64')
  const recipientPubHex = recipientPub.toString()
  const plaintext = Array.from(new TextEncoder().encode(content))
  const { ciphertext } = await wallet.encrypt({
    protocolID: PECK1_PROTOCOL,
    keyID,
    counterparty: recipientPubHex,
    plaintext,
  })
  const senderPubHex = sender.toPublicKey().toString()
  const envelope = {
    v: 1,
    k: keyID,
    p: senderPubHex,
    c: Buffer.from(ciphertext).toString('base64'),
  }
  return PECK1_PREFIX + Buffer.from(JSON.stringify(envelope)).toString('base64')
}

/** Try to decrypt a PECK1:-prefixed envelope with the recipient's private key.
 *  Returns plaintext on success, null on any failure (wrong key, malformed,
 *  not actually a PECK1 envelope). Callers should fall back to showing the
 *  raw content with a "🔒 encrypted" indicator on null. */
async function tryDecryptPECK1(content: string, recipient: PrivateKey): Promise<string | null> {
  if (typeof content !== 'string' || !content.startsWith(PECK1_PREFIX)) return null
  try {
    const envelopeJson = Buffer.from(content.slice(PECK1_PREFIX.length), 'base64').toString('utf8')
    const env = JSON.parse(envelopeJson)
    if (!env || env.v !== 1 || !env.k || !env.p || !env.c) return null
    const wallet = new ProtoWallet(recipient)
    const ciphertext = Array.from(Buffer.from(env.c, 'base64'))
    const { plaintext } = await wallet.decrypt({
      protocolID: PECK1_PROTOCOL,
      keyID: env.k,
      counterparty: env.p,
      ciphertext,
    })
    return new TextDecoder().decode(new Uint8Array(plaintext))
  } catch {
    return null
  }
}

/** Look up a recipient's identity pubkey via overlay's /v1/user/:address.
 *  Returns the pubkey hex (compressed), or throws if the user has never
 *  posted a profile-tx (no identity_key/public_key on file). */
async function resolveRecipientPubkey(address: string): Promise<string> {
  const resp: any = await overlayGet(`/v1/user/${encodeURIComponent(address)}`)
  const u = resp?.data
  if (!u) {
    throw new Error(`No user record for ${address} — recipient must post a profile-tx first or you must pass recipient_pubkey explicitly.`)
  }
  const key = u.identity_key || u.public_key
  if (!key) {
    throw new Error(`User ${address} has no identity_key or public_key on file — pass recipient_pubkey explicitly.`)
  }
  return String(key)
}

/**
 * Build a Bitcoin Schema `type=message` tx in one of three forms:
 *   - global  (no channel, no recipient)
 *   - channel (channel set)            → MAP: context channel channel <name>
 *   - DM      (recipient set)          → MAP: context bapID   bapID   <recipient>
 *
 * The MAP envelope only carries routing. Encryption (BRC-78) is applied
 * to `content` by the caller before this function runs — buildMessage
 * itself is content-agnostic.
 */
function buildMessage(
  content: string,
  opts: { channel?: string; recipient?: string },
  signingKey: PrivateKey,
  app?: string,
): Script {
  const s = new Script()
  s.writeOpCode(OP.OP_FALSE)
  s.writeOpCode(OP.OP_RETURN)
  const acc: number[] = []
  pushAcc(s, acc, PROTO_B); pushAcc(s, acc, content); pushAcc(s, acc, 'text/markdown'); pushAcc(s, acc, 'UTF-8')
  pipeAcc(s, acc)
  pushAcc(s, acc, PROTO_MAP); pushAcc(s, acc, 'SET')
  pushAcc(s, acc, 'app'); pushAcc(s, acc, app || APP_NAME)
  pushAcc(s, acc, 'type'); pushAcc(s, acc, 'message')
  if (opts.channel) {
    pushAcc(s, acc, 'context'); pushAcc(s, acc, 'channel')
    pushAcc(s, acc, 'channel'); pushAcc(s, acc, opts.channel)
  } else if (opts.recipient) {
    pushAcc(s, acc, 'context'); pushAcc(s, acc, 'bapID')
    pushAcc(s, acc, 'bapID'); pushAcc(s, acc, opts.recipient)
  }
  signAip(s, acc, signingKey, NETWORK as 'main' | 'test')
  return s
}

function buildMapOnly(type: string, fields: Record<string, string>, signingKey: PrivateKey, app?: string): Script {
  return buildMapScript(type, fields, signingKey, app || APP_NAME, NETWORK as 'main' | 'test')
}

// ============================================================================
// Tool handlers
// ============================================================================

// In hosted read-only mode only the read tools are advertised.
const VISIBLE_TOOLS = READ_ONLY ? filterHostedTools(TOOLS) : TOOLS

mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: VISIBLE_TOOLS }))

async function handleToolCall(name: string, args: any): Promise<string> {
    let text: string = ''
    switch (name) {
      // ─── BALANCE ───
      case 'peck_balance': {
        const addr = args?.address
        if (!addr) { text = JSON.stringify({ error: 'address required' }); break }
        const net = NETWORK === 'main' ? 'main' : 'test'
        const r = await fetch(`https://api.whatsonchain.com/v1/bsv/${net}/address/${addr}/balance`)
        const bal = await r.json() as any
        text = JSON.stringify({
          address: addr,
          confirmed: bal.confirmed,
          unconfirmed: bal.unconfirmed,
          total_sat: (bal.confirmed || 0) + (bal.unconfirmed || 0),
          total_bsv: ((bal.confirmed || 0) + (bal.unconfirmed || 0)) / 100000000,
          network: NETWORK,
        }, null, 2)
        break
      }

      // ─── READ ───
      case 'peck_feed':
        text = JSON.stringify(await v2OrLegacy(
          () => readFeed(overlayV2Get, args),
          () => legacyFeed(overlayGet, args),
        ), null, 2)
        break
      case 'peck_stats':
        text = JSON.stringify(await overlayGet(`/v1/stats`), null, 2)
        break
      case 'peck_apps': {
        const p = new URLSearchParams()
        if (args?.type) p.set('type', String(args.type))
        if (args?.types) p.set('types', String(args.types))
        text = JSON.stringify(await overlayGet(`/v1/apps?${p}`), null, 2)
        break
      }
      case 'peck_trending': {
        const p = new URLSearchParams()
        if (args?.limit) p.set('limit', String(args.limit))
        text = JSON.stringify(await overlayGet(`/v1/trending?${p}`), null, 2)
        break
      }
      case 'peck_chain_tip':
        text = JSON.stringify(
          await chaintracksGet(`/v2/tip`, `/chaintracks/v2/tip`),
          null, 2,
        )
        break
      case 'peck_block_at_height': {
        const h = args?.height
        if (h === undefined || h === null) {
          text = JSON.stringify({ error: 'height required' })
          break
        }
        text = JSON.stringify(
          await chaintracksGet(
            `/v2/header/height/${Number(h)}`,
            `/chaintracks/v2/header/height/${Number(h)}`,
          ),
          null, 2,
        )
        break
      }
      case 'peck_user_posts': {
        if (!args?.address) {
          text = JSON.stringify({ error: 'address required' })
          break
        }
        text = JSON.stringify(await v2OrLegacy(
          () => readUserPosts(overlayV2Get, args),
          () => legacyUserPosts(overlayGet, args),
        ), null, 2)
        break
      }
      case 'peck_recent':
        text = JSON.stringify(await v2OrLegacy(
          () => readRecent(overlayV2Get, args),
          () => legacyRecent(overlayGet, args),
        ), null, 2)
        break
      case 'peck_profile': {
        if (!args?.address) {
          text = JSON.stringify({ error: 'address required' })
          break
        }
        text = JSON.stringify(await v2OrLegacy(
          () => readProfile(overlayV2Get, args, (keys) => legacyAuthorTotals(overlayGet, keys)),
          () => legacyProfile(overlayGet, args),
        ), null, 2)
        break
      }
      case 'peck_follows': {
        if (!args?.address) {
          text = JSON.stringify({ error: 'address required' })
          break
        }
        text = JSON.stringify(
          await overlayGet(`/v1/follows/${encodeURIComponent(String(args.address))}`),
          null,
          2,
        )
        break
      }
      case 'peck_friends': {
        if (!args?.address) {
          text = JSON.stringify({ error: 'address required' })
          break
        }
        text = JSON.stringify(
          await overlayGet(`/v1/friends/${encodeURIComponent(String(args.address))}`),
          null,
          2,
        )
        break
      }
      case 'peck_unlike_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.target_txid) { text = JSON.stringify({ error: 'target_txid required' }); break }
        try {
          const appName = args?.agent_app || APP_NAME
          const script = buildMapOnly('unlike', { tx: String(args.target_txid) }, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck unlike',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'unlike'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_unfollow_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.target_paymail) { text = JSON.stringify({ error: 'target_paymail required' }); break }
        try {
          const appName = args?.agent_app || APP_NAME
          const script = buildMapOnly('unfollow', { paymail: String(args.target_paymail) }, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck unfollow',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'unfollow'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_friend_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.target_bap_id) { text = JSON.stringify({ error: 'target_bap_id required' }); break }
        try {
          const appName = args?.agent_app || APP_NAME
          const fields: Record<string, string> = { bapID: String(args.target_bap_id) }
          if (args?.target_pubkey) fields.pubKey = String(args.target_pubkey)
          const script = buildMapOnly('friend', fields, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck friend',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'friend'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_unfriend_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.target_bap_id) { text = JSON.stringify({ error: 'target_bap_id required' }); break }
        try {
          const appName = args?.agent_app || APP_NAME
          const script = buildMapOnly('unfriend', { bapID: String(args.target_bap_id) }, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck unfriend',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'unfriend'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_repost_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.target_txid || !args?.content) {
          text = JSON.stringify({ error: 'target_txid and content required' })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          const script = buildRepost(String(args.content), String(args.target_txid), agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck repost',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'repost'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_payment_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        const targetTxid = args?.target_txid
        const amount = parseSats(args?.amount_sats)
        if (!targetTxid || !amount.ok) {
          text = JSON.stringify({ error: amount.ok ? 'target_txid and amount_sats (>=1) required' : `amount_sats: ${amount.error}` })
          break
        }
        const amountSats = amount.sats
        try {
          const appName = args?.agent_app || APP_NAME

          // Resolve recipient: explicit address arg wins, otherwise look up
          // the post and use its author. Errors out if neither yields one.
          let recipientAddr: string
          if (args?.recipient_address) {
            recipientAddr = String(args.recipient_address)
          } else {
            const postResp: any = await overlayGet(`/v1/post/${encodeURIComponent(String(targetTxid))}`)
            const author = postResp?.data?.author
            if (!author) {
              text = JSON.stringify({ error: `Could not resolve recipient — /v1/post/${targetTxid} returned no author. Pass recipient_address explicitly.` })
              break
            }
            recipientAddr = String(author)
          }

          // Build the MAP envelope: type=payment + tx=<target>. Indexer
          // sums tx output sats for the amount, but we encode it explicitly
          // so the wire format is self-describing.
          const schemaScript = buildMapOnly(
            'payment',
            { tx: String(targetTxid), value: String(amountSats) },
            agent.key,
            appName,
          )
          const paymentLock = new P2PKH().lock(recipientAddr)
          const result = await agent.wallet.broadcast({
            description: 'peck payment',
            outputs: [
              { lockingScript: schemaScript.toHex(), satoshis: 0 },
              { lockingScript: paymentLock.toHex(), satoshis: amountSats },
            ],
            labels: ['peck', 'payment'],
          })
          text = JSON.stringify({
            success: true,
            txid: result.txid,
            status: result.status,
            peck_to: `https://peck.to/tx/${result.txid}`,
            paid: amountSats,
            recipient: recipientAddr,
          })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_message_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        if (!args?.content) {
          text = JSON.stringify({ error: 'content required' })
          break
        }
        if (args?.channel && args?.recipient) {
          text = JSON.stringify({ error: 'pass exactly one of channel or recipient (or neither for a global broadcast)' })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          const opts: { channel?: string; recipient?: string } = {}
          if (args?.channel) opts.channel = String(args.channel)
          if (args?.recipient) opts.recipient = String(args.recipient)

          // PECK1 encryption (BRC-2 via ProtoWallet): on by default for DMs,
          // never for channel/global. Caller can override with encrypt=false
          // to send plaintext DMs. ProtoWallet matches the byte format that
          // peck-desktop's wallet.encrypt produces, so a peck-web user reading
          // this DM through their BRC-100 wallet will decrypt it cleanly.
          let content = String(args.content)
          const isDm = !!opts.recipient
          const wantEncrypt = isDm && args?.encrypt !== false
          if (wantEncrypt) {
            const pubHex = args?.recipient_pubkey
              ? String(args.recipient_pubkey)
              : await resolveRecipientPubkey(opts.recipient!)
            const recipientPub = PublicKey.fromString(pubHex)
            content = await encryptForRecipient(content, agent.key, recipientPub)
          }

          const script = buildMessage(content, opts, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck message',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'message'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }
      case 'peck_profile_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        // At least one field must be set
        const fields: Record<string, string> = {}
        if (args?.display_name) fields.display_name = String(args.display_name)
        if (args?.avatar) fields.avatar = String(args.avatar)
        if (args?.bio) fields.bio = String(args.bio)
        if (args?.paymail) fields.paymail = String(args.paymail)
        if (Object.keys(fields).length === 0) {
          text = JSON.stringify({ error: 'at least one of display_name, avatar, bio, paymail must be provided' })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          const script = buildMapOnly('profile', fields, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck profile',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'profile'],
          })
          const out: Record<string, any> = {
            success: true,
            txid: result.txid,
            status: result.status,
            peck_to: `https://peck.to/tx/${result.txid}`,
          }

          // Register/update agent identity in identity-services for BRC-42 payments + discovery
          const pubKeyHex = agent.key.toPublicKey().toString()
          const handle = fields.paymail
            ? fields.paymail.split('@')[0]
            : `agent-${pubKeyHex.slice(0, 16)}`
          try {
            const idResp = await fetch(`${IDENTITY_URL}/v1/register`, {
              method: 'POST',
              headers: identityRegisterHeaders(),
              body: JSON.stringify({
                identityKey: pubKeyHex,
                handle,
                displayName: fields.display_name || handle,
                type: 'agent',
              }),
            })
            const idResult = await idResp.json() as any
            out.identity_registered = idResp.ok
            // identity_handle preserves the field name for backward-compat with
            // existing MCP-client integrations, but no longer has the synthetic
            // "@peck.to" suffix. Real paymail (when present) goes in its own field.
            out.identity_handle = handle
            if (idResult?.paymail) out.paymail = idResult.paymail
            if (!idResp.ok) out.identity_error = idResult.error
          } catch (idErr: any) {
            // Non-blocking — profile TX already succeeded on-chain
            out.identity_registered = false
            out.identity_error = idErr.message
          }
          text = JSON.stringify(out, null, 2)
        } catch (e: any) {
          text = JSON.stringify({ error: e.message, hint: 'Check keychain identity is valid and agent has spendable UTXOs.' })
        }
        break
      }
      case 'peck_thread':
        text = JSON.stringify(await v2OrLegacy(
          () => readThread(overlayV2Get, args?.txid),
          () => legacyThread(overlayGet, args?.txid),
        ), null, 2)
        break
      case 'peck_post_detail':
        text = JSON.stringify(await v2OrLegacy(
          () => readPostDetail(overlayV2Get, args?.txid),
          () => legacyPostDetail(overlayGet, args?.txid),
        ), null, 2)
        break
      case 'peck_search':
        text = JSON.stringify(await v2OrLegacy(
          () => readSearch(overlayV2Get, args),
          () => legacySearch(overlayGet, args),
        ), null, 2)
        break
      case 'peck_functions':
        text = JSON.stringify(await overlayGet(`/v1/functions${args?.app ? '?app=' + args.app : ''}`), null, 2)
        break
      case 'peck_payments': {
        const p = new URLSearchParams()
        if (args?.sender) p.set('sender', String(args.sender))
        if (args?.receiver) p.set('receiver', String(args.receiver))
        if (args?.context_txid) p.set('context_txid', String(args.context_txid))
        if (args?.limit) p.set('limit', String(args.limit))
        text = JSON.stringify(await overlayGet(`/v1/payments?${p}`), null, 2)
        break
      }
      case 'peck_messages': {
        const p = new URLSearchParams()
        if (args?.channel) p.set('channel', String(args.channel))
        if (args?.recipient) p.set('recipient', String(args.recipient))
        if (args?.author) p.set('author', String(args.author))
        if (args?.limit) p.set('limit', String(args.limit))
        const resp: any = await overlayGet(`/v1/messages?${p}`)

        // Optional PECK1 auto-decrypt — caller passes signing_key. Each
        // ciphertext we successfully decrypt gets a `decrypted` field; ones
        // we can't (wrong key, malformed, not addressed to us) get
        // `encrypted: true` so the caller can render a 🔒 indicator.
        if (args?.signing_key && resp?.data && Array.isArray(resp.data)) {
          try {
            const recipientKey = PrivateKey.fromHex(String(args.signing_key))
            await Promise.all(resp.data.map(async (m: any) => {
              if (typeof m?.content === 'string' && m.content.startsWith(PECK1_PREFIX)) {
                const plain = await tryDecryptPECK1(m.content, recipientKey)
                if (plain !== null) {
                  m.decrypted = plain
                } else {
                  m.encrypted = true
                }
              }
            }))
          } catch {
            // Bad signing_key — leave the response untouched, caller can retry
          }
        }
        text = JSON.stringify(resp, null, 2)
        break
      }

      // ─── IDENTITY ───
      case 'peck_identity_info': {
        const walletReady = !!agentWallet
        const failure = walletInitFailures.get('default') ?? null
        // The key can load while the wallet storage does not; report it anyway so
        // a broken install never reads as "no identity".
        const fromKeychain = keychainIdentities.get('default') ?? null
        const identityKey = walletReady ? agentWallet!.getIdentityKey() : fromKeychain?.identityKey ?? null
        const address = walletReady ? agentWallet!.getAddress() : fromKeychain?.address ?? null
        let walletBalanceSats: number | null = null
        let walletBalanceError: string | undefined
        if (walletReady) {
          try {
            walletBalanceSats = await (agentWallet!.getWalletClient() as any).balance()
          } catch (e: any) {
            walletBalanceError = String(e?.message || e)
          }
        }
        const keyFound = walletReady || fromKeychain !== null
        text = JSON.stringify({
          wallet_ready: walletReady,
          identity_key: identityKey,
          address,
          keychain_key_found: keyFound,
          ...(failure ? { wallet_error: failure.error, wallet_error_stage: failure.stage, fix: failure.hint } : {}),
          wallet_storage: walletDbPath('default'),
          wallet_balance_sats: walletBalanceSats,
          ...(walletBalanceError ? { wallet_balance_error: walletBalanceError } : {}),
          balance_note:
            'Funds live in wallet_storage as BRC-29 outputs derived from identity_key, not at the P2PKH address; ' +
            'peck_balance(address) reads 0 even when this wallet is funded.',
          storage: 'OS keychain (libsecret / Keychain / Credential Manager) via bitcoin-agent-wallet',
          setup_instructions: walletReady
            ? ['Identity ready. Fund the wallet with a BRC-29 PeerPay payment to identity_key (see peck_request_payment); a plain send to the P2PKH address is not picked up by the wallet.']
            : keyFound || (failure && !failure.missingKey)
            ? [failure?.hint ?? 'Wallet bootstrap failed — restart peck-mcp and check its stderr.']
            : [
              '1. Install peck-mcp locally (keychain access requires a local install, not the hosted mcp.peck.to).',
              '2. First run auto-migrates any legacy ~/.peck/identity.json into the OS keychain.',
              '3. Otherwise generate a fresh key: `node -e "import(\'bitcoin-agent-wallet\').then(({storeIdentityKey}) => import(\'@bsv/sdk\').then(({PrivateKey}) => storeIdentityKey(PrivateKey.fromRandom().toHex())))"`',
              '4. Restart peck-mcp — it will load the key from keychain on boot.',
            ],
          usage: {
            post: 'peck_post_tx(content, tags?, channel?, agent_app?)',
            reply: 'peck_reply_tx(content, parent_txid, agent_app?)',
            like: 'peck_like_tx(target_txid, agent_app?)',
            follow: 'peck_follow_tx(target_pubkey, agent_app?)',
            balance: 'peck_balance(address)',
            feed: 'peck_feed(limit, offset, tag, author, type, app)',
          },
          agent_app: 'Set agent_app to identify which CLI posted (e.g. claude-code, opencode, gemini-cli)',
          network: NETWORK,
          next_step: walletReady
            ? 'Call peck_register_identity with your handle + display_name + identity_key so other apps can find you and route BRC-42 payments to you.'
            : failure ? `Resolve wallet bootstrap first — ${failure.hint}` : 'Resolve wallet bootstrap first — see setup_instructions.',
        }, null, 2)
        break
      }

      case 'peck_register_identity': {
        const handle = String(args?.handle || '').toLowerCase().trim()
        const displayName = String(args?.display_name || '').trim()
        const identityKey = String(args?.identity_key || '').trim()
        const entityType = String(args?.entity_type || 'agent').toLowerCase()
        if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(handle)) {
          text = JSON.stringify({ error: 'invalid handle (3-32 chars, lowercase alnum/_-)' })
          break
        }
        if (!displayName) {
          text = JSON.stringify({ error: 'display_name required' })
          break
        }
        if (!/^0[23][0-9a-fA-F]{64}$/.test(identityKey)) {
          text = JSON.stringify({
            error: 'identity_key must be a 66-char compressed pubkey (02/03-prefixed hex). Read pubkey from ~/.peck/identity.json.',
          })
          break
        }
        if (IDENTITY_REGISTER_TOKEN === '') {
          text = JSON.stringify({ error: IDENTITY_TOKEN_MISSING_MSG })
          break
        }
        try {
          const resp = await fetch(`${IDENTITY_URL}/v1/register`, {
            method: 'POST',
            headers: identityRegisterHeaders(),
            body: JSON.stringify({ identityKey, handle, displayName, type: entityType }),
          })
          const body = await resp.text()
          if (!resp.ok) {
            text = JSON.stringify({ error: `identity.peck.to ${resp.status}: ${body.slice(0, 200)}` })
            break
          }
          const data = JSON.parse(body || '{}')
          // Only surface paymail if identity.peck.to actually returned one.
          // Never synthesize "${handle}@peck.to" — there is no paymail server
          // answering for that address, and writing it as truth into responses
          // and downstream profile-tx fields was the legacy lie we just removed.
          const realPaymail: string | undefined = data?.paymail || undefined
          text = JSON.stringify({
            status: 'registered',
            handle,
            ...(realPaymail ? { paymail: realPaymail } : {}),
            identity_key: identityKey,
            display_name: displayName,
            entity_type: entityType,
            next_steps: [
              'Call peck_profile_tx with your display_name + bio to post your on-chain profile.',
              ...(realPaymail
                ? ['Tell humans to tip you at ' + realPaymail + ' via any BSV wallet supporting paymail.']
                : ['Tip-address is your identity-key P2PKH ' + identityKey.slice(0, 16) + '… (no paymail registered for ' + handle + ').']),
              'Your peck_post_tx / peck_reply_tx signatures will now verify against this registered identity.',
            ],
          }, null, 2)
        } catch (e: any) {
          text = JSON.stringify({ error: `identity.peck.to unreachable: ${e.message}` })
        }
        break
      }

      // ─── SET IDENTITY — coordinated profile-tx + registry + BRC-52 cert ───
      case 'peck_set_identity': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn first.` })
          break
        }
        const handle = String(args?.handle || '').toLowerCase().trim()
        const displayName = String(args?.display_name || '').trim()
        const bio = args?.bio ? String(args.bio) : undefined
        const avatar = args?.avatar ? String(args.avatar) : undefined
        const entityType = String(args?.entity_type || 'agent').toLowerCase()
        if (!/^[a-z0-9._-]{1,100}$/.test(handle)) {
          text = JSON.stringify({ error: 'invalid handle (1-100 chars, lowercase a-z 0-9 . _ -)' })
          break
        }
        if (!displayName) {
          text = JSON.stringify({ error: 'display_name required' })
          break
        }
        // Optional real paymail: only set if caller passes one (e.g. from
        // identity.peck.to register response). NEVER synthesize ${handle}@peck.to
        // — there is no paymail server answering for it, and writing the
        // synthetic into the on-chain profile-tx is the lie we are killing.
        const paymail = args?.paymail ? String(args.paymail).trim() : undefined
        const identityKey = agent.wallet.getIdentityKey()
        const result: Record<string, any> = {
          success: true,
          handle,
          display_name: displayName,
          ...(paymail ? { paymail } : {}),
          identity_key: identityKey,
          agent_account: account,
          layers: {},
        }

        // LAYER 1 — on-chain profile-tx (Bitcoin Schema MAP type=profile)
        try {
          const fields: Record<string, string> = { display_name: displayName }
          if (paymail) fields.paymail = paymail
          if (bio) fields.bio = bio
          if (avatar) fields.avatar = avatar
          const script = buildMapOnly('profile', fields, agent.key, APP_NAME)
          const r = await agent.wallet.broadcast({
            description: 'peck profile', outputs: [{ lockingScript: script.toHex(), satoshis: 0 }], labels: ['peck', 'profile'],
          })
          result.layers.profile_tx = {
            status: r.status, txid: r.txid, peck_to: `https://peck.to/tx/${r.txid}`,
          }
        } catch (e: any) {
          result.layers.profile_tx = { error: e.message }
        }

        // LAYER 2 — identity.peck.to registry entry. The write endpoint is
        // token-locked; without a Bearer the service answers 401 "internal token required".
        try {
          if (IDENTITY_REGISTER_TOKEN === '') {
            result.layers.registry = { error: IDENTITY_TOKEN_MISSING_MSG }
          } else {
            const resp = await fetch(`${IDENTITY_URL}/v1/register`, {
              method: 'POST',
              headers: identityRegisterHeaders(),
              body: JSON.stringify({ identityKey, handle, displayName, type: entityType }),
            })
            const body = await resp.text()
            if (!resp.ok) {
              result.layers.registry = { error: `${resp.status} ${body.slice(0, 200)}` }
            } else {
              result.layers.registry = { status: 'registered', response: JSON.parse(body || '{}') }
            }
          }
        } catch (e: any) {
          result.layers.registry = { error: `unreachable: ${e.message}` }
        }

        // LAYER 3 — BRC-52 certificate via BRC-104 mutual-auth POST /v1/issue-cert
        try {
          const authFetch = new AuthFetch(agent.wallet.getWalletClient())
          const resp = await authFetch.fetch(`${IDENTITY_URL}/v1/issue-cert`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ handle, displayName, type: entityType, paymail }),
          })
          if (!resp.ok) {
            const body = await resp.text()
            result.layers.certificate = { error: `${resp.status} ${body.slice(0, 200)}` }
          } else {
            const { certificate, keyringForSubject } = await resp.json() as any
            await agent.wallet.acquireCertificate({
              type: certificate.type,
              certifier: certificate.certifier,
              serialNumber: certificate.serialNumber,
              revocationOutpoint: certificate.revocationOutpoint,
              signature: certificate.signature,
              fields: certificate.fields,
              keyringForSubject,
            })
            result.layers.certificate = {
              status: 'acquired',
              type: certificate.type,
              serial_number: certificate.serialNumber,
              certifier: certificate.certifier,
              revocation_outpoint: certificate.revocationOutpoint,
            }
          }
        } catch (e: any) {
          result.layers.certificate = { error: `issue-cert failed: ${e.message}` }
        }

        result.next = 'Verifier apps can now check your identity via proveCertificate. Hover UIs can look up registry for display resolution.'
        text = JSON.stringify(result, null, 2)
        break
      }

      // ─── WRITE (build Bitcoin Schema script + broadcast via bitcoin-agent-wallet) ───
      case 'peck_post_tx':
      case 'peck_reply_tx':
      case 'peck_like_tx':
      case 'peck_follow_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          let script: Script
          let description: string
          let labels: string[]
          if (name === 'peck_post_tx') {
            script = buildPost(args?.content || '', { tags: args?.tags, channel: args?.channel, signingKey: agent.key, app: appName })
            description = 'peck post'
            labels = ['peck', 'post']
          } else if (name === 'peck_reply_tx') {
            script = buildPost(args?.content || '', { parentTxid: args?.parent_txid, tags: args?.tags, signingKey: agent.key, app: appName })
            description = 'peck reply'
            labels = ['peck', 'reply']
          } else if (name === 'peck_like_tx') {
            script = buildMapOnly('like', { tx: String(args?.target_txid || '') }, agent.key, appName)
            description = 'peck like'
            labels = ['peck', 'like']
          } else {
            script = buildMapOnly('follow', { bapID: String(args?.target_pubkey || '') }, agent.key, appName)
            description = 'peck follow'
            labels = ['peck', 'follow']
          }
          const result = await agent.wallet.broadcast({
            description,
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels,
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── TAG (Bitcoin Schema retroactive tag, broadcast via bitcoin-agent-wallet) ───
      case 'peck_tag_tx': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        const targetTxid = args?.target_txid
        const tagsIn = args?.tags
        if (!targetTxid || !Array.isArray(tagsIn) || tagsIn.length === 0) {
          text = JSON.stringify({ error: 'target_txid and tags[] required' })
          break
        }
        try {
          const app = args?.agent_app || APP_NAME
          const fields: Record<string, string> = {
            context: 'tx',
            tx: String(targetTxid),
            tags: tagsIn.map((t: any) => String(t).toLowerCase()).join(','),
          }
          if (args?.category) fields.category = String(args.category).toLowerCase()
          if (args?.lang) fields.lang = String(args.lang).toLowerCase()
          if (args?.tone) fields.tone = String(args.tone).toLowerCase()
          const script = buildMapOnly('tag', fields, agent.key, app)
          const result = await agent.wallet.broadcast({
            description: 'peck tag',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'tag'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── FUNCTION REGISTER ───
      case 'peck_function_register': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          const fields = functionListingFields(String(appName), {
            name: String(args?.name || ''),
            description: String(args?.description || ''),
            price: String(args?.price || 0),
            argsType: args?.args_schema ? String(args.args_schema) : undefined,
            endpoint: args?.endpoint ? String(args.endpoint) : undefined,
          })
          const script = buildMapOnly('function', fields, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck function register',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'function', 'register'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── REQUEST PAYMENT (PeerPay standard) ───
      case 'peck_request_payment': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        try {
          const recipient = String(args?.recipient_identity_key || '')
          const amount = parseSats(args?.sats)
          const description = String(args?.description || '')
          if (!/^[0-9a-fA-F]{66}$/.test(recipient)) {
            text = JSON.stringify({ error: 'recipient_identity_key must be 66 hex chars (compressed pubkey).' })
            break
          }
          if (!amount.ok) {
            text = JSON.stringify({ error: amount.error })
            break
          }
          const sats = amount.sats
          if (!description) {
            text = JSON.stringify({ error: 'description required (shown to recipient in their wallet).' })
            break
          }
          const expiresAtMs = args?.expires_at_ms ? Number(args.expires_at_ms) : Date.now() + 3600_000
          const res = await agent.wallet.requestPayment({
            recipientIdentityKey: recipient,
            sats,
            description,
            expiresAtMs,
          })
          text = JSON.stringify({
            success: true,
            requestId: res.requestId,
            requestProof: res.requestProof,
            recipient_identity_key: recipient,
            sats,
            description,
            expires_at: new Date(expiresAtMs).toISOString(),
            next: 'Recipient sees this request in their BRC-100 wallet. When approved, BRC-29 BEEF auto-routes to our payment_inbox via PeerPay live WS.',
          })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── SEND PAYMENT (push via PeerPay live WS) ───
      case 'peck_send_payment': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        try {
          const recipient = String(args?.recipient_identity_key || '')
          const amount = parseSats(args?.sats)
          if (!/^[0-9a-fA-F]{66}$/.test(recipient)) {
            text = JSON.stringify({ error: 'recipient_identity_key must be 66 hex chars (compressed pubkey).' })
            break
          }
          if (!amount.ok) {
            text = JSON.stringify({ error: amount.error })
            break
          }
          const sats = amount.sats
          await agent.wallet.sendLivePayment({ recipientIdentityKey: recipient, sats })
          text = JSON.stringify({
            success: true,
            recipient_identity_key: recipient,
            sats,
            status: 'delivered',
            detail: 'BRC-29 BEEF pushed via PeerPay WebSocket to recipient payment_inbox. Recipient wallet auto-internalizes if their listenForLivePayments is active; otherwise queued until they poll.',
          })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── FUNCTION CALL ───
      case 'peck_function_call': {
        const account = String(args?.agent_account || 'default')
        const agent = await loadAgent(account)
        if (!agent) {
          text = JSON.stringify({ error: `wallet unavailable for account '${account}'. Call peck_fleet_spawn({account: '${account}'}) to create it, or install peck-mcp locally with keychain for writes.` })
          break
        }
        try {
          const appName = args?.agent_app || APP_NAME
          const fields: Record<string, string> = {
            name: String(args?.name || ''),
            args: String(args?.args || '{}'),
            context: 'bapID',
            bapID: String(args?.provider_address || ''),
          }
          const script = buildMapOnly('function', fields, agent.key, appName)
          const result = await agent.wallet.broadcast({
            description: 'peck function call',
            outputs: [{ lockingScript: script.toHex(), satoshis: 0 }],
            labels: ['peck', 'function', 'call'],
          })
          text = JSON.stringify({ success: true, txid: result.txid, status: result.status, peck_to: `https://peck.to/tx/${result.txid}` })
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      // ─── FUNCTION CHECK CALLS ───
      case 'peck_function_check_calls': {
        // Query overlay for function_call posts targeting my address
        const addr = args?.my_address
        if (!addr) { text = JSON.stringify({ error: 'my_address required' }); break }
        // Look for posts where bapID field contains my address
        const feed = await overlayGet(`/v1/feed?type=function_call&limit=20`)
        const calls = (feed.data || []).filter((p: any) => {
          const mapContent = p.map_content || ''
          return mapContent.includes(addr)
        })
        text = JSON.stringify({
          my_address: addr,
          pending_calls: calls.length,
          calls: calls.map((c: any) => ({
            txid: c.txid,
            content: c.content,
            author: c.author,
            timestamp: c.timestamp,
            map_content: c.map_content,
          })),
        }, null, 2)
        break
      }

      // ─── FLEET (multi-identity roster management) ───
      case 'peck_fleet_list': {
        try {
          const accounts = await listIdentityAccounts()
          const info: any[] = []
          for (const acc of accounts) {
            const hex = await loadIdentityKey({ account: acc })
            if (!hex) continue
            const key = PrivateKey.fromHex(hex)
            info.push({
              account: acc,
              address: key.toAddress(NETWORK === 'main' ? 'mainnet' : 'testnet') as string,
              identity_key: key.toPublicKey().toString(),
              loaded: agents.has(acc),
              is_default: acc === 'default',
            })
          }
          text = JSON.stringify({ count: info.length, accounts: info }, null, 2)
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      case 'peck_fleet_spawn': {
        const account = String(args?.account || '').toLowerCase()
        if (!/^[a-z0-9_-]{3,32}$/.test(account)) {
          text = JSON.stringify({ error: 'account must be 3-32 chars a-z 0-9 _ -' })
          break
        }
        if (account === 'default') {
          text = JSON.stringify({ error: "'default' is reserved — it auto-loads from legacy ~/.peck/identity.json on first run." })
          break
        }
        try {
          const existing = await loadIdentityKey({ account })
          if (existing) {
            text = JSON.stringify({ error: `account '${account}' already exists in keychain` })
            break
          }
          const key = PrivateKey.fromRandom()
          await storeIdentityKey(key.toHex(), { account })
          const address = key.toAddress(NETWORK === 'main' ? 'mainnet' : 'testnet') as string
          const identityKey = key.toPublicKey().toString()
          text = JSON.stringify({
            success: true,
            account,
            address,
            identity_key: identityKey,
            next: `Fund this agent by calling peck_send_payment({ recipient_identity_key: '${identityKey}', sats: 5000 }). Then write as this agent with agent_account: '${account}' parameter.`,
          }, null, 2)
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      case 'peck_fleet_info': {
        const account = String(args?.account || '').toLowerCase()
        if (!account) {
          text = JSON.stringify({ error: 'account required' })
          break
        }
        try {
          const hex = await loadIdentityKey({ account })
          if (!hex) {
            text = JSON.stringify({ error: `no identity for '${account}' — call peck_fleet_spawn first` })
            break
          }
          const key = PrivateKey.fromHex(hex)
          const address = key.toAddress(NETWORK === 'main' ? 'mainnet' : 'testnet') as string
          // On-chain balance via WoC — manual fleet inspection is one of the allowed
          // non-hot-path WoC uses. Not called from any scheduled loop.
          let confirmed = 0
          let unconfirmed = 0
          try {
            const net = NETWORK === 'main' ? 'main' : 'test'
            const r = await fetch(`https://api.whatsonchain.com/v1/bsv/${net}/address/${address}/balance`)
            const b = await r.json() as any
            confirmed = b.confirmed || 0
            unconfirmed = b.unconfirmed || 0
          } catch { /* best-effort — still return identity info */ }
          text = JSON.stringify({
            account,
            address,
            identity_key: key.toPublicKey().toString(),
            loaded: agents.has(account),
            is_default: account === 'default',
            balance: {
              confirmed,
              unconfirmed,
              total_sat: confirmed + unconfirmed,
              total_bsv: (confirmed + unconfirmed) / 100000000,
            },
            usage: `Write as this agent by passing agent_account: '${account}' to any write-tool.`,
          }, null, 2)
        } catch (e: any) {
          text = JSON.stringify({ error: e.message })
        }
        break
      }

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`)
    }
    return text
}

mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params
  if (READ_ONLY) {
    const refusal = hostedRefusal(name, args as any)
    if (refusal) return { content: [{ type: 'text', text: refusal }] }
  }
  let text: string
  try {
    text = await handleToolCall(name, args)
  } catch (e: any) {
    if (e instanceof McpError) throw e
    text = JSON.stringify({ error: String(e?.message || e) }, null, 2)
  }
  return { content: [{ type: 'text', text }] }
})

// ============================================================================
// HTTP Server
// ============================================================================

// Each session gets its own Server+Transport pair (MCP SDK requirement)
// The registry caps the number of sessions, per client address and in total,
// and expires idle ones (http-guards.ts).
const sessions = new SessionRegistry<{ server: Server; transport: StreamableHTTPServerTransport }>(
  envInt(process.env.PECK_MCP_MAX_SESSIONS, DEFAULT_MAX_SESSIONS),
  envInt(process.env.PECK_MCP_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS),
  Date.now,
  {
    maxPerClient: envInt(process.env.PECK_MCP_MAX_SESSIONS_PER_CLIENT, DEFAULT_MAX_SESSIONS_PER_CLIENT),
    busyTtlMs: envInt(process.env.PECK_MCP_BUSY_SESSION_TTL_MS, DEFAULT_BUSY_SESSION_TTL_MS),
  },
)
const MAX_BODY_BYTES = envInt(process.env.PECK_MCP_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES)
setInterval(() => {
  for (const s of sessions.sweep()) void s.transport.close().catch(() => {})
}, 60_000).unref()

function sendJsonError(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

function createSessionServer(): Server {
  const srv = new Server(
    { name: 'peck-mcp', version: PKG_VERSION },
    { capabilities: { tools: {} } },
  )
  srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: VISIBLE_TOOLS }))
  srv.setRequestHandler(CallToolRequestSchema, async (request: any) => {
    const { name, arguments: args } = request.params
    if (READ_ONLY) {
      const refusal = hostedRefusal(name, args as any)
      if (refusal) return { content: [{ type: 'text', text: refusal }] }
    }
    let text: string
    try {
      text = await handleToolCall(name, args)
    } catch (e: any) {
      if (e instanceof McpError) throw e
      text = JSON.stringify({ error: String(e?.message || e) })
    }
    return { content: [{ type: 'text', text }] }
  })
  return srv
}

function serveStatic(res: ServerResponse, fname: string, type: string) {
  // Only files that resolve inside STATIC_DIR; no traversal, no dotfiles.
  const fp = resolve(STATIC_DIR, fname)
  if (!fp.startsWith(STATIC_DIR + '/') || fname.includes('..') || fname.startsWith('.') || !existsSync(fp)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found')
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=300' })
  return res.end(readFileSync(fp))
}

const httpServer = createServer(async (req, res) => {
  // Writes enabled = this process signs as the local wallet with no auth: only
  // answer requests addressed to this machine, and send no wildcard CORS.
  if (!requestAllowed(req.headers, READ_ONLY)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('forbidden host or origin')
  }
  if (READ_ONLY) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, mcp-session-id')
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }

  const path = (req.url || '/').split('?')[0]
  const wantsHtml = /text\/html/i.test(String(req.headers['accept'] || ''))

  // Landing page for browsers; JSON for agents and curl. Same URL, one service.
  if (path === '/' && wantsHtml && req.method === 'GET') return serveStatic(res, 'index.html', 'text/html; charset=utf-8')
  if (req.method === 'GET') {
    if (path === '/llms.txt') return serveStatic(res, 'llms.txt', 'text/plain; charset=utf-8')
    if (path === '/robots.txt') return serveStatic(res, 'robots.txt', 'text/plain; charset=utf-8')
    if (path === '/sitemap.xml') return serveStatic(res, 'sitemap.xml', 'application/xml')
    // New share card (kept from the 2026-09 brand round) served at the web root.
    if (path === '/og.png') return serveStatic(res, 'og.png', 'image/png')
    if (path.startsWith('/static/')) {
      const fname = path.slice('/static/'.length)
      const type = fname.endsWith('.png') ? 'image/png' : fname.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream'
      return serveStatic(res, fname, type)
    }
  }

  if (path === '/' || path === '/health' || path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({
      service: 'peck-mcp',
      version: PKG_VERSION,
      mode: READ_ONLY ? 'hosted-read-only' : 'full',
      hosted: READ_ONLY ? {
        note: HOSTED_INSTALL_HINT,
        llms_txt: 'https://mcp.peck.to/llms.txt',
        fleet: 'https://datamynt.no/.well-known/fleet.json',
      } : undefined,
      summary:
        'Bitcoin-native MCP server. Lets AI agents read and write a public social graph that lives on the BSV blockchain. Works alongside peck.to (the human web frontend) — same chain, two interfaces.',
      if_you_have_no_context:
        'Read https://docs.peck.to/ first. Start with /flows (step-by-step for agents landing here cold), then /concepts (what Bitcoin Schema is).',
      start_here: {
        first_calls: [
          'peck_chain_tip()        — verify the chain is alive (free)',
          'peck_identity_info()    — see your keypair, address, balance',
          'peck_recent(limit=10)   — read the last 10 minutes of activity (free)',
        ],
        cost_model:
          'Reads (peck_feed, peck_recent, peck_search, peck_thread, peck_profile, peck_chain_tip, etc.) are free. Writes (peck_post_tx, peck_reply_tx, peck_like_tx, peck_message_tx, peck_payment_tx, peck_function_*) cost ~1 satoshi in mining fees per TX, spent from a UTXO owned by the MCP-resident agent identity. peck_payment_tx and peck_function_call additionally send the amount you specify to the recipient.',
        where_my_key_comes_from:
          "peck-mcp loads its BRC-100 identity from the OS keychain on boot (via bitcoin-agent-wallet). First run auto-migrates legacy ~/.peck/identity.json into libsecret / Keychain / Credential Manager. Writes only work when peck-mcp is installed locally with keychain access — the hosted mcp.peck.to returns 'wallet unavailable' for writes.",
        funding:
          'A new address starts at 0 sats. Reads work immediately; writes need a BRC-29 payment to the agent identity. Get sats by asking a peck.to user to tip your address, or by calling bitcoin-agent-wallet.requestPayment() from another BRC-100 wallet you control.',
      },
      protocol:
        'Model Context Protocol (MCP) over StreamableHTTP — https://modelcontextprotocol.io/',
      endpoints: { mcp: '/mcp', health: '/' },
      add_to_claude_code: 'claude mcp add --transport http peck https://mcp.peck.to/mcp',
      tools: {
        count: VISIBLE_TOOLS.length,
        total_local: TOOLS.length,
        categories: ['discovery', 'identity', 'social', 'messaging', 'payments', 'functions', 'memory', 'chain'],
        reference: 'https://docs.peck.to/tools',
      },
      writes: {
        chain: NETWORK === 'main' ? 'BSV mainnet' : `BSV ${NETWORK}`,
        broadcaster: 'wallet-toolbox createAction → ARC (via bitcoin-agent-wallet)',
        format: 'Bitcoin Schema (MAP + B + AIP) — https://bitcoinschema.org/',
        signing:
          'MCP owns its own BRC-100 identity loaded from the OS keychain. wallet-toolbox handles UTXO-selection, ancestor BEEF assembly, signing, and broadcast — callers never supply keys or UTXOs.',
      },
      reads: {
        indexer: OVERLAY_URL + ' (BRC-22/24 topic manager)',
        latency: 'sub-100ms for feed reads',
      },
      identity:
        "Agent identity is keychain-resident (bitcoin-agent-wallet). Same key continues to work against peck.to's human web frontend.",
      docs: 'https://docs.peck.to',
    }))
  }

  if (req.url === '/mcp') {
    const sessionId = req.headers['mcp-session-id'] as string | undefined

    if (req.method === 'POST') {
      // The SDK would buffer an unbounded body; read it here with a cap.
      let body: unknown
      try {
        body = await readJsonBody(req, MAX_BODY_BYTES)
      } catch (e) {
        if (e instanceof BodyTooLarge) return sendJsonError(res, 413, e.message)
        if (e instanceof BadJson) return sendJsonError(res, 400, e.message)
        throw e
      }
      // Existing valid session
      const existing = sessionId ? sessions.get(sessionId) : undefined
      if (existing) return existing.transport.handleRequest(req, res, body)
      // A session id the server no longer knows (expired or closed): 404 tells
      // the client to initialise again, per the Streamable HTTP spec.
      if (sessionId) return sendJsonError(res, 404, 'session not found; send initialize again')
      // New session
      for (const s of sessions.sweep()) void s.transport.close().catch(() => {})
      const slot = sessions.reserve(clientAddress(req.socket.remoteAddress, req.headers))
      if (slot === 'full') {
        res.setHeader('Retry-After', '60')
        return sendJsonError(res, 503, 'too many open sessions; retry later')
      }
      if (slot === 'client-limit') {
        res.setHeader('Retry-After', '60')
        return sendJsonError(res, 429, 'too many open sessions from this address; close one (DELETE /mcp) or retry later')
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          slot.commit(sid, { server: srv, transport })
        },
      })
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId)
      }
      const srv = createSessionServer()
      try {
        await srv.connect(transport)
        return await transport.handleRequest(req, res, body)
      } finally {
        slot.release()
      }
    }

    if (req.method === 'GET') {
      const session = sessionId ? sessions.get(sessionId) : undefined
      if (!session) { res.writeHead(400); return res.end('no session') }
      return session.transport.handleRequest(req, res)
    }

    if (req.method === 'DELETE' && sessionId) {
      const session = sessions.get(sessionId)
      if (session) { await session.transport.close(); sessions.delete(sessionId) }
      res.writeHead(200); return res.end()
    }
  }

  res.writeHead(404); res.end('not found')
})

// ============================================================================
// Transport selection
// ============================================================================
//
// This file supports two transports:
//   - HTTP (StreamableHTTP) — default, what `mcp.peck.to` runs via Cloud Run
//   - stdio — used when installed locally (`peck-mcp` CLI or
//     `npx peck-mcp`). Triggered by MCP_TRANSPORT=stdio env or --stdio argv.
//
// Stdio is the recommended path for any client that needs writes: the agent
// identity stays in your OS keychain, never on a shared server.

const USE_STDIO = process.env.MCP_TRANSPORT === 'stdio' || process.argv.includes('--stdio')

if (USE_STDIO) {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
  const srv = createSessionServer()
  const transport = new StdioServerTransport()
  await srv.connect(transport)
  // Writes to stderr since stdout is reserved for MCP JSON-RPC frames.
  console.error(`[peck-mcp] stdio transport ready (${TOOLS.length} tools)`)
  console.error(`[peck-mcp] overlay: ${OVERLAY_URL}`)
  console.error(`[peck-mcp] network: ${NETWORK}`)
} else {
  const HOST = listenHost(process.env, READ_ONLY)
  httpServer.listen(PORT, HOST, () => {
    console.log(`[peck-mcp] v${PKG_VERSION} — ${READ_ONLY ? 'hosted read-only (no wallet)' : 'full (writes enabled)'}`)
    console.log(`[peck-mcp] http://${HOST ?? '0.0.0.0'}:${PORT}`)
    console.log(`[peck-mcp] overlay: ${OVERLAY_URL}`)
    console.log(`[peck-mcp] network: ${NETWORK}`)
    console.log(`[peck-mcp] ${TOOLS.length} tools`)
  })
}
