import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as fs from 'fs'
import * as gitDirectoryHelper from '../lib/git-directory-helper'
import * as io from '@actions/io'
import * as path from 'path'
import {execFileSync, spawn} from 'child_process'
import {IGitCommandManager} from '../lib/git-command-manager'

const testWorkspace = path.join(__dirname, '_temp', 'git-directory-helper')
let repositoryPath: string
let repositoryUrl: string
let clean: boolean
let ref: string
let bounds: gitDirectoryHelper.KeptRepositoryBounds
let git: IGitCommandManager
const unremovable: string[] = []

describe('git-directory-helper tests', () => {
  beforeAll(async () => {
    // Clear test workspace
    await io.rmRF(testWorkspace)
  })

  beforeEach(() => {
    // Mock error/warning/info/debug
    jest.spyOn(core, 'error').mockImplementation(jest.fn())
    jest.spyOn(core, 'warning').mockImplementation(jest.fn())
    jest.spyOn(core, 'info').mockImplementation(jest.fn())
    jest.spyOn(core, 'debug').mockImplementation(jest.fn())
  })

  afterEach(async () => {
    // Unregister mocks
    jest.restoreAllMocks()
    // Give back what a test left unremovable, so a failed test does not keep
    // the next run from clearing the workspace.
    for (const directory of unremovable.splice(0)) {
      await fs.promises.chmod(directory, 0o755).catch(() => undefined)
    }
  })

  const cleansWhenCleanTrue = 'cleans when clean true'
  it(cleansWhenCleanTrue, async () => {
    // Arrange
    await setup(cleansWhenCleanTrue)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.tryClean).toHaveBeenCalled()
    expect(git.tryReset).toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })

  const checkoutDetachWhenNotDetached = 'checkout detach when not detached'
  it(checkoutDetachWhenNotDetached, async () => {
    // Arrange
    await setup(checkoutDetachWhenNotDetached)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.checkoutDetach).toHaveBeenCalled()
  })

  const doesNotCheckoutDetachWhenNotAlreadyDetached =
    'does not checkout detach when already detached'
  it(doesNotCheckoutDetachWhenNotAlreadyDetached, async () => {
    // Arrange
    await setup(doesNotCheckoutDetachWhenNotAlreadyDetached)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const mockIsDetached = git.isDetached as jest.Mock<any, any>
    mockIsDetached.mockImplementation(async () => {
      return true
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.checkoutDetach).not.toHaveBeenCalled()
  })

  const doesNotCleanWhenCleanFalse = 'does not clean when clean false'
  it(doesNotCleanWhenCleanFalse, async () => {
    // Arrange
    await setup(doesNotCleanWhenCleanFalse)
    clean = false
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.isDetached).toHaveBeenCalled()
    expect(git.branchList).toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
    expect(git.tryClean).not.toHaveBeenCalled()
    expect(git.tryReset).not.toHaveBeenCalled()
  })

  const removesContentsWhenCleanFails = 'removes contents when clean fails'
  it(removesContentsWhenCleanFails, async () => {
    // Arrange
    await setup(removesContentsWhenCleanFails)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    let mockTryClean = git.tryClean as jest.Mock<any, any>
    mockTryClean.mockImplementation(async () => {
      return false
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(git.tryClean).toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalled()
    expect(git.tryReset).not.toHaveBeenCalled()
  })

  // OrigoZero/zero#30307: a container job running as root stopped at its
  // time limit before its last step returned the work directory to the
  // runner's user, and the next job's clean could not remove the files it
  // left under `.builtin-pulls/`. The clean succeeds once their ownership is
  // back, and the repository is kept.
  const restoresOwnershipWhenCleanFails =
    'restores ownership and keeps the repository when the clean meets entries of another user'
  it(restoresOwnershipWhenCleanFails, async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    // Arrange
    await setup(restoresOwnershipWhenCleanFails)
    const pulls = path.join(
      repositoryPath,
      '.builtin-pulls',
      '01M57A5DRPW71XR0J9HG6TD7VX'
    )
    const foreign = await leaveUnremovable(
      pulls,
      path.join('globals.module', 'init.luau')
    )
    const mockTryClean = git.tryClean as jest.Mock<any, any>
    mockTryClean.mockImplementation(async () => {
      // git clean fails while any entry it removes stays.
      try {
        await io.rmRF(path.join(repositoryPath, '.builtin-pulls'))
        return true
      } catch {
        return false
      }
    })
    const calls = mockOwnershipReturn(foreign)

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    expect(calls).toEqual([
      [
        'find',
        [
          '-P',
          repositoryPath,
          '-xdev',
          '!',
          '-user',
          `${process.getuid?.()}`,
          '-print',
          '-quit'
        ]
      ],
      [
        'sudo',
        [
          '-n',
          'chown',
          '-R',
          '--no-dereference',
          `${process.getuid?.()}:${process.getgid?.()}`,
          repositoryPath
        ]
      ]
    ])
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git'])
    expect(git.tryClean).toHaveBeenCalledTimes(2)
    expect(git.tryReset).toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
  })

  // OrigoZero/zero#26199: a container job running as root lost its runner
  // part way, so it never returned the work directory to the runner's user,
  // and the next job's removal of the directory's contents failed on
  // `rmdir crates/zero_renderer/data/cache`. The removal succeeds once their
  // ownership is back.
  const restoresOwnershipWhenRemovalFails =
    'restores ownership and removes the contents when the removal meets entries of another user'
  it(restoresOwnershipWhenRemovalFails, async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    // Arrange
    await setup(restoresOwnershipWhenRemovalFails)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const foreign = await leaveUnremovable(
      path.join(repositoryPath, 'crates', 'zero_renderer', 'data', 'cache'),
      'pipeline.bin'
    )
    const calls = mockOwnershipReturn(foreign)

    // Act
    await gitDirectoryHelper.removeDirectoryContents(repositoryPath)

    // Assert
    expect(calls.map(([command]) => command)).toEqual(['find', 'sudo'])
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
  })

  const keepsTheFailureWhenOwnershipCannotBeReturned =
    'fails naming the entry when its ownership cannot be returned'
  it(keepsTheFailureWhenOwnershipCannotBeReturned, async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    // Arrange
    await setup(keepsTheFailureWhenOwnershipCannotBeReturned)
    const foreign = await leaveUnremovable(
      path.join(repositoryPath, 'luau-native-build'),
      'libLuau.VM.a'
    )
    jest
      .spyOn(exec, 'getExecOutput')
      .mockImplementation(async (command: string) =>
        command === 'find'
          ? {exitCode: 0, stdout: `${foreign}\n`, stderr: ''}
          : {exitCode: 1, stdout: '', stderr: 'sudo: a password is required'}
      )

    // Act
    let failure: unknown
    try {
      await gitDirectoryHelper.removeDirectoryContents(repositoryPath)
    } catch (error) {
      failure = error
    }

    // Assert
    expect(String(failure)).toMatch(/EACCES/)
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(`'${foreign}' belongs to another user`)
    )
  })

  const doesNotRestoreOwnershipOfItsOwnEntries =
    "returns no ownership when every entry is the job user's"
  it(doesNotRestoreOwnershipOfItsOwnEntries, async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return
    }
    // Arrange
    await setup(doesNotRestoreOwnershipOfItsOwnEntries)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const getExecOutput = jest.spyOn(exec, 'getExecOutput')

    // Act
    const restored = await gitDirectoryHelper.restoreOwnership(repositoryPath)

    // Assert
    expect(restored).toBe(false)
    expect(getExecOutput.mock.calls.map(([command]) => command)).toEqual([
      'find'
    ])
  })

  const removesContentsWhenDifferentRepositoryUrl =
    'removes contents when different repository url'
  it(removesContentsWhenDifferentRepositoryUrl, async () => {
    // Arrange
    await setup(removesContentsWhenDifferentRepositoryUrl)
    clean = false
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const differentRepositoryUrl =
      'https://github.com/my-different-org/my-different-repo'

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      differentRepositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(core.warning).not.toHaveBeenCalled()
    expect(git.isDetached).not.toHaveBeenCalled()
  })

  const removesContentsWhenNoGitDirectory =
    'removes contents when no git directory'
  it(removesContentsWhenNoGitDirectory, async () => {
    // Arrange
    await setup(removesContentsWhenNoGitDirectory)
    clean = false
    await io.rmRF(path.join(repositoryPath, '.git'))
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(core.warning).not.toHaveBeenCalled()
    expect(git.isDetached).not.toHaveBeenCalled()
  })

  const removesContentsWhenResetFails = 'removes contents when reset fails'
  it(removesContentsWhenResetFails, async () => {
    // Arrange
    await setup(removesContentsWhenResetFails)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    let mockTryReset = git.tryReset as jest.Mock<any, any>
    mockTryReset.mockImplementation(async () => {
      return false
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(git.tryClean).toHaveBeenCalled()
    expect(git.tryReset).toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalled()
  })

  const removesContentsWhenUndefinedGitCommandManager =
    'removes contents when undefined git command manager'
  it(removesContentsWhenUndefinedGitCommandManager, async () => {
    // Arrange
    await setup(removesContentsWhenUndefinedGitCommandManager)
    clean = false
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      undefined,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(core.warning).not.toHaveBeenCalled()
  })

  const removesLocalBranches = 'removes local branches'
  it(removesLocalBranches, async () => {
    // Arrange
    await setup(removesLocalBranches)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const mockBranchList = git.branchList as jest.Mock<any, any>
    mockBranchList.mockImplementation(async (remote: boolean) => {
      return remote ? [] : ['local-branch-1', 'local-branch-2']
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.branchDelete).toHaveBeenCalledWith(false, 'local-branch-1')
    expect(git.branchDelete).toHaveBeenCalledWith(false, 'local-branch-2')
  })

  const cleanWhenSubmoduleStatusIsFalse =
    'cleans when submodule status is false'

  it(cleanWhenSubmoduleStatusIsFalse, async () => {
    // Arrange
    await setup(cleanWhenSubmoduleStatusIsFalse)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    //mock bad submodule

    const submoduleStatus = git.submoduleStatus as jest.Mock<any, any>
    submoduleStatus.mockImplementation(async (remote: boolean) => {
      return false
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files).toHaveLength(0)
    expect(git.tryClean).toHaveBeenCalled()
  })

  const doesNotCleanWhenSubmoduleStatusIsTrue =
    'does not clean when submodule status is true'

  it(doesNotCleanWhenSubmoduleStatusIsTrue, async () => {
    // Arrange
    await setup(doesNotCleanWhenSubmoduleStatusIsTrue)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    const submoduleStatus = git.submoduleStatus as jest.Mock<any, any>
    submoduleStatus.mockImplementation(async (remote: boolean) => {
      return true
    })

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert

    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.tryClean).toHaveBeenCalled()
  })

  const removesLockFiles = 'removes lock files'
  it(removesLockFiles, async () => {
    // Arrange
    await setup(removesLockFiles)
    clean = false
    await fs.promises.writeFile(
      path.join(repositoryPath, '.git', 'index.lock'),
      ''
    )
    await fs.promises.writeFile(
      path.join(repositoryPath, '.git', 'shallow.lock'),
      ''
    )
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    let files = await fs.promises.readdir(path.join(repositoryPath, '.git'))
    expect(files).toHaveLength(0)
    files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.isDetached).toHaveBeenCalled()
    expect(git.branchList).toHaveBeenCalled()
    expect(core.warning).not.toHaveBeenCalled()
    expect(git.tryClean).not.toHaveBeenCalled()
    expect(git.tryReset).not.toHaveBeenCalled()
  })

  const removesEveryAbandonedLockFile = 'removes every abandoned lock file'
  it(removesEveryAbandonedLockFile, async () => {
    // Arrange: the locks a canceled `git sparse-checkout set`, `git config`,
    // `git update-ref` and a submodule fetch leave behind
    await setup(removesEveryAbandonedLockFile)
    clean = false
    const gitDir = path.join(repositoryPath, '.git')
    const abandoned = [
      path.join(gitDir, 'info', 'sparse-checkout.lock'),
      path.join(gitDir, 'config.lock'),
      path.join(gitDir, 'HEAD.lock'),
      path.join(gitDir, 'packed-refs.lock'),
      path.join(gitDir, 'refs', 'remotes', 'origin', 'main.lock'),
      path.join(gitDir, 'modules', 'third_party', 'dlss', 'shallow.lock'),
      path.join(gitDir, 'modules', 'third_party', 'dlss', 'index.lock')
    ]
    for (const lockPath of abandoned) {
      await fs.promises.mkdir(path.dirname(lockPath), {recursive: true})
      await fs.promises.writeFile(lockPath, '')
    }
    const kept = [
      path.join(gitDir, 'info', 'sparse-checkout'),
      path.join(gitDir, 'objects', 'pack', 'pack-1.keep')
    ]
    for (const keptPath of kept) {
      await fs.promises.mkdir(path.dirname(keptPath), {recursive: true})
      await fs.promises.writeFile(keptPath, '')
    }

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    for (const lockPath of abandoned) {
      expect(fs.existsSync(lockPath)).toBe(false)
    }
    for (const keptPath of kept) {
      expect(fs.existsSync(keptPath)).toBe(true)
    }
    expect(core.warning).not.toHaveBeenCalled()
  })

  // A lock's holder is read from /proc, which only a Linux host has.
  const itWithProc = fs.existsSync('/proc/self/fd') ? it : it.skip

  const keepsALockFileALiveProcessHolds =
    'keeps a lock file a live process holds'
  itWithProc(keepsALockFileALiveProcessHolds, async () => {
    // Arrange: a live process with the lock open, as a running git holds it
    await setup(keepsALockFileALiveProcessHolds)
    const held = path.join(
      repositoryPath,
      '.git',
      'info',
      'sparse-checkout.lock'
    )
    const abandoned = path.join(repositoryPath, '.git', 'config.lock')
    await fs.promises.mkdir(path.dirname(held), {recursive: true})
    await fs.promises.writeFile(held, '')
    await fs.promises.writeFile(abandoned, '')
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const holder = spawn(
      'sh',
      ['-c', 'exec 3<"$0"; echo ready; exec sleep 30', held],
      {
        stdio: ['ignore', 'pipe', 'ignore']
      }
    )
    await new Promise<void>(resolve =>
      holder.stdout.once('data', () => resolve())
    )

    try {
      // Act
      const prepared = gitDirectoryHelper.prepareExistingDirectory(
        git,
        repositoryPath,
        repositoryUrl,
        clean,
        ref,
        bounds
      )

      // Assert: the checkout stops, naming the lock and its holder, and
      // leaves the repository as it is
      await expect(prepared).rejects.toThrow(
        `'${held}' is held by process ${holder.pid} (sleep)`
      )
      expect(fs.existsSync(held)).toBe(true)
      expect(fs.existsSync(abandoned)).toBe(false)
      expect(fs.existsSync(path.join(repositoryPath, 'my-file'))).toBe(true)
      expect(git.isDetached).not.toHaveBeenCalled()
      expect(git.tryClean).not.toHaveBeenCalled()
    } finally {
      holder.kill('SIGKILL')
    }
  })

  const keepsEveryLockWhileGitRunsInTheRepository =
    'keeps every lock while git runs in the repository'
  itWithProc(keepsEveryLockWhileGitRunsInTheRepository, async () => {
    // Arrange: a live git process whose working directory is the repository
    await setup(keepsEveryLockWhileGitRunsInTheRepository)
    execFileSync('git', ['init', '--quiet', repositoryPath])
    const locks = [
      path.join(repositoryPath, '.git', 'info', 'sparse-checkout.lock'),
      path.join(repositoryPath, '.git', 'config.lock')
    ]
    await fs.promises.mkdir(path.join(repositoryPath, '.git', 'info'), {
      recursive: true
    })
    for (const lockPath of locks) {
      await fs.promises.writeFile(lockPath, '')
    }
    const running = spawn('git', ['hash-object', '--stdin'], {
      cwd: repositoryPath,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    const comm = path.join('/proc', `${running.pid}`, 'comm')
    while (
      !fs.existsSync(comm) ||
      fs.readFileSync(comm, 'utf8').trim() !== 'git'
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    try {
      // Act
      const prepared = gitDirectoryHelper.prepareExistingDirectory(
        git,
        repositoryPath,
        repositoryUrl,
        clean,
        ref,
        bounds
      )

      // Assert: every lock stays and the checkout stops, naming the process
      await expect(prepared).rejects.toThrow(
        `process ${running.pid} (git), running in the repository`
      )
      for (const lockPath of locks) {
        expect(fs.existsSync(lockPath)).toBe(true)
      }
      expect(git.isDetached).not.toHaveBeenCalled()
      expect(git.tryClean).not.toHaveBeenCalled()
    } finally {
      running.kill('SIGKILL')
    }
  })

  const recreatesPastThePackBound =
    'recreates a kept repository whose .git holds more packs than its bound, submodule stores included (OrigoZero/zero#35814)'
  it(recreatesPastThePackBound, async () => {
    // Arrange: two fetches' packs in the repository's store and two in a
    // submodule's, against a bound of three.
    await setup(recreatesPastThePackBound)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    writePacks(path.join(repositoryPath, '.git'), 2, 16)
    writePacks(path.join(repositoryPath, '.git', 'modules', 'luau'), 2, 16)
    bounds = {maxPacks: 3, maxMiB: 4096}

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    expect(await fs.promises.readdir(repositoryPath)).toEqual([])
    expect(git.tryClean).not.toHaveBeenCalled()
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'holds 4 packs and 0.0 MiB in its .git, more than 3 packs. The repository will be recreated.'
      )
    )
  })

  const keepsWithinThePackBound =
    'keeps a kept repository whose .git holds as many packs as its bound (OrigoZero/zero#35814)'
  it(keepsWithinThePackBound, async () => {
    // Arrange
    await setup(keepsWithinThePackBound)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    writePacks(path.join(repositoryPath, '.git'), 3, 16)
    bounds = {maxPacks: 3, maxMiB: 4096}

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    expect((await fs.promises.readdir(repositoryPath)).sort()).toEqual([
      '.git',
      'my-file'
    ])
    expect(git.tryClean).toHaveBeenCalled()
  })

  const recreatesPastTheByteBound =
    "recreates a kept repository whose .git holds more bytes than its bound, an interrupted fetch's tmp_pack included (OrigoZero/zero#35759)"
  it(recreatesPastTheByteBound, async () => {
    // Arrange: one pack of 768 KiB and an interrupted fetch's 512 KiB
    // tmp_pack, against a bound of 1 MiB.
    await setup(recreatesPastTheByteBound)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    writePacks(path.join(repositoryPath, '.git'), 1, 768 * 1024)
    writeInterruptedFetch(path.join(repositoryPath, '.git'), 512 * 1024)
    bounds = {maxPacks: 100, maxMiB: 1}

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    expect(await fs.promises.readdir(repositoryPath)).toEqual([])
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining(
        'holds 1 packs and 1.3 MiB in its .git, more than 1 MiB. The repository will be recreated.'
      )
    )
  })

  const keepsPastTheBoundForALiveGitProcess =
    'keeps a kept repository past its bound while a live git process runs in it (OrigoZero/zero#35759)'
  itWithProc(keepsPastTheBoundForALiveGitProcess, async () => {
    // Arrange: a git process runs in the repository, as an orphaned fetch
    // writing its tmp_pack does.
    await setup(keepsPastTheBoundForALiveGitProcess)
    execFileSync('git', ['init', '--quiet', repositoryPath])
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    writePacks(path.join(repositoryPath, '.git'), 1, 768 * 1024)
    writeInterruptedFetch(path.join(repositoryPath, '.git'), 512 * 1024)
    bounds = {maxPacks: 100, maxMiB: 1}
    const running = spawn('git', ['hash-object', '--stdin'], {
      cwd: repositoryPath,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    const comm = path.join('/proc', `${running.pid}`, 'comm')
    while (
      !fs.existsSync(comm) ||
      fs.readFileSync(comm, 'utf8').trim() !== 'git'
    ) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    try {
      // Act
      await gitDirectoryHelper.prepareExistingDirectory(
        git,
        repositoryPath,
        repositoryUrl,
        clean,
        ref,
        bounds
      )
    } finally {
      running.kill('SIGKILL')
    }

    // Assert
    expect((await fs.promises.readdir(repositoryPath)).sort()).toEqual([
      '.git',
      'my-file'
    ])
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining(
        `more than 1 MiB. process ${running.pid} (git) runs in it, so the checkout keeps the repository as it is.`
      )
    )
  })

  const removesAncestorRemoteBranch = 'removes ancestor remote branch'
  it(removesAncestorRemoteBranch, async () => {
    // Arrange
    await setup(removesAncestorRemoteBranch)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const mockBranchList = git.branchList as jest.Mock<any, any>
    mockBranchList.mockImplementation(async (remote: boolean) => {
      return remote ? ['origin/remote-branch-1', 'origin/remote-branch-2'] : []
    })
    ref = 'remote-branch-1/conflict'

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.branchDelete).toHaveBeenCalledTimes(1)
    expect(git.branchDelete).toHaveBeenCalledWith(
      true,
      'origin/remote-branch-1'
    )
  })

  const removesDescendantRemoteBranches = 'removes descendant remote branch'
  it(removesDescendantRemoteBranches, async () => {
    // Arrange
    await setup(removesDescendantRemoteBranches)
    await fs.promises.writeFile(path.join(repositoryPath, 'my-file'), '')
    const mockBranchList = git.branchList as jest.Mock<any, any>
    mockBranchList.mockImplementation(async (remote: boolean) => {
      return remote
        ? ['origin/remote-branch-1/conflict', 'origin/remote-branch-2']
        : []
    })
    ref = 'remote-branch-1'

    // Act
    await gitDirectoryHelper.prepareExistingDirectory(
      git,
      repositoryPath,
      repositoryUrl,
      clean,
      ref,
      bounds
    )

    // Assert
    const files = await fs.promises.readdir(repositoryPath)
    expect(files.sort()).toEqual(['.git', 'my-file'])
    expect(git.branchDelete).toHaveBeenCalledTimes(1)
    expect(git.branchDelete).toHaveBeenCalledWith(
      true,
      'origin/remote-branch-1/conflict'
    )
  })
})

/**
 * Writes `count` pack files of `bytes` bytes each, with their indexes, into
 * the object store of the git directory `gitDir`.
 */
function writePacks(gitDir: string, count: number, bytes: number): void {
  const packDir = path.join(gitDir, 'objects', 'pack')
  fs.mkdirSync(packDir, {recursive: true})
  for (let i = 0; i < count; i++) {
    const name = `pack-${i.toString(16).padStart(40, '0')}`
    fs.writeFileSync(path.join(packDir, `${name}.pack`), Buffer.alloc(bytes))
    fs.writeFileSync(path.join(packDir, `${name}.idx`), '')
  }
}

/**
 * Writes the `tmp_pack_*` file of `bytes` bytes a fetch interrupted while
 * receiving its pack leaves in the object store of the git directory
 * `gitDir`.
 */
function writeInterruptedFetch(gitDir: string, bytes: number): void {
  const packDir = path.join(gitDir, 'objects', 'pack')
  fs.mkdirSync(packDir, {recursive: true})
  fs.writeFileSync(path.join(packDir, 'tmp_pack_AbCdEf'), Buffer.alloc(bytes))
}

async function setup(testName: string): Promise<void> {
  testName = testName.replace(/[^a-zA-Z0-9_]+/g, '-')

  // Repository directory
  repositoryPath = path.join(testWorkspace, testName)
  await fs.promises.mkdir(path.join(repositoryPath, '.git'), {recursive: true})

  // Repository URL
  repositoryUrl = 'https://github.com/my-org/my-repo'

  // Clean
  clean = true

  // Ref
  ref = ''

  // Bounds of the kept repository
  bounds = {maxPacks: 100, maxMiB: 4096}

  // Git command manager
  git = {
    branchDelete: jest.fn(),
    branchExists: jest.fn(),
    branchList: jest.fn(async () => {
      return []
    }),
    disableSparseCheckout: jest.fn(),
    sparseCheckout: jest.fn(),
    sparseCheckoutNonConeMode: jest.fn(),
    checkout: jest.fn(),
    checkoutDetach: jest.fn(),
    config: jest.fn(),
    configExists: jest.fn(),
    fetch: jest.fn(),
    getDefaultBranch: jest.fn(),
    getWorkingDirectory: jest.fn(() => repositoryPath),
    indexEntries: jest.fn(async () => []),
    init: jest.fn(),
    isDetached: jest.fn(),
    lfsFetch: jest.fn(),
    lfsInstall: jest.fn(),
    log1: jest.fn(),
    remoteAdd: jest.fn(),
    removeEnvironmentVariable: jest.fn(),
    revParse: jest.fn(),
    setEnvironmentVariable: jest.fn(),
    shaExists: jest.fn(),
    submoduleForeach: jest.fn(),
    submoduleSync: jest.fn(),
    submoduleUpdate: jest.fn(),
    submoduleStatus: jest.fn(async () => {
      return true
    }),
    tagExists: jest.fn(),
    treeEntries: jest.fn(async () => []),
    tryClean: jest.fn(async () => {
      return true
    }),
    tryConfigUnset: jest.fn(),
    tryDisableAutomaticGarbageCollection: jest.fn(),
    tryGetFetchUrl: jest.fn(async () => {
      // Sanity check - this function shouldn't be called when the .git directory doesn't exist
      await fs.promises.stat(path.join(repositoryPath, '.git'))
      return repositoryUrl
    }),
    getSubmoduleConfigPaths: jest.fn(async () => {
      return []
    }),
    tryConfigUnsetValue: jest.fn(async () => {
      return true
    }),
    tryGetConfigValues: jest.fn(async () => {
      return []
    }),
    tryGetConfigKeys: jest.fn(async () => {
      return []
    }),
    tryReset: jest.fn(async () => {
      return true
    }),
    version: jest.fn()
  }
}

/**
 * Writes `file` under `directory` and takes the write permission off
 * `directory`, so the test's user can remove neither, the way a directory
 * another user owns stands to it. Returns `directory`.
 */
async function leaveUnremovable(
  directory: string,
  file: string
): Promise<string> {
  await fs.promises.mkdir(path.dirname(path.join(directory, file)), {
    recursive: true
  })
  await fs.promises.writeFile(path.join(directory, file), '')
  await fs.promises.chmod(directory, 0o555)
  unremovable.push(directory)
  return directory
}

/**
 * Answers the ownership check with `foreign` and the `sudo chown` by giving
 * `foreign` its write permission back, which is what the returned ownership
 * gives the job's user. Returns the calls made.
 */
function mockOwnershipReturn(foreign: string): [string, string[]][] {
  const calls: [string, string[]][] = []
  jest
    .spyOn(exec, 'getExecOutput')
    .mockImplementation(async (command: string, args?: string[]) => {
      calls.push([command, args || []])
      if (command === 'find') {
        return {exitCode: 0, stdout: `${foreign}\n`, stderr: ''}
      }
      await fs.promises.chmod(foreign, 0o755)
      return {exitCode: 0, stdout: '', stderr: ''}
    })
  return calls
}
