import { randomInt } from 'node:crypto'

function define(name, description, properties, run) {
  return {
    schema: {
      type: 'function',
      function: {
        name,
        description,
        parameters: {
          type: 'object',
          properties,
          required: Object.keys(properties),
          additionalProperties: false,
        },
      },
    },
    run,
  }
}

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

export function schemas(display) {
  return registry.filter((t) => display || t.schema.function.name !== 'show_palette').map((t) => t.schema)
}

function valid(value, rule) {
  if (rule.enum) return rule.enum.includes(value)
  if (rule.type === 'array')
    return (
      Array.isArray(value) &&
      value.length >= rule.minItems &&
      value.length <= rule.maxItems &&
      value.every((v) => valid(v, rule.items))
    )
  if (rule.type === 'string')
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      (rule.pattern ? new RegExp(rule.pattern).test(value) : value.length <= rule.maxLength)
    )
  return (
    Number.isFinite(value) &&
    value >= rule.minimum &&
    value <= rule.maximum &&
    (rule.type !== 'integer' || Number.isInteger(value))
  )
}

export function execute(call, recall, display) {
  const tool = registry.find((t) => t.schema.function.name === call.name)
  if (!tool || (!display && call.name === 'show_palette')) return { error: 'Unavailable tool' }
  try {
    const input = JSON.parse(call.arguments)
    const rules = Object.entries(tool.schema.function.parameters.properties)
    if (
      !input ||
      Object.keys(input).length !== rules.length ||
      !rules.every(([k, rule]) => valid(input[k], rule))
    )
      throw new Error()
    return tool.run(input, recall)
  } catch {
    return { error: 'Invalid arguments or result' }
  }
}
