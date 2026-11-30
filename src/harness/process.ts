import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { promisify } from 'node:util'
import type { RoleModels } from '../config'

// inputTokens counts only uncached input. Cache fields are 0 when a stream does not report them.
export type Usage = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  // Reasoning tokens, when the harness reports them apart from output (agy).
  thinkingTokens?: number
}
export type HarnessResult = {
  exitCode: number
  finalMessage: string
  usage: Usage | undefined
  // Model calls on the main thread and the largest prompt one of them sent (input plus cache
  // read plus cache write). Undefined when the harness stream does not report usage per call.
  turns?: number
  peakContext?: number
  killedByWatchdog: boolean
}
// Sent after every main-thread model call whose usage the stream reports.
export type TurnProgress = {
  turns: number
  context: number
  peakContext: number
  usage: Usage
}
export type RunOptions = {
  prompt: string
  cwd: string
  // Cook-it stage role models. A lane run omits them and sends the prompt unchanged.
  models?: RoleModels
  // One model and reasoning effort for the whole run (simmer lane).
  model?: string
  effort?: string
  binary: string
  watchdogMinutes: number
  watchdogIntervalMs?: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  onTurn?: (progress: TurnProgress) => void
  // Called when a main-thread tool call returned: a point where no tool is writing files.
  onToolResult?: () => void
  // simmer lane --context-ceiling: the harness delivers this JSON file to the model at the next
  // tool boundary once it exists (claude through a PostToolUse hook, agy through a PreInvocation hook).
  relaySignalFile?: string
  // When false, Claude skips user/project MCP servers (--strict-mcp-config --mcp-config '{"mcpServers":{}}').
  // simmer lane sets this to false by default unless --keep-mcp or simmer.json keepMcp: true is set.
  keepMcp?: boolean
}
// claude -p exits 0 with an empty result when a hook stops the turn. secret-scrub does that when a
// tool result held a secret, so the turn did not finish.
const HOOK_STOPPED_EXIT = 75

export type StreamEvent = {
  hookStopped?: boolean
  finalMessage?: string
  usage?: Usage
  usageKey?: string
  // The prompt size of the model call this event reports. usageKey names the call.
  context?: number
  toolResult?: boolean
}

const executeFile = promisify(execFile)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function usage(
  inputTokens: unknown,
  outputTokens: unknown,
  cacheReadTokens?: unknown,
  cacheWriteTokens?: unknown
): Usage | undefined {
  const input = tokenCount(inputTokens)
  const output = tokenCount(outputTokens)
  const cacheRead = tokenCount(cacheReadTokens ?? 0)
  const cacheWrite = tokenCount(cacheWriteTokens ?? 0)
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined
  }
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite
  }
}

// The prompt size of one model call: uncached input plus what it read from and wrote to the cache.
export function contextSize(value: Usage | undefined): number | undefined {
  return value && value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens
}

export function sumUsage(values: Iterable<Usage>): Usage {
  const total: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const value of values) {
    total.inputTokens += value.inputTokens
    total.outputTokens += value.outputTokens
    total.cacheReadTokens += value.cacheReadTokens
    total.cacheWriteTokens += value.cacheWriteTokens
    if (value.thinkingTokens !== undefined) {
      total.thinkingTokens = (total.thinkingTokens ?? 0) + value.thinkingTokens
    }
  }
  return total
}

export function messageText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const text = content.flatMap((block: unknown) => {
    const value = record(block)
    return value.type === 'text' && typeof value.text === 'string' ? [value.text] : []
  })
  return text.length ? text.join('') : undefined
}

export function agents(models: RoleModels) {
  return {
    planner: {
      description: 'Plans the child task',
      prompt: 'Plan the child task using its spec and the project design.',
      model: models.planner
    },
    implementer: {
      description: 'Implements the child task',
      prompt: 'Implement the approved plan and follow the project rules.',
      model: models.implementer
    },
    reviewer: {
      description: 'Reviews the plan and code',
      prompt: 'Review the plan and code against the spec. Report errors and risks.',
      model: models.reviewer
    },
    tester: {
      description: 'Checks the child task',
      prompt: 'Check the acceptance criteria and run the project gate.',
      model: models.tester
    }
  }
}

export function rolePrompt(prompt: string, models: RoleModels): string {
  const roles = Object.entries(agents(models)).map(([role, agent]) => {
    const model = agent.model === undefined ? '' : ` (model: ${agent.model})`
    const description = `${role}${model}: ${agent.prompt}`
    if (!agent.model?.startsWith('claude:')) return description
    const claudeModel = agent.model.slice('claude:'.length)
    const argument = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(claudeModel)
      ? claudeModel
      : `'${claudeModel.replaceAll("'", "'\\''")}'`
    return `${description}
Run this role as a one-shot Claude Code process using claude from PATH.
Replace the brief placeholder with a self-contained brief. Cite file paths instead of pasting whole diffs.
Give this process a read-only brief. It must not edit repository files.
Return proposed changes for the main worker to apply.
Choose a quoted heredoc delimiter that does not appear as a line in the brief.
Execute the complete script in one tool call in the current directory:
\`\`\`sh
(
  brief=$(mktemp "\${TMPDIR:-/tmp}/simmer-${role}-XXXXXX") || exit 1
  trap 'rm -f "\${brief:?}"' EXIT
  cat > "$brief" <<'SIMMER_ROLE_BRIEF'
REPLACE_WITH_SELF_CONTAINED_BRIEF
SIMMER_ROLE_BRIEF
  claude -p --model ${argument} --permission-mode bypassPermissions "$(cat "$brief")" < /dev/null
)
\`\`\`
Report the model only when Claude process output verifies it. You may add --output-format json to inspect modelUsage metadata.
Model self-description is not verification. If process metadata does not identify the model, report the model as unknown.`
  })
  return `${prompt}\n\nCook-it stage roles:\n${roles.join('\n')}`
}

// The prompt a harness receives: cook-it runs get stage roles appended, lane runs get the brief as is.
export function workerPrompt(options: Pick<RunOptions, 'prompt' | 'models'>): string {
  return options.models ? rolePrompt(options.prompt, options.models) : options.prompt
}

// A flag and its value, or nothing when the value is not set.
export function flag(name: string, value: string | undefined): string[] {
  return value === undefined ? [] : [name, value]
}

async function head(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await executeFile('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd,
      timeout: 5000
    })
    return stdout.trim()
  } catch {
    return undefined
  }
}

async function killTree(processId: number, workerId: string): Promise<void> {
  const descendants = new Set([processId])
  const entries = await readdir('/proc').catch(() => [])
  const processes = await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        const childId = Number(entry)
        try {
          const status = await readFile(`/proc/${entry}/stat`, 'utf8')
          const parentId = Number(status.slice(status.lastIndexOf(')') + 2).split(' ')[1])
          try {
            const environment = await readFile(`/proc/${entry}/environ`, 'utf8')
            if (environment.split('\0').includes(`SIMMER_HARNESS_ID=${workerId}`)) {
              descendants.add(childId)
            }
          } catch {}
          return { childId, parentId }
        } catch {}
      })
  )
  for (const parentId of descendants) {
    for (const child of processes) {
      if (child?.parentId === parentId) descendants.add(child.childId)
    }
  }
  for (const childId of [...descendants].reverse()) {
    for (const targetId of [-childId, childId]) {
      try {
        process.kill(targetId, 'SIGKILL')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
      }
    }
  }
}

export async function runProcess(
  command: string[],
  options: RunOptions,
  parse: ((event: Record<string, unknown>) => StreamEvent | StreamEvent[]) | 'text',
  stderr: 'ignore' | 'inherit' | ((chunk: string) => void) = 'ignore',
  // Gets the worker's stdin, for a harness that talks to its CLI (agy acp). Without it stdin is closed.
  input?: (stdin: Writable) => void
): Promise<HarnessResult> {
  let previousHead = await head(options.cwd)
  let lastActivity = performance.now()
  let checking = false
  let closed = false
  let finalMessage = ''
  let hookStopped = false
  let killedByWatchdog = false
  let pending = ''
  let eventNumber = 0
  const workerId = randomUUID()
  const tokenUsage = new Map<string, Usage>()
  const turnContext = new Map<string, number>()
  let peakContext = 0
  const worker = spawn(command[0] ?? '', command.slice(1), {
    cwd: options.cwd,
    detached: true,
    env: { ...process.env, ...options.env, SIMMER_HARNESS_ID: workerId },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  // A worker that exits early closes the pipe; the exit code reports that, not a write error.
  worker.stdin.on('error', () => {})
  // Without input the worker reads end of file at once, as from /dev/null.
  if (input) input(worker.stdin)
  else worker.stdin.end()
  if (stderr === 'inherit') {
    worker.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk))
  } else if (typeof stderr === 'function') {
    worker.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk)
      stderr(chunk.toString('utf8'))
    })
  } else {
    worker.stderr.resume()
  }
  const watchdogMilliseconds = options.watchdogMinutes * 60000
  function abort() {
    if (!closed && worker.pid) {
      void killTree(worker.pid, workerId).catch((error: unknown) => {
        worker.emit('error', error)
      })
    }
  }
  options.signal?.addEventListener('abort', abort, { once: true })
  if (options.signal?.aborted) abort()

  function consume(line: string) {
    if (parse === 'text') return
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return
    }
    const parsed = parse(record(value))
    for (const event of Array.isArray(parsed) ? parsed : [parsed]) {
      if (event.hookStopped) hookStopped = true
      if (event.finalMessage !== undefined) finalMessage = event.finalMessage
      const key = event.usageKey ?? String(eventNumber++)
      if (event.usage) {
        if (event.usageKey === 'total') tokenUsage.clear()
        tokenUsage.set(key, event.usage)
      }
      if (event.context !== undefined) {
        turnContext.set(key, event.context)
        peakContext = Math.max(peakContext, event.context)
        options.onTurn?.({
          turns: turnContext.size,
          context: event.context,
          peakContext,
          usage: sumUsage(tokenUsage.values())
        })
      }
      if (event.toolResult) options.onToolResult?.()
    }
  }

  worker.stdout.setEncoding('utf8')
  worker.stdout.on('data', (chunk: string) => {
    lastActivity = performance.now()
    if (parse === 'text') {
      finalMessage += chunk
      return
    }
    pending += chunk
    let newline = pending.indexOf('\n')
    while (newline !== -1) {
      consume(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
      newline = pending.indexOf('\n')
    }
  })

  const timer = setInterval(async () => {
    if (checking || closed || killedByWatchdog) return
    checking = true
    try {
      const currentHead = await head(options.cwd)
      if (closed) return
      if (currentHead !== undefined && currentHead !== previousHead) {
        previousHead = currentHead
        lastActivity = performance.now()
      } else if (performance.now() - lastActivity >= watchdogMilliseconds && worker.pid) {
        try {
          await killTree(worker.pid, workerId)
          killedByWatchdog = true
          worker.stdout.destroy()
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
            worker.emit('error', error)
          }
        }
      }
    } finally {
      checking = false
    }
  }, options.watchdogIntervalMs ?? Math.min(1000, watchdogMilliseconds))

  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      worker.once('error', reject)
      worker.once('close', (code, signal) => resolve(code ?? (signal === 'SIGKILL' ? 137 : 1)))
    })
    consume(pending)
    const totals = [...tokenUsage.values()]
    return {
      exitCode: hookStopped && exitCode === 0 ? HOOK_STOPPED_EXIT : exitCode,
      finalMessage: parse === 'text' ? finalMessage.trim() : finalMessage,
      usage: totals.length ? sumUsage(totals) : undefined,
      turns: turnContext.size || undefined,
      peakContext: turnContext.size ? peakContext : undefined,
      killedByWatchdog
    }
  } finally {
    closed = true
    options.signal?.removeEventListener('abort', abort)
    clearInterval(timer)
  }
}
