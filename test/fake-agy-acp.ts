// Source for a fake `agy acp`, to put at the top of a fake agy script. It answers simmer's JSON-RPC
// requests and logs each one to acp-requests.jsonl in its cwd. The script then calls
// serve(onPrompt): onPrompt(text, sessionId) sends session updates and returns the prompt answer.
export const fakeAcp = `
import { appendFileSync as acpAppend, readFileSync as acpRead } from 'node:fs'
const acpArgs = process.argv.slice(2)
const acpHookDir = acpArgs[acpArgs.indexOf('--add-dir') + 1]
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const update = (sessionId, value) =>
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } })
// Runs simmer's PreInvocation hook from the per-run hooks.json, as agy does before a model call.
const preInvocation = (payload) => {
  const hooks = JSON.parse(acpRead(acpHookDir + '/.agents/hooks.json', 'utf8'))['simmer-guard']
  const result = Bun.spawnSync(['/bin/sh', '-c', hooks.PreInvocation[0].command], {
    stdin: new TextEncoder().encode(JSON.stringify({ hookEventName: 'PreInvocation', ...payload }))
  })
  return JSON.parse(result.stdout.toString() || '{}')
}
async function serve(onPrompt, sessionId = 'session-1') {
  let pending = ''
  for await (const chunk of Bun.stdin.stream()) {
    pending += new TextDecoder().decode(chunk)
    let newline = pending.indexOf('\\n')
    while (newline !== -1) {
      const message = JSON.parse(pending.slice(0, newline))
      pending = pending.slice(newline + 1)
      newline = pending.indexOf('\\n')
      acpAppend('acp-requests.jsonl', JSON.stringify(message) + '\\n')
      const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result })
      if (message.method === 'initialize') reply({ protocolVersion: 1 })
      else if (message.method === 'session/new') reply({ sessionId })
      else if (message.method === 'session/prompt')
        reply(await onPrompt(message.params.prompt[0].text, sessionId))
      else if (message.method !== undefined) reply({})
    }
  }
}
`
