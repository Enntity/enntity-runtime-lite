import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export function run(program, args, { input = '', signal, timeout = 15000, max = 1024 * 1024 } = {}) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const proc = spawn(program, args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdio: 'pipe',
    })
    const out = [],
      err = []
    let size = 0,
      failure
    const abort = () => {
      failure = 'Execution stopped'
      proc.kill('SIGKILL')
    }
    const timer = setTimeout(abort, timeout)
    signal?.addEventListener('abort', abort, { once: true })
    for (const [s, parts] of [
      [proc.stdout, out],
      [proc.stderr, err],
    ])
      s.on('data', (chunk) => {
        if ((size += chunk.length) > max) {
          abort()
          failure = 'Output exceeds limit'
          return
        }
        parts.push(chunk)
      })
    proc.stdin.on('error', () => {})
    proc.stdin.end(input)
    proc.on('error', () => {
      failure = 'Executor unavailable'
    })
    proc.on('close', (exit) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(new Error(failure))
      else
        resolve({ exit, output: Buffer.concat(out), errorText: Buffer.concat(err).toString().slice(-1800) })
    })
  })
}

// Untrusted programs never run in the host shell. This session gets a memory-only
// filesystem, bounded CPU/memory, no host mounts, no secrets and no network.
export class Workspace {
  constructor(image) {
    if (!image || !/^[a-z0-9][a-z0-9._:/@-]{0,190}$/.test(image)) throw Error('Invalid workspace image')
    this.image = image
    this.name = 'lite-' + randomUUID()
  }
  async start() {
    if (this.closed) throw Error('Workspace closed')
    if (!this.starting)
      this.starting = (async () => {
        const res = await run('docker', [
          'run',
          '-d',
          '--rm',
          '--pull=never',
          '--name',
          this.name,
          '--init',
          '--network=none',
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--read-only',
          '--user=65534:65534',
          '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=96m,mode=1777',
          '--tmpfs=/work:rw,nosuid,nodev,size=128m,mode=1777',
          '--workdir=/work',
          '--cpus=1',
          '--pids-limit=48',
          '--memory=512m',
          '--memory-swap=512m',
          this.image,
        ])
        if (res.exit !== 0) throw Error('Isolated workspace unavailable')
      })()
    await this.starting
    if (this.closed) throw Error('Workspace closed')
  }
  async exec(args, options = {}) {
    await this.start()
    try {
      return await run('docker', ['exec', '-i', this.name, ...args], options)
    } catch (e) {
      await this.close()
      throw e
    }
  }
  async shell(command, signal) {
    if (typeof command !== 'string' || !command.trim() || command.length > 12000)
      throw Error('Invalid command')
    const r = await this.exec(['timeout', '-k', '1', '12', 'sh', '-c', command], {
      signal,
      max: 128 * 1024,
    })
    return {
      exit: r.exit,
      output: r.output.toString(),
      stderr: r.errorText,
      ...(r.exit ? { error: 'Command failed' } : {}),
    }
  }
  async file(action, path, content, signal) {
    if (
      typeof path !== 'string' ||
      !path ||
      path.startsWith('/') ||
      path.includes('..') ||
      path.length > 200
    )
      throw Error('Use a relative project path')
    const r = await this.exec(['python', '-I', '-c', fileOps, action, path], {
      input: content ?? '',
      max: 4 * 1024 * 1024,
      signal,
    })
    if (r.exit) throw Error('Workspace operation failed')
    return r.output
  }
  async close() {
    this.closed = true
    if (this.starting) {
      await this.starting.catch(() => {})
      await run('docker', ['rm', '-f', this.name], { timeout: 4000 }).catch(() => {})
      this.starting = null
    }
  }
}

const fileOps = String.raw`
import pathlib,sys,os,stat
action,name=sys.argv[1:]
p=pathlib.Path(name).resolve()
if not p.is_relative_to('/work'): raise ValueError()
if action=='list': print('\n'.join(str(x.relative_to('/work')) for x in sorted(p.iterdir())[:100]))
elif action=='mkdir': p.mkdir(parents=True, exist_ok=True)
elif action in ('write','append'):
    p.parent.mkdir(parents=True,exist_ok=True)
    with p.open('ab' if action=='append' else 'wb') as f:f.write(sys.stdin.buffer.read())
elif action=='read':
    if not stat.S_ISREG(p.stat().st_mode) or p.stat().st_size>3900000:raise ValueError()
    sys.stdout.buffer.write(p.read_bytes())
else: raise ValueError()
`
