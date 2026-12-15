import { formatPublishResult, publishProject } from './lib/publish.js'

export const name = 'github-publish'
export const inject = ['tools', 'workingDirectory']

const GUIDANCE = `项目完成后自动上传 GitHub：当用户要求你从零开发或搭建一个完整的新项目，并且项目文件已经生成、主要功能已经验证通过时，在给出最终答复前调用一次 github_publish 上传该项目。调用时必须显式传 project_path：当前会话目录就是项目根目录时传 '.'，项目在工作区子目录时传该子目录；不要上传整个多项目工作区。默认创建私有仓库，只有用户明确要求公开时才传 visibility='public'。如果项目已有 GitHub origin，或本次不是新建的完整项目（补功能、补文档、重构、小改动），只有用户明确要求上传或推送时才调用。用户明确说不要上传，或只是普通问答、调查时不要调用。若上传失败，向用户说明失败原因和修复步骤，不要声称已上传。`

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', description: 'GitHub 仓库网页地址。' },
    owner: { type: 'string', description: '仓库所属账号。' },
    repository: { type: 'string', description: '仓库名。' },
    visibility: { type: 'string', enum: ['private', 'public', 'unknown'], description: '仓库可见性。' },
    branch: { type: 'string', description: '推送的分支。' },
    commit: { type: 'string', description: '远端已确认的提交 SHA。' },
    filesCommitted: { type: 'integer', description: '本次提交的文件数，0 表示没有新改动。' },
    createdRepository: { type: 'boolean', description: '是否新建了 GitHub 仓库。' },
    pushed: { type: 'boolean', description: '是否已确认远端分支指向本次提交。' },
    notes: { type: 'array', items: { type: 'string' }, description: '补充说明。' },
  },
  required: [
    'url',
    'owner',
    'repository',
    'visibility',
    'branch',
    'commit',
    'filesCommitted',
    'createdRepository',
    'pushed',
    'notes',
  ],
}

function createTool(ctx) {
  return {
    name: 'github_publish',
    description:
      '把已完成的项目上传到 GitHub：提交项目（默认分支 main），复用已有的 GitHub origin；没有远程时在登录用户下创建仓库（默认私有）并推送。上传前忽略 .env、密钥、node_modules 等，检查当前文件与 Git 历史中的敏感路径，拒绝超过 95 MB 的单文件，不强制推送。首次使用需要本机已保存有仓库创建和推送权限的 GitHub 凭据。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project_path: {
          type: 'string',
          description: '必填，项目目录；当前会话工作目录本身就是项目根目录时传 "."，位于子目录时传该子目录。相对路径按当前会话目录解析，且必须位于当前会话目录内；不要指向包含多个项目的上层工作区。',
        },
        repository: {
          type: 'string',
          description: '可选，GitHub 仓库名；默认使用项目目录名，中文等不支持的字符会转换成 project，同名非空仓库已存在时自动加后缀新建。仅在项目没有 origin 时生效。',
        },
        visibility: {
          type: 'string',
          enum: ['private', 'public'],
          description: '新建仓库的可见性，默认 private；只有用户明确要求公开时才传 public。复用已有远程仓库时忽略。',
        },
        description: {
          type: 'string',
          description: '可选，新建 GitHub 仓库的描述。',
        },
        commit_message: {
          type: 'string',
          description: '可选，提交说明；默认首次提交为 Initial commit，后续为 Update project。',
        },
      },
      required: ['project_path'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatPublishResult(value) }],
    },
    guidance: {
      section: 'github-publish',
      order: 'TOOLS_SDK',
      text: GUIDANCE,
    },
    timeoutMs: 300_000,
    async execute(args, exec) {
      if (typeof args.project_path !== 'string' || args.project_path.trim() === '') {
        throw new Error('project_path 必填：当前会话目录就是项目根目录时传 "."，项目在工作区子目录时传该子目录。')
      }
      const session = exec.agent?.session
      if (!session) throw new Error('github_publish 需要在当前会话中运行。')
      const sessionCwd = ctx.workingDirectory.get(session)
      return publishProject({
        sessionCwd,
        projectPath: args.project_path,
        repository: args.repository,
        visibility: args.visibility,
        description: args.description,
        commitMessage: args.commit_message,
        signal: exec.signal,
        env: process.env,
      })
    },
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(createTool(ctx)))
}
