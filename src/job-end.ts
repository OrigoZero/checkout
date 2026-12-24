import * as core from '@actions/core'
import * as fs from 'fs'
import * as path from 'path'
import {spawn} from 'child_process'
import {restoreOwnership} from './git-directory-helper'

/**
 * What a job is given at its start and leaves at its end.
 *
 * The first checkout of a job gives the job a temporary folder of its own,
 * inside the runner's (`RUNNER_TEMP`), and names it in `TMPDIR`, so what the
 * job's steps make with mktemp, tempfile or os.tmpdir() is in one place. The
 * checkout's post step, which runs when the job passed, failed or was
 * cancelled, ends every process of the job that still runs and removes the
 * folder.
 *
 * A runner that dies runs no post step. A keeper process started with the job
 * waits for the runner's worker to end, however that happens, does the same
 * work again, and ends.
 */

/** The job a checkout started, as the post step and the keeper need it. */
export interface Job {
  /** The job's temporary folder. */
  temporary: string
  /** Which folder that is: another job's at the same path has another one. */
  identity: string
  /** The folders only this runner's jobs work in. */
  folders: string[]
  /** The clock tick since boot the job started at. */
  startedAt: number
  /** The runner's id for the job, in the environment of all it starts. */
  trackingId: string
}

/** The runner's worker process, which lives as long as its job. */
export interface Worker {
  pid: number
  startedAt: number
}

/** A process as /proc/<pid>/stat states it. */
interface Process {
  pid: number
  name: string
  state: string
  parent: number
  startedAt: number
}

/** What is left when the end of a job has done what it can. */
export interface Left {
  /** Each process that was ended, as `<name> (<pid>)`. */
  ended: string[]
  /** Each process of the job that still runs, as `<name> (<pid>, state <s>)`. */
  running: string[]
  /** Each process whose environment gave no answer, and nothing else named. */
  unread: string[]
}

/** Carries the job to a keeper process, and makes this entry point one. */
const KEEPER = 'CHECKOUT_JOB_KEEPER'

/** The variable the runner puts in the environment of all a job starts. */
const TRACKING = 'RUNNER_TRACKING_ID'

/**
 * The folder's name inside RUNNER_TEMP. One letter: Chromium opens a unix
 * socket 45 characters below its TMPDIR, scripts hand it folders nested two
 * deep in the job's, and a socket path takes 107.
 */
const FOLDER = 't'

/** How long the end of a job keeps ending processes. */
const END_WITHIN_MS = 30_000

/** How long one read of process environments may take. */
const READ_WITHIN_MS = 3_000

/** The kernel's clock ticks per second, as /proc states times. */
const TICKS = 100

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

/**
 * Give the job its temporary folder and start its keeper. A later checkout of
 * the same job finds the folder given and changes nothing.
 */
export async function begin(): Promise<Job | undefined> {
  const runnerTemp = process.env['RUNNER_TEMP']
  if (!runnerTemp) {
    return undefined
  }
  const temporary = path.join(runnerTemp, FOLDER)
  if (process.env['TMPDIR'] === temporary) {
    return undefined
  }

  await makeTemporary(temporary)
  const parent = readProcess(process.ppid)
  const worker = parent?.name === 'Runner.Worker' ? parent : undefined
  const job: Job = {
    temporary,
    identity: identityOf(temporary) ?? '',
    folders: [process.env['RUNNER_WORKSPACE'], runnerTemp]
      .filter((folder): folder is string => !!folder)
      .map(folder => realPath(folder)),
    startedAt: (worker ?? readProcess(process.pid))?.startedAt ?? 0,
    trackingId: process.env[TRACKING] ?? ''
  }
  core.exportVariable('TMPDIR', temporary)
  if (worker) {
    startKeeper(job, worker)
  }
  return job
}

/** End what the job left, and say what that was. */
export async function finish(job: Job): Promise<void> {
  const left = await endProcesses(job)
  if (left.ended.length > 0) {
    core.info(
      `Ended ${left.ended.length} process(es) the job left running: ${left.ended.join(', ')}`
    )
  }
  if (left.running.length > 0) {
    core.warning(
      `The job left process(es) that did not end within ${END_WITHIN_MS / 1000}s of being killed: ${left.running.join(', ')}`
    )
  }
  if (left.unread.length > 0) {
    core.warning(
      `The environment of these process(es) could not be read, so whether they are the job's is not known: ${left.unread.join(', ')}`
    )
  }
  const removed = await removeTemporary(job)
  if (removed.length > 0) {
    core.info(
      `Removed ${removed.length} entries the job left in ${job.temporary}: ${removed.slice(0, 20).join(', ')}${removed.length > 20 ? ', ...' : ''}`
    )
  }
}

/** The job this process keeps, when it was started as a keeper. */
export function keeperOf(): {job: Job; worker: Worker} | undefined {
  const stated = process.env[KEEPER]
  return stated ? JSON.parse(stated) : undefined
}

/**
 * Wait for the job's worker to end, then end what the job left. A process
 * found by the folder it works in is the job's only when it started before
 * the worker was last seen, since the runner's next job works in the same
 * folders.
 */
export async function keep(job: Job, worker: Worker): Promise<void> {
  let seen = ticksSinceBoot()
  for (;;) {
    const now = ticksSinceBoot()
    const found = readProcess(worker.pid)
    if (found?.startedAt !== worker.startedAt || found.state === 'Z') {
      break
    }
    seen = now
    await sleep(1000)
  }
  await endProcesses(job, seen)
  await removeTemporary(job)
}

/**
 * Start the keeper: in a session of its own, in no folder of the job, and
 * without the runner's tracking id, so the runner's clean-up of a job leaves
 * it to finish.
 */
function startKeeper(job: Job, worker: Worker): void {
  const env: Record<string, string | undefined> = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    [KEEPER]: JSON.stringify({
      job,
      worker: {pid: worker.pid, startedAt: worker.startedAt}
    })
  }
  const keeper = spawn(process.execPath, [process.argv[1]], {
    cwd: '/',
    detached: true,
    env,
    stdio: 'ignore'
  })
  keeper.on('error', error =>
    core.warning(`The job's keeper did not start: ${error.message}`)
  )
  keeper.unref()
}

/**
 * End every process of the job, looking again until none is found: a process
 * that is still alive while the others are being ended can start another.
 * `until` bounds, in clock ticks since boot, when a process found by its
 * folder started.
 */
export async function endProcesses(job: Job, until?: number): Promise<Left> {
  const ended = new Map<string, string>()
  const unread = new Map<string, Process>()
  const deadline = Date.now() + END_WITHIN_MS
  let clear = 0
  for (;;) {
    const found = await processesOf(job, until ?? Infinity, unread)
    const before = ended.size
    for (const one of found) {
      if (readProcess(one.pid)?.startedAt !== one.startedAt) {
        continue
      }
      try {
        process.kill(one.pid, 'SIGKILL')
        ended.set(keyOf(one), `${one.name} (${one.pid})`)
      } catch {
        // It ended by itself, or it is another user's.
      }
    }
    clear = found.length === 0 ? clear + 1 : 0
    if (clear === 2 || Date.now() > deadline) {
      for (const one of found) {
        ended.delete(keyOf(one))
      }
      return {
        ended: [...ended.values()],
        running: found.map(p => `${p.name} (${p.pid}, state ${p.state})`),
        unread: [...unread.values()]
          .filter(p => readProcess(p.pid)?.startedAt === p.startedAt)
          .map(p => `${p.name} (${p.pid}, state ${p.state})`)
      }
    }
    if (ended.size === before) {
      await sleep(100)
    }
  }
}

/**
 * The processes of the job that run now, other than this one and the ones it
 * runs under: those whose program or working folder is in the job's folders,
 * those that carry the runner's id for the job, and all that these started.
 *
 * Reading a process's command line or environment waits on a lock of that
 * process, which one stuck in a driver may never give, so no command line is
 * read, and environments are read by a process that is given up on. A
 * process given up on goes into `unread` and is not read again.
 */
async function processesOf(
  job: Job,
  until: number,
  unread: Map<string, Process>
): Promise<Process[]> {
  const all = listProcesses()
  const own = new Set<number>()
  for (
    let at = all.get(process.pid);
    at && !own.has(at.pid);
    at = all.get(at.parent)
  ) {
    own.add(at.pid)
  }

  const candidates = [...all.values()].filter(
    p => !own.has(p.pid) && p.state !== 'Z' && p.startedAt >= job.startedAt
  )
  const found = new Map<number, Process>()
  const rest: Process[] = []
  for (const one of candidates) {
    if (one.startedAt <= until && worksIn(one.pid, job.folders)) {
      found.set(one.pid, one)
    } else if (!unread.has(keyOf(one))) {
      rest.push(one)
    }
  }
  const {carrying, silent} = await carryingId(job.trackingId, rest)
  for (const one of carrying) {
    found.set(one.pid, one)
  }
  for (const one of silent) {
    unread.set(keyOf(one), one)
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const one of candidates) {
      if (!found.has(one.pid) && found.has(one.parent)) {
        found.set(one.pid, one)
        grew = true
      }
    }
  }
  return [...found.values()]
}

/** Names one process: a process id is used again once its process ended. */
function keyOf(one: Process): string {
  return `${one.pid} ${one.startedAt}`
}

/** Whether the process's working folder or program is in one of `folders`. */
function worksIn(pid: number, folders: string[]): boolean {
  return ['cwd', 'exe'].some(link => {
    let target: string
    try {
      target = fs.readlinkSync(`/proc/${pid}/${link}`)
    } catch {
      return false
    }
    return folders.some(
      folder => target === folder || target.startsWith(`${folder}/`)
    )
  })
}

/**
 * Which of `processes` carry the runner's id for the job in their
 * environment, and which gave no answer.
 */
async function carryingId(
  trackingId: string,
  processes: Process[]
): Promise<{carrying: Process[]; silent: Process[]}> {
  if (!trackingId) {
    return {carrying: [], silent: []}
  }
  const uid = process.getuid?.()
  const ours = processes.filter(one => {
    try {
      return uid === 0 || fs.statSync(`/proc/${one.pid}`).uid === uid
    } catch {
      return false
    }
  })
  const entry = `${TRACKING}=${trackingId}`
  const together = await environmentsHolding(entry, ours)
  if (together) {
    return {carrying: together, silent: []}
  }
  const carrying: Process[] = []
  const silent: Process[] = []
  await Promise.all(
    ours.map(async one => {
      const answer = await environmentsHolding(entry, [one])
      if (answer) {
        carrying.push(...answer)
      } else {
        silent.push(one)
      }
    })
  )
  return {carrying, silent}
}

/**
 * Those of `processes` whose environment holds `entry`, or undefined when the
 * read was given up.
 */
async function environmentsHolding(
  entry: string,
  processes: Process[]
): Promise<Process[] | undefined> {
  if (processes.length === 0) {
    return []
  }
  return new Promise(resolve => {
    const files = processes.map(one => `/proc/${one.pid}/environ`)
    const reader = spawn('grep', ['-slzxF', '-e', entry, '--', ...files], {
      cwd: '/',
      env: {PATH: process.env['PATH']},
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let names = ''
    const settle = (answer: Process[] | undefined): void => {
      clearTimeout(limit)
      resolve(answer)
    }
    const limit = setTimeout(() => {
      reader.kill('SIGKILL')
      reader.stdout.destroy()
      reader.unref()
      settle(undefined)
    }, READ_WITHIN_MS)
    reader.stdout.on('data', data => (names += data))
    reader.on('error', () => settle(undefined))
    reader.on('close', () => {
      const held = new Set(names.split('\n'))
      settle(processes.filter(one => held.has(`/proc/${one.pid}/environ`)))
    })
  })
}

/** Every process of the host, by id; empty on a host without /proc. */
function listProcesses(): Map<number, Process> {
  const all = new Map<number, Process>()
  let names: string[] = []
  try {
    names = fs.readdirSync('/proc')
  } catch {
    // A host without /proc: the runner's own clean-up is what ends a job.
  }
  for (const name of names) {
    const one = /^\d+$/.test(name) ? readProcess(Number(name)) : undefined
    if (one) {
      all.set(one.pid, one)
    }
  }
  return all
}

/** The process `pid`, or undefined when there is none. */
export function readProcess(pid: number): Process | undefined {
  let stat: string
  try {
    stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return undefined
  }
  // `<pid> (<name>) <state> <parent> ...`, and a name may hold parentheses.
  const nameEnd = stat.lastIndexOf(')')
  const fields = stat.slice(nameEnd + 2).split(' ')
  return {
    pid,
    name: stat.slice(stat.indexOf('(') + 1, nameEnd),
    state: fields[0],
    parent: Number(fields[1]),
    startedAt: Number(fields[19])
  }
}

function ticksSinceBoot(): number {
  const uptime = fs.readFileSync('/proc/uptime', 'utf8')
  return Math.floor(Number(uptime.split(' ')[0]) * TICKS)
}

function realPath(folder: string): string {
  try {
    return fs.realpathSync(folder)
  } catch {
    return folder
  }
}

function identityOf(folder: string): string | undefined {
  try {
    const stat = fs.lstatSync(folder)
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * Make the job's temporary folder at `temporary`, empty and this user's. A
 * folder that stands there is one the runner could not remove: a job that ran
 * in a container writes as root, and one whose runner died gave nothing back.
 */
async function makeTemporary(temporary: string): Promise<void> {
  const standing = identityOf(temporary)
  if (standing !== undefined) {
    await removeTemporary({temporary, identity: standing})
  }
  await fs.promises.mkdir(temporary, {recursive: true})
}

/**
 * Remove a job's temporary folder, folders whose mode refuses it and entries
 * of another user included. Returns the names it held.
 *
 * It is renamed first, which the folder around it allows whoever owns this
 * one. So its path is free for the next job from here on, whatever refuses to
 * be removed, and the removal takes nothing that job puts at the path.
 */
async function removeTemporary(
  job: Pick<Job, 'temporary' | 'identity'>
): Promise<string[]> {
  if (identityOf(job.temporary) !== job.identity) {
    return []
  }
  const aside = `${job.temporary}-${process.pid}-${Date.now()}`
  await fs.promises.rename(job.temporary, aside)
  let names: string[] = []
  const remove = async (): Promise<unknown> => {
    try {
      await fs.promises.rm(aside, {recursive: true, force: true})
      return undefined
    } catch (error) {
      return error
    }
  }
  try {
    names = await fs.promises.readdir(aside)
  } catch {
    // The removal below states what refuses it.
  }
  let refused = await remove()
  if (refused) {
    await openFolders(aside)
    refused = await remove()
  }
  if (refused && (await restoreOwnership(aside))) {
    await openFolders(aside)
    refused = await remove()
  }
  if (refused) {
    core.warning(
      `The temporary folder of a job could not be removed: ${(refused as any)?.message ?? refused}`
    )
  }
  return names
}

/** Give this user every right on each folder under `folder` that it owns. */
async function openFolders(folder: string): Promise<void> {
  await fs.promises.chmod(folder, 0o700).catch(() => undefined)
  const entries = await fs.promises
    .readdir(folder, {withFileTypes: true})
    .catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await openFolders(path.join(folder, entry.name))
    }
  }
}
