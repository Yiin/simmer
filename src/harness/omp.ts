import {
  contextSize,
  flag,
  messageText,
  type RunOptions,
  record,
  runProcess,
  usage,
  workerPrompt
} from './process'

// omp (oh-my-pi) print mode. `--mode json` writes a session header, then one event per line;
// each completed message arrives whole in `message_end`. A terminal failure exits nonzero.
// runProcess closes stdin, so omp does not wait for piped input.
export function run(options: RunOptions) {
  return runProcess(
    [
      options.binary,
      '-p',
      '--mode',
      'json',
      // Title generation would send an extra request to another model.
      '--no-title',
      // omp moves to a temp dir when it starts in ~, unless --cwd names the directory.
      '--cwd',
      options.cwd,
      ...flag('--model', options.model),
      ...flag('--thinking', options.effort),
      workerPrompt(options)
    ],
    options,
    (event) => {
      const message = record(event.message)
      if (event.type !== 'message_end' || message.role !== 'assistant') return {}
      const tokens = record(message.usage)
      const reported = usage(tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite)
      // One message_end per model call, so each one is a turn.
      return {
        finalMessage: messageText(message.content),
        usage: reported,
        context: contextSize(reported)
      }
    }
  )
}
