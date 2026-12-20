# Contributing to ThingLinks Edge

Thanks for your interest. This document covers the engineering rules that are
**non-negotiable in this repository** — they exist because breaking them has
already cost us real, silent bugs.

[English](#english) · [简体中文](#简体中文)

---

## English

### Engineering discipline

| Rule | What it means |
| --- | --- |
| **Verify as you build** | A task without a runnable verification command is not done |
| **Regression only grows** | `pnpm verify` must be fully green every time; new capabilities keep adding assertions |
| **Verify against reality** | Any conclusion about third-party behaviour must be re-checked in a real container or a real browser |
| **Leave it runnable** | After every change the system must start, log in, and not regress |
| **Never weaken production constraints for tests** | e.g. instance port 1880 is never published to the host; tests use an explicit socat sidecar instead |
| **No hardcoded credentials** | A missing `MASTER_KEY` must refuse to start, never silently fall back to a default |

Two of these deserve emphasis:

**Assertions must land on the failure point.** We shipped a log endpoint that
returned Docker's multiplexed stream undecoded — control bytes in every line —
and the existing assertion stayed green the whole time, because it only checked
that a substring appeared *somewhere*. "Has content" is not "content is correct".

**A mock upstream verifies plumbing, not failure modes.** An early proxy PoC
against a fake Node-RED produced a conclusion that turned out to be plainly
wrong about the real thing. Mocks tell you the wiring is connected; they cannot
tell you how the real dependency fails.

### Local setup

```bash
pnpm install
cd apps/manager && pnpm verify   # full regression, requires a Docker daemon
```

`pnpm verify` runs unit tests, typecheck, build, and 11 real-container
verification passes. All of them must be green before you open a PR.

On native Linux, run it as uid:gid `1000:1000`, the identity the Manager and
Node-RED run as; the in-process verifiers run Manager code directly and
refuse other users. Docker Desktop maps file ownership and has no such limit.

### Commit style

`type(scope): 中文描述` — `feat` / `fix` / `refactor` / `docs` / `build` / `chore` / `perf`.

Directory moves and renames go in their own commit using `git mv`, so git
records them as renames.

### Task granularity

One task touches at most 5 files. If the title needs the word "and", split it.

### Branches and pull requests

1. Branch from `dev`; pull requests go into `dev`. `main` changes only through
   a pull request from `dev` when a release is cut; merging it releases automatically
   (see [Releasing](#releasing)).
2. Make sure `pnpm verify` is green before opening the pull request. CI runs
   `lint + typecheck + 单元测试` and `真容器回归` on it; it is merged only after every
   required check has passed.
3. Add assertions covering the new behaviour — regression only grows
4. If you hit a non-obvious third-party behaviour, document it alongside the fix

### Releasing

A release is cut by merging `dev` into `main`; the Release workflow
(`.github/workflows/release.yml`) does the rest. It is the only way images, tags and
GitHub releases are published: do not push image tags or git tags by hand.

1. **In a pull request to `dev`**, raise the version, record the migrations it ships and write
   both changelogs:

   ```bash
   node scripts/release/version.mjs --set 1.0.3        # the 3 package.json, core/version.ts, Compose defaults
   node scripts/release/migrations.mjs --record 1.0.3  # freeze the migrations 1.0.3 ships (below)
   # write changelogs/v1.0.3.md and changelogs/v1.0.3.zh-CN.md (below)
   node scripts/release/version.mjs --check
   ```

   CI runs `--check` on every pull request: a version out of step or a missing changelog
   fails the pull request, not the release.
2. **Open a pull request from `dev` to `main`** and merge it once the required checks pass.
3. **The merge releases.** On every push to `main` the workflow:
   1. *prepare*: the version files agree, the commit is on `main`, the version is new, every
      migration is recorded as released, and `X.Y` / `latest` only move forward along `main`. If the git tag `X.Y.Z` already exists
      the merge carried no version bump: the run ends green and publishes nothing. A version
      already on Docker Hub is never overwritten;
   2. runs the complete CI on the release commit, `真容器回归` included;
   3. builds the amd64 + arm64 image once and pushes it by digest only, without a tag;
   4. on each architecture, smoke-tests that digest (starts on an empty data root, healthy,
      stops cleanly, starts again on the same data) and builds and checks the offline bundle;
   5. creates a draft release `X.Y.Z` with the notes of both changelogs, the two offline
      bundles and `SHA256SUMS`, and reads it back; puts `X.Y.Z`, `X.Y` and `latest` on the
      verified digest (a prerelease `X.Y.Z-rc.N` gets only its own tag) and reads them back;
      publishes the release, which creates the git tag `X.Y.Z` (no `v`) on the merged commit,
      and reads it back as users get it; syncs the Docker Hub description.
4. Check the release page and the run's summary.

A failure before step 5 publishes nothing: fix it in a new pull request, the version is
still unused. If step 5 fails partway, use **Re-run failed jobs**, not "Re-run all jobs":
the release job can be repeated (a draft is rebuilt, image tags point at the same digest, a
public release is only read back).

**Rehearsal.** Run the Release workflow by hand without ticking *publish*, on any branch,
to build and verify everything and publish nothing: each runner builds its own image, and
the bundles go to a draft `rehearsal-<run>` that is read back and deleted. Rehearse after
changing the workflow, the Dockerfile or the offline bundle.

The workflow needs the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a
Docker Hub access token with read and write access to `mqttsnet/thinglinks-edge`). Without
them merges without a version bump still pass; a release stops in *prepare*.
`scripts/release/accepted-revisions.txt` lists the commits not on `main` that `X.Y` and
`latest` may still move forward from; add one only after checking that image.

**Released migrations never change.** `apps/manager/src/core/released-migrations.txt` records the
SHA-256 of every database migration a published image ships: the entries of `MIGRATIONS` in
`apps/manager/src/core/db.ts`, including the schema constants it imports from domain modules. A
database stores only how many migrations it has run, so editing a released one silently splits
users' databases from the code: change the schema with a new migration instead. `pnpm test` fails
when a recorded migration changes or disappears; the ones after the last recorded line may still
change until the release that records them. *prepare* refuses to publish while any is unrecorded.
`node scripts/release/migrations.mjs --compare <file>` checks another build's `db.ts`, or the
`dist/core/db.js` of an image, against the record, by parsing only. Copy the image's whole
`dist/core` so the schema constants `db.js` imports can be followed; a migration built by running
code (v26) is reported as unconfirmed and makes the comparison fail, so check that one by hand.

Write **both** changelog files under `changelogs/`:

| File | Audience | Language |
| ---- | -------- | -------- |
| `vX.Y.Z.md` | developers — full changes, implementation detail | English |
| `vX.Y.Z.zh-CN.md` | **operators** — what changes for daily use | Chinese |

The console shows the `zh-CN` one **after** the upgrade, once per version. Missing it
is not an error — the dialog simply never appears, which is easy to not notice.

Keep the operator notes to `## sections`, `- bullets`, `**bold**` and `` `code` ``:
the console renders that subset only (`web-console/src/components/ReleaseNotes.vue`).
Notes to the author go in an HTML comment — anything outside one is shown to the user.

---

## 简体中文

### 开发纪律

| 纪律 | 要求 |
| --- | --- |
| **写一点验一点** | 任务未附可执行的验证命令视为未完成 |
| **回归只增不减** | `pnpm verify` 每次必须全绿，新能力持续往里加断言 |
| **真实环境验证** | 涉及第三方真实行为的结论必须在真实容器/浏览器复核 |
| **每步留可用状态** | 任何改动结束时系统可启动、可登录、已有功能不退化 |
| **不为测试破坏生产约束** | 例：实例 1880 不映射宿主，测试用显式 socat 边车搭桥 |
| **无硬编码凭据** | 缺 `MASTER_KEY` 必须拒绝启动，不得静默回落默认值 |

其中两条值得单独强调：

**断言必须打在失败点上。** 日志接口曾把 Docker 多路复用流原样吐出，每行都混着控制字节，
而原有断言全程是绿的 —— 因为它只检查某个子串「出现过」。「有内容」不等于「内容对」。

**模拟上游能验证管线，不能推断失败机制。** 早期反代 PoC 用模拟 Node-RED 得出的结论，
后来被真实环境证明是错的。模拟能告诉你线接上了，不能告诉你真实依赖会怎么坏。

### 本地准备

```bash
pnpm install
cd apps/manager && pnpm verify   # 全量回归，需要 Docker 守护进程
```

`pnpm verify` 会跑单元测试、类型检查、构建，以及 11 次真容器验证。提 PR 前必须全绿。

原生 Linux 上请以 uid:gid `1000:1000` 运行，与 Manager 和 Node-RED 的运行身份一致：进程内 verifier 直接跑 Manager 代码，别的用户会被拒绝。Docker Desktop 会映射文件属主，不受此限。

### 提交风格

`type(scope): 中文描述` —— `feat` / `fix` / `refactor` / `docs` / `build` / `chore` / `perf`。

目录移动与改名用 `git mv` 独立成笔，保证 git 历史记录为 rename。

### 任务粒度

单任务不超过 5 个文件。标题里出现「和」字就拆开。

### 分支与 PR

1. 从 `dev` 拉分支，PR 合进 `dev`。`main` 只在发版时通过 `dev` 向 `main` 的 PR 更新，合并即自动发版（见[发版](#发版)）。
2. 提 PR 前确认 `pnpm verify` 全绿。CI 会在 PR 上跑「lint + typecheck + 单元测试」和「真容器回归」，必过检查全部通过后才能合并。
3. 为新行为补断言 —— 回归只增不减
4. 踩到第三方的非显然行为，随修复一并记录下来

### 发版

发版就是把 `dev` 合进 `main`，其余由 Release 工作流（`.github/workflows/release.yml`）完成。
镜像、版本 tag 与 GitHub Release **只由它发布**，不要在本机手动推镜像 tag 或 git tag。

1. **在合进 `dev` 的 PR 里**升版本号、登记这一版带出的迁移，并写好两份 changelog：

   ```bash
   node scripts/release/version.mjs --set 1.0.3        # 三个 package.json、core/version.ts、Compose 默认镜像
   node scripts/release/migrations.mjs --record 1.0.3  # 冻结 1.0.3 带出的迁移（见下文）
   # 写 changelogs/v1.0.3.md 与 changelogs/v1.0.3.zh-CN.md（见下文）
   node scripts/release/version.mjs --check
   ```

   CI 在每个 PR 上跑 `--check`：版本号不一致或缺 changelog，PR 就过不了，不会拖到发版时才发现。
2. **提 `dev` → `main` 的 PR**，必过检查通过后合并。
3. **合并即发版。** 每次推送到 `main`，工作流依次：
   1. *prepare*：各处版本号一致、提交在 `main` 上、版本号是新的、迁移都已登记为已发布、`X.Y` 与 `latest` 只沿 `main` 往前走。
      git tag `X.Y.Z` 已存在说明这次合并没升版本：运行成功结束，什么都不发布。Docker Hub 上已有的版本永不覆盖；
   2. 在发版提交上重跑完整 CI，含「真容器回归」；
   3. amd64 + arm64 镜像只构建一次，只按 digest 推送、不带 tag；
   4. 两种架构各自冒烟该 digest（空数据目录启动、健康、正常停止、同一数据再启动），并打离线安装包、核对内容；
   5. 建草稿 Release `X.Y.Z`：发行说明取自两份 changelog，附两个离线安装包与 `SHA256SUMS`，逐字节回读；
      给已验证的 digest 打上 `X.Y.Z`、`X.Y`、`latest`（预发布版本 `X.Y.Z-rc.N` 只打自己的 tag）并回读；
      公开 Release，此时才在合并提交上创建 git tag `X.Y.Z`（不带 `v`），再以用户视角回读；最后同步 Docker Hub 长描述。
4. 打开 Release 页面和运行摘要核对。

第 5 步之前任何一处失败都不会发布任何东西：用新的 PR 修好即可，版本号还没用掉。
第 5 步中途失败时用 **Re-run failed jobs**，不要 "Re-run all jobs"：发布 job 可以重复执行
（草稿重建、镜像 tag 指向同一 digest、已公开的 Release 只回读不改动）。

**演练。** 手动运行 Release、不勾选 *publish*，任意分支都可以跑：构建并验证全部产物，什么都不发布。
每个 runner 本地构建自己的镜像，安装包上传到名为 `rehearsal-<运行号>` 的草稿，回读后删除。
改了工作流、Dockerfile 或离线安装包之后先演练一次。

工作流需要仓库 secret `DOCKERHUB_USERNAME` 与 `DOCKERHUB_TOKEN`（对 `mqttsnet/thinglinks-edge`
有读写权限的 Docker Hub 访问令牌）。没配置时，不升版本的合并照常成功；真正发版会在 *prepare* 停下。
`scripts/release/accepted-revisions.txt` 记录不在 `main` 上、但 `X.Y` 与 `latest` 仍可从它往前走的提交；
核实过对应镜像后才能加。

**已发布的迁移永不修改。** `apps/manager/src/core/released-migrations.txt` 记录已发布镜像带出的每条数据库迁移的 SHA-256，
即 `apps/manager/src/core/db.ts` 里 `MIGRATIONS` 的各项，**包括它从各领域模块引入的 schema 常量**。
库里只存跑过几条迁移，原地改掉一条已发布的迁移，现场库就会悄无声息地与代码分叉：改结构一律追加新迁移。
登记过的迁移被改动或删掉时 `pnpm test` 即红；最后一条登记之后的迁移在登记它的那一版之前仍可修改。
有未登记的迁移时 *prepare* 拒绝发布。`node scripts/release/migrations.mjs --compare <文件>`
可把别的构建的 `db.ts`、或镜像里的 `dist/core/db.js` 与登记逐条比对（只解析、不执行）。
请把镜像里整个 `dist/core` 拷出来，`db.js` 导入的结构常量才能跟进比对；靠执行代码生成的迁移（v26）
会报“无法确认”并让比对失败，需人工核对。

`changelogs/` 下**两份都要写**：

| 文件 | 给谁看 | 语言 |
| ---- | ------ | ---- |
| `vX.Y.Z.md` | 开发者 —— 完整变更、含实现细节 | 英文 |
| `vX.Y.Z.zh-CN.md` | **现场使用者** —— 对日常操作有什么影响 | 中文 |

控制台在**升级后**弹一次 `zh-CN` 那份，每个版本只弹一次。漏写不会报错，
只是弹窗永远不出现 —— 这种缺失很难被发现。

使用者说明只用 `## 小节`、`- 列表`、`**粗体**`、`` `代码` ``：
控制台只渲染这个子集（`web-console/src/components/ReleaseNotes.vue`）。
写给作者的编辑约定放进 HTML 注释，**注释之外的内容都会展示给使用者**。
