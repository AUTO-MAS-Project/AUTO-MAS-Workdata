# AUTO-MAS 派工台同步

GitHub Projects → 飞书项目分表。主仓不需要增加工作流。独立仓支持签名事件、每 10 分钟差异对账、每日全量对账和手动预检。

旧版「派工台同步」工作流已退役，不再定时运行，也不再提供 Actions 手动入口。现有飞书表和历史记录不受影响。

## GitHub Projects 首次接入

`GitHub Projects → 飞书项目分表` 支持定时对账、签名事件和手动运行。手动入口中，先输入组织 Project 编号，只读验证仓库原生子 Issue 与 Project 卡片一致、飞书索引和已存在的目标分表有效。写入时才勾选 apply。私有 Project 默认不写入。仅在获准将项目名称、链接和公开 Issue 字段同步给目标飞书 Base 的现有读者后，才勾选确认。不会修改 GitHub 的访问权限或飞书的公开分享。飞书分表只读授权见下文。应用仍需拥有目标 Base 的数据表、字段与记录创建权限，以及记录读写权限。

- 当前兼容派工台现有结构图：一个 Project 对应一个公开父 Issue，子任务限定主仓的公开原生子 Issue。项目以 GitHub 节点 ID 绑定，父 Issue 编号只是让旧版结构图识别批次。未读全、串批、重复或发现老记录不再属于 Project 时停写，不删除。
- 单独创建每个项目的分表。回读任务和依赖成功后才在现有索引新增该项目，不改变旧批次记录、不建全量子任务表。若建表后中断，按稳定名称找回分表。自动建表不会指定飞书侧栏文件夹，可在飞书界面将表移至「Issue 汇总」。
- 认领使用 Issue 的真实负责人，前置使用 GitHub 原生阻塞关系，仅批次内画线；只接受 GitHub 已确认且所在仓库公开的关联 PR。一个 PR 时结构图可直接跳转，多个在任务明细列出。仅 completed 算完成，取消或关闭原因不详不算完成。
- 自动写入仅限已授权的 Project #6、父 Issue #2435 和现有飞书派工台；不自动发现或发布其他私有 Projects。公开 Actions 日志不输出任务、项目私有元数据或表记录。若写入中断，重新只读预检后可继续；不会自动删除孤立表、任务或历史记录。

### 讨论 / RFC

Project #6 固定以 #2435 为正式父 Issue。同一 Project 内无原生父 Issue、带精确 `RFC` 标签的主仓公开 Issue，以及沿看板上完整原生父子链归属该 RFC 的主仓公开子 Issue，同步到其「讨论 RFC」分表。项目索引提供「打开讨论 / RFC」链接；正式任务、结构图、前置、任务总数和完成率不变。正式子 Issue 即使也有 RFC 标签，仍按正式任务处理；其他无归属 Issue 仍拒绝同步。移出范围时清空原讨论的标题详情、链接、负责人和状态（仅留编号和「已移出」），不删除飞书记录。RFC 表沿用现有编辑者与阅读者只读规则，不修改分享设置。表名仅显示 `GH Project <编号>` 或 `GH Project <编号> · 讨论 RFC`；旧表按原 table ID 原地改名，需应用具备更新数据表权限，确认原有只读权限不变后才写入记录。RFC 本身的 Issue 变化至少由定时对账捕获；不为非子任务扩宽现有 webhook 的 Issue 事件过滤。

### 项目分表的系统角色只读权限

新 Project 同步从目标 Base 高级权限中识别两个内置角色：编辑者（`editor`）和阅读者（`reader`）。不需要创建“普通用户”或分配新成员。应用使用飞书 [官方 CLI 同款 v3 角色接口](https://github.com/larksuite/cli/blob/main/skills/lark-base/references/lark-base-role-config.md)，须具备应用身份的 `base:role:read`、`base:role:update` 以及目标 Base 的管理权限。

预检不写入。正式同步只为已获授权的当前项目分表增量授予这两个角色只读，不修改其他表、自定义角色、成员或分享设置。目标表已有更高权限或特殊阅读限制时停下，不自动覆盖。两个角色回读均符合预期、分表数据也核对成功后，才更新项目索引。若其中一个角色失败，可修正后重跑；已确认只读的角色不会重复写入。


### Project #6 自动同步

- GitHub Actions 每 10 分钟对账（避开整点，GitHub 忙时可能迟到），也接受 `workdata_project_changed` 仓库事件。实际数据每轮从 GitHub 重新读取，不信任事件中的任务字段；所有触发共用既有串行锁。回读失败或 Project 与原生子 Issue 名册不一致时沿用停写保护。自动入口只允许 Project #6 / #2435；要暂停自动同步，在 Workdata 的 Actions Variables 设置 `PROJECTS_AUTO_SYNC_DISABLED=true`。手动预检和手动写入仍可使用。
- 飞书仍按 GitHub Issue 的负责人和关闭原因显示认领/完成；拖动 Project 状态卡不会被 Workdata 反写成关单。GitHub 的原生状态联动如果自行关单，下次同步读的是实际 Issue 状态。

#### 可选：部署 HTTPS 事件入口（代码就绪不代表已订阅）

1. 把 `scripts/projects-webhook.mjs` 部署为 Cloudflare Worker（例如 `wrangler deploy scripts/projects-webhook.mjs --name auto-mas-workdata-webhook`）。入口为 Worker 的 HTTPS URL 加 `/github/workdata`。也可在兼容 Fetch/Web Crypto 的自管平台部署。不要把 Feishu 凭证交给 relay。
2. 通过平台 Secret 设置 `GITHUB_WEBHOOK_SECRET`（生成至少 32 字符随机值）与 `GITHUB_DISPATCH_TOKEN`（仅对 Workdata 仓授权 Contents: write 的细粒度 token 或兼容凭证，供 [repository dispatch](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event)；不授主仓写权限）。设置 `GITHUB_PROJECT_NODE_ID` 为 Project #6 的实际 GraphQL ID；例如有组织 Projects 读取权限的 GitHub CLI 可用 `gh project view 6 --owner AUTO-MAS-Project --format json --jq .id` 核对。不在仓库、日志或聊天中贴密钥。
3. **组织端只配置一次**：如果现有组织 Webhook 找不到 Projects v2 两项，就改用安装在 AUTO-MAS-Project 的组织 GitHub App。给 App **组织 Projects: Read**、**仓库 Issues: Read 和 Pull requests: Read**；仓库访问只选主仓 AUTO-MAS。App 的入站权限和 Worker 用于唤醒 Workdata 的令牌分开。订阅以下六类，不选 Push、Issue relates to 或全部事件：（[GitHub 事件文档](https://docs.github.com/en/webhooks/webhook-events-and-payloads)）

   | 事件 | 同步内容或触发范围 |
   | --- | --- |
   | `projects_v2_item` | #6 卡片变化，重读 Project 默认名为 Status 的字段 |
   | `projects_v2` | #6 项目资料编辑 |
   | `issues` | #2435 或其原生子 Issue 的认领、取消认领、编辑、关闭、重开 |
   | `sub_issues` | #2435 添加或移除同仓子 Issue；删除事件用签名事件中的父 Issue 验证 |
   | `issue_dependencies` | 本批次子 Issue 的前置关系新增或移除 |
   | `pull_request` | 主仓公开 PR 打开、编辑、关闭、重开或切换草稿，重新读取 Issue 的 GitHub 关单关联；不推断文本提及关系 |

   GitHub 用同一个 HTTPS URL、JSON 和签名密钥，保持 SSL 验证。只要一个来源负责每类事件；App 真实验收之后，让组织管理员停止旧 Hook 的重复投递。组织的 Projects 事件仍处于公开预览；项目过滤发生在 Worker 验签后，不会把原始负载或私有字段转发或写入公开 Actions 日志。

4. 先验签名 ping 为 204，再各做一次受控的卡片字段变化、Issue 指派、添加子任务、增删前置、关联 PR 状态变化，核对对应投递 202、Workdata `repository_dispatch` 和飞书回读。无关 Issue 和非目标 Project 是 204，坏签名是 401，GitHub 拒绝触发不能报成功。只要 Project 和 GitHub 原生子 Issue 名册还没一致，就不会硬写；只有从已存在的飞书分表移除任务仍需要先人工对账，不会借事件自动删除历史记录。分表将 Project 状态、PR 状态和 Issue 认领/完成分列，PR 合并和看板 Done 都不会被当成 Issue 完成。
