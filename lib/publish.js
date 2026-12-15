import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const HISTORY_OUTPUT_BYTES = 16 * 1024 * 1024
const MAX_FILE_BYTES = 95 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const SETUP_SCRIPT = fileURLToPath(new URL('../scripts/save-github-token.sh', import.meta.url))
const SAFETY_START = '# >>> dsh-github-publish safety >>>'
const SAFETY_END = '# <<< dsh-github-publish safety <<<'
const SAFETY_PATTERNS = [
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '.envrc',
  '.DS_Store',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.cache/',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.keystore',
  '*.jks',
  'id_rsa',
  'id_rsa.*',
  'id_ed25519',
  'id_ed25519.*',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  'credentials.json',
  'secrets.json',
  'service-account*.json',
  '*.log',
]
const ROOT_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'mix.exs',
  'deno.json',
  'deno.jsonc',
]
const CHILD_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
  'index.html',
]

export class PublishError extends Error {
  constructor(message, code = 'GITHUB_PUBLISH_FAILED') {
    super(message)
    this.name = 'PublishError'
    this.code = code
  }
}

function abortError() {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

function clip(text, limit) {
  const value = String(text ?? '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function formatPathList(paths) {
  return `${paths.slice(0, 10).join('、')}${paths.length > 10 ? ` 等 ${paths.length} 个文件` : ''}`
}

export function sanitizeRepoName(raw) {
  let name = String(raw ?? '')
    .normalize('NFKD')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 80)
    .replace(/[-._]+$/g, '')
  if (!name) name = 'project'
  return name
}

export function parseGitHubRemote(input) {
  const value = String(input ?? '').trim()
  if (!value) return null
  let match = value.match(/^https?:\/\/(?:[^/@\s]+@)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/?$/i)
  if (!match) {
    match = value.match(/^(?:ssh:\/\/)?(?:[^/@\s]+@)?(?:www\.)?github\.com[:/]([^/\s]+)\/([^/\s]+)\/?$/i)
  }
  if (!match) return null
  const owner = match[1]
  let repository = match[2]
  if (repository.endsWith('.git')) repository = repository.slice(0, -4)
  if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repository)) return null
  if (!repository || repository === '.' || repository === '..') return null
  return { owner, repository }
}

export function isSensitivePath(relativePath) {
  const parts = String(relativePath ?? '').split('/').filter(Boolean)
  const base = parts.at(-1) ?? ''
  if (!base) return false
  if (/^\.env(?:\.|$)/i.test(base)) {
    return !/^\.env\.(?:example|sample|template)$/i.test(base)
  }
  if (/\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(base)) return true
  if (/^id_(?:rsa|ed25519)(?:\..*)?$/i.test(base) && !/\.pub$/i.test(base)) return true
  if (/^\.(?:npmrc|netrc|pypirc|git-credentials)$/i.test(base)) return true
  if (/^(?:credentials|secrets)\.(?:json|ya?ml)$/i.test(base)) return true
  if (/^service-account.*\.json$/i.test(base)) return true
  return false
}

export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('***')
    }
  }
  return output.replace(/(https?:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, '$1***@')
}

async function pathExists(path) {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Detect a broad workspace that directly contains several project folders.
 * Git repository roots and roots with a strong project manifest are never
 * treated as containers, so publishing an existing repo root stays possible.
 */
async function findChildProjects(directory) {
  if (await pathExists(join(directory, '.git'))) return null
  for (const marker of ROOT_PROJECT_MARKERS) {
    if (await pathExists(join(directory, marker))) return null
  }
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch {
    return null
  }
  const projects = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const child = join(directory, entry.name)
    if (await pathExists(join(child, '.git'))) {
      projects.push(entry.name)
      continue
    }
    for (const marker of CHILD_PROJECT_MARKERS) {
      if (await pathExists(join(child, marker))) {
        projects.push(entry.name)
        break
      }
    }
  }
  return projects.length >= 2 ? projects : null
}

function sensitivePathsFromOutput(stdout, { stripLeadingNewline = false } = {}) {
  const result = []
  for (let path of String(stdout ?? '').split('\0')) {
    if (!path) continue
    if (stripLeadingNewline) path = path.replace(/^\n+/, '')
    if (path && isSensitivePath(path)) result.push(path)
  }
  return [...new Set(result)]
}

function runProcess(command, args, options = {}) {
  const { cwd, env, input, timeoutMs = DEFAULT_TIMEOUT_MS, signal, maxOutputBytes = MAX_OUTPUT_BYTES } = options
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(abortError())
      return
    }
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    let aborted = false
    let overflow = false

    const capture = (current, chunk) => {
      if (current.length >= maxOutputBytes) {
        overflow = true
        return current
      }
      const next = current + chunk
      if (next.length > maxOutputBytes) {
        overflow = true
        return next.slice(0, maxOutputBytes)
      }
      return next
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout = capture(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = capture(stderr, chunk)
    })

    const kill = () => {
      try {
        child.kill('SIGTERM')
      } catch {}
      const hardKill = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
      }, 1_500)
      hardKill.unref?.()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    const onAbort = () => {
      aborted = true
      kill()
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    child.on('error', (error) => {
      if (done) return
      done = true
      cleanup()
      rejectPromise(error)
    })
    child.on('close', (code, exitSignal) => {
      if (done) return
      done = true
      cleanup()
      resolvePromise({
        code: code ?? null,
        signal: exitSignal,
        stdout,
        stderr,
        timedOut,
        aborted,
        overflow,
      })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

function ensureGitResult(result, subcommand, secrets) {
  if (result.aborted) throw abortError()
  if (result.timedOut) throw new PublishError('Git 命令执行超时，请稍后重试。')
  if (result.code !== 0) {
    const detail = redactSecrets((result.stderr || result.stdout || '').trim(), secrets)
    throw new PublishError(
      `Git 命令失败${subcommand ? `（git ${subcommand}）` : ''}：${clip(detail, 1_200) || `退出码 ${result.code}`}`,
    )
  }
  return result
}

function parseGitCredentialOutput(stdout) {
  const fields = {}
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const index = line.indexOf('=')
    if (index <= 0) continue
    const key = line.slice(0, index)
    if (key === 'capability[]') continue
    fields[key] = line.slice(index + 1)
  }
  return fields
}

async function readGitCredential({ cwd, env, signal }) {
  let result
  try {
    result = await runProcess('git', ['credential', 'fill'], {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      input: 'protocol=https\nhost=github.com\n\n',
      timeoutMs: 20_000,
      signal,
    })
  } catch {
    return null
  }
  if (result.aborted) throw abortError()
  if (result.code !== 0) return null
  const fields = parseGitCredentialOutput(result.stdout)
  if (!fields.password) return null
  return {
    token: fields.password,
    username: fields.username || null,
  }
}

class GitHubApi {
  constructor({ token, apiBase, signal, fetchImpl = globalThis.fetch }) {
    this.token = token
    this.apiBase = String(apiBase || 'https://api.github.com').replace(/\/+$/, '')
    this.signal = signal
    this.fetchImpl = fetchImpl
  }

  async request(method, path, body) {
    const timeout = AbortSignal.timeout(25_000)
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'User-Agent': 'dsh-github-publish',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    try {
      response = await this.fetchImpl(`${this.apiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
    } catch (error) {
      if (this.signal?.aborted) throw abortError()
      if (error?.name === 'TimeoutError' || timeout.aborted) {
        throw new PublishError('请求 GitHub API 超时，请检查网络后重试。')
      }
      throw new PublishError(`无法连接 GitHub API：${clip(error?.message || String(error), 300)}`)
    }
    const text = await response.text()
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {}
    }
    if (!response.ok) {
      const error = new PublishError(
        `GitHub API ${method} ${path} 失败（${response.status}）：${clip(data?.message || text || response.statusText, 300)}`,
      )
      const githubMessage = data?.message ?? ''
      const remaining = response.headers.get('x-ratelimit-remaining')
      const retryAfter = Number.parseInt(response.headers.get('retry-after') ?? '', 10)
      const ssoHeader = response.headers.get('x-github-sso') ?? ''
      error.status = response.status
      error.githubMessage = githubMessage
      error.rateLimited =
        (response.status === 403 || response.status === 429) &&
        (remaining === '0' || /rate limit/i.test(githubMessage) || response.status === 429)
      error.sso =
        response.status === 403 &&
        (/saml|sso/i.test(githubMessage) || /required/i.test(ssoHeader))
      error.retryAfter = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null
      throw error
    }
    return data
  }

  getUser() {
    return this.request('GET', '/user')
  }

  async getRepo(owner, repository) {
    try {
      return await this.request(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`,
      )
    } catch (error) {
      if (error.status === 404) return null
      throw error
    }
  }

  async repoIsEmpty(owner, repository) {
    try {
      const branches = await this.request(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/branches?per_page=1`,
      )
      return Array.isArray(branches) && branches.length === 0
    } catch (error) {
      if (error.status === 409) return true
      throw error
    }
  }

  createRepo(name, isPrivate, description) {
    const body = { name, private: isPrivate }
    if (description) body.description = description
    return this.request('POST', '/user/repos', body)
  }
}

function missingCredentialError(setupScriptPath) {
  return new PublishError(
    '未找到可用的 GitHub 凭证。请在终端运行 `bash "' + setupScriptPath + '"` 保存一个有上传权限的 PAT（经典 PAT 需 repo 范围；细粒度 PAT 需 Administration 或 Repository creation 写权限，以及 Contents 写权限），或设置环境变量 GITHUB_TOKEN / GH_TOKEN 后重启 DSH，然后重试。',
    'GITHUB_AUTH_MISSING',
  )
}

function invalidCredentialError(setupScriptPath) {
  return new PublishError(
    'GitHub 凭证无效或已过期。请重新生成一个有上传权限的 PAT（经典 PAT 需 repo 范围；细粒度 PAT 需 Administration 或 Repository creation 写权限，以及 Contents 写权限），然后运行 `bash "' + setupScriptPath + '"` 更新凭证，或更新 GITHUB_TOKEN / GH_TOKEN 后重启 DSH，再重试。',
    'GITHUB_AUTH_INVALID',
  )
}

function rateLimitError(error, context) {
  const wait = error.retryAfter ? `建议等待约 ${error.retryAfter} 秒后重试。` : '请稍后重试。'
  return new PublishError(
    `GitHub API 请求被限流（${error.status}）：${context}。${wait}${clip(error.githubMessage, 160)}`,
    'GITHUB_RATE_LIMITED',
  )
}

function ssoError(error, context) {
  return new PublishError(
    `GitHub 访问被组织 SAML SSO 策略阻止（403）：${context}。请先在 GitHub 设置中为该令牌授权当前组织，再重试。${clip(error.githubMessage, 160)}`,
    'GITHUB_SSO_REQUIRED',
  )
}

async function resolveAuth({ token, env, cwd, apiBase, signal, fetchImpl, setupScriptPath }) {
  const candidates = []
  const addCandidate = (value, source) => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (!trimmed) return
    if (candidates.some((candidate) => candidate.token === trimmed)) return
    candidates.push({ token: trimmed, source })
  }
  if (token !== undefined) addCandidate(token, 'option')
  if (candidates.length === 0) {
    addCandidate(env.GITHUB_TOKEN, 'GITHUB_TOKEN')
    addCandidate(env.GH_TOKEN, 'GH_TOKEN')
    const credential = await readGitCredential({ cwd, env, signal })
    if (credential) addCandidate(credential.token, 'git-credential')
  }
  if (candidates.length === 0) throw missingCredentialError(setupScriptPath)

  let hadInvalid = false
  let lastError
  for (const candidate of candidates) {
    const api = new GitHubApi({
      token: candidate.token,
      apiBase,
      signal,
      fetchImpl,
    })
    try {
      const user = await api.getUser()
      if (!user?.login) {
        hadInvalid = true
        continue
      }
      return {
        token: candidate.token,
        source: candidate.source,
        login: user.login,
        name: user.name || user.login,
        email: user.email || null,
        api,
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error
      if (error.rateLimited) throw rateLimitError(error, '无法验证 GitHub 身份')
      if (error.sso) throw ssoError(error, '无法验证 GitHub 身份')
      if (error.status === 401 || error.status === 403) {
        hadInvalid = true
        lastError = error
        continue
      }
      throw error
    }
  }
  if (hadInvalid) {
    const error = invalidCredentialError(setupScriptPath)
    if (lastError) error.cause = lastError
    throw error
  }
  throw invalidCredentialError(setupScriptPath)
}

function mapApiError(error, context) {
  if (error instanceof PublishError) {
    if (error.rateLimited || error.status === 429) return rateLimitError(error, context)
    if (error.sso) return ssoError(error, context)
    if (error.status === 401) {
      return new PublishError(
        `GitHub 认证失败（401）：${context}。当前令牌无效或已过期。`,
        error.code,
      )
    }
    if (error.status === 403) {
      return new PublishError(
        `GitHub 拒绝访问（403）：${context}。令牌可能缺少权限：经典 PAT 需要 repo 范围；细粒度 PAT 需要 Administration（或 Repository creation）写权限，以及 Contents 写权限。${clip(error.githubMessage, 160)}`,
        error.code,
      )
    }
    if (error.status === 404) {
      return new PublishError(
        `GitHub 未找到资源（404）：${context}。请确认令牌有权访问该仓库。`,
        error.code,
      )
    }
  }
  return new PublishError(`${context}：${error.message}`, error.code)
}

function parsePorcelainZ(stdout) {
  const tokens = String(stdout ?? '').split('\0')
  const entries = []
  let index = 0
  while (index < tokens.length) {
    const entry = tokens[index++]
    if (!entry || entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const path = entry.slice(3)
    if (xy.includes('R') || xy.includes('C')) index++
    entries.push({ xy, path })
  }
  return entries
}

function makeAskpassScript() {
  if (process.platform === 'win32') {
    return [
      '@echo off',
      'echo %1 | findstr /I "Username" >nul',
      'if %errorlevel%==0 (type "%DSH_GIT_ASKPASS_USER_FILE%") else (type "%DSH_GIT_ASKPASS_TOKEN_FILE%")',
      '',
    ].join('\r\n')
  }
  return [
    '#!/bin/sh',
    'case "$1" in',
    '  *[Uu]sername*) cat "$DSH_GIT_ASKPASS_USER_FILE" ;;',
    '  *) cat "$DSH_GIT_ASKPASS_TOKEN_FILE" ;;',
    'esac',
    '',
  ].join('\n')
}

async function writeAskpassFiles({ username, token }) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'dsh-github-publish-'))
  const scriptName = process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh'
  const script = join(directory, scriptName)
  const userFile = join(directory, 'username')
  const tokenFile = join(directory, 'token')
  try {
    await fs.writeFile(userFile, `${username}\n`, { mode: 0o600 })
    await fs.writeFile(tokenFile, `${token}\n`, { mode: 0o600 })
    await fs.writeFile(script, makeAskpassScript(), { mode: 0o700 })
    if (process.platform !== 'win32') await fs.chmod(script, 0o700)
    return {
      directory,
      env: {
        GIT_ASKPASS: script,
        GIT_TERMINAL_PROMPT: '0',
        DSH_GIT_ASKPASS_USER_FILE: userFile,
        DSH_GIT_ASKPASS_TOKEN_FILE: tokenFile,
      },
    }
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function pushFailure(error, { existingOrigin, createdRepository, url, commit, branch }) {
  const message = error.message || ''
  const shortCommit = commit.slice(0, 7)
  const originState = existingOrigin
    ? '沿用已有 origin'
    : createdRepository
      ? '本次新建，origin 已设置'
      : '复用已有空仓库，origin 已设置'
  const state = `当前仓库：${url}（${originState}）；分支 ${branch}，本地提交 ${shortCommit} 已保留。重试不会重复创建仓库。`
  const withState = (text, code) => new PublishError(`${text}\n${state}`, code)

  if (/non-fast-forward|fetch first|remote contains work that you do not have|current branch is behind|Updates were rejected because the remote contains work/i.test(message)) {
    const next = existingOrigin
      ? '请先合并或变基远端提交后重试；如果不想推送到这个仓库，请移除或调整 origin。'
      : '请移除或调整刚设置的 origin 后，用新的 repository 名称再次上传。'
    return new PublishError(
      `推送被远端拒绝：远端存在本地没有的提交，不会强制推送。${next}\n${state}\n原始错误：${clip(message, 600)}`,
      'GITHUB_PUSH_REJECTED',
    )
  }
  if (/protected branch|GH006|hook declined|pre-receive hook declined|refusing to allow/i.test(message)) {
    return withState(
      `推送被远端规则拒绝（分支保护或服务端钩子），不会强制推送。请让仓库管理员调整规则，或改用新分支/仓库。原始错误：${clip(message, 600)}`,
      'GITHUB_PUSH_POLICY',
    )
  }
  if (/Authentication failed|could not read Username|Permission to .* denied|returned error: 403|HTTP 403/i.test(message)) {
    return withState(
      `GitHub 拒绝了推送（认证失败或没有写权限）。请确认令牌拥有 repo 范围（或 Contents 写权限）。原始错误：${clip(message, 600)}`,
      'GITHUB_PUSH_AUTH',
    )
  }
  return withState(error.message || '推送失败。', error.code)
}

function validateRepositoryName(name) {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..' || name.endsWith('.git')) {
    throw new PublishError('仓库名只能包含字母、数字、点、短横线和下划线，且不能以 .git 结尾。')
  }
  if (name.length > 100) throw new PublishError('仓库名不能超过 100 个字符。')
}

async function resolveTarget({
  projectDir,
  origin,
  repository,
  visibility,
  auth,
}) {
  if (origin !== null) {
    const parsed = parseGitHubRemote(origin)
    if (!parsed) {
      throw new PublishError('项目已有 origin 远程，但它不指向 GitHub。为避免误改远程，未做任何提交；请先移除或调整 origin，再重试。')
    }
    let info
    try {
      info = await auth.api.getRepo(parsed.owner, parsed.repository)
    } catch (error) {
      throw mapApiError(error, `无法访问现有远程仓库 ${parsed.owner}/${parsed.repository}`)
    }
    if (!info) {
      throw new PublishError(
        `现有 origin 指向的 GitHub 仓库 ${parsed.owner}/${parsed.repository} 不存在或无权访问。请确认仓库存在及令牌权限，或移除 origin 后重试。`,
        'GITHUB_REMOTE_NOT_FOUND',
      )
    }
    const visibilityValue = info.private === true ? 'private' : info.private === false ? 'public' : 'unknown'
    return {
      owner: parsed.owner,
      repository: parsed.repository,
      visibility: visibilityValue,
      create: false,
      existingOrigin: true,
      renamedFrom: null,
      sanitizedNote: null,
    }
  }

  const explicit = typeof repository === 'string' && repository.trim()
    ? repository.trim().replace(/\.git$/i, '')
    : null
  const wantedVisibility = visibility === 'public' ? 'public' : 'private'
  if (explicit) {
    if (explicit.includes('/') || explicit.includes('\\')) {
      throw new PublishError('repository 只填仓库名即可，不支持包含用户名或斜杠。')
    }
    validateRepositoryName(explicit)
    let existing
    try {
      existing = await auth.api.getRepo(auth.login, explicit)
    } catch (error) {
      throw mapApiError(error, `无法检查仓库 ${auth.login}/${explicit}`)
    }
    if (existing) {
      let empty = false
      try {
        empty = await auth.api.repoIsEmpty(auth.login, explicit)
      } catch (error) {
        throw mapApiError(error, `无法检查仓库 ${auth.login}/${explicit} 是否为空`)
      }
      if (!empty) {
        throw new PublishError(
          `GitHub 上已存在非空仓库 ${auth.login}/${explicit}。请用 repository 参数换一个仓库名，或在这个项目里先配置好 origin。`,
          'GITHUB_REPO_EXISTS',
        )
      }
      const existingVisibility = existing.private === true ? 'private' : 'public'
      if (existingVisibility !== wantedVisibility) {
        throw new PublishError(
          `GitHub 上已存在同名空仓库 ${auth.login}/${explicit}，但它的可见性（${existingVisibility === 'private' ? '私有' : '公开'}）与请求的可见性（${wantedVisibility === 'private' ? '私有' : '公开'}）不一致。请换一个仓库名，或调整 visibility。`,
          'GITHUB_REPO_VISIBILITY_MISMATCH',
        )
      }
    }
    return {
      owner: auth.login,
      repository: explicit,
      visibility: wantedVisibility,
      create: existing === null,
      existingOrigin: false,
      renamedFrom: null,
      sanitizedNote: null,
    }
  }

  const rawDirectoryName = basename(projectDir)
  const baseName = sanitizeRepoName(rawDirectoryName)
  const sanitizedNote = baseName === rawDirectoryName
    ? null
    : `目录名「${rawDirectoryName}」包含 GitHub 仓库名不支持的字符，已使用 ${baseName} 作为默认仓库名。`
  let candidate = baseName
  for (let index = 0; index < 25; index += 1) {
    if (index > 0) candidate = `${baseName.slice(0, 75)}-${index + 1}`
    let existing
    try {
      existing = await auth.api.getRepo(auth.login, candidate)
    } catch (error) {
      throw mapApiError(error, `无法检查仓库 ${auth.login}/${candidate}`)
    }
    if (!existing) {
      return {
        owner: auth.login,
        repository: candidate,
        visibility: wantedVisibility,
        create: true,
        existingOrigin: false,
        renamedFrom: candidate === baseName ? null : baseName,
        sanitizedNote,
      }
    }
    let empty = false
    try {
      empty = await auth.api.repoIsEmpty(auth.login, candidate)
    } catch (error) {
      throw mapApiError(error, `无法检查仓库 ${auth.login}/${candidate} 是否为空`)
    }
    if (empty) {
      const existingVisibility = existing.private === true ? 'private' : 'public'
      if (existingVisibility !== wantedVisibility) continue
      return {
        owner: auth.login,
        repository: candidate,
        visibility: wantedVisibility,
        create: false,
        existingOrigin: false,
        renamedFrom: candidate === baseName ? null : baseName,
        sanitizedNote,
      }
    }
  }
  throw new PublishError(
    `无法为项目 ${baseName} 找到可用的仓库名（尝试了 ${baseName} 及 -2 到 -25）。请用 repository 参数指定一个仓库名。`,
    'GITHUB_REPO_NAME_EXHAUSTED',
  )
}

export async function publishProject(options = {}) {
  const {
    sessionCwd,
    projectPath = '.',
    repository,
    visibility,
    description,
    commitMessage,
    token,
    env = process.env,
    apiBase = env.DSH_GITHUB_API_BASE || 'https://api.github.com',
    signal,
    maxFileBytes = MAX_FILE_BYTES,
    setupScriptPath = SETUP_SCRIPT,
    fetchImpl = globalThis.fetch,
  } = options

  if (!sessionCwd) throw new PublishError('缺少当前会话工作目录，无法上传项目。')
  if (visibility !== undefined && visibility !== 'private' && visibility !== 'public') {
    throw new PublishError('visibility 只支持 private 或 public。')
  }
  if (commitMessage !== undefined) {
    if (typeof commitMessage !== 'string' || commitMessage.trim().length === 0) {
      throw new PublishError('提交说明不能为空。')
    }
    if (commitMessage.length > 5_000) throw new PublishError('提交说明过长（最多 5000 个字符）。')
  }
  if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) {
    throw new PublishError('maxFileBytes 配置无效。')
  }

  let sessionReal
  try {
    sessionReal = await fs.realpath(sessionCwd)
  } catch {
    throw new PublishError('当前会话工作目录不存在。')
  }
  const candidatePath = resolve(sessionCwd, projectPath || '.')
  let projectDir
  try {
    projectDir = await fs.realpath(candidatePath)
  } catch {
    throw new PublishError(`项目目录不存在：${candidatePath}`)
  }
  const location = relative(sessionReal, projectDir)
  if (location.startsWith('..') || isAbsolute(location)) {
    throw new PublishError('project_path 必须位于当前会话工作目录内。')
  }
  let stat
  try {
    stat = await fs.stat(projectDir)
  } catch {
    throw new PublishError(`无法读取项目目录：${projectDir}`)
  }
  if (!stat.isDirectory()) throw new PublishError(`project_path 不是目录：${projectDir}`)

  if (projectDir === sessionReal) {
    const childProjects = await findChildProjects(projectDir)
    if (childProjects) {
      throw new PublishError(
        `当前会话工作目录包含多个项目（${childProjects.slice(0, 5).join('、')}${childProjects.length > 5 ? ` 等 ${childProjects.length} 个目录` : ''}），不能把整个工作目录当作一个项目上传。请把 project_path 设为具体的项目子目录。`,
        'GITHUB_MULTI_PROJECT_WORKSPACE',
      )
    }
  }

  const secrets = []
  const baseGitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' }
  const gitRaw = async (args, extra = {}) => {
    let result
    try {
      result = await runProcess('git', args, {
        cwd: projectDir,
        env: { ...baseGitEnv, ...extra.env },
        input: extra.input,
        timeoutMs: extra.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: extra.maxOutputBytes,
        signal,
      })
    } catch (error) {
      if (error.code === 'ENOENT') throw new PublishError('未找到 git 命令，请先安装 Git。')
      throw new PublishError(`无法运行 git：${clip(error.message, 300)}`)
    }
    if (result.aborted) throw abortError()
    return result
  }
  const git = async (args, extra = {}) => {
    const result = await gitRaw(args, extra)
    return ensureGitResult(result, extra.subcommand ?? args.find((arg) => !arg.startsWith('-')) ?? '', secrets)
  }
  const readIndexedSensitivePaths = async () => {
    const result = await gitRaw(['ls-files', '-z'])
    ensureGitResult(result, 'ls-files', secrets)
    return sensitivePathsFromOutput(result.stdout)
  }
  const trackedSensitiveError = (paths) => new PublishError(
    `检测到被 Git 跟踪的敏感文件：${formatPathList(paths)}。为保护密钥，已中止上传；即使这些文件当前没有改动也不会推送。请把它们移出 Git 跟踪（git rm --cached）并删除工作区文件，或改写历史后再试。`,
    'GITHUB_SENSITIVE_FILE',
  )

  // Refuse to operate on a project that is only a subdirectory of a larger Git repo.
  const toplevelResult = await gitRaw(['rev-parse', '--show-toplevel'])
  if (toplevelResult.timedOut) throw new PublishError('Git 命令执行超时，请稍后重试。')
  let repoExists = false
  if (toplevelResult.code === 0) {
    let top = toplevelResult.stdout.trim()
    if (top) {
      try {
        top = await fs.realpath(top)
      } catch {}
      if (resolve(top) !== resolve(projectDir)) {
        throw new PublishError(
          `项目目录位于另一个 Git 仓库内（${top}）。请把 project_path 指向仓库根目录，或先移出该仓库再上传。`,
          'GITHUB_NESTED_REPO',
        )
      }
      repoExists = true
    }
  }

  let origin = null
  if (repoExists) {
    const originResult = await gitRaw(['config', '--get', 'remote.origin.url'])
    if (originResult.code === 0 && originResult.stdout.trim()) origin = originResult.stdout.trim()
  }
  if (origin !== null && !parseGitHubRemote(origin)) {
    throw new PublishError(
      '项目已有 origin 远程，但它不指向 GitHub。为避免误改远程，未做任何提交；请先移除或调整 origin，再重试。',
      'GITHUB_NON_GITHUB_ORIGIN',
    )
  }

  const auth = await resolveAuth({
    token,
    env,
    cwd: projectDir,
    apiBase,
    signal,
    fetchImpl,
    setupScriptPath,
  })
  secrets.push(auth.token)

  const target = await resolveTarget({
    projectDir,
    origin,
    repository,
    visibility,
    auth,
  })

  if (!repoExists) {
    await git(['init', '-q', '-b', 'main'], { timeoutMs: 60_000 })
    repoExists = true
  }

  const gitDirResult = await git(['rev-parse', '--absolute-git-dir'], { timeoutMs: 30_000 })
  const gitDir = gitDirResult.stdout.trim()
  const excludePath = join(gitDir, 'info', 'exclude')
  {
    await fs.mkdir(join(gitDir, 'info'), { recursive: true })
    let existing = ''
    try {
      existing = await fs.readFile(excludePath, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PublishError(`无法读取 Git 排除规则：${error.message}`)
    }
    if (!existing.includes(SAFETY_START)) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
      const separator = existing.trim().length > 0 ? '\n' : ''
      const block = `${prefix}${separator}${SAFETY_START}\n${SAFETY_PATTERNS.join('\n')}\n${SAFETY_END}\n`
      await fs.appendFile(excludePath, block, 'utf8')
    }
  }

  const statusResult = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const changes = parsePorcelainZ(statusResult.stdout)
  const sensitive = []
  const oversized = []
  const seenPaths = new Set()
  for (const change of changes) {
    if (!change.path || seenPaths.has(change.path)) continue
    seenPaths.add(change.path)
    if (isSensitivePath(change.path)) sensitive.push(change.path)
    try {
      const fileStat = await fs.lstat(join(projectDir, change.path))
      if (fileStat.isFile() && fileStat.size > maxFileBytes) {
        oversized.push({ path: change.path, size: fileStat.size })
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PublishError(`无法检查文件 ${change.path}：${error.message}`)
    }
  }
  if (sensitive.length > 0) {
    throw new PublishError(
      `检测到敏感文件将被提交：${formatPathList(sensitive)}。请删除它们，或先把它们移出 Git 跟踪（git rm --cached），再重试。`,
      'GITHUB_SENSITIVE_FILE',
    )
  }
  if (oversized.length > 0) {
    const details = oversized
      .slice(0, 5)
      .map((file) => `${file.path}（${formatBytes(file.size)}）`)
      .join('、')
    throw new PublishError(
      `以下文件超过单文件上传上限 ${formatBytes(maxFileBytes)}：${details}${oversized.length > 5 ? ` 等 ${oversized.length} 个文件` : ''}。请移出项目或使用 Git LFS 后重试。`,
      'GITHUB_FILE_TOO_LARGE',
    )
  }

  const headBeforeResult = await gitRaw(['rev-parse', '--verify', '-q', 'HEAD'])
  const hadHead = headBeforeResult.code === 0
  if (hadHead) {
    const branchResult = await gitRaw(['symbolic-ref', '--short', '-q', 'HEAD'])
    if (branchResult.code !== 0 || !branchResult.stdout.trim()) {
      throw new PublishError('当前仓库处于 detached HEAD 状态，无法确定要推送的分支。请先切换到 main 或新建一个分支。', 'GITHUB_DETACHED_HEAD')
    }
  } else {
    const branchResult = await gitRaw(['symbolic-ref', '--short', '-q', 'HEAD'])
    if (branchResult.code !== 0 || !branchResult.stdout.trim()) {
      await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], { timeoutMs: 30_000 })
    }
  }

  const indexedSensitive = await readIndexedSensitivePaths()
  if (indexedSensitive.length > 0) throw trackedSensitiveError(indexedSensitive)
  if (hadHead) {
    const historyResult = await gitRaw(
      ['log', 'HEAD', '--format=', '--name-only', '-z', '--no-renames'],
      { timeoutMs: 120_000, maxOutputBytes: HISTORY_OUTPUT_BYTES },
    )
    ensureGitResult(historyResult, 'log', secrets)
    if (historyResult.overflow) {
      throw new PublishError(
        '仓库历史过大，无法完成敏感文件路径检查；为避免把历史中的密钥一并上传，已中止。请在一个全新目录中只复制当前安全文件后再上传。',
        'GITHUB_HISTORY_TOO_LARGE',
      )
    }
    const historySensitive = sensitivePathsFromOutput(historyResult.stdout, { stripLeadingNewline: true })
    if (historySensitive.length > 0) {
      throw new PublishError(
        `该 Git 仓库的历史提交中出现过敏感文件路径：${formatPathList(historySensitive)}。推送到 GitHub 会连同历史一起上传，已中止，且未创建或更新远程仓库。请用 git filter-repo 等工具清理历史，或在一个全新目录中只复制当前安全文件后再上传。`,
        'GITHUB_SENSITIVE_HISTORY',
      )
    }
  }

  await git(['add', '-A'], { timeoutMs: 180_000 })
  const postAddSensitive = await readIndexedSensitivePaths()
  if (postAddSensitive.length > 0) throw trackedSensitiveError(postAddSensitive)
  let stagedResult = await gitRaw(['diff', '--cached', '--name-only', '-z'])
  if (stagedResult.code !== 0 && !hadHead) {
    stagedResult = await gitRaw(['ls-files', '-z'])
  }
  if (stagedResult.code !== 0) {
    ensureGitResult(stagedResult, 'diff', secrets)
  }
  const stagedFiles = String(stagedResult.stdout ?? '').split('\0').filter(Boolean)
  let committedFiles = 0
  let madeCommit = false
  let commit
  const notes = []

  if (stagedFiles.length > 0) {
    const nameResult = await gitRaw(['config', '--get', 'user.name'])
    if (nameResult.code !== 0 || !nameResult.stdout.trim()) {
      await git(['config', 'user.name', auth.name || auth.login], { timeoutMs: 30_000 })
    }
    const emailResult = await gitRaw(['config', '--get', 'user.email'])
    if (emailResult.code !== 0 || !emailResult.stdout.trim()) {
      const fallbackEmail = auth.email || `${auth.login}@users.noreply.github.com`
      await git(['config', 'user.email', fallbackEmail], { timeoutMs: 30_000 })
    }
    const message = commitMessage?.trim() || (hadHead ? 'Update project' : 'Initial commit')
    await git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], {
      timeoutMs: 120_000,
      subcommand: 'commit',
    })
    committedFiles = stagedFiles.length
    madeCommit = true
  } else if (!hadHead) {
    throw new PublishError(
      '项目里没有可上传的文件（目录为空，或所有文件都被忽略了）。',
      'GITHUB_EMPTY_PROJECT',
    )
  } else {
    notes.push('没有新改动需要提交。')
  }

  const headResult = await git(['rev-parse', 'HEAD'], { timeoutMs: 30_000, subcommand: 'rev-parse' })
  commit = headResult.stdout.trim()
  const branchResult = await git(['symbolic-ref', '--short', '-q', 'HEAD'], {
    timeoutMs: 30_000,
    subcommand: 'symbolic-ref',
  })
  const branch = branchResult.stdout.trim()
  if (!branch) throw new PublishError('无法确定当前分支名。')

  let createdRepository = false
  if (!target.existingOrigin) {
    if (target.create) {
      let created
      try {
        created = await auth.api.createRepo(
          target.repository,
          target.visibility !== 'public',
          description?.trim() || undefined,
        )
      } catch (error) {
        throw mapApiError(error, `无法创建 GitHub 仓库 ${target.owner}/${target.repository}`)
      }
      if (created?.name) target.repository = created.name
      if (created?.owner?.login) target.owner = created.owner.login
      createdRepository = true
      notes.push('已创建新的 GitHub 仓库。')
    } else {
      notes.push('复用了已存在的空仓库。')
    }
    const remoteUrl = `https://github.com/${target.owner}/${target.repository}.git`
    await git(['remote', 'add', 'origin', remoteUrl], { timeoutMs: 30_000, subcommand: 'remote' })
  }
  const repoUrl = `https://github.com/${target.owner}/${target.repository}`
  if (target.sanitizedNote) notes.push(target.sanitizedNote)
  if (target.renamedFrom) {
    notes.push(`同名仓库已存在，已改用 ${target.repository}。`)
  }

  let pushed = false
  let askpass
  try {
    askpass = await writeAskpassFiles({ username: auth.login, token: auth.token })
    const pushEnv = askpass.env
    try {
      await git(['-c', 'credential.helper=', 'push', '-u', 'origin', 'HEAD'], {
        env: pushEnv,
        timeoutMs: 180_000,
        subcommand: 'push',
      })
    } catch (error) {
      throw pushFailure(error, {
        existingOrigin: target.existingOrigin,
        createdRepository,
        url: repoUrl,
        commit,
        branch,
      })
    }
    let verify
    try {
      verify = await git(['-c', 'credential.helper=', 'ls-remote', 'origin', `refs/heads/${branch}`], {
        env: pushEnv,
        timeoutMs: 60_000,
        subcommand: 'ls-remote',
      })
    } catch (error) {
      throw new PublishError(
        `推送命令已执行，但无法确认远端分支状态：${clip(error.message, 500)}\n当前仓库：${repoUrl}；分支 ${branch}，本地提交 ${commit.slice(0, 7)} 已保留。请检查网络后重试，重试不会重复创建仓库。`,
        'GITHUB_PUSH_VERIFY_FAILED',
      )
    }
    const firstLine = verify.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    const remoteSha = firstLine ? firstLine.split(/\s+/)[0] : ''
    if (remoteSha !== commit) {
      throw new PublishError(
        `推送后远端分支 ${branch} 未指向本地提交 ${commit.slice(0, 7)}，上传可能未完成。\n当前仓库：${repoUrl}；本地提交已保留，请检查网络后重试，重试不会重复创建仓库。`,
        'GITHUB_PUSH_VERIFY_FAILED',
      )
    }
    pushed = true
  } finally {
    if (askpass) await fs.rm(askpass.directory, { recursive: true, force: true }).catch(() => {})
  }
  if (!madeCommit) notes.push('远端已是最新版本。')

  return {
    url: repoUrl,
    owner: target.owner,
    repository: target.repository,
    visibility: target.visibility,
    branch,
    commit,
    filesCommitted: committedFiles,
    createdRepository,
    pushed,
    notes,
  }
}

export function formatPublishResult(result) {
  const lines = [`已上传到 GitHub：${result.url}`]
  const visibility = result.visibility === 'private' ? '私有' : result.visibility === 'public' ? '公开' : '未确认'
  const parts = [`${result.owner}/${result.repository}`, visibility, `分支 ${result.branch}`, `提交 ${result.commit.slice(0, 7)}`]
  lines.push(parts.join(' · '))
  if (result.filesCommitted > 0) lines.push(`本次提交：${result.filesCommitted} 个文件`)
  for (const note of result.notes || []) lines.push(`- ${note}`)
  return lines.join('\n')
}
