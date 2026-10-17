import type { RoleModels } from '../config'
import { run as agy } from './agy'
import { run as claude } from './claude'
import { run as codex } from './codex'
import { run as crush } from './crush'
import { run as gemini } from './gemini'
import { run as kimi } from './kimi'
import { run as omp } from './omp'
import { run as opencode } from './opencode'
import type { HarnessResult, RunOptions } from './process'

type HarnessDefinition = {
  defaultBinary: string
  run: (options: RunOptions) => Promise<HarnessResult>
  defaultModels: RoleModels
  // Whether the adapter passes RunOptions.effort to its CLI.
  supportsEffort: boolean
  // Whether the adapter delivers RunOptions.relaySignalFile to the model (simmer lane --context-ceiling).
  supportsRelay: boolean
}

export const harnessRegistry = {
  claude: {
    defaultBinary: 'claude',
    run: claude,
    defaultModels: { planner: 'opus', implementer: 'sonnet', reviewer: 'opus', tester: 'opus' },
    supportsEffort: true,
    supportsRelay: true
  },
  codex: {
    defaultBinary: 'codex',
    run: codex,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: true,
    supportsRelay: false
  },
  omp: {
    defaultBinary: 'omp',
    run: omp,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: true,
    supportsRelay: false
  },
  gemini: {
    defaultBinary: 'gemini',
    run: gemini,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: false,
    supportsRelay: false
  },
  kimi: {
    defaultBinary: 'kimi',
    run: kimi,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: false,
    supportsRelay: false
  },
  opencode: {
    defaultBinary: 'opencode',
    run: opencode,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: true,
    supportsRelay: false
  },
  crush: {
    defaultBinary: 'crush',
    run: crush,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: true,
    supportsRelay: false
  },
  agy: {
    defaultBinary: 'agy',
    run: agy,
    defaultModels: { reviewer: 'claude:opus' },
    supportsEffort: true,
    supportsRelay: true
  }
} satisfies Record<string, HarnessDefinition>

export type Harness = keyof typeof harnessRegistry

export function isHarness(value: unknown): value is Harness {
  return typeof value === 'string' && Object.hasOwn(harnessRegistry, value)
}

export const harnessNames = Object.keys(harnessRegistry).filter(isHarness)
export const harnessChoices = new Intl.ListFormat('en', { type: 'disjunction' }).format(
  harnessNames
)

export function mapHarnesses<T>(value: (definition: HarnessDefinition, name: Harness) => T) {
  // Every registry key gets a value; Object.fromEntries loses that key information.
  return Object.fromEntries(
    harnessNames.map((name) => [name, value(harnessRegistry[name], name)])
  ) as Record<Harness, T>
}
