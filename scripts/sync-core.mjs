// Each consumer pins the same source digest. No sibling repository needed at runtime.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const source = fileURLToPath(new URL('../packages/runtime-core/', import.meta.url))
const [mode, ...roots] = process.argv.slice(2)
if (!['--check', '--write'].includes(mode)) throw new Error('Use --check or --write [consumer directories]')
const files = ['LICENSE', 'package.json', 'call.js', 'contract.json', 'turn.js', 'providers.js', 'tools.js', 'avatar.js']
const hash = data => createHash('sha256').update(data).digest('hex')
const contents = Object.fromEntries(files.map(name => [name, readFileSync(join(source, name))]))
const { name, version } = JSON.parse(contents['package.json'])
const hashes = Object.fromEntries(files.map(file => [file, hash(contents[file])]))
const pin = JSON.stringify({ name, version, sha256: hash(JSON.stringify(hashes)), files: hashes }, null, 2) + '\n'
function sync(path, data) {
  if (mode === '--write') writeFileSync(path, data)
  if (!readFileSync(path).equals(Buffer.from(data))) throw new Error('Outdated core dependency at ' + path)
}
sync(join(source, 'core.lock.json'), pin)
for (const root of roots.map(p => resolve(p))) {
  let live = false
  try { readFileSync(join(root, 'bridge/call_contract.py')); live = true } catch {}
  if (live) {
    sync(join(root, 'bridge/call-contract.json'), contents['contract.json'])
    sync(join(root, 'bridge/core.lock.json'), pin)
  } else {
    readFileSync(join(root, 'src/acp/agent.js'))
    const target = join(root, 'src/vendor/runtime-core')
    if (mode === '--write') mkdirSync(target, { recursive: true })
    for (const file of files) sync(join(target, file), contents[file])
    sync(join(target, 'core.lock.json'), pin)
  }
}
console.log(name, version, JSON.parse(pin).sha256)
