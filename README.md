# ptpltools-cn · dev 工程分支

本分支（`dev`）是 `ptpltools-cn` 的**开发与质量验证分支**，与公开精简分支 `main` 配对维护。本 README 面向开发、审查与测试执行，只说明门禁（Gate）、测试套件（Test Suite）及分支同步的工程用法；面向终端用户的功能与使用说明见 `main` 分支的 `README.md`。

## 1. 分支模型与目录约定

| 分支 | 本机工作目录（Git worktree） | Git 跟踪的根目录内容 | 职责 |
| --- | --- | --- | --- |
| `main` | `D:\ptpltools-cn` | `README.md`、`Start-PetitPlanet.cmd`、`Stop-PetitPlanet.cmd`、`client-config.json`、`client/`、`package.json`、`runtime/`、`server/`、`shared/`（共 9 项） | 仅包含可直接运行的工具代码，保持公开根目录精简 |
| `dev` | `D:\ptpltools-cn-dev` | `main` 的 9 项 + `scripts/` + `test/`（共 11 项） | 跟踪测试套件与门禁脚本，执行质量门禁与离线回归测试 |

- 两个目录共享同一个 `.git` 仓库（通过 `git worktree` 关联），分支互不切换干扰。
- `main` 工作区磁盘上**不存在** `test/` 与 `scripts/`，因此在 `main` 目录里直接运行 `npm test` 或 `npm run verify` 会因找不到目标路径失败——**所有门禁与测试命令都必须在 `dev` 工作目录下执行**。
- 本仓库未跟踪 `.gitignore` / `.gitattributes`。本地密钥、抓包、运行缓存与个人文件的忽略保护统一放在仓库共享的 `.git/info/exclude`（不入库）中。

## 2. 运行环境硬性约定

1. **Node 版本**：`package.json` 声明 `"engines": { "node": ">=26.15.1" }`。`runtime\node.exe` 即官方 Node.js LTS `v26.15.1`（代号 `Lithium`）Windows x64 可执行文件，SHA-256 与官方发布物 `win-x64/node.exe` 完全一致（`b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e`）。
2. **零第三方依赖**：`package.json` 不含任何 `dependencies` / `devDependencies`。无需也不应执行 `npm install` 引入外部包；门禁与测试全部只使用 Node 内置模块。
3. **必须显式使用 `runtime\node.exe`**：
   - 本机系统 PATH 中可能没有 `node`（直接敲 `node` 或 `npm test` 会因找不到可执行文件失败）。
   - 门禁脚本内部的语法检查使用 `process.execPath --check`（即用启动门禁的那个 node 去检查）。显式以 `runtime\node.exe` 启动，可保证语法检查与被测代码使用同一个运行时版本，不受外部 Node 版本差异影响。
   - `package.json` 中虽保留 `"verify": "node scripts/verify-core-guidelines.mjs"` 与 `"test": "node --test test/"`，但仅在你已把 `>=26.15.1` 的 Node 配入 PATH 时才适用；本机标准做法如下文全路径调用。
4. **工作目录（CWD）必须是 `dev` 仓库根目录**：部分测试以相对路径读取 `server/data/...`、`server/packet-capture.jsonl` 等文件。执行命令前先确保终端当前目录为 `D:\ptpltools-cn-dev`。
5. **LF 换行要求**：门禁对磁盘上的被检文件直接检查 `\r\n`。Windows 若开启全局 `core.autocrlf=true`，`git checkout` 会把文件转成 CRLF 导致门禁失败。本仓库本地配置已设为 `git config core.autocrlf false`（存于 `.git/config`，不入库）。

## 3. 门禁（verify-core-guidelines）使用说明

### 3.1 执行命令与退出码

在 `D:\ptpltools-cn-dev` 根目录执行：

```bat
:: 标准门禁检查（日常提交前必跑）
runtime\node.exe scripts\verify-core-guidelines.mjs

:: 清理基线中已经不存在的陈旧指纹条目（只减不增，不会新增豁免）
runtime\node.exe scripts\verify-core-guidelines.mjs --prune
```

- **通过**：标准输出 `verify-core-guidelines: PASS（...）`，进程退出码 `0`。
- **失败**：进程退出码 `1`，把所有失败项一次性汇总输出到 stderr（不是遇第一个错就中断，便于一次修完）。
- 门禁**不启动游戏、不挂载 WinDivert、不请求 UAC、不访问外网**，只读源码并调用 `git diff` / `git ls-files` / `node --check`。

### 3.2 检查项精确口径

| 类别 | 检查范围 | 规则与实现 | 典型报错前缀 |
| --- | --- | --- | --- |
| JS 语法 | `server/src`、`client`、`shared`、`scripts`、`test` 下所有 `.js`/`.mjs`/`.cjs`（排除路径含 `windivert\LICENSE` 的文件） | 逐文件调用 `process.execPath --check` | `语法错误: <相对路径>` |
| JSON 合法性 | `package.json` | `JSON.parse` | `package.json JSON 错误:` |
| 页面内嵌脚本语法 | `server/src/page.js` 中所有 `<script ...>...</script>` 块 | 提取脚本体并用 `new vm.Script(s)` 编译校验 | `内嵌页面脚本语法错误:` |
| G.5 禁止嵌套三元 | `server/src`、`client`、`shared`、`test`（`scripts/` 下普通文件豁免本项，但门禁脚本自身受下方 `selfNested` 检查） | 自研 JS 分词器 `tokenizeJs` + 栈式 `?`/`:` 配对；`core-guidelines.baseline.json` 之外出现嵌套三元即失败 | `G.5 新增嵌套三元: <file>` |
| 门禁脚本自约束 | `scripts/verify-core-guidelines.mjs` 自身 | `selfNested` 必须等于 `0`（门禁自身不得有嵌套三元） | `G.5 门禁脚本自身含嵌套三元` |
| 文本换行与冲突标记 | 见下方「文本卫生检查集合」 | 禁止 CRLF、必须恰好一个末尾 `\n`、禁止行首 `<<<<<<<` / `=======` / `>>>>>>>` | `CRLF 换行` / `文件必须以恰好一个换行结尾` / `遗留合并冲突标记` |

**文本卫生检查集合**（理解「为什么某个文件也被查了」的关键）：

- 集合来源为三者并集：
  1. `git diff --name-only --diff-filter=ACMR origin/main` 列出的改动文件（注意对照基准是远端跟踪分支 **`origin/main`**，不是本地 `main` HEAD）；
  2. `git ls-files --others --exclude-standard` 列出的未被忽略未跟踪文件；
  3. **`scripts/` 和 `test/` 目录下的全部文件**（无条件全量扫描，包含本地未跟踪脚本）。
- 再按扩展名过滤为 `.js` / `.mjs` / `.cjs` / `.json` / `.md` / `.css` / `.html` 以及 `.gitignore` / `.gitattributes`，并显式跳过 `client-config.json`（本地启动器会写入本机 token）。
- 因此：**在 `scripts/` 下临时写的本地脚本（如 `build-local-schema.mjs`）如果是 CRLF 或末尾多/少换行，也会触发门禁失败**。

### 3.3 G.5 分词器与基线规则

- **分词器行为**：能正确跳过注释、单/双引号字符串、正则字面量与模板字符串；模板 `${...}` 插值内部递归分词并正确处理插值内的正则字面量（例如插值表达式中写 `s.replace(/"/g, "-")`，正则里出现引号也不会被误判为字符串结束而吞掉后续反引号与花括号）。多字符运算符 `??`、`?.` 作为独立 token 处理，不会被误判为条件表达式 `?`。
- **嵌套判定**：遇到 `?` 时将当前圆括号、方括号、花括号深度压栈；遇到 `:` 时从栈顶向下寻找相同括号深度组合的一条记录弹出配对。若遇到 `?` 时栈内已存在未配对的 `?`（嵌套层级 ≥ 2），即计为一次嵌套三元。
- **基线文件**：`scripts/core-guidelines.baseline.json`，结构为 `{ "version": 1, "rule": "G.5", "files": { "<相对路径>": ["<指纹>", ...] } }`。指纹为 `?` 前后固定窗口 token 序列的 SHA-1 前 16 位。
- **当前状态**：`"files": {}`（**空基线，全仓零容忍**）。这意味着**仓库当前不允许存在任何一处嵌套三元**，不存在任何存量豁免额度。
- **基线只减不增原则**：
  - 禁止为了让门禁通过而手动往 `files` 里新增条目。
  - 合规修法是把嵌套三元改为提前赋值的局部变量、`if/else` 或 `switch`、查表对象（lookup map），例如先 `const opts = ...` 构造好参数对象再传入，避免「外层三元包对象字面量、对象里再放三元」。
  - `--prune` 只做交集收缩（`intersectMultiset`）：对每个非空基线键用 `intersectMultiset(代码当前指纹, 原基线指纹)` 收缩数组（仅保留代码里仍存在的条目），绝不新增任何键或条目；输出 `baseline --prune 清理陈旧条目 N 个`。在空基线下执行不会引入任何条目。

### 3.4 常见失败排查

| 报错 | 根因 | 处理方法 |
| --- | --- | --- |
| `CRLF 换行（要求 LF）: xxx` | `core.autocrlf` 转换或编辑器存成了 CRLF | 执行 `git config core.autocrlf false`，用编辑器或脚本把该文件转为 LF（若改动已提交需同步重新落盘） |
| `文件必须以恰好一个换行结尾: scripts/...` | 新建的本地脚本没有末尾换行或末尾有两个以上换行（常见原因是脚本拼接多加了换行） | 去除末尾多余空白后补恰好一个 `\n` |
| `G.5 新增嵌套三元: ...（N 处不在基线内）` | 新代码写了 `a ? (b ? x : y) : z` 或对象字面量内再嵌套三元 | 按报错给出的 `片段` 和 `[fp=...]` 定位，改为预计算局部变量、`if` 或查找表后重跑门禁 |

## 4. 测试套件使用说明

### 4.1 执行命令

全部在 `D:\ptpltools-cn-dev` 根目录下执行：

```bat
:: 运行全部测试（等价于 package.json 的 test 脚本，但显式指定运行时）
runtime\node.exe --test test/

:: 只运行指定测试文件（可一次传多个路径）
runtime\node.exe --test test/protocol-audit.test.mjs

:: 按测试名称正则筛选子集（已在 Node v26.15.1 实测）
runtime\node.exe --test --test-name-pattern=terrain test/
```

- 测试基于 Node 内置 `node:test` runner，**零第三方测试框架**，无需启动游戏或联网。
- 判定标准看**退出码为 `0` 且 `fail 0`**。输出摘要中的 `ℹ tests`、`ℹ pass`、`ℹ skipped` 用于确认执行与跳过数量，`skipped > 0` 不等于失败（见 4.4 节）。

### 4.2 测试目录构成

`test/` 由 **16 个 `*.test.mjs` 测试文件** 和 **1 个公共驱动模块 `helpers.mjs`** 组成：

| 文件 | 覆盖范围 |
| --- | --- |
| `bag-lock.test.mjs` | 本地物品锁定保护、跨自动吃/烹饪/出售兜底拦截、持久化恢复与 HTTP 边界 |
| `capture-automation.test.mjs` | 自动捕捉优先级、跳过 1★、冷却与并发/工具切换约束 |
| `capture-evidence.test.mjs` | 捕获取证记录、收藏统计、焕彩/金边分离、捕获日志持久化 |
| `eat-cook-sell.test.mjs` | 自动吃、自动烹饪（含 MCMF 烹饪流程与官方配方表）、自动出售与回退 |
| `key-schema.test.mjs` | 会话密钥流量推导与手动密钥锁、`schema.js` 字段/打包解析、`PacketHead` map、扩展 schema 加载 |
| `loot-pickup.test.mjs` | 杂项掉落拾取瞬移与还原、状态机流转 |
| `multi-guard.test.mjs` | 多人同岛检测与自动保护（停止自动化/保护协议） |
| `mushroom-gather.test.mjs` | 蘑菇与杂草合并分类、自动采集瞬移与还原 |
| `protocol-audit.test.mjs` | 深度 varint 精确解析、字段号范围（1..536870911）、packed 字段、`retcode` 名称、以及可选的真实抓包回放审计 |
| `radar21-port.test.mjs` | 土山雷达移植项（焕彩提示音默认关闭、类别匹配、每日统计、`1634` 背包快照防清空等）与页面渲染 |
| `rarity-vs-star.test.mjs` | 稀有度与体型星级区分、列表渲染列索引契约 |
| `shell-coral-gather.test.mjs` | 贝壳与珊瑚分类语义与瞬移采集 |
| `star-teleport.test.mjs` | 飞流星/漂流星事件瞬移与链式寻址 |
| `terrain-cache.test.mjs` | 合成 `BTID`/`NVDB` 二进制解析、倾斜面与平台高度插值、损坏文件回退、瞬移贴地与原点还原（含可选的本机真实缓存对拍） |
| `tooljob-sweep.test.mjs` | 砍树/挖矿任务调度、就近链式顺序与工具切换（使用虚拟时钟） |
| `web-page.test.mjs` | `page.js` 内嵌页面脚本在模拟 DOM 下的中文渲染、状态卡片与筛选控件契约 |
| `helpers.mjs` | 非测试入口（不定义测试用例），提供 `createHarness`、`spawnEntities`、`learnCaptureTemplate`、`fieldNum`、`bodyOfCmd` 等公共构造器 |

### 4.3 测试隔离与 Harness 约定（`test/helpers.mjs`）

- 每个测试通过 `createHarness(t, opts)` 创建一个独立的解码器实例与临时工作目录：
  - `dir`：位于系统临时目录下的独立目录（`os.tmpdir()` 下前缀 `ptpl-merge-test-`），测试结束时通过 `t.after` **自动递归删除**，不会污染仓库目录或真实 `state-cache.json`。
  - `dec`：`createDecoder(...)` 实例；`injected`：按顺序收集所有自动注入封包的数组（元素为解析后的帧 `{ cmdId, body, ... }`）。
  - `h.s2c(cmdId, body, extraHead)` / `h.c2s(cmdId, body, extraHead)`：构造经过 XOR 密钥流编码的 KCP push 包并喂给解码器的服务端/客户端入口，模拟真实游戏上下行流量。
  - 默认隔离真实本机文件：`key` 默认 4096 字节填充 `0x07`，`stateFile` 默认指向临时目录，`debugLogFile`/`evidenceFile`/`dailyStatsFile` 默认关闭，`terrainCacheRoot` 默认 `null`（不读玩家真实游戏地形缓存，除非测试显式传入）。
- **定时器测试规范**：砍挖、采集等周期任务跑在 `setInterval` 定时器上。测试这类任务必须开启虚拟时钟 `t.mock.timers.enable({ apis: ["Date", "setInterval"] })`，然后在循环中用 `t.mock.timers.tick(50)` 等步进推进。在同步循环里不发 tick 只发包，定时器回调不会执行。

### 4.4 本机专属可选夹具与跳过（Skip）规则

为了让 `dev` 分支在**干净 clone（不含任何本地抓包或游戏缓存）**下也能直接跑通，以下测试对本地未入库文件采用「有则全量执行，无则跳过（`t.skip`）」策略：

| 用例 | 依赖的本地文件（均不入库） | 文件存在时 | 文件不存在时 |
| --- | --- | --- | --- |
| `all real packet-capture bodies parse ...`（`protocol-audit.test.mjs`） | `server/packet-capture.jsonl`（本地开启 trace 后的真实抓包） | 逐条回放并断言 varint 精确、字段号合法（本机已实测通过） | 跳过该用例（记 1 个 skipped） |
| 扩展协议表测试（`key-schema.test.mjs`） | `server/data/proto-schema-extra.json`（本地全量官方 schema 表） | 加载全量 1,949 命令 schema 做精确校验 | 跳过该用例 |
| `real LocalLow cache integration ...`（`terrain-cache.test.mjs`） | `%USERPROFILE%/AppData/LocalLow/miHoYo/星布谷地/Navmesh` 下的主星 `2_10000030` 缓存 | 解析并与 MaaPetit 基准对拍 `11,091` 个多边形及图层标签 | 跳过该集成用例（合成二进制解析单测照常执行） |

当前本机实测基准（CWD = `D:\ptpltools-cn-dev`，无 `packet-capture.jsonl`，有 `proto-schema-extra.json` 和游戏 Navmesh 缓存）：

```text
ℹ tests 87
ℹ pass 86
ℹ fail 0
ℹ skipped 1
```

如果把本地 `server/packet-capture.jsonl` 复制到 `dev` 的 `server/` 下再跑，预期为 `tests 87 / pass 87 / skipped 0 / fail 0`。

### 4.5 新增或修改测试的工程约束

1. 文件名使用 `test/<领域>.test.mjs`；公共辅助函数放进 `helpers.mjs` 或测试文件内部，不要在测试文件顶层遗留跨用例共享的可变状态。
2. **`test/` 目录在 G.5 门禁检查范围内**：测试代码同样禁止嵌套三元，同样要求 LF 换行且恰好一个末尾换行。
3. **隐私红线**：测试中**严禁硬编码真实玩家 UID、访客 UID、`playerGuid`、GUID hex 或 token**。只用明显合成的常量（如 `1152921505033740001`、`Uid_990000001`）；确需读本机真实缓存测试时，像 `terrain-cache.test.mjs` 那样在运行时从 `fs.readdirSync` 动态匹配目录名，不把真实数字写进源码。
4. 修改了页面 DOM 结构或 `render()` 缓存逻辑时，必须同时跑 `web-page.test.mjs` 与 `radar21-port.test.mjs`（两者对表格列索引如 `children[8]`、单元格文本如稀有度列有严格断言；`page.js` 对 `stats`/`debugLogs`/`captureLog` 等使用 `domKey` 缓存跳过重绘，测试若重复调用 `render` 需保证 DOM 与状态同步）。

## 5. 从 `main` 同步代码到 `dev` 的标准流程

日常开发在 `D:\ptpltools-cn`（`main`）进行，测试与门禁在 `D:\ptpltools-cn-dev`（`dev`）执行。

```bat
:: 1. 在 main 工作目录修改业务代码，本地提交（未经用户明确要求绝不 push）
cd /d D:\ptpltools-cn
git add <业务代码文件>
git commit -m "..."

:: 2. 在 dev 工作目录合并 main；-X ours 使冲突块优先保留 dev 侧（保护 dev 专用 README 与测试文件）
cd /d D:\ptpltools-cn-dev
git merge -X ours main

:: 3. 跑门禁与全量测试，全绿后再提交 dev 侧新增/调整的测试
runtime\node.exe scripts\verify-core-guidelines.mjs
runtime\node.exe --test test/
git status --short
```

注意事项：
- 若不用 `-X ours` 而使用普通 `git merge main` 且 `README.md` 发生冲突，保留 `dev` 工程版 README：执行 `git checkout --ours README.md && git add README.md` 后再完成合并提交。
- `client-config.json` 带有本机 token 且设置了 `--skip-worktree`：**任何时候都不要对它执行 `git add`**。
- **本地专用、永不提交进 `dev` 的文件**：
  - `scripts/build-local-schema.mjs`（本机从外部 proto 目录生成全量 schema 的工具，保持本地未跟踪；它被 `.git/info/exclude` 中的 `/scripts/` 规则覆盖忽略，因此 `git status` 不会显示它）；
  - `server/data/proto-schema-extra.json`、`server/daily-stats.json`、抓包 `.jsonl`、日志与密钥文件（均由 `.git/info/exclude` 保护）。
- 因为 `/test/`、`/scripts/` 写在共享 `.git/info/exclude` 里，在 `dev` 上新增一个测试文件时需要显式强制暂存未跟踪文件（`git add -f test/<新文件>.test.mjs`）；已跟踪文件不受 exclude 影响，正常 `git add` 即可。
- 推送到远端 GitHub（无论 `main` 还是 `dev`）都必须先得到明确授权，并在推送前跑一次对全量跟踪文件的敏感标识（UID/GUID/token）扫描。
