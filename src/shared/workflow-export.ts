// SPDX-License-Identifier: MIT
// Demonstration-to-Skill workflow exporter (vitamin.workflow.v1).
import type { Anchor, PageOp } from '../types.js'
import { changesSomething } from './requests.js'

export interface RecordedRequest {
  url: string
  method: string
  status?: number
  op?: string | null
  body?: Uint8Array | null
}

export interface WorkflowStep {
  index: number
  kind: 'click' | 'fill' | 'select' | 'check' | 'key' | 'scroll' | 'navigate'
  selector: string
  anchor?: Anchor
  value?: string
  paramName?: string
  url?: string
  mutative: boolean
  requiresConfirmation: boolean
  causalRequests: Array<{ method: string; url: string; writes: boolean }>
}

export interface WebWorkflowV1 {
  schema: 'vitamin.workflow.v1'
  id: string
  title: string
  startUrl: string
  createdAt: string
  params: Array<{ name: string; example: string; description: string }>
  steps: WorkflowStep[]
}

export interface ExportWorkflowInput {
  title: string
  startUrl: string
  ops: readonly PageOp[]
  requests?: readonly RecordedRequest[]
  id?: string
  createdAt?: string
}

const SIMPLE_ID_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/

function escapeAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Derives the cleanest resilient CSS selector from an Anchor (testId -> id -> href -> label -> name -> path -> tag). */
export function anchorToSelector(anchor?: Anchor | null): string {
  if (!anchor) return ''
  const tag = (anchor.tag || '*').toLowerCase()

  if (anchor.testId?.trim()) {
    return `[data-testid="${escapeAttr(anchor.testId.trim())}"]`
  }

  if (anchor.id?.trim()) {
    const id = anchor.id.trim()
    return SIMPLE_ID_RE.test(id) ? `#${id}` : `[id="${escapeAttr(id)}"]`
  }

  if (anchor.href?.trim()) {
    return `${tag}[href="${escapeAttr(anchor.href.trim())}"]`
  }

  if (anchor.label?.trim()) {
    return `${tag}[aria-label="${escapeAttr(anchor.label.trim())}"]`
  }

  if (anchor.name?.trim()) {
    return `${tag}[name="${escapeAttr(anchor.name.trim())}"]`
  }

  if (anchor.path?.trim()) {
    return anchor.path.trim()
  }

  return tag
}

const DESTRUCTIVE_TOKENS = new Set([
  'delete',
  'remove',
  'buy',
  'checkout',
  'submit',
  'confirm',
  'pay',
  'purchase',
  'destroy',
  'erase',
  'order',
  'book',
  'unsubscribe',
])

const DESTRUCTIVE_PHRASES_RE = /\b(?:check\s+out|place\s+order|cancel\s+account|delete\s+account|send\s+payment)\b/i

function isDestructiveAnchor(anchor?: Anchor | null): boolean {
  if (!anchor) return false
  const text = [anchor.label, anchor.text, anchor.name, anchor.testId, anchor.id]
    .filter((s): s is string => Boolean(s && s.trim()))
    .join(' ')
  if (!text) return false
  if (DESTRUCTIVE_PHRASES_RE.test(text)) return true

  const splitCamel = text.replace(/([a-z])([A-Z])/g, '$1 $2')
  const tokens = splitCamel.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  return tokens.some(token => DESTRUCTIVE_TOKENS.has(token))
}

function slugify(value: string, fallback: string): string {
  const slug = value
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (!slug) return fallback
  return /^\d/.test(slug) ? `${fallback}_${slug}` : slug
}

function stableWorkflowId(title: string, startUrl: string): string {
  const base = slugify(title, 'workflow').replace(/_/g, '-').slice(0, 40)
  const seed = `${title}|${startUrl}`
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619)
  }
  return `wf-${base}-${(hash >>> 0).toString(36)}`
}

function anchorGroupKey(op: PageOp): string {
  const frameKey = op.frame?.length ? op.frame.join('.') : 'top'
  return `${frameKey}|${anchorToSelector(op.at)}`
}

function applyTextOps(group: readonly PageOp[]): string {
  let value = group[0]?.base ?? ''
  for (const op of group) {
    const insert = op.text ?? ''
    if (typeof op.pos === 'number') {
      const pos = Math.max(0, Math.min(value.length, op.pos))
      const cut = Math.max(0, op.cut ?? 0)
      value = value.slice(0, pos) + insert + value.slice(pos + cut)
    } else {
      value = insert
    }
  }
  return value
}

function collectCausalRequests(
  ops: readonly PageOp[],
  byOp: Map<string, RecordedRequest[]>,
): Array<{ method: string; url: string; writes: boolean }> {
  const causal: Array<{ method: string; url: string; writes: boolean }> = []
  for (const op of ops) {
    const matched = byOp.get(op.opId)
    if (!matched) continue
    for (const req of matched) {
      const method = req.method.toUpperCase()
      const writes = changesSomething({ method, body: req.body ?? null })
      causal.push({ method, url: req.url, writes })
    }
  }
  return causal
}

/** Converts a recorded Chronolog PageOp log and causal network requests into a vitamin.workflow.v1 definition. */
export function exportWorkflowFromLog({
  title,
  startUrl,
  ops,
  requests = [],
  id,
  createdAt,
}: ExportWorkflowInput): WebWorkflowV1 {
  const byOp = new Map<string, RecordedRequest[]>()
  for (const req of requests) {
    if (!req.op) continue
    const list = byOp.get(req.op)
    if (list) list.push(req)
    else byOp.set(req.op, [req])
  }

  const params: WebWorkflowV1['params'] = []
  const usedParamNames = new Set<string>()
  let fallbackInputCount = 0

  const allocateParamName = (anchor?: Anchor | null): string => {
    const candidateSource = anchor?.name || anchor?.label || anchor?.testId || anchor?.id || ''
    let base: string
    if (candidateSource.trim()) {
      base = slugify(candidateSource, 'input')
    } else {
      fallbackInputCount++
      base = `input_${fallbackInputCount}`
    }

    let name = base
    let suffix = 2
    while (usedParamNames.has(name)) {
      name = `${base}_${suffix++}`
    }
    usedParamNames.add(name)
    return name
  }

  const steps: WorkflowStep[] = []
  let i = 0

  while (i < ops.length) {
    const op = ops[i]

    if (op.kind === 'text') {
      const groupKey = anchorGroupKey(op)
      const group: PageOp[] = [op]
      let j = i + 1
      while (j < ops.length && ops[j].kind === 'text' && anchorGroupKey(ops[j]) === groupKey) {
        group.push(ops[j])
        j++
      }

      const rawValue = applyTextOps(group)
      const selector = anchorToSelector(op.at)
      const causalRequests = collectCausalRequests(group, byOp)
      const mutative = causalRequests.some(r => r.writes)

      let paramName: string | undefined
      let value: string | undefined = rawValue

      if (rawValue.trim().length > 0) {
        paramName = allocateParamName(op.at)
        const description = op.at?.label || op.at?.name || selector || 'Text input'
        params.push({ name: paramName, example: rawValue, description })
        value = `{{${paramName}}}`
      }

      const step: WorkflowStep = {
        index: steps.length + 1,
        kind: 'fill',
        selector,
        value,
        mutative,
        requiresConfirmation: mutative,
        causalRequests,
      }
      if (op.at) step.anchor = op.at
      if (paramName) step.paramName = paramName
      steps.push(step)

      i = j
      continue
    }

    let kind: WorkflowStep['kind'] | null = null
    let value: string | undefined
    let url: string | undefined

    switch (op.kind) {
      case 'click':
        kind = 'click'
        if (op.at?.href) url = op.at.href
        break
      case 'select':
        kind = 'select'
        value = op.text
        break
      case 'check':
        kind = 'check'
        value = op.on ? 'true' : 'false'
        break
      case 'key':
        kind = 'key'
        value = op.key
        break
      case 'wheel':
        kind = 'scroll'
        if (op.path?.length) {
          value = op.path.slice(0, 2).join(',')
        }
        break
      case 'back':
        kind = 'navigate'
        value = 'back'
        break
      case 'drag':
      case 'dnd':
      case 'media':
        break
    }

    if (kind !== null) {
      const selector = anchorToSelector(op.at)
      const causalRequests = collectCausalRequests([op], byOp)
      const hasWrite = causalRequests.some(r => r.writes)
      const destructive = (kind === 'click' || (kind === 'key' && op.key === 'Enter')) && isDestructiveAnchor(op.at)
      const mutative = hasWrite || destructive

      const step: WorkflowStep = {
        index: steps.length + 1,
        kind,
        selector,
        mutative,
        requiresConfirmation: mutative,
        causalRequests,
      }
      if (op.at) step.anchor = op.at
      if (value !== undefined) step.value = value
      if (url !== undefined) step.url = url
      steps.push(step)
    }

    i++
  }

  return {
    schema: 'vitamin.workflow.v1',
    id: id ?? stableWorkflowId(title, startUrl),
    title,
    startUrl,
    createdAt: createdAt ?? new Date().toISOString(),
    params,
    steps,
  }
}

function escapeMdTable(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** Renders a vitamin.workflow.v1 definition as a crisp SKILL.md document for coding agents / Vitamin. */
export function workflowToSkillMarkdown(workflow: WebWorkflowV1): string {
  const skillName = slugify(workflow.title, 'web_workflow').replace(/_/g, '-')
  const lines: string[] = [
    '---',
    `name: ${skillName}`,
    `description: Replay recorded web workflow "${workflow.title.replace(/"/g, '\\"')}" starting at ${workflow.startUrl}`,
    `schema: ${workflow.schema}`,
    `workflow_id: ${workflow.id}`,
    '---',
    '',
    `# ${workflow.title}`,
    '',
    `- **Start URL:** ${workflow.startUrl}`,
    `- **Workflow ID:** \`${workflow.id}\``,
    `- **Created:** ${workflow.createdAt}`,
    '',
  ]

  if (workflow.params.length > 0) {
    lines.push('## Parameters', '')
    lines.push('| Name | Example | Description |')
    lines.push('| --- | --- | --- |')
    for (const p of workflow.params) {
      lines.push(`| \`{{${escapeMdTable(p.name)}}}\` | \`${escapeMdTable(p.example)}\` | ${escapeMdTable(p.description)} |`)
    }
    lines.push('')
  }

  lines.push('## Steps', '')
  if (workflow.steps.length === 0) {
    lines.push('_No interactive steps recorded._', '')
  } else {
    for (const step of workflow.steps) {
      const target = step.selector ? `\`${step.selector}\`` : '(page)'
      let summary = ''
      switch (step.kind) {
        case 'click':
          summary = `Click ${target}`
          break
        case 'fill':
          summary = `Fill ${target} with \`${step.value ?? ''}\``
          break
        case 'select':
          summary = `Select \`${step.value ?? ''}\` in ${target}`
          break
        case 'check':
          summary = `Set checkbox ${target} to \`${step.value ?? 'true'}\``
          break
        case 'key':
          summary = `Press key \`${step.value ?? ''}\` on ${target}`
          break
        case 'scroll':
          summary = `Scroll ${target}${step.value ? ` (${step.value})` : ''}`
          break
        case 'navigate':
          summary = `Navigate ${step.url ?? step.value ?? 'back'}`
          break
      }

      const confirmTag = step.requiresConfirmation ? ' **[REQUIRES CONFIRMATION]**' : ''
      lines.push(`${step.index}. ${summary}${confirmTag}`)

      if (step.causalRequests.length > 0) {
        for (const req of step.causalRequests) {
          const badge = req.writes ? 'WRITE' : 'READ'
          lines.push(`   - Causal request (${badge}): \`${req.method} ${req.url}\``)
        }
      }
    }
    lines.push('')
  }

  const guardedSteps = workflow.steps.filter(s => s.requiresConfirmation)
  if (guardedSteps.length > 0) {
    lines.push(
      '## Safety',
      '',
      `Steps ${guardedSteps.map(s => `#${s.index}`).join(', ')} perform state-changing or destructive actions and **must** receive explicit user confirmation before execution.`,
      '',
    )
  }

  return lines.join('\n')
}
