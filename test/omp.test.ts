import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from '../src/config'
import { runHarness } from '../src/harness'

// A live `omp -p --mode json` capture (omp 18.0.10, glm53) with thinking deltas removed.
const fixture = readFileSync(new URL('./fixtures/omp.jsonl', import.meta.url), 'utf8')
let directory: string

beforeEach(() => {
  directory = mkdtempSync('/tmp/simmer-omp-test-')
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

async function run(stream: string) {
  const binary = join(directory, 'custom omp')
  writeFileSync(
    binary,
    `#!${process.execPath}
import { writeFileSync } from 'node:fs'
writeFileSync('invocation.json', JSON.stringify({
  arguments: process.argv.slice(2), stdin: await Bun.stdin.text()
}))
process.stdout.write(${JSON.stringify(stream)})
`,
    { mode: 0o755 }
  )
  const config = await loadConfig(directory)
  return runHarness({
    prompt: 'Write hello.txt.',
    cwd: directory,
    config: { ...config, harness: 'omp', harnessPaths: { ...config.harnessPaths, omp: binary } }
  })
}

test('omp parses the live stream fixture and sums usage over every assistant message', async () => {
  expect(await run(fixture)).toEqual({
    exitCode: 0,
    finalMessage: 'DONE',
    usage: { inputTokens: 34954, outputTokens: 280, cacheReadTokens: 68672, cacheWriteTokens: 0 },
    turns: 3,
    peakContext: 34717,
    killedByWatchdog: false
  })
  const invocation = JSON.parse(readFileSync(join(directory, 'invocation.json'), 'utf8'))
  expect(invocation.arguments.slice(0, 6)).toEqual([
    '-p',
    '--mode',
    'json',
    '--no-title',
    '--cwd',
    directory
  ])
  expect(invocation.stdin).toBe('')
})
