# NPM Auto Publisher · npm 自动发包工作台

一款带 Web 可视化界面的 npm 发布工具：拖入文件或整个文件夹即可自动打包并发布到 npm Registry；可选生成 ZIP 归档，并支持 **不加密 / 自定义密码 / 随机密码（AES-256）**。

![工作台界面](docs/screenshots/dashboard.png)

## 功能特性

- **上传即发布**：支持拖拽、多文件选择与文件夹选择；根目录的 `package.json` 会被自动识别，自动带出包名、版本、描述与许可证。
- **多 Registry**：内置 npm 官方、GitHub Packages、本地 Verdaccio 快捷填入，也支持任意 `http(s)` 地址的私有 Registry。
- **可选 ZIP 归档**：不生成 ZIP、生成普通 ZIP、生成 AES-256 加密 ZIP 三种状态一键切换。
- **两种加密密码**：自定义解压密码（最多 256 个字符，支持中文与符号）；或由服务端使用加密安全随机数生成 24 位强密码（必含大写、小写、数字、符号）。
- **发布前预检**：先执行 `npm pack --dry-run --json` 检查最终包内容与体积，再执行 `npm publish --json --ignore-scripts`。
- **Dry Run**：只打包并执行 `npm publish --dry-run`，不会上传到 Registry。
- **双重验证（扫码 / 指纹 / Passkey 或验证器动态码）**：默认走浏览器验证，**无需验证码**——发布遇到 npm 挑战时点击控制台的「打开 npm 验证页面」，用指纹、面容、设备 PIN、Passkey 或手机扫码完成验证即自动继续。只有使用验证器 App 时，才切换到「验证器动态码」填写 6 位 TOTP。
- **实时进度**：SSE 推送 7 个阶段（校验、归档、加密、清单、预检、发布、确认生效）的进度、日志与耗时；发布完成后会自动轮询 Registry 确认目标版本真正可查询，确认后才会标记为发布成功。
- **结果可下载**：发布成功后可在页面下载 ZIP、复制解压密码、复制 `npm install` 命令。
- **发布记录**：持久化保存历史；支持删除记录及对应归档文件。
- **包管理（unpublish）**：使用当前 NPM Token 查询账号名下的包，可勾选并删除（unpublish）整个包及其全部版本；删除前需二次确认。删除支持浏览器 Passkey 验证（Windows Hello / 指纹 / 面容 / 扫码，自动弹出 npm 验证页面）以及验证器动态码。注意：npm 不允许开启「绕过双重验证（bypass 2FA）」的 Granular Access Token 执行 unpublish，需使用未开启 bypass 2FA 的 Token 才能触发 Passkey / 动态码验证。
- **凭据保护**：不将 Token、动态验证码（OTP）与 ZIP 密码写入服务端历史、日志或归档；页面中填写的 NPM Token 与 ZIP 自定义密码会自动保存在当前浏览器本地（`localStorage`），便于下次打开自动填充，清空输入即同步移除。Token 只在发布阶段写入任务隔离目录的临时 `.npmrc`，任务结束后随工作目录一并删除；日志自动脱敏。npm 返回的浏览器验证链接也只保存在当前任务内存中，任务结束即清除。

## 环境要求

- Node.js **>= 20.17.0**
- 随 Node.js 安装的 npm CLI（`npm` 命令需在 `PATH` 中）
- Windows、macOS 或 Linux

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 启动服务（默认 http://127.0.0.1:3000）
npm start
```

打开浏览器访问 <http://127.0.0.1:3000>。

### 使用环境变量或 .env

```powershell
# Windows PowerShell
Copy-Item .env.example .env
# 编辑 .env，按需填写 NPM_TOKEN、PORT 等
npm run start:env
```

```bash
# macOS / Linux
cp .env.example .env
npm run start:env
```

`npm start` 直接读取当前进程环境变量，不会自动加载 `.env`；`npm run start:env` 会加载项目根目录的 `.env`（对应 `node --env-file=.env src/server.js`）。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `3000` | 监听端口 |
| `DATA_DIR` | `.data` | 历史记录、归档与临时目录的根目录 |
| `DEFAULT_REGISTRY` | `https://registry.npmjs.org/` | 页面默认 Registry，可随时在页面修改 |
| `NPM_TOKEN` | 空 | 服务端 Token；页面留空时使用。页面填写时以页面为准；两者都留空时尝试使用本机 npm 登录态 |
| `MAX_FILE_SIZE_MB` | `100` | 单文件上限（1–2048） |
| `MAX_TOTAL_SIZE_MB` | `300` | 单次上传总大小上限（1–4096）；文件数量不限 |
| `PACK_TIMEOUT_MS` | `120000` | `npm pack` 超时（1000–1800000 毫秒） |
| `PUBLISH_TIMEOUT_MS` | `180000` | `npm publish` 超时（1000–1800000 毫秒） |
| `VERIFY_TIMEOUT_MS` | `120000` | 发布后轮询 Registry 确认版本生效的超时（1000–1800000 毫秒） |
| `VERIFY_INTERVAL_MS` | `2000` | 发布后轮询 Registry 的间隔（100–60000 毫秒） |
| `PUBLISH_CONCURRENCY` | `2` | 同时执行的任务数（1–8），其余任务排队 |
| `HISTORY_LIMIT` | `50` | 持久化历史记录条数上限（1–500） |

> 默认仅监听 `127.0.0.1`。工具自身不含登录鉴权，页面可提交 npm Token；如需在局域网或公网访问，请在前面加带身份认证的 HTTPS 反向代理。

## 使用说明

1. **上传内容**：拖入文件/文件夹，或点击“选择文件 / 选择文件夹”。**选择文件夹、拖入文件夹或选择多个文件均不限制文件数量**；仍保留单文件大小上限（默认 100 MB）与单次上传总大小上限（默认 300 MB）。选择文件夹时会自动去掉最外层文件夹名，将其内部作为包根目录（例如选择 `ui-kit/` 后，`ui-kit/package.json` 会成为根目录 `package.json`）。受保护的 `.npmrc`、`.git`、`node_modules` 会被拒绝上传。
2. **填写发布信息**：包名（支持 `@scope/name`）、SemVer 版本号、发布标签（`latest` / `next` / `beta` 等）、访问权限（`public` / `restricted`，后者仅用于作用域包）、许可证、描述、Registry、可选 Token。若 npm 账号启用了双重验证，在「双重验证方式」中选择：**扫码 / 指纹 / Passkey（默认，无需验证码）**，或 **验证器动态码（仅验证器 App）**；详见下方“双重验证”。
3. **配置 ZIP（可选）**：打开“生成 ZIP 归档”，再选择：
   - **不加密**：普通 ZIP 归档，仅用于分发。
   - **自定义密码**：输入自己的解压密码，界面实时显示强度；支持显示/隐藏与“随机生成”。
   - **随机密码**：发布时由服务端生成 24 位强密码，发布成功后显示在结果面板。
4. **选择是否 Dry Run**，点击“开始发布”。
5. 在右侧“发布控制台”查看实时进度。成功后：
   - 下载生成的 ZIP；
   - 复制解压密码（仅加密归档时显示）；
   - 复制 `npm install <包名>@<版本>` 安装命令；
   - 在“发布记录”中查看或删除记录。

![移动端 ZIP 加密选项](docs/screenshots/mobile-zip-options.png)

### 两种打包模式

| | 不生成 ZIP（直接发布） | 生成 ZIP（归档发布） |
| --- | --- | --- |
| 上传内容 | 原样作为 npm 包文件发布 | 只被打进 ZIP 归档 |
| npm 包内文件 | 上传的源码/文档 + 生成的 `package.json` | **只有 `package.json` 与 ZIP 归档本身** |
| `package.json` | 保留上传的字段，并合并表单中的 `name`、`version`、`description`、`license`、`publishConfig`；自动移除 `private: true` | 重新生成精简清单，保留 `author`、`contributors`、`homepage`、`repository`、`bugs`、`keywords`、`funding` 等元数据 |
| 加密 | 不适用 | ZIP 可选普通、自定义密码或随机密码 AES-256 加密 |
| 适用场景 | 发布可被 `import`/`require` 的常规 npm 包 | 把 ZIP（例如构建产物、素材、文档、含密码保护的交付物）随 npm 包分发；开启加密后，npm 包内不会出现明文源文件 |

归档文件名规则：`@scope/name@1.2.3` → `scope-name-1.2.3.zip`；无作用域包 `demo@1.2.3` → `demo-1.2.3.zip`。

### ZIP 加密与解压

- 使用 `archiver-zip-encrypted` 写入 **WinZip AES-256（AE-1）** 加密流，密码在压缩时直接参与加密，不会先生成明文 ZIP 再加密。
- 加密 ZIP 下载后，请使用支持 WinZip AES 的解压工具（如 7-Zip、WinRAR、Bandizip 等）并输入发布结果中的密码。不同操作系统自带解压工具对 AES ZIP 的支持有差异；本项目自动化测试使用 `@zip.js/zip.js` 验证解密。
- 密码区分大小写，支持中文、空格与常见符号。
- **请及时保存随机密码**：随机生成的 ZIP 密码只存在于任务内存，不写入 `history.json`、日志或归档；服务重启或删除记录后无法从本工具取回密码。自定义 ZIP 密码与 NPM Token 仅保存在当前浏览器本地（`localStorage`），不会写入服务端历史、日志或归档。Token 仅在发布阶段临时写入隔离工作目录的 `.npmrc`，任务结束后立即删除。

### Token 与 Registry 说明

- Token 优先级：页面输入 > 环境变量 `NPM_TOKEN` > 本机 npm 登录态（`~/.npmrc`）。
- 页面提交 Token 时，服务端只在任务工作目录生成临时 `.npmrc`，通过 `--userconfig` 传给 npm；任务结束（无论成功或失败）即删除临时目录与 npm 缓存。
- GitHub Packages 要求使用与仓库所有者一致的作用域包名，Registry 填 `https://npm.pkg.github.com/`。
- 发布使用 `--ignore-scripts`，不会在打包或发布阶段执行上传包中的生命周期脚本。
- 常见错误（401/403/404/409/422/EOTP/网络超时）会在控制台给出中文提示；404 与 409 会先按状态码精确归类，不再误报为 403。遇到 409 请提升版本号；遇到 404 请检查 Registry 地址与 Token 的创建/写入权限。

### 双重验证（扫码 / 指纹 / Passkey 与验证器动态码）

不少 npm 账号在发布时会被 Registry 要求双重验证（`EOTP`）。表单的「双重验证方式」提供两种方式，**默认是浏览器验证，无需任何验证码**：

![双重验证方式：扫码 / 指纹 / Passkey 或验证器动态码](docs/screenshots/05-auth-methods.png)

1. **扫码 / 指纹 / Passkey（默认选中，无需验证码）**：保持「扫码 / 指纹 / Passkey」选中，验证码输入框不会出现。点击发布后，若 npm 返回浏览器验证地址，右侧控制台会显示“请在浏览器中完成 npm 身份验证”和 **打开 npm 验证页面** 按钮。点击按钮，在新打开的 npm 验证页面按提示**扫描二维码并用指纹确认**（也支持面容、设备 PIN 或 Passkey）。验证完成后不要关闭本工具页面，任务会自动续跑并发布成功。
2. **验证器动态码（仅验证器 App）**：只有使用 Google Authenticator、Microsoft Authenticator 等 6 位 TOTP 时，才切换到「验证器动态码」，此时才会出现输入框；填写验证器当前动态码（兼容 `123 456` 这类带空格写法）。验证码只随本次发布传给 npm，发布结束后立即从内存与表单清除，不写入日志、历史记录或任务结果。

![浏览器验证进行中：控制台显示打开 npm 验证页面按钮](docs/screenshots/05-browser-verification-pending.png)

点击「打开 npm 验证页面」后得到的验证链接属于一次性凭据，仅在当前任务运行期间出现在任务快照与 SSE 事件中；任务结束、失败或服务重启后即消失，不会出现在日志和 `history.json` 中。

补充说明：

- **Dry Run 不会触发 2FA**：预检不上传任何内容，双重验证方式选项会置灰，验证码输入框隐藏；即使 API 请求带了 `otp` 也会被忽略。
- **只支持传统 OTP 的私有 Registry**：使用默认浏览器方式时，如果 Registry 没有返回浏览器验证地址，任务会明确提示“未提供浏览器验证入口”，并提示切换到「验证器动态码」；请选择该方式填写动态码后重新提交。使用默认方式发布到仅支持 TOTP 的私有 Registry 前，也可以先切到「验证器动态码」。
- **动态码无效或过期**：控制台会提示“一次性验证码无效或已过期”，请等待验证器刷新后重新提交。
- **浏览器验证依赖 npm CLI 内部能力**：工具在发布时通过预加载脚本 `src/lib/npmAuthBridge.cjs` 接入 npm 的官方浏览器验证流程（本机 npm 11.20.0 的 mock 流程实测通过）。如果当前 npm CLI 的目录结构不同，会自动退回普通 `npm publish`，此时请改用「验证器动态码」方式。
- 浏览器验证必须在**同一个运行中的服务进程**内完成；如果验证期间重启服务，本次任务会中断，重新提交即可。

## API 一览

页面完全基于以下 HTTP API 工作，便于脚本或 CI 集成。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查 |
| `GET` | `/api/config` | 前端配置：默认 Registry、是否已配置环境变量 Token、上传限制 |
| `POST` | `/api/publish` | 提交发布任务；`multipart/form-data`，字段 `files`（可多个）与 `config`（JSON 字符串）；返回 `202` 与 `{ jobId, job }` |
| `GET` | `/api/jobs/:id` | 查询任务快照（状态、进度、步骤、日志、结果）；等待浏览器验证时含临时 `auth` 字段 |
| `GET` | `/api/jobs/:id/events` | SSE 实时事件流，事件名 `job`；终态后自动结束 |
| `GET` | `/api/jobs/:id/download` | 下载任务的 ZIP 归档 |
| `GET` | `/api/history` | 发布历史列表 |
| `DELETE` | `/api/history/:id` | 删除历史记录与对应归档文件（进行中的任务返回 409） |
| `POST` | `/api/packages/list` | 查询 Token 账号名下的包；JSON 字段 `registry`、`token`（留空使用 `NPM_TOKEN`）；返回 `{ username, items }` |
| `POST` | `/api/packages/delete` | 启动删除（unpublish）整个包及全部版本的任务；JSON 字段 `registry`、`token`、`name`、可选 `otp`；返回 `202` 与 `{ taskId, task }`，需要 Passkey 验证时 `task.status` 为 `auth` 且带 `authUrl` |
| `GET` | `/api/packages/delete/:taskId` | 查询删除任务状态；`status` 为 `running` / `auth` / `success` / `failed` |

`config` JSON 字段：

```jsonc
{
  "name": "demo-archive",          // 可省略：根目录有 package.json 时自动识别
  "version": "1.0.0",              // 可省略：取自 package.json，否则默认 1.0.0
  "registry": "https://registry.npmjs.org/",
  "tag": "latest",
  "access": "public",              // public | restricted（restricted 仅限 @scope/name）
  "description": "可选描述",
  "license": "MIT",
  "token": "可选 npm Token",        // 留空则使用 NPM_TOKEN / 本机 npm 登录态
  "otp": "654321",                  // 可选：仅验证器动态码方式需要；6–64 位字母数字，可带空格/连字符，Dry Run 时忽略。扫码/指纹/Passkey 方式请留空或省略
  "dryRun": false,
  "zip": {
    "enabled": true,
    "encryption": "random",        // none | custom | random
    "password": "仅 custom 模式需要"
  }
}
```

`curl` 示例（Dry Run + 随机密码加密 ZIP）：

```bash
curl -X POST http://127.0.0.1:3000/api/publish \
  -F "files=@./dist/index.js;filename=src/index.js" \
  -F "files=@./dist/README.md;filename=README.md" \
  -F 'config={"name":"demo-archive","version":"1.0.0","registry":"https://registry.npmjs.org/","tag":"latest","access":"public","license":"MIT","dryRun":true,"zip":{"enabled":true,"encryption":"random"}}'
```

成功后可通过 `GET /api/jobs/<jobId>` 读取结果（含 `artifact.password` 与下载地址），或直接访问 `GET /api/jobs/<jobId>/download`。

需要浏览器验证时，运行中的任务快照会出现 `auth: { state: "pending", url: "https://...", openedAt: "..." }`；验证完成、任务结束或失败后恢复为 `auth: null`。`url` 是 npm 返回的一次性验证入口，只应在本机页面打开。

## 数据目录与清理

```text
.data/
├─ history.json            # 发布历史（不含 token、OTP、临时 auth 链接、日志明细与 ZIP 密码）
├─ artifacts/<jobId>/      # 可供下载的 ZIP 归档，删除历史时一并删除
├─ incoming/<uuid>/        # 上传暂存，任务结束或校验失败后清理
└─ work/<jobId>/           # 隔离的构建目录、临时 npm 缓存与认证配置，任务结束后清理
```

- 可用 `DATA_DIR` 指向其他磁盘目录。
- 删除“发布记录”只清理本工具的记录与归档文件，不会删除或撤回已经发布到 Registry 的包。

## 项目结构

```text
src/
├─ server.js                 # 启动入口
├─ app.js                    # Express 路由、上传接收与错误处理
├─ config.js                 # 环境变量与默认配置
└─ lib/
   ├─ jobManager.js          # 任务队列、步骤/进度/SSE、历史与临时目录清理
   ├─ npmPublisher.js        # 调用 npm pack / npm publish、错误归类
   ├─ npmAuthBridge.cjs      # 发布时预加载：把 npm 的浏览器 2FA 验证地址转成实时事件
   ├─ archive.js             # ZIP 归档（普通 / WinZip AES-256）
   ├─ manifest.js            # 自动识别 package.json 与生成发布清单
   ├─ validation.js          # 包名、版本、路径、配置校验与随机密码
   └─ errors.js              # HttpError
public/                      # 无构建步骤的原生 HTML / CSS / JS 前端
test/                        # 集成测试、错误归类单元测试与本地 Mock Registry
docs/screenshots/            # 界面截图
```

## 测试

```bash
npm test
```

集成测试会启动本地 Mock Registry 与真实 `npm` CLI，覆盖 10 个场景，并配合 4 个错误归类单元测试：

1. 随机密码加密 ZIP 的真实发布：校验 npm tarball 仅包含 `package.json` 与加密 ZIP、密文内无明文、下载解密、错误密码被拒、SSE 终态回放、日志/历史/磁盘无敏感信息、删除记录。
2. 自定义密码（含中文与符号）ZIP 的 Dry Run：不向 Registry 发起 PUT，可正确解密。
3. 不加密 ZIP 的 Dry Run：可正常读取归档内容。
4. 不生成 ZIP 的直接发布：自动移除 `private`、保留源码结构、使用环境变量 Token、`--ignore-scripts`。
5. Registry 返回 401：任务失败并给出中文提示、不泄露 Token、不残留临时文件。
6. 新建包的 PUT 返回 404：即使 npm 文案同时提到 403 或“没有权限”字样，也归类为 404（E404），给出 Registry 地址与 Token 权限排查提示，不误报为 403。
7. 浏览器 2FA：npm 挑战地址经任务快照/SSE 到达前端、模拟用户打开验证页面后自动续跑并发布成功；终态清除链接，Token 与一次性令牌不落日志或历史。
8. 验证器动态码：带空格输入可用且只提交一次；错误验证码、仅支持传统 OTP 的 Registry 留空验证码都有明确中文提示（引导使用「验证器动态码」），且不泄露凭据。
9. Dry Run 跳过 2FA；格式错误的验证码在创建任务前返回 400。
10. 输入校验与路径安全：非法包名/版本/密码/Registry/标签/权限、`..` 路径穿越、受限文件与重复路径等。

`test/npmPublisher.test.js` 额外校验错误归类优先级：E404 不误报 403、E409 优先于宽泛的 “cannot publish over” 文案、真实 403 仍提示权限问题、EOTP 提示指向「验证器动态码」。

测试不会向公共 npm Registry 发布任何内容。

## 常见问题

- **发布返回 401 / EOTP**：确认 Token 有效且有权发布目标包；账号开启 2FA 时，默认保持「扫码 / 指纹 / Passkey」，点击控制台弹出的「打开 npm 验证页面」完成指纹/通行密钥验证；只有使用验证器 App 时才切到「验证器动态码」填写 6 位动态码（见“双重验证”）。若使用 Granular Access Token，也请确认该 Token 被允许发布目标包并绕过 2FA（如适用）。
- **403 / 404 / 409**：403 多为包名被占用或 Token 无作用域权限，或该 Token 是只允许发布既有包的 Granular Token；404 请检查 Registry 地址，以及 Token 是否有创建新包与写入目标包的权限（Granular Token 选择 Read and write）；409 表示该版本已存在，请提升 `version`。
- **发布到 GitHub Packages 失败**：包名必须是 `@owner/name`，`registry` 为 `https://npm.pkg.github.com/`，Token 需有 `write:packages` 权限。
- **想先看最终 npm 包里有什么**：开启 Dry Run，控制台会列出预检文件数、包大小与解压后大小；ZIP 模式下最终包固定为 `package.json` + ZIP。
- **端口被占用**：在 `.env` 或环境中修改 `PORT`，或在 PowerShell 中执行 `$env:PORT=3100; npm start`。
