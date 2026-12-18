import * as assert from 'assert'
import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as fs from 'fs'
import * as fsHelper from './fs-helper'
import * as io from '@actions/io'
import * as path from 'path'
import {IGitCommandManager} from './git-command-manager'

/**
 * How much the `.git` of a repository kept from an earlier job holds before
 * the checkout recreates the repository.
 */
export interface KeptRepositoryBounds {
  /** The most pack files, the submodules' stores included. */
  maxPacks: number

  /** The most mebibytes, the submodules' stores included. */
  maxMiB: number
}

export async function prepareExistingDirectory(
  git: IGitCommandManager | undefined,
  repositoryPath: string,
  repositoryUrl: string,
  clean: boolean,
  ref: string,
  bounds: KeptRepositoryBounds
): Promise<void> {
  assert.ok(repositoryPath, 'Expected repositoryPath to be defined')
  assert.ok(repositoryUrl, 'Expected repositoryUrl to be defined')

  // Indicates whether to delete the directory contents
  let remove = false

  // Check whether using git or REST API
  if (!git) {
    remove = true
  }
  // Fetch URL does not match
  else if (
    !fsHelper.directoryExistsSync(path.join(repositoryPath, '.git')) ||
    repositoryUrl !== (await git.tryGetFetchUrl())
  ) {
    remove = true
  } else if (passesBounds(repositoryPath, bounds)) {
    remove = true
  } else {
    await removeAbandonedLockFiles(repositoryPath)

    try {
      core.startGroup('Removing previously created refs, to avoid conflicts')
      // Checkout detached HEAD
      if (!(await git.isDetached())) {
        await git.checkoutDetach()
      }

      // Remove all refs/heads/*
      let branches = await git.branchList(false)
      for (const branch of branches) {
        await git.branchDelete(false, branch)
      }

      // Remove any conflicting refs/remotes/origin/*
      // Example 1: Consider ref is refs/heads/foo and previously fetched refs/remotes/origin/foo/bar
      // Example 2: Consider ref is refs/heads/foo/bar and previously fetched refs/remotes/origin/foo
      if (ref) {
        ref = ref.startsWith('refs/') ? ref : `refs/heads/${ref}`
        if (ref.startsWith('refs/heads/')) {
          const upperName1 = ref.toUpperCase().substr('REFS/HEADS/'.length)
          const upperName1Slash = `${upperName1}/`
          branches = await git.branchList(true)
          for (const branch of branches) {
            const upperName2 = branch.substr('origin/'.length).toUpperCase()
            const upperName2Slash = `${upperName2}/`
            if (
              upperName1.startsWith(upperName2Slash) ||
              upperName2.startsWith(upperName1Slash)
            ) {
              await git.branchDelete(true, branch)
            }
          }
        }
      }
      core.endGroup()

      // Check for submodules and delete any existing files if submodules are present
      if (!(await git.submoduleStatus())) {
        remove = true
        core.info('Bad Submodules found, removing existing files')
      }

      // Clean
      if (clean) {
        core.startGroup('Cleaning the repository')
        let cleaned = await git.tryClean()
        if (!cleaned && (await restoreOwnership(repositoryPath))) {
          cleaned = await git.tryClean()
        }
        if (!cleaned) {
          core.debug(
            `The clean command failed. This might be caused by: 1) path too long, 2) permission issue, or 3) file in use. For further investigation, manually run 'git clean -ffdx' on the directory '${repositoryPath}'.`
          )
          remove = true
        } else if (!(await git.tryReset())) {
          remove = true
        }
        core.endGroup()

        if (remove) {
          core.warning(
            `Unable to clean or reset the repository. The repository will be recreated instead.`
          )
        }
      }
    } catch (error) {
      core.warning(
        `Unable to prepare the existing repository. The repository will be recreated instead.`
      )
      remove = true
    }
  }

  if (remove) {
    await removeDirectoryContents(repositoryPath)
  }
}

/**
 * What the `.git` of a repository holds: its pack files, and the bytes of
 * every file in it, the submodules' stores under `.git/modules` included.
 */
export interface GitDirectoryFootprint {
  packs: number
  bytes: number
}

/**
 * Answers whether the `.git` of the repository kept at `repositoryPath`
 * holds more than `bounds` allows, and states what it holds when it does.
 *
 * A runner that keeps its work directory keeps the repository's object store
 * with it, and every fetch a job runs there adds to it: the checkout's own
 * fetch adds a pack holding the whole tree of a shallow commit, a later step's
 * fetch of more history or of tags adds another, an interrupted fetch leaves
 * its `tmp_pack_*` file, a partial clone adds a pack for each object it
 * fetches as a command reads it, and the refs and reflog entries each job
 * leaves keep every earlier commit's objects reachable. The checkout turns
 * off git's automatic garbage collection, so the store grows with every job.
 * A store past the bounds is recreated: a fresh repository holds what this
 * job's fetch brings and nothing an earlier job left.
 *
 * A live git process running in the repository keeps the repository as it
 * is, with a warning naming the process, since recreating it would delete the
 * store from under that process.
 */
export function passesBounds(
  repositoryPath: string,
  bounds: KeptRepositoryBounds
): boolean {
  const footprint = measureGitDirectory(path.join(repositoryPath, '.git'))
  const mib = footprint.bytes / (1024 * 1024)
  const past: string[] = []
  if (footprint.packs > bounds.maxPacks) {
    past.push(`more than ${bounds.maxPacks} packs`)
  }
  if (mib > bounds.maxMiB) {
    past.push(`more than ${bounds.maxMiB} MiB`)
  }
  if (past.length === 0) {
    return false
  }
  const held = `The repository kept from an earlier job holds ${footprint.packs} packs and ${mib.toFixed(1)} MiB in its .git, ${past.join(' and ')}`
  const gitProcess = findGitProcessIn(repositoryPath)
  if (gitProcess) {
    core.warning(
      `${held}. ${gitProcess} runs in it, so the checkout keeps the repository as it is.`
    )
    return false
  }
  core.info(`${held}. The repository will be recreated.`)
  return true
}

/**
 * Counts the pack files under `gitDir` and the bytes of every file there,
 * without following a symbolic link. A store can hold tens of thousands of
 * files, so the directory is read synchronously, as one awaited read per
 * file costs a round trip through the thread pool.
 */
export function measureGitDirectory(gitDir: string): GitDirectoryFootprint {
  const footprint: GitDirectoryFootprint = {packs: 0, bytes: 0}
  const pending: string[] = [gitDir]
  while (pending.length > 0) {
    const dir = pending.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      continue
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        pending.push(entryPath)
        continue
      }
      try {
        footprint.bytes += fs.lstatSync(entryPath).size
      } catch {
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.pack')) {
        footprint.packs++
      }
    }
  }
  return footprint
}

/**
 * Deletes the contents of the directory at `repositoryPath`. The directory
 * itself stays, since it might be the current working directory.
 */
export async function removeDirectoryContents(
  repositoryPath: string
): Promise<void> {
  core.info(`Deleting the contents of '${repositoryPath}'`)
  try {
    await removeEntries(repositoryPath)
  } catch (error) {
    if (!(await restoreOwnership(repositoryPath))) {
      throw error
    }
    await removeEntries(repositoryPath)
  }
}

async function removeEntries(repositoryPath: string): Promise<void> {
  for (const file of await fs.promises.readdir(repositoryPath)) {
    await io.rmRF(path.join(repositoryPath, file))
  }
}

/**
 * Returns to the job's user every entry under `repositoryPath` that another
 * user owns, and answers whether it did.
 *
 * A runner that keeps its work directory between jobs gives the next job
 * whatever the last one left there. A job that runs in a container runs as
 * the container's user, root unless the image names another, and the files
 * it writes into the work directory stay that user's. Such a job returns
 * them to the runner's user as its last step, and a job that never reaches
 * that step (the runner lost, the job stopped at its time limit) leaves
 * them: the next job's user can remove no entry inside a directory another
 * user owns, so the clean fails and so does the removal of the directory's
 * contents, and every job the runner takes fails at its checkout.
 *
 * The entries go back through `sudo -n chown`, which needs no password on
 * the runners that keep their work directory. A job running as root, a host
 * without user IDs, a directory holding no entry of another user and a
 * `sudo` that refuses each answer false, the last with a warning naming the
 * entry found.
 */
export async function restoreOwnership(
  repositoryPath: string
): Promise<boolean> {
  if (
    process.platform === 'win32' ||
    typeof process.getuid !== 'function' ||
    typeof process.getgid !== 'function'
  ) {
    return false
  }
  const uid = process.getuid()
  const gid = process.getgid()
  if (uid === 0) {
    return false
  }
  const found = await exec.getExecOutput(
    'find',
    ['-P', repositoryPath, '-xdev', '!', '-user', `${uid}`, '-print', '-quit'],
    {ignoreReturnCode: true, silent: true}
  )
  const foreign = found.stdout.trim()
  if (!foreign) {
    return false
  }
  const owner = `${uid}:${gid}`
  const chown = await exec.getExecOutput(
    'sudo',
    ['-n', 'chown', '-R', '--no-dereference', owner, repositoryPath],
    {ignoreReturnCode: true, silent: true}
  )
  if (chown.exitCode !== 0) {
    core.warning(
      `'${foreign}' belongs to another user, and its ownership could not be returned to ${owner}: ${chown.stderr.trim()}`
    )
    return false
  }
  core.info(
    `Returned the entries of '${repositoryPath}' to ${owner}: '${foreign}' and others belonged to another user, as a job that ran as that user and never reached its last step leaves them`
  )
  return true
}

/**
 * Deletes every git lock file in the repository at `repositoryPath`, and in
 * the repositories of its submodules under `.git/modules`, that no live
 * process holds.
 *
 * Git takes a lock by creating `<file>.lock` and removes it when the command
 * ends. A git process killed mid-command, as a canceled job's orphaned git is,
 * leaves the lock behind, and every later git command that takes the same
 * lock fails with "File exists". On a runner that keeps its work directory
 * between jobs, that one lock fails every job the runner takes afterwards.
 *
 * A lock is held while a live process has the lock file open or a live git
 * process runs in the repository. A held lock stays and the checkout fails,
 * naming the process: every git command the checkout runs would fail on the
 * lock, and recreating the repository, the checkout's answer to a failed
 * clean, would delete it from under that process. The processes are read
 * from /proc; on a host without one, the runner giving one job at a time the
 * work directory decides that a lock present as the job starts is abandoned.
 */
export async function removeAbandonedLockFiles(
  repositoryPath: string
): Promise<void> {
  const lockPaths = await findLockFiles(path.join(repositoryPath, '.git'))
  if (lockPaths.length === 0) {
    return
  }
  const holders = findLockHolders(lockPaths, repositoryPath)
  for (const lockPath of lockPaths) {
    if (holders.has(lockPath)) {
      continue
    }
    try {
      await io.rmRF(lockPath)
      core.info(`Removed the abandoned git lock '${lockPath}'`)
    } catch (error) {
      core.debug(
        `Unable to delete '${lockPath}'. ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  if (holders.size > 0) {
    const held = [...holders]
      .map(([lockPath, holder]) => `'${lockPath}' is held by ${holder}`)
      .join('; ')
    throw new Error(
      `A live process holds a git lock of the repository '${repositoryPath}': ${held}. The checkout leaves the repository to it.`
    )
  }
}

/**
 * The `*.lock` files under a git directory, skipping the object stores,
 * which hold no lock files and can be very large.
 */
export async function findLockFiles(gitDir: string): Promise<string[]> {
  const found: string[] = []
  const pending: string[] = [gitDir]
  while (pending.length > 0) {
    const dir = pending.pop() as string
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, {withFileTypes: true})
    } catch {
      continue
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'objects' && entry.name !== 'lfs') {
          pending.push(entryPath)
        }
      } else if (entry.name.endsWith('.lock')) {
        found.push(entryPath)
      }
    }
  }
  return found.sort()
}

/**
 * Which of `lockPaths` a live process holds, mapped to a description of that
 * process: a git process whose working directory is inside `repositoryPath`,
 * which holds every lock of the repository for as long as it runs, or else a
 * process with the lock file open. Empty on a host without /proc.
 *
 * /proc is read synchronously: a scan of every process's descriptors is tens
 * of thousands of reads on a busy host, and each one awaited separately costs
 * a round trip through the thread pool.
 */
function findLockHolders(
  lockPaths: string[],
  repositoryPath: string
): Map<string, string> {
  const holders = new Map<string, string>()
  const pids = readPids()
  if (pids === undefined) {
    return holders
  }
  const inRepository = findGitProcessIn(repositoryPath, pids)
  if (inRepository) {
    for (const lockPath of lockPaths) {
      holders.set(lockPath, `${inRepository}, running in the repository`)
    }
    return holders
  }
  const wanted = new Map<string, string>()
  // The kernel names an open file by its real path.
  for (const lockPath of lockPaths) {
    wanted.set(realPathOf(lockPath), lockPath)
  }
  for (const pid of pids) {
    const procDir = path.join('/proc', pid)
    let fds: string[]
    try {
      fds = fs.readdirSync(path.join(procDir, 'fd'))
    } catch {
      // The process ended or belongs to another user.
      continue
    }
    for (const fd of fds) {
      const target = readLink(path.join(procDir, 'fd', fd))
      const lockPath = target === undefined ? undefined : wanted.get(target)
      if (lockPath) {
        holders.set(lockPath, `process ${pid} (${readProcName(procDir)})`)
      }
    }
  }
  return holders
}

/** The ids of every process but this one, or undefined without /proc. */
function readPids(): string[] | undefined {
  try {
    return fs
      .readdirSync('/proc')
      .filter(name => /^[0-9]+$/.test(name) && name !== `${process.pid}`)
  } catch {
    return undefined
  }
}

/**
 * A live git process whose working directory is inside `repositoryPath`,
 * described as `process <pid> (<name>)`, or undefined when none runs there
 * or the host has no /proc.
 */
export function findGitProcessIn(
  repositoryPath: string,
  pids: string[] | undefined = readPids()
): string | undefined {
  if (pids === undefined) {
    return undefined
  }
  // The kernel names a working directory by its real path.
  const repository = realPathOf(repositoryPath)
  for (const pid of pids) {
    const procDir = path.join('/proc', pid)
    const name = readProcName(procDir)
    if (name !== 'git' && !name.startsWith('git-')) {
      continue
    }
    const cwd = readLink(path.join(procDir, 'cwd'))
    if (
      cwd !== undefined &&
      (cwd === repository || cwd.startsWith(`${repository}${path.sep}`))
    ) {
      return `process ${pid} (${name})`
    }
  }
  return undefined
}

/** A process's command name, or `unknown` once it has ended. */
function readProcName(procDir: string): string {
  try {
    return fs.readFileSync(path.join(procDir, 'comm'), 'utf8').trim()
  } catch {
    return 'unknown'
  }
}

/** The target of a /proc link, or undefined once it is gone or unreadable. */
function readLink(linkPath: string): string | undefined {
  try {
    return fs.readlinkSync(linkPath)
  } catch {
    return undefined
  }
}

function realPathOf(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return path.resolve(filePath)
  }
}
