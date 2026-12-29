import { randomInt } from 'node:crypto'

import { avatarTools, define, use } from '../packages/runtime-core/avatar.js'

const number = { type: 'number', minimum: -1e12, maximum: 1e12 }
const operations = new Map([
  ['add', (a, b) => a + b],
  ['subtract', (a, b) => a - b],
  ['multiply', (a, b) => a * b],
  ['divide', (a, b) => a / b],
])
const registry = [
  define(
    'calculate',
    'Compute one arithmetic step.',
    {
      a: number,
      operation: { type: 'string', enum: [...operations.keys()] },
      b: number,
    },
    ({ a, operation, b }) => {
      const value = operations.get(operation)(a, b)
      if (!Number.isFinite(value)) throw new Error()
      return { value }
    },
  ),
  define(
    'roll',
    'Roll a die or pick a random integer from one through sides.',
    {
      sides: { type: 'integer', minimum: 2, maximum: 10000 },
    },
    ({ sides }) => ({ value: randomInt(1, sides + 1) }),
  ),
  define(
    'clock',
    'Current date and time in an IANA time zone.',
    {
      zone: { type: 'string', maxLength: 64 },
    },
    ({ zone }) => ({
      zone,
      local: new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date()),
    }),
  ),
  define(
    'recall',
    'Search the caller’s explicitly saved notes by topic.',
    {
      query: { type: 'string', maxLength: 128 },
    },
    ({ query }, recall) => ({ notes: recall(query) }),
  ),
  define(
    'show_palette',
    'Show a color palette on the call, only when requested.',
    {
      colors: {
        type: 'array',
        minItems: 3,
        maxItems: 5,
        items: { type: 'string', pattern: '^#[a-fA-F0-9]{6}$' },
      },
    },
    ({ colors }) => ({ colors }),
  ),
]

const mirror = define(
  'see_yourself',
  'See yourself as the caller sees you right now: your face, hair, clothes and surroundings. Look before you describe any of them.',
  {},
  () => ({ look: true }),
)

// What can be read already of arguments that are still being written.
export function unfinished(raw) {
  const sure = raw.replace(/\\(u[0-9a-f]{0,3})?$/i, '')
  for (const end of ['', '}', '"}']) try { return JSON.parse(sure + end) } catch {}
}

const offered = (has) => [
  ...registry.filter(({ schema: { function: { name } } }) => name === 'show_palette' ? has.display : !(name === 'calculate' && has.thinks)),
  ...(has.look ? [mirror] : []),
  ...avatarTools(has),
]

export const schemas = (has) => offered(has).map((t) => t.schema)

export function execute(call, has) {
  const tool = offered(has).find((t) => t.schema.function.name === call.name)
  return tool ? use(tool, call.arguments, has.recall) : { error: 'Unavailable tool' }
}
