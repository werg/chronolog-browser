// SPDX-License-Identifier: MIT
// The list of recorded pages, and the controls for playing one back.
import { h } from './dom.js'
import { Player } from './recording.js'
import type { Room } from './room.js'
import { exportMultiPageWorkflow, exportWorkflowFromLog, workflowToSkillMarkdown } from '../shared/workflow-export.js'
import type { MomentMark, PageOp, PageRecord } from '../types.js'

const quote = (text: string | undefined): string => (text ? ` “${text.length > 40 ? `${text.slice(0, 40)}…` : text}”` : '')

/** What someone did, in words. */
export function describe(op: PageOp, name: (device: string) => string): string {
  const where = quote(op.at?.label ?? op.at?.text ?? op.at?.name)
  const did = {
    click: `${op.button === 2 ? 'right-clicked' : op.clicks === 2 ? 'double-clicked' : 'clicked'}${where || ' the page'}`, text: op.text ? `typed${quote(op.text)}` : 'deleted text', check: `${op.on ? 'ticked' : 'unticked'}${where || ' a box'}`,
    select: `chose a value${where && ` in${where}`}`, key: `pressed ${op.key === ' ' ? 'Space' : op.key}`, drag: 'dragged', wheel: `zoomed${where && ` in${where}`}`, back: Number(op.text) > 0 ? 'went forward' : 'went back',
    media: `${op.media?.action === 'pause' ? 'paused' : op.media?.action === 'seek' ? 'scrubbed' : 'played'} media`, dnd: `moved${where || ' an item'}`,
  }[op.kind]
  return `${name(op.author ?? '')} ${did}`
}

export function replayView({ room, name, onClose }: { room: Room; name(device: string): string; onClose(): void }, stage: HTMLElement): { close(): void } {
  let player: Player | null = null
  let closed = false
  const body = h('div', { class: 'replay-body' })
  const title = h('strong', {}, 'Recordings')
  const root = h('div', { class: 'replay', role: 'region', 'aria-label': 'Recordings' }, h('div', { class: 'replay-top' }, title, h('button', { type: 'button', onclick: () => close() }, 'Close')), body)
  stage.append(root)

  function close(): void {
    if (closed) return
    closed = true
    player?.close()
    root.remove()
    onClose()
  }

  const say = (text: string): void => body.replaceChildren(h('p', { role: 'status' }, text))
  const when = (atMs: number): string => new Date(atMs).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })

  async function list(): Promise<void> {
    player?.close()
    player = null
    title.textContent = 'Recordings'
    const pages = await room.recordings()
    if (closed) return
    body.replaceChildren(pages.length ? h('ul', {}, ...[...pages].reverse().map(p => h('li', {},
      h('button', { type: 'button', onclick: () => void open(p, pages).catch(failed) }, h('strong', {}, p.url.replace(/^https?:\/\//, '')), h('span', {}, `${when(p.atMs)} · shared by ${name(p.host)}`))))) : h('p', {}, 'Nothing has been recorded here yet.'))
  }

  async function open(record: PageRecord, pages: PageRecord[], playing = false): Promise<void> {
    player?.close()
    player = null
    title.textContent = record.url
    say('Loading the recording…')
    const recording = await room.load(record)
    if (closed) return
    const marks: MomentMark[] = await room.marks(record.id).catch(() => [])
    const { ops } = recording
    const screen = h('div', { class: 'replay-screen' })
    const line = h('input', { type: 'range', min: 0, max: ops.length, value: 0, 'aria-label': 'Step' }) as HTMLInputElement
    const play = h('button', { type: 'button', class: 'primary' }, 'Play') as HTMLButtonElement
    const step = (by: number): (() => void) => () => { made.play(false); made.by(by) }
    const speed = h('select', { 'aria-label': 'Speed' }, ...[1, 2, 4].map(s => h('option', { value: s }, `${s}×`))) as HTMLSelectElement
    const caption = h('span', { class: 'replay-caption', role: 'status' })
    const paint = (): void => {
      if (!made.jumping) line.value = String(made.step)
      play.textContent = made.playing ? 'Pause' : 'Play'
      const op = ops[made.step - 1]
      caption.textContent = `${made.step} of ${ops.length}${op ? ` · ${describe(op, name)} · ${new Date(op.atMs!).toLocaleTimeString()}` : ' · The page opened'}`
    }
    const chapters = pages.length > 1 ? h('div', { class: 'replay-chapters', role: 'navigation', 'aria-label': 'Pages in recording' },
      ...pages.map((p, idx) => {
        const label = (() => { try { return new URL(p.url).hostname.replace(/^www\./, '') } catch { return p.url.slice(0, 24) } })()
        const active = p.id === record.id && p.atMs === record.atMs
        return h('button', { type: 'button', class: active ? 'chapter active' : 'chapter', title: p.url, onclick: () => { if (!active) void open(p, pages).catch(failed) } }, `${idx + 1}. ${label}`)
      })) : null
    const markBar = marks.length ? h('div', { class: 'replay-marks', role: 'navigation', 'aria-label': 'Bookmarked moments' },
      h('span', { class: 'small' }, 'Moments:'),
      ...marks.map(m => h('button', {
        type: 'button', class: 'mark-chip', title: `Jump to step ${m.opSeq} (marked by ${name(m.by)})`,
        onclick: () => { made.play(false); void made.go(Math.min(ops.length, m.opSeq)) },
      }, `★ ${m.label}`))) : null
    const downloadText = (filename: string, text: string, mime: string): void => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([text], { type: mime }))
      a.download = filename
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 2000)
    }
    const exportSkillBtn = h('button', {
      type: 'button',
      title: 'Export this recorded page as a parameterized Vitamin/Sliverback SKILL.md + workflow JSON (with causal request mutation gates)',
      onclick: () => {
        const hostName = (() => { try { return new URL(record.url).hostname.replace(/[^a-z0-9.-]/gi, '_') } catch { return 'session' } })()
        const wf = exportWorkflowFromLog({ title: `${record.title || hostName} workflow`, startUrl: record.url, ops, requests: recording.requests })
        downloadText(`${hostName}.workflow.json`, JSON.stringify(wf, null, 2) + '\n', 'application/json')
        downloadText(`${hostName}.SKILL.md`, workflowToSkillMarkdown(wf), 'text/markdown')
        caption.textContent = `Exported ${wf.steps.length} step(s) with ${recording.requests.length} causal request(s) as ${hostName}.workflow.json & ${hostName}.SKILL.md`
      },
    }, 'Export Skill')
    const exportJourneyBtn = pages.length > 1 ? h('button', {
      type: 'button',
      title: `Export all ${pages.length} recorded pages as one multi-page journey SKILL.md + workflow JSON`,
      onclick: async () => {
        caption.textContent = `Loading ${pages.length} chapters for journey export…`
        const loaded = await Promise.all(pages.map(async p => {
          const rec = p.id === record.id && p.atMs === record.atMs ? recording : await room.load(p).catch(() => null)
          return rec ? { title: p.title, url: p.url, ops: rec.ops, requests: rec.requests } : null
        }))
        const chapters = loaded.filter((c): c is NonNullable<typeof c> => c !== null)
        const wf = exportMultiPageWorkflow({ title: `Multi-page journey (${chapters.length} pages)`, chapters })
        downloadText('journey.workflow.json', JSON.stringify(wf, null, 2) + '\n', 'application/json')
        downloadText('journey.SKILL.md', workflowToSkillMarkdown(wf), 'text/markdown')
        caption.textContent = `Exported ${chapters.length}-page journey (${wf.steps.length} steps) as journey.workflow.json & journey.SKILL.md`
      },
    }, `Export Journey (${pages.length})`) : null
    body.replaceChildren(
      ...(chapters ? [chapters] : []),
      ...(markBar ? [markBar] : []),
      screen,
      h('div', { class: 'replay-bar' }, h('button', { type: 'button', onclick: () => void list().catch(failed) }, 'All recordings'),
        h('button', { type: 'button', 'aria-label': 'One step back', onclick: step(-1) }, '‹'), play, h('button', { type: 'button', 'aria-label': 'One step on', onclick: step(1) }, '›'), line, speed, exportSkillBtn, ...(exportJourneyBtn ? [exportJourneyBtn] : []), caption),
    )
    const made: Player = player = new Player(recording, {
      onFrame: element => screen.append(element),
      onStep: () => { if (player === made) paint() },
      onEnd: () => {
        if (player !== made) return
        paint()
        // Whoever led to another page took everyone along.
        const next = pages[pages.indexOf(record) + 1]
        if (next?.host === record.host) void open(next, pages, true).catch(failed)
      },
    })
    play.onclick = () => made.play(!made.playing)
    line.oninput = () => {
      const to = Number(line.value)
      made.play(false)
      void made.go(to)
    }
    speed.onchange = () => { made.speed = Number(speed.value) }
    paint()
    if (playing) made.play(true)
    else void made.go(0)
  }
  const failed = (err: Error): void => { if (!closed) say(err.message) }
  void list().catch(failed)
  return { close }
}
