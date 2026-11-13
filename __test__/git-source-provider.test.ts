import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as gitSourceProvider from '../lib/git-source-provider'
import * as http from 'http'
import * as io from '@actions/io'
import * as path from 'path'
import {AddressInfo} from 'net'
import {execFileSync, spawn} from 'child_process'
import {IGitSourceSettings} from '../lib/git-source-settings'

const testWorkspace = path.join(__dirname, '_temp', 'git-source-provider')
const owner = 'owner'
const name = 'repo'
const submoduleName = 'sub'
// A failed fetch is tried three times, 10 to 20 s apart.
const gitTestTimeout = 120000

let server: http.Server
let serverUrl: string
let projectRoot: string
let authorPath: string
let repositoryPath: string
let originalRunnerTemp: string | undefined

describe('git-source-provider tests', () => {
  beforeAll(async () => {
    await io.rmRF(testWorkspace)
    projectRoot = path.join(testWorkspace, 'server')
    server = await startGitHttpServer(projectRoot)
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    // The submodule fetch configures its auth in a global git config the
    // checkout writes under RUNNER_TEMP.
    originalRunnerTemp = process.env['RUNNER_TEMP']
    process.env['RUNNER_TEMP'] = path.join(testWorkspace, 'runner-temp')
    await io.mkdirP(process.env['RUNNER_TEMP'])
  })

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve))
    if (originalRunnerTemp === undefined) {
      delete process.env['RUNNER_TEMP']
    } else {
      process.env['RUNNER_TEMP'] = originalRunnerTemp
    }
  })

  beforeEach(() => {
    jest.spyOn(core, 'error').mockImplementation(jest.fn())
    jest.spyOn(core, 'warning').mockImplementation(jest.fn())
    jest.spyOn(core, 'info').mockImplementation(jest.fn())
    jest.spyOn(core, 'debug').mockImplementation(jest.fn())
    jest.spyOn(core, 'startGroup').mockImplementation(jest.fn())
    jest.spyOn(core, 'endGroup').mockImplementation(jest.fn())
    jest.spyOn(core, 'saveState').mockImplementation(jest.fn())
    jest.spyOn(core, 'setOutput').mockImplementation(jest.fn())
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const indexNamesAnObjectNobodyServes =
    'recreates a kept repository whose index names an object the store lacks and the remote does not serve (OrigoZero/zero#25635)'
  it(
    indexNamesAnObjectNobodyServes,
    async () => {
      // A sparse checkout leaves dir-b/b.txt skip-worktree in a partial
      // clone, its blob never fetched.
      await setup(indexNamesAnObjectNobodyServes)
      const first = await commit({
        'dir-a/a.txt': 'a, first\n',
        'dir-b/b.txt': uniqueText('b')
      })
      await gitSourceProvider.getSource(settingsFor(first, ['dir-a']))
      expect(fs.existsSync(path.join(repositoryPath, 'dir-b', 'b.txt'))).toBe(
        false
      )

      // A bit flips in the index entry's object name as git writes the
      // index, so the index's own checksum holds.
      const blob = git(repositoryPath, 'rev-parse', `${first}:dir-b/b.txt`)
      const named = flipIndexEntryObjectName(repositoryPath, blob)
      expect(() =>
        git(path.join(projectRoot, owner, name), 'cat-file', '-e', named)
      ).toThrow()

      // The next job checks out the whole tree of a new commit.
      const second = await commit({'dir-a/a.txt': 'a, second\n'})
      await gitSourceProvider.getSource(settingsFor(second, undefined))

      await expectCheckedOut(second)
    },
    gitTestTimeout
  )

  const packHoldsACorruptObject =
    'recreates a kept repository whose pack holds a corrupt object read by the checkout (OrigoZero/zero#25433)'
  it(
    packHoldsACorruptObject,
    async () => {
      const first = await arrangeCorruptPack(packHoldsACorruptObject)

      // The job runs again at the same commit: the fetch brings nothing new,
      // and the checkout reads the corrupt blob.
      await gitSourceProvider.getSource(settingsFor(first, undefined))

      await expectCheckedOut(first)
    },
    gitTestTimeout
  )

  const packHoldsACorruptObjectTheFetchReads =
    'recreates a kept repository whose pack holds a corrupt object read by the fetch (OrigoZero/zero#25433)'
  it(
    packHoldsACorruptObjectTheFetchReads,
    async () => {
      await arrangeCorruptPack(packHoldsACorruptObjectTheFetchReads)

      // The next job checks out a new commit holding the same blob: the fetch
      // reads the corrupt copy as it stores the one it received.
      const second = await commit({'dir-a/a.txt': 'a, second\n'})
      await gitSourceProvider.getSource(settingsFor(second, undefined))

      await expectCheckedOut(second)
    },
    gitTestTimeout
  )

  const indexLacksAnEntryItsCacheTreeCounts =
    'recreates a kept repository whose index lacks an entry its cache-tree still counts (OrigoZero/zero#35444)'
  it(
    indexLacksAnEntryItsCacheTreeCounts,
    async () => {
      await setup(indexLacksAnEntryItsCacheTreeCounts)
      const first = await commit({
        'dir-a/a.txt': 'a, first\n',
        'dir-b/b.txt': uniqueText('b'),
        'dir-b/c.txt': uniqueText('c'),
        'dir-c.meta': uniqueText('dir-c.meta'),
        'dir-c/d.txt': uniqueText('d')
      })
      await gitSourceProvider.getSource(settingsFor(first, undefined))

      // The index loses dir-b/b.txt's entry and the file leaves the work
      // tree, while the cache-tree still states dir-b as the tree HEAD names
      // and still counts two entries in it, so it takes in dir-c.meta, the
      // entry that follows. git status reports dir-c.meta deleted and says
      // nothing of dir-b/b.txt, and git clean, git reset --hard and git
      // checkout --force trust the cache-tree and leave the file absent.
      dropIndexEntry(repositoryPath, 'dir-b/b.txt')
      fs.unlinkSync(path.join(repositoryPath, 'dir-b', 'b.txt'))
      expect(git(repositoryPath, 'status', '--porcelain')).not.toContain(
        'dir-b/b.txt'
      )
      expect(git(repositoryPath, 'ls-files', 'dir-b')).toBe('dir-b/c.txt')

      // The next job checks out a new commit that leaves dir-b as it was.
      const second = await commit({'dir-a/a.txt': 'a, second\n'})
      await gitSourceProvider.getSource(settingsFor(second, undefined))

      await expectCheckedOut(second)
      expect(git(repositoryPath, 'ls-files', 'dir-b')).toBe(
        'dir-b/b.txt\ndir-b/c.txt'
      )
    },
    gitTestTimeout
  )

  const indexNamesOtherBytesUnderItsCacheTree =
    'recreates a kept repository whose index names other bytes than HEAD under a cache-tree that says the directory matches HEAD (OrigoZero/zero#35444)'
  it(
    indexNamesOtherBytesUnderItsCacheTree,
    async () => {
      await setup(indexNamesOtherBytesUnderItsCacheTree)
      const first = await commit({
        'dir-a/a.txt': 'a, first\n',
        'dir-b/b.txt': uniqueText('b'),
        'dir-b/c.txt': uniqueText('c')
      })
      await gitSourceProvider.getSource(settingsFor(first, undefined))

      // dir-b/b.txt's entry names c.txt's blob, the file holds c.txt's bytes
      // and the entry's stat data is the file's, while the cache-tree still
      // states dir-b as the tree HEAD names: git status, git reset --hard and
      // git checkout --force trust the cache-tree and the stat data, report
      // nothing and leave c.txt's bytes at dir-b/b.txt.
      pointIndexEntryAt(repositoryPath, 'dir-b/b.txt', 'dir-b/c.txt')
      expect(git(repositoryPath, 'status', '--porcelain')).toBe('')
      expect(
        git(repositoryPath, 'ls-files', '--stage', 'dir-b/b.txt')
      ).toContain(git(repositoryPath, 'rev-parse', `${first}:dir-b/c.txt`))

      // The next job checks out a new commit that leaves dir-b as it was.
      const second = await commit({'dir-a/a.txt': 'a, second\n'})
      await gitSourceProvider.getSource(settingsFor(second, undefined))

      await expectCheckedOut(second)
    },
    gitTestTimeout
  )

  const packsStayWithinTheBound =
    'keeps the packs of a kept repository within its bound across jobs (OrigoZero/zero#35814)'
  it(
    packsStayWithinTheBound,
    async () => {
      // Every job checks out a new commit, and its fetch writes a pack.
      await setup(packsStayWithinTheBound)
      const maxPacks = 3
      const packs: number[] = []
      for (let job = 0; job < 8; job++) {
        const sha = await commit(jobFiles(job, 512))
        await gitSourceProvider.getSource({
          ...settingsFor(sha, undefined),
          keptRepositoryMaxPacks: maxPacks,
          keptRepositoryMaxMiB: 1024
        })
        expect(git(repositoryPath, 'rev-parse', 'HEAD')).toBe(sha)
        expect(git(repositoryPath, 'status', '--porcelain')).toBe('')
        packs.push(gitDirectoryFootprint(repositoryPath).packs)
      }

      // The fetches wrote a pack each; past the bound, the next job starts
      // from a fresh repository.
      expect(packs[0]).toBe(1)
      for (const count of packs) {
        expect(count).toBeLessThanOrEqual(maxPacks + 1)
      }
      expect(core.info).toHaveBeenCalledWith(
        expect.stringMatching(/holds \d+ packs .* more than 3/)
      )
    },
    gitTestTimeout
  )

  const bytesStayWithinTheBound =
    'keeps the bytes of a kept repository within its bound across jobs (OrigoZero/zero#35759)'
  it(
    bytesStayWithinTheBound,
    async () => {
      // Every job checks out a new commit whose files are new, so its fetch
      // brings about half a MiB, and git keeps every byte of each.
      await setup(bytesStayWithinTheBound)
      const maxMiB = 2
      const bytes: number[] = []
      const added: number[] = []
      for (let job = 0; job < 8; job++) {
        const sha = await commit(jobFiles(job, 8192))
        const before = gitDirectoryFootprint(repositoryPath).bytes
        await gitSourceProvider.getSource({
          ...settingsFor(sha, undefined),
          keptRepositoryMaxPacks: 1000,
          keptRepositoryMaxMiB: maxMiB
        })
        expect(git(repositoryPath, 'rev-parse', 'HEAD')).toBe(sha)
        expect(git(repositoryPath, 'status', '--porcelain')).toBe('')
        const after = gitDirectoryFootprint(repositoryPath).bytes
        bytes.push(after)
        added.push(Math.max(0, after - before))
      }

      // A job adds at most one fetch to what the bound allows.
      const mib = 1024 * 1024
      expect(Math.min(...added.slice(1, 3))).toBeGreaterThan(mib / 4)
      const largestJob = Math.max(...added)
      for (const size of bytes) {
        expect(size).toBeLessThanOrEqual(maxMiB * mib + largestJob)
      }
      expect(core.info).toHaveBeenCalledWith(
        expect.stringMatching(/holds .* MiB .* more than 2 MiB/)
      )
    },
    gitTestTimeout
  )

  const submoduleStoreHoldsACorruptObject =
    'recreates a kept repository whose submodule store holds a corrupt object read by the submodule update'
  it(
    submoduleStoreHoldsACorruptObject,
    async () => {
      await setup(submoduleStoreHoldsACorruptObject)
      const submoduleAuthor = await serveRepository(submoduleName)
      const subFirst = await commit(
        {'s1.txt': 's1, first\n', 's2.txt': uniqueText('s2')},
        {},
        submoduleAuthor
      )
      const first = await commit(
        {
          '.gitmodules': `[submodule "sub"]\n\tpath = sub\n\turl = ../${submoduleName}\n`,
          'dir-a/a.txt': 'a, first\n',
          'dir-b/b.txt': uniqueText('b')
        },
        {sub: subFirst}
      )
      await gitSourceProvider.getSource(
        withSubmodules(settingsFor(first, undefined))
      )
      const submodulePath = path.join(repositoryPath, 'sub')
      expect(git(submodulePath, 'rev-parse', 'HEAD')).toBe(subFirst)

      // A bit flips in the submodule's stored copy of s2.txt's blob.
      const blob = git(submodulePath, 'rev-parse', `${subFirst}:s2.txt`)
      corruptObject(path.join(repositoryPath, '.git', 'modules', 'sub'), blob)
      expect(() => git(submodulePath, 'cat-file', '-p', blob)).toThrow(
        /is corrupt|data stream error|unable to unpack/
      )

      // The next job checks out a commit pinning a new submodule commit that
      // moves s2.txt to s3.txt: the submodule's checkout writes s3.txt from
      // the stored copy.
      await fs.promises.rename(
        path.join(submoduleAuthor, 's2.txt'),
        path.join(submoduleAuthor, 's3.txt')
      )
      const subSecond = await commit(
        {'s1.txt': 's1, second\n'},
        {},
        submoduleAuthor
      )
      const second = await commit(
        {'dir-a/a.txt': 'a, second\n'},
        {sub: subSecond}
      )
      await gitSourceProvider.getSource(
        withSubmodules(settingsFor(second, undefined))
      )

      await expectCheckedOut(second)
      expect(git(submodulePath, 'rev-parse', 'HEAD')).toBe(subSecond)
      expect(fs.readFileSync(path.join(submodulePath, 's3.txt'), 'utf8')).toBe(
        execFileSync('git', ['show', `${subSecond}:s3.txt`], {
          cwd: submoduleAuthor,
          encoding: 'utf8'
        })
      )
      expect(git(submodulePath, 'status', '--porcelain')).toBe('')
      git(submodulePath, 'fsck', '--no-dangling')
    },
    gitTestTimeout
  )

  const submoduleStoreHasNoCurrentRevision =
    'recreates a kept repository whose submodule store names no current revision'
  it(
    submoduleStoreHasNoCurrentRevision,
    async () => {
      await setup(submoduleStoreHasNoCurrentRevision)
      const submoduleAuthor = await serveRepository(submoduleName)
      const subFirst = await commit(
        {'s1.txt': 's1, first\n'},
        {},
        submoduleAuthor
      )
      const first = await commit(
        {
          '.gitmodules': `[submodule "sub"]\n\tpath = sub\n\turl = ../${submoduleName}\n`,
          'dir-a/a.txt': 'a, first\n',
          'dir-b/b.txt': uniqueText('b')
        },
        {sub: subFirst}
      )
      await gitSourceProvider.getSource(
        withSubmodules(settingsFor(first, undefined))
      )

      // The submodule's HEAD names a branch that has no commit, as a store
      // whose first checkout never came to its end leaves it. The submodule
      // update asks for the current revision before it fetches anything.
      const submodulePath = path.join(repositoryPath, 'sub')
      await fs.promises.writeFile(
        path.join(repositoryPath, '.git', 'modules', 'sub', 'HEAD'),
        'ref: refs/heads/none\n'
      )
      expect(() => git(submodulePath, 'rev-parse', '--verify', 'HEAD')).toThrow(
        /Needed a single revision/
      )

      const second = await commit(
        {'dir-a/a.txt': 'a, second\n'},
        {sub: subFirst}
      )
      await gitSourceProvider.getSource(
        withSubmodules(settingsFor(second, undefined))
      )

      await expectCheckedOut(second)
      expect(git(submodulePath, 'rev-parse', 'HEAD')).toBe(subFirst)
      expect(git(submodulePath, 'status', '--porcelain')).toBe('')
    },
    gitTestTimeout
  )

  const failsOnceInAFreshDirectory =
    'reports a failed checkout in a fresh directory without recreating it'
  it(
    failsOnceInAFreshDirectory,
    async () => {
      await setup(failsOnceInAFreshDirectory)
      await commit({'dir-a/a.txt': 'a\n'})
      const unknown = crypto.randomBytes(20).toString('hex')

      await expect(
        gitSourceProvider.getSource(settingsFor(unknown, undefined))
      ).rejects.toThrow()

      expect(core.warning).not.toHaveBeenCalledWith(
        expect.stringContaining('kept from an earlier job')
      )
    },
    gitTestTimeout
  )
})

/**
 * A kept repository whose pack holds dir-b/b.txt's blob with a flipped bit:
 * a full checkout fetches every blob into one pack (more objects than
 * fetch.unpackLimit), and a sparse checkout then leaves dir-b/b.txt
 * skip-worktree with its blob still in that pack. Returns the commit.
 */
async function arrangeCorruptPack(testName: string): Promise<string> {
  await setup(testName)
  const files: {[file: string]: string} = {
    'dir-a/a.txt': 'a, first\n',
    'dir-b/b.txt': uniqueText('b')
  }
  for (let i = 0; i < 120; i++) {
    files[`dir-c/c${i}.txt`] = uniqueText(`c${i}`)
  }
  const first = await commit(files)
  await gitSourceProvider.getSource(settingsFor(first, undefined))
  await gitSourceProvider.getSource(settingsFor(first, ['dir-a']))
  expect(fs.existsSync(path.join(repositoryPath, 'dir-b', 'b.txt'))).toBe(false)

  const blob = git(repositoryPath, 'rev-parse', `${first}:dir-b/b.txt`)
  corruptObject(path.join(repositoryPath, '.git'), blob)
  expect(() => git(repositoryPath, 'cat-file', '-p', blob)).toThrow(
    /is corrupt|data stream error/
  )
  return first
}

/**
 * The repository holds `commitSha` checked out in full, and the checkout
 * recreated the repository it kept.
 */
async function expectCheckedOut(commitSha: string): Promise<void> {
  expect(git(repositoryPath, 'rev-parse', 'HEAD')).toBe(commitSha)
  expect(
    fs.readFileSync(path.join(repositoryPath, 'dir-b', 'b.txt'), 'utf8')
  ).toBe(fileText(commitSha, 'dir-b/b.txt'))
  expect(git(repositoryPath, 'status', '--porcelain')).toBe('')
  git(repositoryPath, 'fsck', '--no-dangling')
  expect(core.warning).toHaveBeenCalledWith(
    expect.stringContaining(
      'The checkout failed in the repository kept from an earlier job'
    )
  )
}

async function setup(testName: string): Promise<void> {
  testName = testName.replace(/[^a-zA-Z0-9_]+/g, '-')
  const root = path.join(testWorkspace, testName)
  repositoryPath = path.join(root, 'work')
  await io.mkdirP(repositoryPath)
  authorPath = await serveRepository(name)
}

/**
 * Serves an empty repository named `repositoryName` at
 * <projectRoot>/<owner>/<repositoryName>, the path a fetch URL of the
 * checkout names, and returns the path of a new repository that pushes to it.
 */
async function serveRepository(repositoryName: string): Promise<string> {
  const served = path.join(projectRoot, owner, repositoryName)
  await io.rmRF(served)
  await io.mkdirP(served)
  git(served, 'init', '--bare', '-q', '-b', 'main')
  git(served, 'config', 'uploadpack.allowFilter', 'true')
  git(served, 'config', 'uploadpack.allowReachableSHA1InWant', 'true')
  git(served, 'config', 'http.receivepack', 'false')

  const author = path.join(
    path.dirname(repositoryPath),
    `${repositoryName}-author`
  )
  await io.rmRF(author)
  await io.mkdirP(author)
  git(author, 'init', '-q', '-b', 'main')
  git(author, 'config', 'user.name', 'test')
  git(author, 'config', 'user.email', 'test@example.com')
  git(author, 'remote', 'add', 'origin', served)
  return author
}

/**
 * Writes `files` in the author repository `author`, records each of
 * `gitlinks` as a submodule at the commit it names, commits and pushes to
 * main.
 */
async function commit(
  files: {[file: string]: string},
  gitlinks: {[file: string]: string} = {},
  author: string = authorPath
): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    const filePath = path.join(author, file)
    await io.mkdirP(path.dirname(filePath))
    await fs.promises.writeFile(filePath, text)
  }
  git(author, 'add', '--all')
  for (const [file, commitSha] of Object.entries(gitlinks)) {
    git(
      author,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${commitSha},${file}`
    )
  }
  git(author, 'commit', '-q', '-m', 'commit')
  git(author, 'push', '-q', 'origin', 'main')
  return git(author, 'rev-parse', 'HEAD')
}

function fileText(commitSha: string, file: string): string {
  return execFileSync('git', ['show', `${commitSha}:${file}`], {
    cwd: authorPath,
    encoding: 'utf8'
  })
}

/**
 * The files of one job's commit: 120 files of `bytes` random hex each, new
 * in every job, so the depth-1 fetch of the commit writes them into a pack
 * (more objects than fetch.unpackLimit).
 */
function jobFiles(job: number, bytes: number): {[file: string]: string} {
  const files: {[file: string]: string} = {'dir-a/a.txt': `a, job ${job}\n`}
  for (let i = 0; i < 120; i++) {
    files[`dir-c/c${i}.txt`] = crypto.randomBytes(bytes / 2).toString('hex')
  }
  return files
}

/**
 * The pack files under the repository's `.git`, and the bytes of every file
 * there: none before the first job.
 */
function gitDirectoryFootprint(repository: string): {
  packs: number
  bytes: number
} {
  let packs = 0
  let bytes = 0
  const gitDir = path.join(repository, '.git')
  const pending = fs.existsSync(gitDir) ? [gitDir] : []
  while (pending.length > 0) {
    const dir = pending.pop() as string
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        pending.push(entryPath)
      } else {
        bytes += fs.lstatSync(entryPath).size
        if (entry.name.endsWith('.pack')) {
          packs++
        }
      }
    }
  }
  return {packs, bytes}
}

function uniqueText(label: string): string {
  return `${label}\n${crypto.randomBytes(512).toString('hex')}\n`
}

function settingsFor(
  commitSha: string,
  sparseCheckout: string[] | undefined
): IGitSourceSettings {
  return {
    repositoryPath,
    repositoryOwner: owner,
    repositoryName: name,
    ref: 'refs/heads/main',
    commit: commitSha,
    clean: true,
    keptRepositoryMaxPacks: 100,
    keptRepositoryMaxMiB: 4096,
    filter: undefined,
    sparseCheckout: sparseCheckout as string[],
    sparseCheckoutConeMode: true,
    fetchDepth: 1,
    fetchTags: false,
    showProgress: false,
    lfs: false,
    submodules: false,
    nestedSubmodules: false,
    authToken: 'token',
    sshKey: '',
    sshKnownHosts: '',
    sshStrict: true,
    sshUser: '',
    persistCredentials: false,
    workflowOrganizationId: undefined,
    setSafeDirectory: false,
    githubServerUrl: serverUrl
  } as IGitSourceSettings
}

function withSubmodules(settings: IGitSourceSettings): IGitSourceSettings {
  return {...settings, submodules: true}
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

/**
 * Flips one bit of the object name the index entry for `blob` holds, and
 * writes the index's trailing checksum over the changed bytes, the way an
 * index git wrote from corrupted memory reads. Returns the name the entry
 * then holds.
 */
function flipIndexEntryObjectName(repository: string, blob: string): string {
  const indexPath = path.join(repository, '.git', 'index')
  const bytes = fs.readFileSync(indexPath)
  const at = bytes.indexOf(Buffer.from(blob, 'hex'))
  expect(at).toBeGreaterThan(0)
  expect(bytes.indexOf(Buffer.from(blob, 'hex'), at + 1)).toBe(-1)
  bytes[at + 19] ^= 0x02
  const body = bytes.subarray(0, bytes.length - 20)
  crypto.createHash('sha1').update(body).digest().copy(bytes, body.length)
  fs.writeFileSync(indexPath, bytes)
  return bytes.subarray(at, at + 20).toString('hex')
}

/**
 * Removes the entry for `file` from the repository's index (version 2 or 3)
 * and keeps the index's extensions as they are, so the cache-tree still
 * states the trees HEAD names, with the entry counts it held before. Writes
 * the index's trailing checksum over the changed bytes. Expects the index to
 * open its extensions with the cache-tree, which the checkout writes.
 */
function dropIndexEntry(repository: string, file: string): void {
  const indexPath = path.join(repository, '.git', 'index')
  const bytes = fs.readFileSync(indexPath)
  const body = bytes.subarray(0, bytes.length - 20)
  expect(body.toString('latin1', 0, 4)).toBe('DIRC')
  expect([2, 3]).toContain(body.readUInt32BE(4))
  const count = body.readUInt32BE(8)
  const kept: Buffer[] = []
  let at = 12
  for (let i = 0; i < count; i++) {
    const flags = body.readUInt16BE(at + 60)
    const nameStart = at + 62 + (flags & 0x4000 ? 2 : 0)
    const nameEnd = body.indexOf(0, nameStart)
    const next = at + ((nameEnd - at + 8) & ~7)
    if (body.toString('utf8', nameStart, nameEnd) !== file) {
      kept.push(body.subarray(at, next))
    }
    at = next
  }
  expect(kept.length).toBe(count - 1)
  expect(body.toString('latin1', at, at + 4)).toBe('TREE')

  const header = Buffer.from(body.subarray(0, 12))
  header.writeUInt32BE(count - 1, 8)
  const written = Buffer.concat([header, ...kept, body.subarray(at)])
  fs.writeFileSync(
    indexPath,
    Buffer.concat([written, crypto.createHash('sha1').update(written).digest()])
  )
}

/**
 * Points the index entry for `file` at the blob the entry for `other` names
 * and writes that blob's bytes to `file`, with the entry's stat data set to
 * the file's, so a stat check finds the file as the index states it. The
 * cache-tree is kept as it was, and the index's trailing checksum is written
 * over the changed bytes.
 */
function pointIndexEntryAt(
  repository: string,
  file: string,
  other: string
): void {
  const filePath = path.join(repository, file)
  fs.copyFileSync(path.join(repository, other), filePath)
  // Older than the index, so git takes the stat data at its word.
  const past = new Date(Date.now() - 60000)
  fs.utimesSync(filePath, past, past)
  const stat = fs.statSync(filePath, {bigint: true})

  const indexPath = path.join(repository, '.git', 'index')
  const bytes = fs.readFileSync(indexPath)
  const body = bytes.subarray(0, bytes.length - 20)
  expect(body.toString('latin1', 0, 4)).toBe('DIRC')
  expect([2, 3]).toContain(body.readUInt32BE(4))
  const entries = new Map<string, number>()
  let at = 12
  for (let i = 0; i < body.readUInt32BE(8); i++) {
    const flags = body.readUInt16BE(at + 60)
    const nameStart = at + 62 + (flags & 0x4000 ? 2 : 0)
    const nameEnd = body.indexOf(0, nameStart)
    entries.set(body.toString('utf8', nameStart, nameEnd), at)
    at = at + ((nameEnd - at + 8) & ~7)
  }
  expect(body.toString('latin1', at, at + 4)).toBe('TREE')
  const entry = entries.get(file) as number
  const source = entries.get(other) as number
  expect(entry).toBeDefined()
  expect(source).toBeDefined()

  const billion = BigInt(1000000000)
  const u32 = (value: bigint): number => Number(value & BigInt(0xffffffff))
  const ns = (value: bigint): number => Number(value % billion)
  const sec = (value: bigint): number => u32(value / billion)
  body.writeUInt32BE(sec(stat.ctimeNs), entry)
  body.writeUInt32BE(ns(stat.ctimeNs), entry + 4)
  body.writeUInt32BE(sec(stat.mtimeNs), entry + 8)
  body.writeUInt32BE(ns(stat.mtimeNs), entry + 12)
  body.writeUInt32BE(u32(stat.dev), entry + 16)
  body.writeUInt32BE(u32(stat.ino), entry + 20)
  body.writeUInt32BE(u32(stat.uid), entry + 28)
  body.writeUInt32BE(u32(stat.gid), entry + 32)
  body.writeUInt32BE(u32(stat.size), entry + 36)
  body.copy(body, entry + 40, source + 40, source + 60)
  crypto.createHash('sha1').update(body).digest().copy(bytes, body.length)
  fs.writeFileSync(indexPath, bytes)
}

/**
 * Flips one bit in the last byte of the object `objectName` the git directory
 * `gitDir` stores, loose or packed: the adler32 check that closes its zlib
 * stream.
 */
function corruptObject(gitDir: string, objectName: string): void {
  const loose = path.join(
    gitDir,
    'objects',
    objectName.substring(0, 2),
    objectName.substring(2)
  )
  if (fs.existsSync(loose)) {
    fs.chmodSync(loose, 0o644)
    const bytes = fs.readFileSync(loose)
    bytes[bytes.length - 1] ^= 0x01
    fs.writeFileSync(loose, bytes)
    return
  }
  const packDir = path.join(gitDir, 'objects', 'pack')
  for (const idx of fs.readdirSync(packDir).filter(f => f.endsWith('.idx'))) {
    const listing = git(gitDir, 'verify-pack', '-v', path.join(packDir, idx))
    for (const line of listing.split('\n')) {
      const fields = line.trim().split(/\s+/)
      if (fields[0] !== objectName) {
        continue
      }
      expect(fields.length).toBe(5) // stored whole, not as a delta
      const sizeInPack = Number(fields[3])
      const offset = Number(fields[4])
      const packPath = path.join(packDir, idx.replace(/\.idx$/, '.pack'))
      fs.chmodSync(packPath, 0o644)
      const bytes = fs.readFileSync(packPath)
      bytes[offset + sizeInPack - 1] ^= 0x01
      fs.writeFileSync(packPath, bytes)
      return
    }
  }
  throw new Error(`'${gitDir}' stores no object ${objectName}`)
}

/**
 * Serves the repositories under `root` over git's smart HTTP protocol through
 * `git http-backend`, on a free port of 127.0.0.1. A request carrying more
 * than one Authorization header is answered 400, as GitHub answers it.
 */
async function startGitHttpServer(root: string): Promise<http.Server> {
  await io.mkdirP(root)
  const httpServer = http.createServer((request, response) => {
    const authorizations = request.rawHeaders.filter(
      (header, i) => i % 2 === 0 && header.toLowerCase() === 'authorization'
    )
    if (authorizations.length > 1) {
      response.statusCode = 400
      response.end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      const backend = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          REQUEST_METHOD: request.method || 'GET',
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.replace(/^\?/, ''),
          CONTENT_TYPE: request.headers['content-type'] || '',
          CONTENT_LENGTH: `${body.length}`,
          HTTP_CONTENT_ENCODING: request.headers['content-encoding'] || '',
          GIT_PROTOCOL: `${request.headers['git-protocol'] || ''}`,
          REMOTE_ADDR: '127.0.0.1'
        }
      })
      const output: Buffer[] = []
      backend.stdout.on('data', chunk => output.push(chunk))
      backend.stderr.on('data', () => undefined)
      backend.on('close', () => {
        const all = Buffer.concat(output)
        const split = all.indexOf('\r\n\r\n')
        const head = all.subarray(0, split).toString('utf8')
        let status = 200
        for (const line of head.split('\r\n')) {
          const colon = line.indexOf(':')
          const key = line.substring(0, colon)
          const value = line.substring(colon + 1).trim()
          if (key.toLowerCase() === 'status') {
            status = Number(value.split(' ')[0])
          } else if (colon > 0) {
            response.setHeader(key, value)
          }
        }
        response.statusCode = status
        response.end(all.subarray(split + 4))
      })
      backend.stdin.end(body)
    })
  })
  await new Promise<void>(resolve =>
    httpServer.listen(0, '127.0.0.1', () => resolve())
  )
  return httpServer
}
