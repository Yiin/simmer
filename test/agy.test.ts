import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  agyHooks,
  agyMessage,
  agyModel,
  agyRequests,
  parseQuotaReset,
  QUOTA_WAIT_EXIT,
  run
} from '../src/harness/agy'
import { claudeTool, runClaudeHook } from '../src/harness/agy-hook'
import { fakeAcp } from './fake-agy-acp'

// A real agy 1.5.20 ACP session (gemini-3.8-flash-low): a shell command, a subagent, two replies.
// The stream is what agy sent after session/new, the transcript its log of that session.
// Command lists are trimmed and paths are scrubbed.
const fixture = readFileSync(new URL('./fixtures/agy-acp-stream.jsonl', import.meta.url), 'utf8')
const transcript = readFileSync(
  new URL('./fixtures/agy-acp-transcript.jsonl', import.meta.url),
  'utf8'
)
const sessionId = 'a1e3599f-10f9-42e1-a489-47002e6a302b'
// A fake agy body that plays the fixture: it runs the PreInvocation hook with the transcript, as
// agy does before its first model call, sends the updates, then answers the prompt.
const replay = `serve(async (text, session) => {
  writeFileSync('transcript.jsonl', ${JSON.stringify(transcript)})
  preInvocation({ conversationId: session, transcriptPath: process.cwd() + '/transcript.jsonl' })
  const lines = ${JSON.stringify(fixture)}.trim().split('\\n').map((line) => JSON.parse(line))
  for (const line of lines.slice(0, -1)) send(line)
  return lines.at(-1).result
}, '${sessionId}')`
// A fake agy body that answers the prompt with RESULT and sends nothing else.
const answer = (result: Record<string, unknown>) => `serve(async () => (${JSON.stringify(result)}))`
const hookScript = join(import.meta.dir, '..', 'src/harness/agy-hook.ts')
let directory: string
let settings: string

beforeEach(() => {
  directory = mkdtempSync('/tmp/simmer-agy-test-')
  settings = join(directory, 'claude-settings.json')
  // Stand-ins for the Claude Code guard hooks: a heavy-jobs guard on Bash (exit 2), a secret
  // filter on every tool that denies reading .env and rewrites output holding the test canary.
  // Like the real secret-scrub, the filter does nothing unless its args ("hook") reach it.
  writeFileSync(
    join(directory, 'heavy-guard'),
    `#!/bin/sh\ngrep -q 'bun test' && { echo 'heavy job: use a fleet host' >&2; exit 2; }\nexit 0\n`,
    { mode: 0o755 }
  )
  writeFileSync(
    join(directory, 'secret-filter'),
    `#!/bin/sh
[ "$1" = hook ] || exit 0
input=$(cat)
case "$input" in
  *PostToolUse*TEST-CANARY*) echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":"[removed]"}}' ;;
  *PreToolUse*.env*) echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"secret file"}}' ;;
esac
pwd > "${directory}/hook-cwd.txt"
exit 0
`,
    { mode: 0o755 }
  )
  const filterHook = {
    type: 'command',
    command: join(directory, 'secret-filter'),
    args: ['hook'],
    onFailure: 'block'
  }
  writeFileSync(
    settings,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: '*', hooks: [filterHook] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: join(directory, 'heavy-guard') }] }
        ],
        PostToolUse: [{ matcher: '*', hooks: [filterHook] }]
      }
    })
  )
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

// A fake agy acp: records its arguments and the hooks.json it was given, then runs BODY.
function fakeAgy(body: string) {
  const binary = join(directory, 'agy')
  writeFileSync(
    binary,
    `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const hookDir = args[args.indexOf('--add-dir') + 1]
writeFileSync('invocation.json', JSON.stringify({
  arguments: args,
  hooks: existsSync(hookDir + '/.agents/hooks.json') ? readFileSync(hookDir + '/.agents/hooks.json', 'utf8') : null,
  cwdEnv: process.env.SIMMER_AGY_CWD ?? null
}))
${fakeAcp}
${body}
`,
    { mode: 0o755 }
  )
  return binary
}

function runAgy(binary: string, extra: Partial<Parameters<typeof run>[0]> = {}) {
  return run({
    prompt: 'Do the task.',
    cwd: directory,
    binary,
    watchdogMinutes: 1,
    watchdogIntervalMs: 20,
    env: {
      SIMMER_CLAUDE_SETTINGS: settings,
      SIMMER_AGY_QUOTA_FILE: join(directory, 'agy-quota.json')
    },
    ...extra
  })
}

function invocation(): { arguments: string[]; hooks: string | null; cwdEnv: string | null } {
  return JSON.parse(readFileSync(join(directory, 'invocation.json'), 'utf8'))
}

// The JSON-RPC requests the fake agy got, as [method, params].
function requests(): [string, Record<string, unknown>][] {
  return readFileSync(join(directory, 'acp-requests.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .map((message) => [message.method, message.params])
}

// Runs one command from the per-run hooks.json the way agy does: sh, payload on stdin.
function runHook(command: string, payload: Record<string, unknown>, env: Record<string, string>) {
  // /bin/sh, so a test that breaks PATH breaks only the hooks this command starts.
  const result = Bun.spawnSync(['/bin/sh', '-c', command], {
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    env: { PATH: process.env.PATH ?? '', HOME: directory, SIMMER_CLAUDE_SETTINGS: settings, ...env }
  })
  return JSON.parse(result.stdout.toString())
}

test('agy runs over ACP with a per-run hooks folder and parses the live session fixture', async () => {
  const binary = fakeAgy(replay)
  const turns: number[] = []
  let toolResults = 0
  const result = await runAgy(binary, {
    model: 'gemini-3.8-flash-high',
    effort: 'low',
    onTurn: (progress) => turns.push(progress.context),
    onToolResult: () => toolResults++
  })
  expect(result).toEqual({
    exitCode: 0,
    finalMessage:
      "The main command output is `42mainz`, and the subagent has been launched to run its command. Waiting for the subagent's report.\n\nThe main command produced `42mainz` and the subagent produced `56subz`.",
    usage: {
      inputTokens: 19903,
      outputTokens: 156,
      cacheReadTokens: 26655,
      cacheWriteTokens: 0,
      thinkingTokens: 0
    },
    turns: 3,
    peakContext: 15807,
    killedByWatchdog: false
  })
  // Per-call usage comes from the transcript as the run goes; ACP reports only the total.
  expect(turns).toEqual([15116, 15635, 15807])
  expect(toolResults).toBe(2)
  const { arguments: args, hooks, cwdEnv } = invocation()
  const hookDir = args[args.indexOf('--add-dir') + 1] ?? ''
  expect(args).toEqual(['acp', '--dangerously-skip-permissions', '--add-dir', hookDir])
  expect(requests()).toEqual([
    ['initialize', { protocolVersion: 1, clientCapabilities: {} }],
    ['session/new', { cwd: directory, mcpServers: [] }],
    ['session/set_model', { sessionId, modelId: 'gemini-3.8-flash-low' }],
    ['session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Do the task.' }] }]
  ])
  expect(cwdEnv).toBe(directory)
  expect(JSON.parse(hooks ?? '{}')).toEqual(agyHooks(hookScript, join(hookDir, 'state')))
  // The hooks folder lives only as long as the run.
  expect(existsSync(hookDir)).toBe(false)
})

test('agy without keepMcp runs on a gemini folder mirror with no MCP servers', async () => {
  const gemini = join(directory, '.gemini')
  mkdirSync(join(gemini, 'config'), { recursive: true })
  mkdirSync(join(gemini, 'antigravity-cli'))
  const servers = '{"mcpServers":{"hypruse":{"command":"hypruse"}}}'
  writeFileSync(join(gemini, 'config', 'mcp_config.json'), servers)
  writeFileSync(join(gemini, 'config', 'skills.json'), '{"entries":[]}')
  writeFileSync(join(gemini, 'antigravity-cli', 'settings.json'), '{"model":"m"}')
  // The fake agy reads the folder it was given, as agy would.
  const binary = fakeAgy(`serve(async () => {
  const dir = args[args.indexOf('--gemini-dir') + 1]
  if (args.includes('--gemini-dir')) writeFileSync('gemini.json', JSON.stringify(['config/mcp_config.json', 'config/skills.json', 'antigravity-cli/settings.json'].map((file) => readFileSync(dir + '/' + file, 'utf8'))))
  return { stopReason: 'end_turn' }
})`)
  const env = {
    SIMMER_CLAUDE_SETTINGS: settings,
    SIMMER_AGY_QUOTA_FILE: join(directory, 'agy-quota.json'),
    HOME: directory
  }
  expect((await runAgy(binary, { keepMcp: false, env })).exitCode).toBe(0)
  const args = invocation().arguments
  const mirror = args[args.indexOf('--gemini-dir') + 1] ?? ''
  expect(args.slice(-2)).toEqual(['--gemini-dir', mirror])
  expect(JSON.parse(readFileSync(join(directory, 'gemini.json'), 'utf8'))).toEqual([
    '{"mcpServers":{}}\n',
    '{"entries":[]}',
    '{"model":"m"}'
  ])
  // Cleanup removes the mirror and leaves the user's files alone.
  expect(existsSync(mirror)).toBe(false)
  expect(readFileSync(join(gemini, 'config', 'mcp_config.json'), 'utf8')).toBe(servers)
  expect(readFileSync(join(gemini, 'antigravity-cli', 'settings.json'), 'utf8')).toBe(
    '{"model":"m"}'
  )
  // keepMcp leaves agy on the user's own folder.
  expect((await runAgy(binary, { keepMcp: true, env })).exitCode).toBe(0)
  expect(invocation().arguments).not.toContain('--gemini-dir')
})

test('--effort wins over the effort suffix of an agy model name', () => {
  expect(agyModel(undefined, undefined)).toEqual({})
  expect(agyModel('gemini-4-neon-high', undefined)).toEqual({ model: 'gemini-4-neon-high' })
  expect(agyModel('gemini-4-neon-high', 'xhigh')).toEqual({ model: 'gemini-4-neon-xhigh' })
  expect(agyModel('gemini-3.8-flash-medium', 'low')).toEqual({ model: 'gemini-3.8-flash-low' })
  expect(agyModel('claude-sonnet', 'high')).toEqual({ model: 'claude-sonnet', effort: 'high' })
  expect(agyModel(undefined, 'medium')).toEqual({ effort: 'medium' })
  // An effort agy cannot encode in the model name goes to the session as thought_level.
  const base = { prompt: 'p', cwd: '/repo', binary: 'agy', watchdogMinutes: 1 }
  const sent = agyRequests({ ...base, model: 'claude-sonnet', effort: 'high' }).map(
    ([method, params]) => [method, params('s')]
  )
  expect(sent.slice(2, 4)).toEqual([
    ['session/set_model', { sessionId: 's', modelId: 'claude-sonnet' }],
    ['session/set_config_option', { sessionId: 's', configId: 'thought_level', value: 'high' }]
  ])
  expect(agyRequests(base).map(([method]) => method)).toEqual([
    'initialize',
    'session/new',
    'session/prompt'
  ])
})

test('agy acp requests get answers: permissions are approved, other methods refused', () => {
  const sent: unknown[] = []
  const state = { text: '', afterTool: false, transcriptOffset: 0, done: false, failed: false }
  const io = {
    requests: [],
    send: (message: unknown) => sent.push(message),
    end: () => {},
    log: () => {},
    stateDir: directory
  }
  agyMessage(
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'session/request_permission',
      params: {
        options: [
          { optionId: 'no', kind: 'reject_once' },
          { optionId: 'once', kind: 'allow_once' },
          { optionId: 'always', kind: 'allow_always' }
        ]
      }
    },
    state,
    io
  )
  agyMessage({ jsonrpc: '2.0', id: 8, method: 'fs/read_text_file', params: {} }, state, io)
  expect(sent).toEqual([
    { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'selected', optionId: 'always' } } },
    {
      jsonrpc: '2.0',
      id: 8,
      error: { code: -32601, message: 'simmer does not offer fs/read_text_file' }
    }
  ])
})

test('agy refuses to start without guard hooks unless the run allows it', async () => {
  const binary = fakeAgy(answer({ stopReason: 'end_turn' }))
  const empty = join(directory, 'empty-settings.json')
  writeFileSync(empty, '{"hooks":{}}')
  const refused = await runAgy(binary, { env: { SIMMER_CLAUDE_SETTINGS: empty } })
  expect(refused.exitCode).toBe(78)
  expect(existsSync(join(directory, 'invocation.json'))).toBe(false)
  const allowed = await runAgy(binary, {
    env: { SIMMER_CLAUDE_SETTINGS: empty, SIMMER_ALLOW_UNFILTERED: '1' }
  })
  expect(allowed.exitCode).toBe(0)
})

test('agy exit codes: a turn that does not end well fails, a guard stop is 75, a crash keeps its code', async () => {
  const refused = fakeAgy(answer({ stopReason: 'refusal' }))
  expect((await runAgy(refused)).exitCode).toBe(1)
  // A fake that never answers the prompt and exits 0 still fails the run.
  const silent = fakeAgy('process.exit(0)')
  expect((await runAgy(silent)).exitCode).toBe(1)
  const errored = fakeAgy(`for await (const chunk of Bun.stdin.stream()) {
  const message = JSON.parse(new TextDecoder().decode(chunk).split('\\n')[0])
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'quota' } })
}`)
  expect((await runAgy(errored)).exitCode).toBe(1)
  const stopped = fakeAgy(`writeFileSync(hookDir + '/state/stopped', 'secret\\n')
${answer({ stopReason: 'end_turn' })}`)
  expect((await runAgy(stopped)).exitCode).toBe(75)
  const crashed = fakeAgy('process.exit(3)')
  expect((await runAgy(crashed)).exitCode).toBe(3)
})

test('the PreToolUse bridge runs the Claude guard hooks on agy tool calls', () => {
  const state = join(directory, 'state')
  mkdirSync(state)
  const worktree = join(directory, 'worktree')
  mkdirSync(worktree)
  const command = agyHooks(hookScript, state)['simmer-guard'].PreToolUse[0]?.hooks[0]?.command ?? ''
  const call = (name: string, args: Record<string, unknown>) =>
    runHook(
      command,
      { hookEventName: 'PreToolUse', cwd: '/tmp', toolCall: { name, args } },
      { SIMMER_AGY_CWD: worktree }
    )
  expect(call('run_command', { CommandLine: 'echo hi' })).toEqual({ decision: 'allow' })
  // Claude hooks run in the agent's folder, not in agy's hooks folder.
  expect(readFileSync(join(directory, 'hook-cwd.txt'), 'utf8').trim()).toBe(worktree)
  expect(call('run_command', { CommandLine: 'bun test' })).toEqual({
    decision: 'deny',
    reason: 'heavy job: use a fleet host'
  })
  expect(call('view_file', { AbsolutePath: '/repo/.env' })).toEqual({
    decision: 'deny',
    reason: 'secret file'
  })
  // The Bash-only guard does not see file tools.
  expect(call('view_file', { AbsolutePath: '/repo/bun test.md' })).toEqual({ decision: 'allow' })
  // A guard that cannot run blocks the tool.
  const broken = runHook(
    command,
    { toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } } },
    { SIMMER_CLAUDE_SETTINGS: settings, SIMMER_AGY_CWD: worktree, PATH: '/nonexistent' }
  )
  expect(broken.decision).toBe('deny')
})

test('the PreInvocation bridge stops once without duplicate error steps, pins relays to root, and caps ignored relays', () => {
  const state = join(directory, 'state')
  mkdirSync(state)
  const hooks = agyHooks(hookScript, state)['simmer-guard']
  const preToolCmd = hooks.PreToolUse[0]?.hooks[0]?.command ?? ''
  const command = hooks.PreInvocation[0]?.command ?? ''
  const transcript = join(directory, 'transcript.jsonl')
  const subTranscript = join(directory, 'sub-transcript.jsonl')
  const relay = join(directory, 'relay.json')
  const step = (index: number, type: string, content: string) =>
    `${JSON.stringify({ step_index: String(index), type, content })}\n`
  const invoke = (conversationId = 'c-1', transcriptPath = transcript) =>
    runHook(
      command,
      { hookEventName: 'PreInvocation', conversationId, transcriptPath },
      { SIMMER_RELAY_FILE: relay }
    )
  writeFileSync(
    transcript,
    step(0, 'USER_INPUT', 'brief with TEST-CANARY') + step(1, 'GENERIC', 'ok')
  )
  writeFileSync(subTranscript, step(0, 'GENERIC', 'sub ok'))
  expect(invoke('c-1')).toEqual({})
  expect(readFileSync(join(state, 'offset-c-1'), 'utf8')).not.toBe('0')

  writeFileSync(relay, JSON.stringify({ decision: 'block', reason: 'SIMMER RELAY: hand off' }))
  // A subagent PreInvocation does not steal the root conversation's relay file.
  expect(invoke('c-sub', subTranscript)).toEqual({})
  expect(existsSync(relay)).toBe(true)

  // Root receives the relay and keeps getting reminded on subsequent turns until it stops.
  expect(invoke('c-1')).toEqual({
    injectSteps: [{ systemMessage: { systemMessage: 'SIMMER RELAY: hand off' } }]
  })
  expect(invoke('c-1')).toEqual({
    injectSteps: [{ systemMessage: { systemMessage: 'SIMMER RELAY: hand off' } }]
  })
  expect(invoke('c-1')).toEqual({
    injectSteps: [{ systemMessage: { systemMessage: 'SIMMER RELAY: hand off' } }]
  })

  // Past RELAY_TOOL_GRACE (3), non-handoff root tools are denied while git commit/status stay allowed.
  const tool = (name: string, args: Record<string, unknown>) =>
    runHook(
      preToolCmd,
      { hookEventName: 'PreToolUse', conversationId: 'c-1', toolCall: { name, args } },
      { SIMMER_AGY_CWD: directory }
    )
  expect(tool('read_file', { Path: '/repo/more.ts' }).decision).toBe('deny')
  expect(tool('run_command', { CommandLine: 'git status -sb' }).decision).toBe('allow')

  writeFileSync(
    transcript,
    `${readFileSync(transcript, 'utf8')}${step(2, 'GENERIC', 'TEST-CANARY')}`
  )
  const stopped = invoke('c-1')
  expect(stopped.terminationBehavior).toBe('terminate')
  expect(stopped.injectSteps).toHaveLength(1)
  expect(existsSync(join(state, 'stopped'))).toBe(true)
  expect(readFileSync(join(state, 'stopped'), 'utf8')).not.toContain('TEST-CANARY')

  // Repeat PreInvocation calls on an already-stopped conversation terminate cleanly with 0 injected error steps.
  const repeat = invoke('c-1')
  expect(repeat).toEqual({ terminationBehavior: 'terminate' })
})

test('PreInvocation guard logs triggering tool name and file path or command without leaking output', () => {
  const state = join(directory, 'state')
  mkdirSync(state)
  const hooks = agyHooks(hookScript, state)['simmer-guard']
  const preToolCmd = hooks.PreToolUse[0]?.hooks[0]?.command ?? ''
  const preInvokeCmd = hooks.PreInvocation[0]?.command ?? ''
  const transcript = join(directory, 'transcript.jsonl')
  const invoke = (conversationId: string) =>
    runHook(
      preInvokeCmd,
      { hookEventName: 'PreInvocation', conversationId, transcriptPath: transcript },
      {}
    )

  // Case 1: PreToolUse recorded stepIdx for a read_file call.
  expect(
    runHook(
      preToolCmd,
      {
        hookEventName: 'PreToolUse',
        conversationId: 'c-file',
        stepIdx: 4,
        toolCall: { name: 'read_file', args: { Path: '/repo/config/example.ts' } }
      },
      { SIMMER_AGY_CWD: directory }
    )
  ).toEqual({ decision: 'allow' })
  writeFileSync(
    transcript,
    `${JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'leaked TEST-CANARY value' })}\n`
  )
  const stoppedFile = invoke('c-file')
  expect(stoppedFile.terminationBehavior).toBe('terminate')
  const fileDetail = readFileSync(join(state, 'stopped'), 'utf8')
  expect(fileDetail).toContain('step=4 tool=read_file path=/repo/config/example.ts')
  expect(fileDetail).not.toContain('TEST-CANARY')
  expect(fileDetail).not.toContain('leaked')
  expect(stoppedFile.injectSteps[0].errorMessage.userMessage).toContain(
    'step=4 tool=read_file path=/repo/config/example.ts'
  )
  expect(stoppedFile.injectSteps[0].errorMessage.userMessage).not.toContain('TEST-CANARY')

  // Case 2: Transcript PLANNER_RESPONSE fallback for a run_command call (no prior PreToolUse entry).
  writeFileSync(
    transcript,
    `${[
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/safe.ts' } },
          { name: 'run_command', args: { CommandLine: 'cat /repo/output.log' } }
        ]
      }),
      JSON.stringify({ step_index: 11, type: 'GENERIC', content: 'safe text' }),
      JSON.stringify({ step_index: 12, type: 'GENERIC', content: 'secret TEST-CANARY here' })
    ].join('\n')}\n`
  )
  const stoppedCmd = invoke('c-cmd')
  expect(stoppedCmd.terminationBehavior).toBe('terminate')
  const cmdDetail = readFileSync(join(state, 'stopped'), 'utf8')
  expect(cmdDetail).toContain('step=12 tool=run_command command="cat /repo/output.log"')
  expect(cmdDetail).not.toContain('TEST-CANARY')
  expect(cmdDetail).not.toContain('secret TEST-CANARY')

  // Case 3: Command itself contains a secret -> redacted instead of logged raw.
  writeFileSync(
    transcript,
    `${[
      JSON.stringify({
        step_index: 20,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo TEST-CANARY' } }]
      })
    ].join('\n')}\n`
  )
  const stoppedInline = invoke('c-inline')
  expect(stoppedInline.terminationBehavior).toBe('terminate')
  const inlineDetail = readFileSync(join(state, 'stopped'), 'utf8')
  expect(inlineDetail).toContain('step=20 tool=run_command command="[redacted]"')
  expect(inlineDetail).not.toContain('TEST-CANARY')
})

test('agy prints the guard stop diagnostic detail to stderr on exit 75', () => {
  const binary = fakeAgy(
    `writeFileSync(hookDir + '/state/stopped', 'secret-filter found text (step=4 tool=read_file path=/repo/foo.ts)\\n')
${answer({ stopReason: 'end_turn' })}`
  )
  const brief = join(directory, 'brief.md')
  writeFileSync(brief, 'Do the task.')
  const cliPath = join(import.meta.dir, '..', 'src/cli.ts')
  const result = Bun.spawnSync(
    [process.execPath, cliPath, 'lane', brief, '--worktree', directory, '--harness', 'agy'],
    {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH ?? ''}`,
        SIMMER_CLAUDE_SETTINGS: settings
      }
    }
  )
  expect(result.exitCode).toBe(75)
  expect(result.stderr.toString()).toContain(
    'simmer agy: guard hook stopped the run before the next model call: secret-filter found text (step=4 tool=read_file path=/repo/foo.ts)'
  )
  expect(binary).toBe(join(directory, 'agy'))
})

test('agy tool calls map to the Claude tools the guard hooks know', () => {
  expect(claudeTool({ name: 'run_command', args: { CommandLine: 'ls', Cwd: '/w' } })).toEqual({
    tool_name: 'Bash',
    tool_input: { command: 'ls', cwd: '/w' }
  })
  expect(claudeTool({ name: 'view_file', args: { AbsolutePath: '/w/a' } })).toEqual({
    tool_name: 'Read',
    tool_input: { file_path: '/w/a' }
  })
  expect(
    claudeTool({ name: 'write_to_file', args: { TargetFile: '/w/b', CodeContent: 'x' } })
  ).toEqual({ tool_name: 'Write', tool_input: { file_path: '/w/b', content: 'x' } })
  expect(claudeTool({ name: 'edit_file', args: { Path: '/w/c' } })).toEqual({
    tool_name: 'Edit',
    tool_input: { file_path: '/w/c' }
  })
  expect(claudeTool({ name: 'grep_search', args: { Query: 'x' } })).toEqual({
    tool_name: 'grep_search',
    tool_input: { Query: 'x' }
  })
})

test('a hook with onFailure block blocks the tool when it fails', () => {
  const failing = { command: 'exit 1', timeout: 5, blockOnFailure: true }
  expect(runClaudeHook(failing, {}).block).toBe(true)
  expect(runClaudeHook({ ...failing, blockOnFailure: false }, {}).block).toBe(false)
  expect(runClaudeHook({ command: 'true', timeout: 5, blockOnFailure: true }, {}).block).toBe(false)
})

test('agy guards subagents, sums child usage, and gates 429 quota windows', async () => {
  const state = join(directory, 'sub-state')
  mkdirSync(state)
  const preToolCmd =
    agyHooks(hookScript, state)['simmer-guard'].PreToolUse[0]?.hooks[0]?.command ?? ''
  const callTool = (name: string, args: Record<string, unknown>) =>
    runHook(
      preToolCmd,
      { hookEventName: 'PreToolUse', toolCall: { name, args } },
      { SIMMER_AGY_CWD: directory }
    )
  expect(callTool('swarm', { action: 'add' }).decision).toBe('deny')
  expect(callTool('run_workflow', { Script: 'x' }).decision).toBe('deny')
  expect(callTool('invoke_subagent', { TypeName: 'self', Role: 'w', Prompt: 'p' }).decision).toBe(
    'deny'
  )
  expect(
    callTool('invoke_subagent', { TypeName: 'research', Role: 'r', Prompt: 'p' }).decision
  ).toBe('deny')
  expect(
    callTool('invoke_subagent', {
      TypeName: 'research',
      Model: 'flash',
      Role: 'r',
      Prompt: 'p'
    }).decision
  ).toBe('allow')

  // Child subagent transcript tokens sum into result.usage.
  const childTranscript = join(directory, 'child-transcript.jsonl')
  writeFileSync(
    childTranscript,
    `${[
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 4000,
        output_tokens: 200,
        cache_read_tokens: 10000,
        thinking_tokens: 50
      }),
      // Duplicate step_index is ignored.
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 4000,
        output_tokens: 200,
        cache_read_tokens: 10000
      })
    ].join('\n')}\n`
  )
  const withSub = fakeAgy(
    `writeFileSync(hookDir + '/state/subagents.jsonl', JSON.stringify({ conversationId: 'sub-1', transcriptPath: ${JSON.stringify(childTranscript)} }) + '\\n')
${replay}`
  )
  const subRes = await runAgy(withSub, { model: 'gemini-4-neon-high' })
  expect(subRes.usage).toEqual({
    inputTokens: 23903,
    outputTokens: 356,
    cacheReadTokens: 36655,
    cacheWriteTokens: 0,
    thinkingTokens: 50
  })

  // 429 quota parsing and pre-launch circuit breaker.
  expect(
    parseQuotaReset(
      'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h2m3s.',
      1000
    )
  ).toEqual({
    pool: 'individual',
    resetAtMs: 1000 + (3600 + 120 + 3) * 1000,
    message: 'Individual quota reached. Resets in 1h2m3s'
  })
  const quotaFile = join(directory, 'quota.json')
  const exhausted = fakeAgy(
    `process.stderr.write('Third-party quota reached. Please switch to Gemini models. Resets in 30m0s.\\n'); process.exit(3)`
  )
  const hit = await runAgy(exhausted, {
    model: 'claude-opus-5-5-high',
    env: { SIMMER_CLAUDE_SETTINGS: settings, SIMMER_AGY_QUOTA_FILE: quotaFile }
  })
  expect(hit.exitCode).toBe(3)
  // Subsequent third-party launch refuses immediately with 76, while Gemini pool still runs.
  const okBin = fakeAgy(replay)
  const blocked = await runAgy(okBin, {
    model: 'claude-opus-5-5-high',
    env: { SIMMER_CLAUDE_SETTINGS: settings, SIMMER_AGY_QUOTA_FILE: quotaFile }
  })
  expect(blocked.exitCode).toBe(QUOTA_WAIT_EXIT)
  const geminiOk = await runAgy(okBin, {
    model: 'gemini-4-neon-high',
    env: { SIMMER_CLAUDE_SETTINGS: settings, SIMMER_AGY_QUOTA_FILE: quotaFile }
  })
  expect(geminiOk.exitCode).toBe(0)
  // Over ACP the quota message can also arrive as agent text.
  const textFile = join(directory, 'quota-text.json')
  const said = fakeAgy(`serve(async (text, session) => {
  update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Individual quota reached. Resets in 5m0s.' } })
  return { stopReason: 'refusal' }
})`)
  const quotaEnv = { SIMMER_CLAUDE_SETTINGS: settings, SIMMER_AGY_QUOTA_FILE: textFile }
  expect((await runAgy(said, { env: quotaEnv })).exitCode).toBe(1)
  expect((await runAgy(okBin, { env: quotaEnv })).exitCode).toBe(QUOTA_WAIT_EXIT)
})
