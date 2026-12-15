import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import {
  PublishError,
  formatPublishResult,
  isSensitivePath,
  parseGitHubRemote,
  publishProject,
  redactSecrets,
  sanitizeRepoName,
} from '../lib/publish.js'

const execFileAsync = promisify(execFile)
const TOKEN = 'test-token'

async function git(args, options = {}) {
  const { cwd, env } = options
  const result = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, ...env },
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.stdout
}

async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath)
    await fs.mkdir(dirname(target), { recursive: true })
    await fs.writeFile(target, content)
  }
}

function runWithInput(command, args, { env, input }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
    child.stdin.end(input)
  })
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

async function readJsonBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

class MockGitHub {
  constructor(remotesDir, token = TOKEN) {
    this.remotesDir = remotesDir
    this.token = token
    this.repos = new Map()
    this.requests = []
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch((error) => {
        sendJson(response, 500, { message: error.message })
      })
    })
  }

  key(owner, repository) {
    return `${owner}/${repository}`.toLowerCase()
  }

  barePath(owner, repository) {
    return join(this.remotesDir, owner, `${repository}.git`)
  }

  async addRepo(owner, repository, { private: isPrivate = true, empty = true } = {}) {
    const barePath = this.barePath(owner, repository)
    await fs.mkdir(dirname(barePath), { recursive: true })
    await git(['init', '--bare', '--quiet', barePath])
    const repo = {
      name: repository,
      full_name: `${owner}/${repository}`,
      private: isPrivate,
      owner: { login: owner },
      html_url: `https://github.com/${owner}/${repository}`,
      hasBranches: !empty,
    }
    this.repos.set(this.key(owner, repository), repo)
    return repo
  }

  async handle(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      sendJson(response, 401, { message: 'Bad credentials' })
      return
    }
    const body = request.method === 'POST' ? await readJsonBody(request) : undefined
    this.requests.push({ method: request.method, path: url.pathname, body })

    if (request.method === 'GET' && url.pathname === '/user') {
      sendJson(response, 200, { login: 'tester', name: 'Tester', email: null })
      return
    }

    let match = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/)
    if (match && request.method === 'GET') {
      const owner = decodeURIComponent(match[1])
      const repository = decodeURIComponent(match[2])
      const repo = this.repos.get(this.key(owner, repository))
      if (!repo) {
        sendJson(response, 404, { message: 'Not Found' })
        return
      }
      const { hasBranches, ...publicRepo } = repo
      sendJson(response, 200, publicRepo)
      return
    }

    match = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/branches$/)
    if (match && request.method === 'GET') {
      const owner = decodeURIComponent(match[1])
      const repository = decodeURIComponent(match[2])
      const repo = this.repos.get(this.key(owner, repository))
      if (!repo) {
        sendJson(response, 404, { message: 'Not Found' })
        return
      }
      sendJson(response, 200, repo.hasBranches ? [{ name: 'main' }] : [])
      return
    }

    if (request.method === 'POST' && url.pathname === '/user/repos') {
      const name = body?.name
      if (!name) {
        sendJson(response, 422, { message: 'Validation Failed' })
        return
      }
      if (this.repos.has(this.key('tester', name))) {
        sendJson(response, 422, { message: 'name already exists on this account' })
        return
      }
      const repo = await this.addRepo('tester', name, {
        private: body.private !== false,
        empty: true,
      })
      const { hasBranches, ...publicRepo } = repo
      sendJson(response, 201, publicRepo)
      return
    }

    sendJson(response, 404, { message: 'Not Found' })
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const address = this.server.address()
    this.url = `http://127.0.0.1:${address.port}`
  }

  async stop() {
    await new Promise((resolve) => this.server.close(resolve))
  }

  repoRequests() {
    return this.requests.filter((request) => request.method === 'POST' && request.path === '/user/repos')
  }
}

async function setupHarness(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dsh-gh-publish-test-')))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  const remotes = join(root, 'remotes')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  await fs.mkdir(remotes, { recursive: true })
  const mock = new MockGitHub(remotes)
  await mock.start()

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remotes).href.replace(/\/?$/, '/')}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  }
  delete env.GITHUB_TOKEN
  delete env.GH_TOKEN
  delete env.DSH_GITHUB_API_BASE

  t.after(async () => {
    await mock.stop()
    await fs.rm(root, { recursive: true, force: true })
  })

  return {
    root,
    workspace,
    home,
    remotes,
    mock,
    env,
    async project(name, files = {}) {
      const directory = join(workspace, name)
      await fs.mkdir(directory, { recursive: true })
      await writeFiles(directory, files)
      return directory
    },
    async publish(directory, overrides = {}) {
      return publishProject({
        sessionCwd: workspace,
        projectPath: directory ? basename(directory) : '.',
        token: TOKEN,
        env,
        apiBase: mock.url,
        ...overrides,
      })
    },
  }
}

async function remoteTree(mock, owner, repository) {
  const bare = mock.barePath(owner, repository)
  const files = await git(['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'])
  return files.split('\n').filter(Boolean).sort()
}

async function remoteHead(mock, owner, repository) {
  const bare = mock.barePath(owner, repository)
  return (await git(['--git-dir', bare, 'rev-parse', 'main'])).trim()
}

test('name, remote, sensitivity and redaction helpers', () => {
  assert.equal(sanitizeRepoName('My Project!!/v2'), 'My-Project-v2')
  assert.equal(sanitizeRepoName('中文项目'), 'project')
  assert.equal(sanitizeRepoName('   '), 'project')

  assert.deepEqual(parseGitHubRemote('https://github.com/KimberMIN/dsh-chat-actions.git'), {
    owner: 'KimberMIN',
    repository: 'dsh-chat-actions',
  })
  assert.deepEqual(parseGitHubRemote('https://user:secret@github.com/owner/repo'), {
    owner: 'owner',
    repository: 'repo',
  })
  assert.deepEqual(parseGitHubRemote('git@github.com:owner/repo.git'), {
    owner: 'owner',
    repository: 'repo',
  })
  assert.deepEqual(parseGitHubRemote('ssh://git@github.com/owner/repo.git'), {
    owner: 'owner',
    repository: 'repo',
  })
  assert.equal(parseGitHubRemote('https://gitlab.com/owner/repo.git'), null)
  assert.equal(parseGitHubRemote(''), null)

  assert.equal(isSensitivePath('.env'), true)
  assert.equal(isSensitivePath('nested/.env.local'), true)
  assert.equal(isSensitivePath('.env.example'), false)
  assert.equal(isSensitivePath('certs/server.key'), true)
  assert.equal(isSensitivePath('id_rsa.pub'), false)
  assert.equal(isSensitivePath('src/config.js'), false)

  assert.equal(
    redactSecrets('token=abc123 https://user:pass@github.com/o/r', ['abc123']),
    'token=*** https://***@github.com/o/r',
  )
})

test('fresh project: creates a private repo, commits safe files, and pushes', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('demo', {
    'README.md': '# Demo\n',
    'src/app.js': 'console.log("hi")\n',
    '.env': 'SECRET=1\n',
    '.env.example': 'SECRET=\n',
    'node_modules/pkg/index.js': 'ignored\n',
    'id_rsa': 'private key\n',
    'notes.log': 'ignored log\n',
  })

  const result = await harness.publish(project)
  assert.equal(result.url, 'https://github.com/tester/demo')
  assert.equal(result.owner, 'tester')
  assert.equal(result.repository, 'demo')
  assert.equal(result.visibility, 'private')
  assert.equal(result.branch, 'main')
  assert.equal(result.createdRepository, true)
  assert.equal(result.pushed, true)
  assert.equal(result.filesCommitted, 3)
  assert.match(result.commit, /^[0-9a-f]{40}$/)

  assert.deepEqual(await remoteTree(harness.mock, 'tester', 'demo'), [
    '.env.example',
    'README.md',
    'src/app.js',
  ])
  assert.equal(await remoteHead(harness.mock, 'tester', 'demo'), result.commit)

  const author = (
    await git(['--git-dir', harness.mock.barePath('tester', 'demo'), 'show', '-s', '--format=%an|%ae', 'main'])
  ).trim()
  assert.equal(author, 'Tester|tester@users.noreply.github.com')

  assert.equal(
    (await git(['config', '--get', 'remote.origin.url'], { cwd: project })).trim(),
    'https://github.com/tester/demo.git',
  )
  const exclude = await fs.readFile(join(project, '.git', 'info', 'exclude'), 'utf8')
  assert.match(exclude, /dsh-github-publish safety/)
  assert.match(exclude, /\.env/)
  assert.equal((await fs.stat(join(project, '.env'))).isFile(), true)

  const posts = harness.mock.repoRequests()
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { name: 'demo', private: true })
  assert.match(formatPublishResult(result), /已上传到 GitHub：https:\/\/github\.com\/tester\/demo/)

  await writeFiles(project, { 'CHANGES.md': 'second upload\n' })
  const second = await harness.publish(project)
  assert.equal(second.createdRepository, false)
  assert.equal(second.filesCommitted, 1)
  assert.notEqual(second.commit, result.commit)
  assert.equal(await remoteHead(harness.mock, 'tester', 'demo'), second.commit)

  const third = await harness.publish(project)
  assert.equal(third.filesCommitted, 0)
  assert.equal(third.commit, second.commit)
  assert.equal(third.pushed, true)
  assert.ok(third.notes.includes('没有新改动需要提交。'))
  assert.equal(harness.mock.repoRequests().length, 1)
})

test('public visibility is honored when creating a repo', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('public-demo', { 'index.html': '<h1>Hi</h1>\n' })
  const result = await harness.publish(project, { visibility: 'public', description: 'Demo page' })
  assert.equal(result.visibility, 'public')
  assert.equal(result.createdRepository, true)
  assert.deepEqual(harness.mock.repoRequests()[0].body, {
    name: 'public-demo',
    private: false,
    description: 'Demo page',
  })
})

test('auto naming skips non-empty and visibility-mismatched empty repos', async (t) => {
  const harness = await setupHarness(t)
  await harness.mock.addRepo('tester', 'demo', { private: true, empty: false })
  await harness.mock.addRepo('tester', 'demo-2', { private: false, empty: true })
  const project = await harness.project('demo', { 'index.html': 'hello\n' })

  const result = await harness.publish(project)
  assert.equal(result.repository, 'demo-3')
  assert.equal(result.visibility, 'private')
  assert.equal(result.createdRepository, true)
  assert.ok(result.notes.some((note) => note.includes('demo-3')))
  assert.deepEqual(harness.mock.repoRequests().map((request) => request.body.name), ['demo-3'])
  assert.deepEqual(await remoteTree(harness.mock, 'tester', 'demo-3'), ['index.html'])
})

test('explicit new repo name, existing empty repo reuse, and collision refusal', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('demo', { 'index.html': 'hello\n' })

  await harness.mock.addRepo('tester', 'taken', { private: true, empty: false })
  await assert.rejects(
    harness.publish(project, { repository: 'taken' }),
    (error) => error instanceof PublishError && error.code === 'GITHUB_REPO_EXISTS',
  )
  assert.equal(harness.mock.repoRequests().length, 0)

  await harness.mock.addRepo('tester', 'empty-one', { private: true, empty: true })
  const reused = await harness.publish(project, { repository: 'empty-one' })
  assert.equal(reused.repository, 'empty-one')
  assert.equal(reused.createdRepository, false)
  assert.equal(reused.visibility, 'private')
  assert.ok(reused.notes.includes('复用了已存在的空仓库。'))
  assert.equal(harness.mock.repoRequests().length, 0)
  assert.deepEqual(await remoteTree(harness.mock, 'tester', 'empty-one'), ['index.html'])

  const explicit = await harness.publish(
    await harness.project('explicit', { 'main.js': 'export {}\n' }),
    { repository: 'explicit-name' },
  )
  assert.equal(explicit.repository, 'explicit-name')
  assert.deepEqual(harness.mock.repoRequests().map((request) => request.body.name), ['explicit-name'])
})

test('existing GitHub origin is reused, keeps local commit identity, and is not recreated', async (t) => {
  const harness = await setupHarness(t)
  await harness.mock.addRepo('tester', 'existing', { private: false, empty: false })
  const project = await harness.project('existing', { 'README.md': '# First\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: project })
  await git(['config', 'user.name', 'Local Dev'], { cwd: project })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: project })
  await git(['add', '-A'], { cwd: project })
  await git(['commit', '-q', '-m', 'First'], { cwd: project })
  await git(['remote', 'add', 'origin', 'https://github.com/tester/existing.git'], { cwd: project })
  await writeFiles(project, { 'new.txt': 'new file\n' })

  const result = await harness.publish(project)
  assert.equal(result.url, 'https://github.com/tester/existing')
  assert.equal(result.visibility, 'public')
  assert.equal(result.createdRepository, false)
  assert.equal(result.filesCommitted, 1)
  assert.equal(harness.mock.repoRequests().length, 0)
  assert.equal(
    (await git(['--git-dir', harness.mock.barePath('tester', 'existing'), 'show', '-s', '--format=%an|%ae', 'main'])).trim(),
    'Local Dev|dev@example.com',
  )
  assert.equal(await remoteHead(harness.mock, 'tester', 'existing'), result.commit)
})

test('non-fast-forward push is rejected without force pushing', async (t) => {
  const harness = await setupHarness(t)
  await harness.mock.addRepo('tester', 'shared', { private: true, empty: false })
  const bare = harness.mock.barePath('tester', 'shared')

  const other = await harness.project('other-clone', { 'README.md': 'remote version\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: other })
  await git(['config', 'user.name', 'Other Dev'], { cwd: other })
  await git(['config', 'user.email', 'other@example.com'], { cwd: other })
  await git(['add', '-A'], { cwd: other })
  await git(['commit', '-q', '-m', 'Remote commit'], { cwd: other })
  await git(['push', '-q', bare, 'main'], { cwd: other })
  const remoteBefore = (await git(['--git-dir', bare, 'rev-parse', 'main'])).trim()

  const project = await harness.project('shared', { 'README.md': 'local version\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: project })
  await git(['config', 'user.name', 'Local Dev'], { cwd: project })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: project })
  await git(['add', '-A'], { cwd: project })
  await git(['commit', '-q', '-m', 'Local commit'], { cwd: project })
  await git(['remote', 'add', 'origin', 'https://github.com/tester/shared.git'], { cwd: project })
  await writeFiles(project, { 'local.txt': 'local change\n' })

  await assert.rejects(
    harness.publish(project),
    (error) => error instanceof PublishError &&
      error.code === 'GITHUB_PUSH_REJECTED' &&
      /不会强制推送/.test(error.message) &&
      /https:\/\/github\.com\/tester\/shared/.test(error.message) &&
      /本地提交/.test(error.message) &&
      /沿用已有 origin/.test(error.message),
  )
  assert.equal((await git(['--git-dir', bare, 'rev-parse', 'main'])).trim(), remoteBefore)
  assert.equal((await git(['--git-dir', bare, 'log', '-1', '--format=%s', 'main'])).trim(), 'Remote commit')
})

test('non-GitHub origin and nested repo are refused without touching Git history', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('foreign', { 'index.html': 'hello\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: project })
  await git(['config', 'user.name', 'Local Dev'], { cwd: project })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: project })
  await git(['add', '-A'], { cwd: project })
  await git(['commit', '-q', '-m', 'First'], { cwd: project })
  await git(['remote', 'add', 'origin', 'git@gitlab.com:someone/project.git'], { cwd: project })
  const headBefore = (await git(['rev-parse', 'HEAD'], { cwd: project })).trim()

  await assert.rejects(
    harness.publish(project),
    (error) => error instanceof PublishError && /不指向 GitHub/.test(error.message),
  )
  assert.equal((await git(['rev-parse', 'HEAD'], { cwd: project })).trim(), headBefore)

  const parent = await harness.project('parent-repo', { 'README.md': 'parent\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: parent })
  await git(['config', 'user.name', 'Local Dev'], { cwd: parent })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: parent })
  await git(['add', '-A'], { cwd: parent })
  await git(['commit', '-q', '-m', 'Parent'], { cwd: parent })
  const nested = await harness.project('parent-repo/nested', { 'index.html': 'nested\n' })
  await assert.rejects(
    harness.publish(nested, { projectPath: 'parent-repo/nested' }),
    (error) => error instanceof PublishError && error.code === 'GITHUB_NESTED_REPO',
  )
  assert.equal(await fs.stat(join(nested, '.git')).then(() => true, () => false), false)
})

test('missing and invalid credentials fail before creating or changing Git state', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('needs-auth', { 'index.html': 'hello\n' })

  await assert.rejects(
    harness.publish(project, { token: undefined }),
    (error) => error instanceof PublishError && error.code === 'GITHUB_AUTH_MISSING',
  )
  assert.equal(await fs.stat(join(project, '.git')).then(() => true, () => false), false)

  await assert.rejects(
    harness.publish(project, { token: 'wrong-token' }),
    (error) => error instanceof PublishError && error.code === 'GITHUB_AUTH_INVALID',
  )
  assert.equal(await fs.stat(join(project, '.git')).then(() => true, () => false), false)
  assert.equal(harness.mock.repoRequests().length, 0)
})

test('reads a valid token from the Git credential helper as fallback', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('credential-demo', { 'index.html': 'hello\n' })
  await writeFiles(harness.home, {
    '.gitconfig': '[credential]\n\thelper = store\n',
    '.git-credentials': `https://tester:${TOKEN}@github.com\n`,
  })
  await fs.chmod(join(harness.home, '.git-credentials'), 0o600)

  const result = await harness.publish(project, { token: undefined })
  assert.equal(result.url, 'https://github.com/tester/credential-demo')
  assert.equal(result.pushed, true)
})

test('save-github-token.sh validates and stores a token in the Git credential helper', async (t) => {
  const harness = await setupHarness(t)
  await writeFiles(harness.home, {
    '.gitconfig': '[credential]\n\thelper = store\n',
  })
  const script = fileURLToPath(new URL('../scripts/save-github-token.sh', import.meta.url))
  const run = await runWithInput('bash', [script], {
    env: { ...harness.env, GITHUB_API_BASE: harness.mock.url },
    input: `${TOKEN}\n`,
  })
  assert.equal(run.code, 0, run.stderr)
  assert.match(run.stdout, /已为 tester 保存 GitHub 凭证/)
  const credentials = await fs.readFile(join(harness.home, '.git-credentials'), 'utf8')
  assert.match(credentials, new RegExp(`https://tester:${TOKEN}@github\\.com`))
})

test('save-github-token.sh fails clearly without a helper and keeps old credentials on invalid token', async (t) => {
  const harness = await setupHarness(t)
  const script = fileURLToPath(new URL('../scripts/save-github-token.sh', import.meta.url))

  const noHelper = await runWithInput('bash', [script], {
    env: { ...harness.env, GITHUB_API_BASE: harness.mock.url },
    input: `${TOKEN}\n`,
  })
  assert.notEqual(noHelper.code, 0)
  assert.match(noHelper.stderr, /未配置 Git 凭证管理器/)

  await writeFiles(harness.home, {
    '.gitconfig': '[credential]\n\thelper = store\n',
    '.git-credentials': 'https://olduser:old-token@github.com\n',
  })
  const invalid = await runWithInput('bash', [script], {
    env: { ...harness.env, GITHUB_API_BASE: harness.mock.url },
    input: 'wrong-token\n',
  })
  assert.notEqual(invalid.code, 0)
  assert.match(invalid.stderr, /令牌验证失败/)
  const credentials = await fs.readFile(join(harness.home, '.git-credentials'), 'utf8')
  assert.match(credentials, /https:\/\/olduser:old-token@github\.com/)
})

test('rate-limited GitHub API responses are reported as rate limits, not bad credentials', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('rate-limited', { 'index.html': 'hello\n' })
  const server = http.createServer((_request, response) => {
    sendJson(response, 403, { message: 'API rate limit exceeded' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}`

  await assert.rejects(
    harness.publish(project, { token: 'any-token', apiBase: url }),
    (error) => error instanceof PublishError &&
      error.code === 'GITHUB_RATE_LIMITED' &&
      /限流/.test(error.message),
  )
  assert.equal(await fs.stat(join(project, '.git')).then(() => true, () => false), false)
})

test('sensitive tracked files and oversized files are refused before commit', async (t) => {
  const harness = await setupHarness(t)
  const sensitiveProject = await harness.project('tracked-secret', { '.env': 'SECRET=old\n' })
  await git(['init', '-q', '-b', 'main'], { cwd: sensitiveProject })
  await git(['config', 'user.name', 'Local Dev'], { cwd: sensitiveProject })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: sensitiveProject })
  await git(['add', '-f', '.env'], { cwd: sensitiveProject })
  await git(['commit', '-q', '-m', 'Tracks env'], { cwd: sensitiveProject })
  const headBefore = (await git(['rev-parse', 'HEAD'], { cwd: sensitiveProject })).trim()
  await fs.writeFile(join(sensitiveProject, '.env'), 'SECRET=new\n')

  await assert.rejects(
    harness.publish(sensitiveProject),
    (error) => error instanceof PublishError && error.code === 'GITHUB_SENSITIVE_FILE' && /\.env/.test(error.message),
  )
  assert.equal((await git(['rev-parse', 'HEAD'], { cwd: sensitiveProject })).trim(), headBefore)
  assert.equal(harness.mock.repoRequests().length, 0)

  const largeProject = await harness.project('too-large', {
    'small.txt': 'ok\n',
    'large.txt': '0123456789\n',
  })
  await assert.rejects(
    harness.publish(largeProject, { maxFileBytes: 10 }),
    (error) => error instanceof PublishError && error.code === 'GITHUB_FILE_TOO_LARGE' && /large\.txt/.test(error.message),
  )
  assert.equal(harness.mock.repoRequests().length, 0)
  assert.equal(await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: largeProject }).then(() => true, () => false), false)
})

test('tracked sensitive files are refused even when the worktree is clean', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('clean-secret', {
    'README.md': '# Clean\n',
    '.env': 'SECRET=1\n',
  })
  await git(['init', '-q', '-b', 'main'], { cwd: project })
  await git(['config', 'user.name', 'Local Dev'], { cwd: project })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: project })
  await git(['add', '-A'], { cwd: project })
  await git(['commit', '-q', '-m', 'Tracks env'], { cwd: project })
  const headBefore = (await git(['rev-parse', 'HEAD'], { cwd: project })).trim()
  assert.equal((await git(['status', '--porcelain'], { cwd: project })).trim(), '')

  await assert.rejects(
    harness.publish(project),
    (error) => error instanceof PublishError &&
      error.code === 'GITHUB_SENSITIVE_FILE' &&
      /被 Git 跟踪/.test(error.message) &&
      /\.env/.test(error.message),
  )
  assert.equal((await git(['rev-parse', 'HEAD'], { cwd: project })).trim(), headBefore)
  assert.equal(harness.mock.repoRequests().length, 0)
})

test('sensitive paths in older commits block upload even after removal', async (t) => {
  const harness = await setupHarness(t)
  const project = await harness.project('history-secret', {
    'README.md': '# History\n',
    '.env': 'SECRET=1\n',
  })
  await git(['init', '-q', '-b', 'main'], { cwd: project })
  await git(['config', 'user.name', 'Local Dev'], { cwd: project })
  await git(['config', 'user.email', 'dev@example.com'], { cwd: project })
  await git(['add', '-A'], { cwd: project })
  await git(['commit', '-q', '-m', 'Add env'], { cwd: project })
  await git(['rm', '-q', '--cached', '.env'], { cwd: project })
  await fs.rm(join(project, '.env'))
  await git(['commit', '-q', '-m', 'Remove env'], { cwd: project })
  const headBefore = (await git(['rev-parse', 'HEAD'], { cwd: project })).trim()

  await assert.rejects(
    harness.publish(project),
    (error) => error instanceof PublishError &&
      error.code === 'GITHUB_SENSITIVE_HISTORY' &&
      /历史提交/.test(error.message) &&
      /\.env/.test(error.message),
  )
  assert.equal((await git(['rev-parse', 'HEAD'], { cwd: project })).trim(), headBefore)
  assert.equal(harness.mock.repoRequests().length, 0)
})

test('a broad workspace with several child projects is refused as one project', async (t) => {
  const harness = await setupHarness(t)
  await harness.project('alpha', { 'package.json': '{"name":"alpha"}\n' })
  await harness.project('beta', { 'index.html': '<h1>Beta</h1>\n' })
  await writeFiles(harness.workspace, { 'notes.txt': 'not part of either project\n' })

  await assert.rejects(
    harness.publish(null, { projectPath: undefined }),
    (error) => error instanceof PublishError &&
      error.code === 'GITHUB_MULTI_PROJECT_WORKSPACE' &&
      /alpha/.test(error.message) &&
      /beta/.test(error.message),
  )
  assert.equal(await fs.stat(join(harness.workspace, '.git')).then(() => true, () => false), false)
  assert.equal(harness.mock.repoRequests().length, 0)

  const selected = await harness.publish(join(harness.workspace, 'alpha'), { projectPath: 'alpha' })
  assert.equal(selected.repository, 'alpha')
  assert.equal(selected.pushed, true)
})

test('project_path outside the session workspace is refused', async (t) => {
  const harness = await setupHarness(t)
  const outside = await fs.mkdtemp(join(tmpdir(), 'dsh-gh-outside-'))
  t.after(() => fs.rm(outside, { recursive: true, force: true }))
  await writeFiles(outside, { 'index.html': 'outside\n' })
  await assert.rejects(
    harness.publish(outside, { projectPath: outside }),
    (error) => error instanceof PublishError && /工作目录内/.test(error.message),
  )
})
