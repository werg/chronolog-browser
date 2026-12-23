#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The companion program: loads a site on this computer for a room open in a browser tab here.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { openLogin } from '../src/companion/login.js'
import { NetworkGuard, share } from '../src/companion/share.js'

const USAGE = `Usage: chronolog-browser share <url>

Then open the shared browser in your call or Desktop on this computer and enter the code.

Your sign-ins (the page starts signed out unless you name a site)
  --allow-creds <origin[=mode],...>  Use your login there. Mode: read-only, or interactive (default)
  --profile [dir]                    Sign in in a window opened for this; kept between runs
  --cdp <url|auto>                   Or use a running Chrome that has remote debugging on

Permission
  --no-write-approval                Do not ask before someone else submits something

Network
  --allow-private-net                Allow addresses on this computer and the local network
  --port <n>                         Local port the tab connects to (default 4174)

Shared scripts
  --readable                         Pretty-print scripts with SourceMedic so other people can read them
  --fast                             Rewrite scripts as shipped (default)`

class UsageError extends Error {}

async function main(): Promise<void> {
  // `--profile` and `--cdp` may stand alone.
  const args = process.argv.slice(2).flatMap((a, i, all) => {
    const bare = !all[i + 1] || all[i + 1].startsWith('--')
    return a === '--profile' && bare ? [`--profile=${join(homedir(), '.chronolog-browser/profile')}`] : a === '--cdp' && bare ? ['--cdp=auto'] : [a]
  })
  let parsed
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: {
        'allow-creds': { type: 'string' }, 'no-write-approval': { type: 'boolean' }, 'allow-private-net': { type: 'boolean' },
        profile: { type: 'string' }, cdp: { type: 'string' }, port: { type: 'string', default: '4174' },
        readable: { type: 'boolean' }, fast: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (err) { throw new UsageError((err as Error).message) }
  const { values: opt, positionals: [command = 'help', target] } = parsed
  if (opt.help || command === 'help') return console.log(USAGE)
  if (command !== 'share') throw new UsageError(`Unknown command: ${command}`)
  if (!target) throw new UsageError('"share" needs an address')
  const port = Number(opt.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a number from 0 to 65535')
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`
  const guard = new NetworkGuard({ allowPrivate: opt['allow-private-net'] })
  try { guard.checkUrl(url) } catch (err) {
    throw new UsageError((err as { code?: string }).code === 'CB_BLOCKED_DESTINATION' ? `${url} is on a private network. Add --allow-private-net to share it.` : `${url} is not a web address`)
  }

  const loginOrigins = new Map<string, 'read-only' | 'interactive'>()
  for (const item of (opt['allow-creds'] ?? '').split(',').filter(Boolean)) {
    const [raw, mode = 'interactive'] = item.trim().split('=')
    const at = URL.canParse(raw) ? new URL(raw) : null
    if (!at || !/^https?:$/.test(at.protocol)) throw new UsageError(`--allow-creds: "${raw}" is not a site address such as https://example.com`)
    if (mode !== 'read-only' && mode !== 'interactive') throw new UsageError('--allow-creds: the mode is read-only or interactive')
    loginOrigins.set(at.origin, mode)
  }
  const lends = opt.profile || opt.cdp
  if (loginOrigins.size && !lends) throw new UsageError('--allow-creds needs --profile or --cdp, the browser you are signed in with')
  if (lends && !loginOrigins.size) throw new UsageError('Name the sites whose sign-in may be used with --allow-creds')
  const login = lends ? await openLogin({ profile: opt.profile ?? null, cdp: opt.cdp ?? null, url: [...loginOrigins.keys()][0] }) : null

  if (opt.readable && opt.fast) throw new UsageError('Use either --readable or --fast')
  const shared = await share({ url, port, guard, login, loginOrigins, ask: !opt['no-write-approval'], readable: Boolean(opt.readable), keepIn: join(homedir(), '.chronolog-browser/kept.json') })
  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) process.exit(0) // a second Ctrl+C does not wait
    stopping = true
    await shared.close()
    await login?.close()
    process.exit(0)
  }
  shared.on('status', (message: string) => console.log(message))
  shared.on('stopped', () => void stop())
  process.on('SIGINT', () => void stop())
  process.on('SIGTERM', () => void stop())
  if (login && opt.profile) console.log(`Sign in in the window that opened, if you are not signed in there yet. Nobody else sees that window.\n`)
  console.log(`Code: ${shared.code.slice(0, 4)} ${shared.code.slice(4)}${port === 4174 ? '' : `   Port: ${shared.port}`}

Open the shared browser in your call or Desktop on this computer and enter it there.`)
}

main().catch((err: Error & { code?: string }) => {
  console.error(err instanceof UsageError ? `${err.message}\n\n${USAGE}` : err.code === 'EADDRINUSE' ? 'That port is in use, perhaps by another share. Close it or pass --port.' : err.message)
  process.exit(err instanceof UsageError ? 2 : 1)
})
