// SPDX-License-Identifier: MIT
// Finds locally running Chromium-family browsers with a DevTools endpoint. Loopback only.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface CdpEndpoint {
  endpoint: string
  browser: string
  port: number
}

export interface CdpDiscoveryOptions {
  ports?: number[]
  timeoutMs?: number
  /** Profile directories to search for DevToolsActivePort (defaults to the platform's standard ones). */
  profileDirs?: string[]
}

export function defaultProfileDirs(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support')
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser']
      .map((p) => join(base, p))
  }
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome SxS', 'Chromium', 'Microsoft/Edge', 'BraveSoftware/Brave-Browser']
      .map((p) => join(base, p, 'User Data'))
  }
  const config = env.XDG_CONFIG_HOME || join(home, '.config')
  return ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'microsoft-edge', 'BraveSoftware/Brave-Browser']
    .map((p) => join(config, p))
    .concat(join(home, 'snap', 'chromium', 'common', 'chromium'))
}

async function portFromProfile(dir: string): Promise<number | null> {
  try {
    const port = Number((await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0])
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

async function probe(port: number, timeoutMs: number): Promise<CdpEndpoint | null> {
  const endpoint = `http://127.0.0.1:${port}`
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
    if (!res.ok) return null
    const info = (await res.json()) as { Browser?: unknown }
    return typeof info.Browser === 'string' ? { endpoint, browser: info.Browser, port } : null
  } catch {
    return null
  }
}

export async function discoverCdpEndpoints({
  ports = [9222, 9223, 9224, 9225, 9226, 9227, 9228, 9229],
  timeoutMs = 500,
  profileDirs = defaultProfileDirs(),
}: CdpDiscoveryOptions = {}): Promise<CdpEndpoint[]> {
  const fromProfiles = await Promise.all(profileDirs.map(portFromProfile))
  const all = new Set([...ports, ...fromProfiles.filter((p): p is number => p !== null)])
  const found = await Promise.all([...all].map((port) => probe(port, timeoutMs)))
  return found.filter((e): e is CdpEndpoint => e !== null)
}
