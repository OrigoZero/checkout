import * as core from '@actions/core'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as jobEnd from '../lib/job-end'
import {ChildProcess, spawn, spawnSync} from 'child_process'

/**
 * What a job leaves on its runner's host, driven the way the runner drives
 * the action: the main step and the post step are processes of their own,
 * and so is everything the job starts between them.
 */
const entry = path.join(__dirname, '..', 'lib', 'main.js')
const testRoot = path.join(__dirname, '_temp', 'job-end')
const onLinux = process.platform === 'linux' ? it : it.skip

/** Run a command as the root of a user namespace, which owns other users. */
const asRoot = (...command: string[]): boolean =>
  spawnSync('unshare', ['--map-auto', '--map-root-user', ...command]).status ===
  0
const ofAnotherUser = asRoot('true') ? it : it.skip

let runner: string
let workspace: string
let runnerTemp: string
let trackingId: string
let started: ChildProcess[] = []
let runners = 0

describe('job-end tests', () => {
  jest.setTimeout(60_000)

  beforeEach(async () => {
    runner = path.join(testRoot, `runner-${process.pid}-${runners++}`)
    workspace = path.join(runner, '_work', 'zero')
    runnerTemp = path.join(runner, '_work', '_temp')
    trackingId = `github_${process.pid}_${runners}`
    await fs.promises.mkdir(path.join(workspace, 'zero'), {recursive: true})
    await fs.promises.mkdir(runnerTemp, {recursive: true})
    jest.spyOn(core, 'info').mockImplementation(jest.fn())
    jest.spyOn(core, 'warning').mockImplementation(jest.fn())
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    for (const child of started.splice(0)) {
      child.kill('SIGKILL')
    }
    // What a failed test's own job started and kept.
    for (const pid of pids(path.join(runner, 'pids')).filter(running)) {
      process.kill(pid, 'SIGKILL')
    }
    spawnSync('chmod', ['-R', 'u+rwX', runner])
    await fs.promises.rm(runner, {recursive: true, force: true})
  })

  it('gives the job a temporary folder in the one the runner empties', () => {
    const {env} = main()
    expect(env['TMPDIR']).toBe(path.join(runnerTemp, 't'))
    expect(fs.statSync(env['TMPDIR']).isDirectory()).toBe(true)
  })

  it('leaves a later checkout of the job the folder the first one gave', () => {
    const first = main()
    const second = main(first.env)
    expect(second.env['TMPDIR']).toBe(first.env['TMPDIR'])
    expect(second.state['job']).toBeUndefined()
    fs.writeFileSync(path.join(first.env['TMPDIR'], 'kept'), '')
    post(second.state, first.env)
    expect(fs.existsSync(path.join(first.env['TMPDIR'], 'kept'))).toBe(true)
    post(first.state, first.env)
    expect(fs.existsSync(first.env['TMPDIR'])).toBe(false)
  })

  onLinux('gives the job an empty folder where a lost job left its own', () => {
    const left = path.join(runnerTemp, 't')
    fs.mkdirSync(path.join(left, 'packs'), {recursive: true})
    fs.writeFileSync(path.join(left, 'packs', 'a.pack'), 'bytes')
    fs.chmodSync(path.join(left, 'packs'), 0o500)
    fs.chmodSync(left, 0o500)
    const {env} = main()
    expect(env['TMPDIR']).toBe(left)
    expect(fs.readdirSync(left)).toEqual([])
    fs.writeFileSync(path.join(left, 'made'), '')
    expect(fs.readdirSync(runnerTemp)).toEqual(['t'])
  })

  ofAnotherUser(
    'gives the job a folder of its own where one of another user stands',
    () => {
      // What a job in a container leaves, on a host whose sudo gives nothing
      // back.
      const left = path.join(runnerTemp, 't')
      fs.mkdirSync(left)
      fs.writeFileSync(path.join(left, 'object.s'), '')
      asRoot('chown', '-R', '1:1', left)
      const bin = path.join(runner, 'bin')
      fs.mkdirSync(bin)
      fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexit 1\n', {
        mode: 0o755
      })
      const {env, state} = main({PATH: `${bin}:${process.env['PATH']}`})
      expect(env['TMPDIR']).toBe(left)
      expect(fs.readdirSync(left)).toEqual([])
      fs.writeFileSync(path.join(left, 'made'), '')
      post(state, env)
      expect(fs.existsSync(left)).toBe(false)
      asRoot(
        'rm',
        '-rf',
        ...fs.readdirSync(runnerTemp).map(n => path.join(runnerTemp, n))
      )
    }
  )

  onLinux('removes what steps left, folders no one may write too', () => {
    const {env, state} = main()
    const closed = path.join(env['TMPDIR'], 'blob_cache', 'packs')
    fs.mkdirSync(closed, {recursive: true})
    fs.writeFileSync(path.join(closed, 'a.pack'), 'bytes')
    fs.chmodSync(closed, 0o500)
    const said = post(state, env)
    expect(fs.existsSync(env['TMPDIR'])).toBe(false)
    expect(said).toContain('blob_cache')
  })

  onLinux('ends a process that left its step, wherever it works', async () => {
    const {env, state} = main()
    const elsewhere = leftover('sleep 300', '/', env)
    const inTheCheckout = leftover('sleep 300', path.join(workspace, 'zero'), {
      PATH: process.env['PATH'] as string
    })
    const inTheFolder = leftover('sleep 300', env['TMPDIR'], {
      PATH: process.env['PATH'] as string
    })
    post(state, env)
    expect(await ended(elsewhere)).toBe(true)
    expect(await ended(inTheCheckout)).toBe(true)
    expect(await ended(inTheFolder)).toBe(true)
  })

  onLinux('ends what the job starts while it is being ended', async () => {
    const {env, state} = main()
    const log = path.join(runner, 'pids')
    fs.writeFileSync(log, '')
    // Each process starts the next one and stays, and the first read of the
    // host's processes takes a second, as it does on a busy host: the list
    // it gives is out of date by the time it is worked through.
    const step = path.join(runner, 'step.sh')
    fs.writeFileSync(
      step,
      `echo $$ >> ${log}\nn=$1\nsleep 0.3\n[ "$n" -gt 0 ] && setsid sh ${step} $((n - 1)) &\nexec sleep 300\n`
    )
    const slow = grepOnPath(
      `[ -e ${runner}/read ] || { touch ${runner}/read; sleep 1; }`
    )
    leftover(`exec sh ${step} 200`, '/', env)
    await until(() => pids(log).length > 3)
    post(state, {...env, PATH: slow})
    const count = pids(log).length
    expect(count).toBeLessThan(200)
    expect(pids(log).filter(running)).toEqual([])
    await sleep(1000)
    expect(pids(log).length).toBe(count)
  })

  onLinux('leaves every process that is not the job alone', async () => {
    const earlier = leftover('sleep 300', path.join(workspace, 'zero'), {
      PATH: process.env['PATH'] as string
    })
    await sleep(50)
    const {env, state} = main()
    const another = leftover('sleep 300', '/', {
      ...env,
      RUNNER_TRACKING_ID: `${trackingId}0`
    })
    const beside = leftover('sleep 300', runner, {
      PATH: process.env['PATH'] as string
    })
    post(state, env)
    expect(running(earlier.pid as number)).toBe(true)
    expect(running(another.pid as number)).toBe(true)
    expect(running(beside.pid as number)).toBe(true)
  })

  onLinux(
    'is not held by a process whose environment never reads',
    async () => {
      const {env, state} = main()
      const stuck = leftover('sleep 300', '/', {
        PATH: process.env['PATH'] as string
      })
      const stuckInTheCheckout = leftover(
        'sleep 300',
        path.join(workspace, 'zero'),
        env
      )
      // Reading /proc/<pid>/environ waits on a lock of the process, so the
      // reader of these two stands still, as `ps` does.
      const waiting = grepOnPath(`case " $* " in
  *" /proc/${stuck.pid}/environ "*|*" /proc/${stuckInTheCheckout.pid}/environ "*) exec sleep 300 ;;
esac`)
      const said = post(state, {...env, PATH: waiting})
      expect(await ended(stuckInTheCheckout)).toBe(true)
      expect(running(stuck.pid as number)).toBe(true)
      expect(said).toMatch(
        new RegExp(`could not be read.*sleep \\(${stuck.pid}, `)
      )
      expect(fs.existsSync(env['TMPDIR'])).toBe(false)
    }
  )

  onLinux(
    'ends the job when the runner died before its last step',
    async () => {
      // The runner's worker runs the main step, and is killed.
      const worker = path.join(runner, 'Runner.Worker')
      const files = commandFiles()
      fs.writeFileSync(
        worker,
        `#!/bin/sh\n"${process.execPath}" "${entry}"\nsleep 300\n`,
        {mode: 0o755}
      )
      const died = spawn(worker, [], {
        cwd: '/',
        env: environment(files),
        stdio: 'ignore'
      })
      started.push(died)
      await until(() => 'job' in read(files.GITHUB_STATE))
      const env = {...environment(files), ...read(files.GITHUB_ENV)}
      const left = leftover('sleep 300', '/', env)
      fs.writeFileSync(path.join(env['TMPDIR'], 'left'), '')
      await sleep(1500)
      expect(running(left.pid as number)).toBe(true)
      expect(keepers()).toHaveLength(1)

      died.kill('SIGKILL')
      expect(await ended(left)).toBe(true)
      await until(() => keepers().length === 0)
      expect(fs.existsSync(env['TMPDIR'])).toBe(false)
    }
  )

  onLinux('a keeper takes nothing of the next job of its runner', async () => {
    const {env, state} = main()
    const job = JSON.parse(state['job']) as jobEnd.Job
    const ofTheJob = leftover('sleep 300', path.join(workspace, 'zero'), env)
    await sleep(50)
    const seen = jobEnd.readProcess(ofTheJob.pid as number)?.startedAt as number
    const ofTheNext = leftover('sleep 300', path.join(workspace, 'zero'), {
      ...env,
      RUNNER_TRACKING_ID: `${trackingId}0`
    })
    await jobEnd.endProcesses(job, seen)
    expect(await ended(ofTheJob)).toBe(true)
    expect(running(ofTheNext.pid as number)).toBe(true)

    // The next job's folder is another folder at the same path.
    fs.renameSync(env['TMPDIR'], `${env['TMPDIR']}-gone`)
    fs.mkdirSync(env['TMPDIR'])
    await jobEnd.finish({...job, folders: []})
    expect(fs.existsSync(env['TMPDIR'])).toBe(true)
  })
})

type Environment = Record<string, string>

function commandFiles(): Environment {
  const files: Environment = {}
  for (const name of ['GITHUB_ENV', 'GITHUB_STATE', 'GITHUB_OUTPUT']) {
    files[name] = path.join(runner, `${name}-${fs.readdirSync(runner).length}`)
    fs.writeFileSync(files[name], '')
  }
  return files
}

/** The environment the runner gives a step of the job. */
function environment(more: Environment): Environment {
  return {
    PATH: process.env['PATH'] as string,
    HOME: os.homedir(),
    RUNNER_TEMP: runnerTemp,
    RUNNER_WORKSPACE: workspace,
    RUNNER_TRACKING_ID: trackingId,
    ...more
  }
}

/**
 * Run the main step. With no workspace stated it ends before it reads a
 * repository.
 */
function main(more: Environment = {}): {env: Environment; state: Environment} {
  const files = commandFiles()
  spawnSync(process.execPath, [entry], {env: environment({...more, ...files})})
  return {
    env: environment({...more, ...read(files.GITHUB_ENV)}),
    state: read(files.GITHUB_STATE)
  }
}

/** Run the post step, and return what it said. */
function post(state: Environment, env: Environment): string {
  const states: Environment = {}
  for (const [name, value] of Object.entries(state)) {
    states[`STATE_${name}`] = value
  }
  return spawnSync(process.execPath, [entry], {
    env: {...env, ...commandFiles(), ...states},
    encoding: 'utf8'
  }).stdout
}

/** The name and value pairs of a file the runner reads commands from. */
function read(file: string): Environment {
  const pairs: Environment = {}
  const text = fs.readFileSync(file, 'utf8')
  for (const [, name, , value] of text.matchAll(
    /^(.+?)<<(.+)\n([^]*?)\n\2$/gm
  )) {
    pairs[name] = value
  }
  return pairs
}

/** A PATH whose grep, the reader of environments, runs `first` first. */
function grepOnPath(first: string): string {
  const bin = path.join(runner, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(
    path.join(bin, 'grep'),
    `#!/bin/sh\n${first}\nPATH=\${PATH#*:} exec grep "$@"\n`,
    {mode: 0o755}
  )
  return `${bin}:${process.env['PATH']}`
}

/** Start a process no step waits for. */
function leftover(
  command: string,
  cwd: string,
  env: Environment
): ChildProcess {
  const child = spawn('sh', ['-c', `${command}`], {
    cwd,
    env,
    detached: true,
    stdio: 'ignore'
  })
  started.push(child)
  return child
}

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

async function until(holds: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!holds()) {
    if (Date.now() > deadline) {
      throw new Error(`never held: ${holds}`)
    }
    await sleep(20)
  }
}

function running(pid: number): boolean {
  const found = jobEnd.readProcess(pid)
  return !!found && found.state !== 'Z'
}

async function ended(child: ChildProcess): Promise<boolean> {
  const deadline = Date.now() + 15_000
  while (running(child.pid as number) && Date.now() < deadline) {
    await sleep(20)
  }
  return !running(child.pid as number)
}

function pids(log: string): number[] {
  if (!fs.existsSync(log)) {
    return []
  }
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number)
}

/** The keeper processes of this test's job. */
function keepers(): string[] {
  return fs.readdirSync('/proc').filter(pid => {
    try {
      return (
        /^\d+$/.test(pid) &&
        fs
          .readFileSync(`/proc/${pid}/environ`, 'utf8')
          .includes(`CHECKOUT_JOB_KEEPER={"job":{"temporary":"${runnerTemp}/`)
      )
    } catch {
      return false
    }
  })
}
