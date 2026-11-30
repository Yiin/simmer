import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { claudeHooks, STOP_MARKER, transcriptFile } from './agy-hook'
import {
  contextSize,
  type HarnessResult,
  type RunOptions,
  record,
  runProcess,
  type StreamEvent,
  usage,
  workerPrompt
} from './process'

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const HOOK_STOPPED_EXIT = 75
const NO_GUARDS_EXIT = 78

// agy encodes effort in the model name (gemini-4-neon-high) and rejects an effort that disagrees
// with that suffix. --effort wins: simmer swaps the suffix. A model without a suffix gets the effort
// as agy's thought_level.
export function agyModel(
  model: string | undefined,
  effort: string | undefined
): { model?: string; effort?: string } {
  if (effort === undefined) return model === undefined ? {} : { model }
  if (model === undefined) return { effort }
  const suffix = EFFORTS.find((level) => model.endsWith(`-${level}`))
  if (suffix === undefined) return { model, effort }
  return { model: `${model.slice(0, -suffix.length)}${effort}` }
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

// The per-run hooks.json. agy loads <dir>/.agents/hooks.json for a directory passed with --add-dir.
export function agyHooks(hookScript: string, stateDir: string) {
  const command = (event: string) =>
    [process.execPath, hookScript, event, stateDir].map(quote).join(' ')
  return {
    'simmer-guard': {
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: command('pre-tool'), timeout: 60 }] }
      ],
      PreInvocation: [{ type: 'command', command: command('pre-invocation'), timeout: 120 }]
    }
  }
}

type AcpState = {
  sessionId?: string
  // The agent's latest message: chunks after the last tool call.
  text: string
  afterTool: boolean
  transcript?: string
  transcriptOffset: number
  // The prompt answer arrived; a run that ends without it failed.
  done: boolean
  failed: boolean
}

type AcpRequest = [method: string, params: (sessionId: string) => unknown]

// The JSON-RPC requests of one run, in order. Each waits for the answer to the one before.
export function agyRequests(options: RunOptions): AcpRequest[] {
  const { model, effort } = agyModel(options.model, options.effort)
  return [
    ['initialize', () => ({ protocolVersion: 1, clientCapabilities: {} })],
    ['session/new', () => ({ cwd: options.cwd, mcpServers: [] })],
    ...(model === undefined
      ? []
      : [
          ['session/set_model', (sessionId) => ({ sessionId, modelId: model })] satisfies AcpRequest
        ]),
    ...(effort === undefined
      ? []
      : [
          [
            'session/set_config_option',
            (sessionId) => ({ sessionId, configId: 'thought_level', value: effort })
          ] satisfies AcpRequest
        ]),
    [
      'session/prompt',
      (sessionId) => ({ sessionId, prompt: [{ type: 'text', text: workerPrompt(options) }] })
    ]
  ]
}

// Per-call usage from the model calls agy added to its transcript since the last read. ACP itself
// reports only the total. The PreInvocation hook records the transcript path before the first call.
function transcriptUsage(state: AcpState, stateDir: string): StreamEvent[] {
  if (state.transcript === undefined) {
    const pointer = transcriptFile(stateDir, state.sessionId)
    if (!existsSync(pointer)) return []
    state.transcript = readFileSync(pointer, 'utf8')
  }
  if (!existsSync(state.transcript)) return []
  const data = readFileSync(state.transcript)
  const end = data.lastIndexOf(10) + 1
  if (end <= state.transcriptOffset) return []
  const lines = data.subarray(state.transcriptOffset, end).toString('utf8').split('\n')
  state.transcriptOffset = end
  return lines.flatMap((line) => {
    let step: Record<string, unknown>
    try {
      step = record(JSON.parse(line))
    } catch {
      return []
    }
    if (step.type !== 'PLANNER_RESPONSE') return []
    const value = usage(step.input_tokens, step.output_tokens, step.cache_read_tokens)
    if (!value) return []
    return [
      { usage: value, usageKey: `step-${String(step.step_index)}`, context: contextSize(value) }
    ]
  })
}

// agy reports input tokens without the cache read, like Claude, and thinking apart from output.
function acpUsage(tokens: Record<string, unknown>) {
  const value = usage(
    tokens.inputTokens,
    tokens.outputTokens,
    tokens.cachedReadTokens,
    tokens.cachedWriteTokens
  )
  if (!value) return undefined
  return typeof tokens.thoughtTokens === 'number'
    ? { ...value, thinkingTokens: tokens.thoughtTokens }
    : value
}

// Handles one message from agy acp: answers its requests, sends the next request of the run, and
// turns session updates into stream events. send writes one JSON-RPC message; end closes stdin.
export function agyMessage(
  message: Record<string, unknown>,
  state: AcpState,
  io: {
    requests: AcpRequest[]
    send: (message: unknown) => void
    end: () => void
    stateDir: string
  }
): StreamEvent[] {
  const params = record(message.params)
  if (message.method === 'session/request_permission') {
    // simmer runs agy with --dangerously-skip-permissions; approve anything agy still asks.
    const options = Array.isArray(params.options) ? params.options.map(record) : []
    const allow =
      options.find((option) => option.kind === 'allow_always') ??
      options.find((option) => option.kind === 'allow_once')
    io.send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        outcome: allow
          ? { outcome: 'selected', optionId: allow.optionId }
          : { outcome: 'cancelled' }
      }
    })
    return []
  }
  if (typeof message.method === 'string' && message.id !== undefined) {
    io.send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `simmer does not offer ${message.method}` }
    })
    return []
  }
  if (message.method === 'session/update') {
    const update = record(params.update)
    const events = transcriptUsage(state, io.stateDir)
    if (update.sessionUpdate === 'tool_call') state.afterTool = true
    if (
      update.sessionUpdate === 'tool_call_update' &&
      (update.status === 'completed' || update.status === 'failed')
    ) {
      state.afterTool = true
      events.push({ toolResult: true })
    }
    const content = record(update.content)
    if (update.sessionUpdate === 'agent_message_chunk' && typeof content.text === 'string') {
      if (state.afterTool) state.text = ''
      state.afterTool = false
      state.text += content.text
      if (state.text.trim() !== '') events.push({ finalMessage: state.text })
    }
    return events
  }
  if (typeof message.id !== 'number') return []
  const step = message.id - 1
  const name = io.requests[step]?.[0]
  if (message.error !== undefined) {
    const error = record(message.error)
    process.stderr.write(`simmer agy: ${name ?? 'request'} failed: ${String(error.message)}\n`)
    state.failed = true
    io.end()
    return []
  }
  const result = record(message.result)
  if (name === 'session/new') {
    if (typeof result.sessionId !== 'string') {
      process.stderr.write('simmer agy: session/new returned no session id\n')
      state.failed = true
      io.end()
      return []
    }
    state.sessionId = result.sessionId
  }
  const next = io.requests[step + 1]
  if (next !== undefined) {
    io.send({
      jsonrpc: '2.0',
      id: step + 2,
      method: next[0],
      params: next[1](state.sessionId ?? '')
    })
    return []
  }
  if (name !== 'session/prompt') return []
  state.done = true
  if (result.stopReason !== 'end_turn') {
    process.stderr.write(`simmer agy: the turn ended with ${String(result.stopReason)}\n`)
    state.failed = true
  }
  io.end()
  const total = acpUsage(record(result.usage))
  return [
    ...transcriptUsage(state, io.stateDir),
    ...(total ? [{ usage: total, usageKey: 'total' }] : [])
  ]
}

export async function run(options: RunOptions): Promise<HarnessResult> {
  const hooks = await claudeHooks(options.env)
  if (!hooks.PreToolUse.length && !hooks.PostToolUse.length) {
    const allow =
      (options.env?.SIMMER_ALLOW_UNFILTERED ?? process.env.SIMMER_ALLOW_UNFILTERED) === '1'
    if (!allow) {
      process.stderr.write(
        `simmer agy: no PreToolUse or PostToolUse hooks in ${hooks.file}. agy runs the Claude Code guard hooks (secret-scrub, no-heavy-jobs); install them, or set SIMMER_ALLOW_UNFILTERED=1.\n`
      )
      return {
        exitCode: NO_GUARDS_EXIT,
        finalMessage: '',
        usage: undefined,
        killedByWatchdog: false
      }
    }
    process.stderr.write(
      'simmer agy: WARNING: SIMMER_ALLOW_UNFILTERED=1. agy runs with no guard hooks.\n'
    )
  }
  const hookDir = await mkdtemp(join(tmpdir(), 'simmer-agy-'))
  try {
    const stateDir = join(hookDir, 'state')
    await mkdir(join(hookDir, '.agents'))
    await mkdir(stateDir)
    const hookScript = join(import.meta.dir, 'agy-hook.ts')
    await writeFile(
      join(hookDir, '.agents', 'hooks.json'),
      `${JSON.stringify(agyHooks(hookScript, stateDir), null, 2)}\n`
    )
    await chmod(join(hookDir, '.agents', 'hooks.json'), 0o444)
    const state: AcpState = {
      text: '',
      afterTool: false,
      transcriptOffset: 0,
      done: false,
      failed: false
    }
    // agy gives hooks the hooks folder as cwd; Claude hooks expect the folder the agent works in.
    const env = {
      ...options.env,
      SIMMER_AGY_CWD: options.cwd,
      ...(options.relaySignalFile ? { SIMMER_RELAY_FILE: options.relaySignalFile } : {})
    }
    const requests = agyRequests(options)
    let stdin: Writable | undefined
    const io = {
      requests,
      stateDir,
      send: (message: unknown) => {
        if (stdin?.writable) stdin.write(`${JSON.stringify(message)}\n`)
      },
      end: () => stdin?.end()
    }
    const result = await runProcess(
      [options.binary, 'acp', '--dangerously-skip-permissions', '--add-dir', hookDir],
      { ...options, env },
      (message) => agyMessage(message, state, io),
      'inherit',
      (pipe) => {
        stdin = pipe
        const [method, params] = requests[0] ?? []
        if (method && params) io.send({ jsonrpc: '2.0', id: 1, method, params: params('') })
      }
    )
    const stopFile = join(stateDir, STOP_MARKER)
    if (existsSync(stopFile)) {
      const detail = readFileSync(stopFile, 'utf8').trim()
      process.stderr.write(
        detail
          ? `simmer agy: guard hook stopped the run before the next model call: ${detail}\n`
          : 'simmer agy: a guard hook stopped the run before the next model call (a secret reached a tool result)\n'
      )
      return { ...result, exitCode: HOOK_STOPPED_EXIT }
    }
    const failed = state.failed || !state.done
    return failed && result.exitCode === 0 ? { ...result, exitCode: 1 } : result
  } finally {
    await rm(hookDir, { recursive: true, force: true })
  }
}
