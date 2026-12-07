# AUTO-MAS 派工台同步

GitHub 原生子 Issue → 飞书派工分表。主仓不需要增加工作流，独立仓每半小时检查最新状态，也支持手动运行。脚本默认不启用，启用后默认只读；有独立的写入开关。已关闭但未完成的 GitHub 工单不计完成，仍显示其指派状态。网页刷新频率取决于派工台本身。

## 初次配置

在「全部父 Issue」索引新增复选框「同步 GitHub」。首轮只勾选准备好的试点批次，演示批次保持关闭。每个新批次继续添加自己的分表，并在索引填写「父 Issue」和「打开子 Issue 表」、勾选开关，不改脚本。子表使用「父 Issue」「子任务」「GitHub Issue（示例）」「负责人」「状态」；最后两列是唯一写入目标。实际 GitHub 链接必须属于 AUTO-MAS-Project/AUTO-MAS，且分表必须覆盖该父 Issue 的全部 GitHub 原生子项。一旦分表读不到记录、遗漏任务或绑定错项，整轮中止，不写任何批次。

在仓库 Actions 配置：
- 变量 FEISHU_APP_ID：派工应用 ID；FEISHU_BASE_HOST：派工表链接的域名，例如 example.feishu.cn（不加 https:// 或路径）。
- Secrets：FEISHU_APP_SECRET（应用密钥）、FEISHU_BASE_TOKEN（Base 链接中 /base/ 后的值）、FEISHU_INDEX_TABLE_ID（「全部父 Issue」表 ID）。不要把它们加到提交中。
- 可选 Secret GH_SOURCE_READ_TOKEN：遇到 GitHub 匿名请求限额时可配置专用只读凭证。当前仓库白名单只允许主仓。

给飞书应用身份读索引、读目标分表、更新目标分表的负责人和状态。开通 API scope 不代表已经有文档资源权限。保留现有成员权限，不要给同步身份管理权限或其他分表写权限。

1. 置 FEISHU_SYNC_ENABLED=true，保持 FEISHU_SYNC_APPLY 未设置。手动运行「派工台同步」，观察「只读预检完成」。公开 Actions 日志仅显示计数，不打印任务编号、负责人或表数据。
2. 确认所有启用批次匹配预期、行数和差异正确，再设置 FEISHU_SYNC_APPLY=true。
3. 后续从 GitHub 正常认领／撤销、完成／重开，核对分表。如果想暂停，把 FEISHU_SYNC_ENABLED 置为 false，不用撤销成员权限。

定时不承诺即时；主仓没有改动，因此主仓 Issue 事件不会自动推送给这个仓。定时对账仅在同时启用同步和写入后运行，会消耗组织 Actions 配额。线上权限未验前只启动代码验证作业。

本地：Node.js 22+，`node --test scripts/sync.test.mjs`。测试不操作正式飞书或 GitHub。

## GitHub Projects 首次接入

`GitHub Projects → 飞书项目分表` 支持定时对账、签名事件和手动运行。手动入口中，先输入组织 Project 编号，只读验证仓库原生子 Issue 与 Project 卡片一致、飞书索引和已存在的目标分表有效。写入时才勾选 apply。私有 Project 默认不写入。仅在获准将项目名称、链接和公开 Issue 字段同步给目标飞书 Base 的现有读者后，才勾选确认。不会修改 GitHub 的访问权限或飞书的公开分享。飞书分表只读授权见下文。应用仍需拥有目标 Base 的数据表、字段与记录创建权限，以及记录读写权限。

- 当前兼容派工台现有结构图：一个 Project 对应一个公开父 Issue，子任务限定主仓的公开原生子 Issue。项目以 GitHub 节点 ID 绑定，父 Issue 编号只是让旧版结构图识别批次。未读全、串批、重复或发现老记录不再属于 Project 时停写，不删除。
- 单独创建每个项目的分表。回读任务和依赖成功后才在现有索引新增该项目，不改变旧批次记录、不建全量子任务表。若建表后中断，按稳定名称找回分表。自动建表不会指定飞书侧栏文件夹，可在飞书界面将表移至「Issue 汇总」。
- 认领使用 Issue 的真实负责人，前置使用 GitHub 原生阻塞关系，仅批次内画线；只接受 GitHub 已确认且所在仓库公开的关联 PR。一个 PR 时结构图可直接跳转，多个在任务明细列出。仅 completed 算完成，取消或关闭原因不详不算完成。
- 自动写入仅限已授权的 Project #6、父 Issue #2435 和现有飞书派工台；不自动发现或发布其他私有 Projects。旧同步工作流不变。公开 Actions 日志不输出任务、项目私有元数据或表记录。若写入中断，重新只读预检后可继续；不会自动删除孤立表、任务或历史记录。

### 项目分表的系统角色只读权限

新 Project 同步从目标 Base 高级权限中识别两个内置角色：编辑者（`editor`）和阅读者（`reader`）。不需要创建“普通用户”或分配新成员。应用使用飞书 [官方 CLI 同款 v3 角色接口](https://github.com/larksuite/cli/blob/main/skills/lark-base/references/lark-base-role-config.md)，须具备应用身份的 `base:role:read`、`base:role:update` 以及目标 Base 的管理权限。

预检不写入。正式同步只为已获授权的当前项目分表增量授予这两个角色只读，不修改其他表、自定义角色、成员或分享设置。目标表已有更高权限或特殊阅读限制时停下，不自动覆盖。两个角色回读均符合预期、分表数据也核对成功后，才更新项目索引。若其中一个角色失败，可修正后重跑；已确认只读的角色不会重复写入。


### Project #6 自动同步

- GitHub Actions 每 10 分钟对账（避开整点，GitHub 忙时可能迟到），也接受 `workdata_project_changed` 仓库事件。实际数据每轮从 GitHub 重新读取，不信任事件中的任务字段；所有触发共用既有串行锁。回读失败或 Project 与原生子 Issue 名册不一致时沿用停写保护。自动入口只允许 Project #6 / #2435；要暂停自动同步，在 Workdata 的 Actions Variables 设置 `PROJECTS_AUTO_SYNC_DISABLED=true`。手动预检和手动写入仍可使用。
- 飞书仍按 GitHub Issue 的负责人和关闭原因显示认领/完成；拖动 Project 状态卡不会被 Workdata 反写成关单。GitHub 的原生状态联动如果自行关单，下次同步读的是实际 Issue 状态。

#### 可选：部署 HTTPS 事件入口（代码就绪不代表已订阅）

1. 把 `scripts/projects-webhook.mjs` 部署为 Cloudflare Worker（例如 `wrangler deploy scripts/projects-webhook.mjs --name auto-mas-workdata-webhook`）。入口为 Worker 的 HTTPS URL 加 `/github/workdata`。也可在兼容 Fetch/Web Crypto 的自管平台部署。不要把 Feishu 凭证交给 relay。
2. 通过平台 Secret 设置 `GITHUB_WEBHOOK_SECRET`（生成至少 32 字符随机值）与 `GITHUB_DISPATCH_TOKEN`（仅对 Workdata 仓授权 Contents: write 的细粒度 token 或兼容凭证，供 [repository dispatch](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event)；不授主仓写权限）。设置 `GITHUB_PROJECT_NODE_ID` 为 Project #6 的实际 GraphQL ID；例如有组织 Projects 读取权限的 GitHub CLI 可用 `gh project view 6 --owner AUTO-MAS-Project --format json --jq .id` 核对。不在仓库、日志或聊天中贴密钥。
3. 在 AUTO-MAS-Project 组织侧使用相同签名密钥注册 HTTPS 接收端，开启 `projects_v2_item`、`projects_v2` 和 `issues`（组织级 Projects Webhook 仍处于公开预览；若采用 GitHub App，至少给组织 Projects: Read 和源仓 Issues: Read）。只发送所需事件。接收端会验证原始请求签名、组织和 Project node ID；Issue 事件只接受主仓公开工单，并用 GitHub 原生父级核对是否属于 #2435。GitHub webhook 不把私有事件原文转发给 Action。
4. 实测分别在 GitHub 修改卡片、指派/取消指派、关单/重开：送达日志应为 202，Workdata 出现 `repository_dispatch` 运行且飞书回读一致。无关 Issue 及未授权 Project 应返回 204（不调度），坏签名应返回 401。失败可按 GitHub 投递日志重投，定时对账作兜底，不需要改主仓工作流。
