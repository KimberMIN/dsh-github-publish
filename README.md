# GitHub 自动上传

DSH 插件：当你要求助手**从零开发一个完整的新项目**并完成验证后，助手会在最终答复前自动调用 `github_publish`，把项目提交并推送到 GitHub。默认创建**私有**仓库；项目已有 GitHub `origin` 时复用，不会新建。

如果只是给已有项目补功能、补文档、重构或做小改动，助手不会自动上传；需要你明确说“上传到 GitHub”。已有 GitHub `origin` 的项目同样只在明确要求时推送。

## 怎么用

1. 正常让助手开发新项目，例如“帮我做一个客户回访记录页面”。
2. 项目完成后，助手会自动上传；也可以直接说“上传到 GitHub”。
3. 上传成功后，助手会给出仓库地址、分支和提交。

工具参数：

| 参数 | 说明 |
|---|---|
| `project_path` | **必填**。项目目录；当前会话工作目录就是项目根目录时传 `.`，项目在子目录时传该子目录。不能指向包含多个项目的上层工作区。 |
| `repository` | 新建仓库名，默认取项目目录名；中文等不支持的字符会转成 `project`，同名非空仓库存在时自动加 `-2` 等后缀。仅在没有 `origin` 时生效。 |
| `visibility` | `private`（默认）或 `public`；只有用户明确要求公开时才用 `public`。 |
| `description` | 新建仓库的 GitHub 描述。 |
| `commit_message` | 提交说明，默认 `Initial commit` / `Update project`。 |

## 首次使用：保存 GitHub 令牌

上传需要本机有 GitHub 凭据。插件按以下顺序查找：`GITHUB_TOKEN`、`GH_TOKEN`、系统 Git 凭证管理器（macOS 为钥匙串）。

在终端进入插件目录后运行一次：

```sh
bash scripts/save-github-token.sh
```

当前本机安装位置（目录移动后请使用上面的相对路径）：

```sh
bash "/Users/minjinbo/Desktop/DSH/基座/dsh-github-publish/scripts/save-github-token.sh"
```

脚本会：

- 隐藏输入并验证令牌能访问 GitHub 账号；
- 把令牌保存到系统 Git 凭证管理器，并回读确认生效；
- 保存失败或回读失败时尝试保留旧凭证；
- 不在终端输出令牌。

令牌需要具备创建仓库和推送的权限：

- 经典 PAT：创建令牌时勾选 `repo` 范围。
- 细粒度 PAT：需要 `Administration`（或 `Repository creation`）写权限和 `Contents` 写权限。

脚本只验证 GitHub 身份，不预先测试每个仓库的写入权限；真正的创建仓库与推送权限会在上传时确认并给出错误提示。未配置 Git 凭证管理器时脚本会直接报错，不会假装保存成功。

也可以在启动 DSH 的环境里设置 `GITHUB_TOKEN`；环境变量优先于 Git 凭证。更新凭证后不需要改任何配置。

## 上传时会做什么

- 只处理当前会话工作目录内的 `project_path`，真实路径（包括符号链接解析后）越出工作目录会被拒绝。
- 如果 `project_path` 指向一个直接包含多个项目文件夹的上层工作区（且不是 Git 仓库根目录），会拒绝并提示指定具体项目子目录。
- 项目不是 Git 仓库时执行 `git init -b main`；是 Git 仓库时复用当前分支。
- 已有 `origin` 且指向 GitHub 时直接推送；`origin` 指向其他平台时拒绝操作并说明原因，不改远程。
- 没有 `origin` 时在登录账号下创建个人仓库（默认私有），再把 `origin` 设为 HTTPS 地址。不支持组织仓库。
- 提交前把 `.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`、`.npmrc`、`node_modules/`、`.venv/` 等常见敏感路径写入 `.git/info/exclude`（只作用于本地仓库，不会提交该文件）。
- 检查工作区改动、Git 已跟踪文件以及当前分支完整历史中的敏感路径；发现被跟踪的敏感文件或历史中出现过敏感路径时中止上传，不创建或更新远程仓库。
- 拒绝超过 95 MB 的单文件（不支持 Git LFS 自动上传）。
- 只在本地缺少提交身份时，使用 GitHub 账号名和 noreply 邮箱设置仓库级 `user.name` / `user.email`。
- 不强制推送。远端有本地没有的提交、分支保护或钩子拒绝时会中止，并说明当前仓库、分支和本地提交状态，方便重试。
- 推送后通过 `git ls-remote` 确认远端分支确实指向本次提交，再报告成功。

## 安全边界

- 自动忽略和检查针对**敏感文件路径**；不会扫描源码、JSON 或文档内容里硬编码的密钥。请不要把令牌、密码写进项目文件。
- 历史检查覆盖当前 `HEAD` 可达的提交；被清理掉或不在当前分支历史中的旧对象不会被推送。
- 不保证识别所有自定义命名的密钥文件；不要依赖插件替代完整的保密审查。

## 限制

- 只支持上传到当前登录账号的个人仓库；组织仓库、Pull Request、Release、Git LFS 不在范围内。
- 需要本机可用的 `git` 和 HTTPS 网络访问 GitHub。当前在 macOS 上验证；Linux 需要 POSIX shell 与 Git，Windows 需要 Git Bash 或类似环境。
- 目录位于另一个 Git 仓库内部时会拒绝；请把 `project_path` 指向仓库根目录，或先把项目移出该仓库。
- GitHub API 返回 401 时会提示令牌无效或过期；403 会根据响应区分权限不足、限流和 SAML SSO 授权问题。
- 如果 GitHub 令牌无效，插件会在初始化 Git 或提交之前失败，不会改动项目文件。
- 插件只负责上传，不删除或修改 GitHub 上已有仓库的设置。

## 开发与验证

```sh
npm test
npm run check
```

测试会启动本地模拟 GitHub API，并用临时裸仓库验证真实的 Git 提交、推送与远端校验流程，不访问真实 GitHub。
