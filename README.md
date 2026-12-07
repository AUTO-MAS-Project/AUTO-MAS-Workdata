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

`GitHub Projects → 飞书项目分表` 是独立的手动工作流。先输入组织 Project 编号，只读验证仓库原生子 Issue 与 Project 卡片一致、飞书索引和已存在的目标分表有效。写入时才勾选 apply。私有 Project 默认不写入。仅在获准将项目名称、链接和公开 Issue 字段同步给目标飞书 Base 的现有读者后，才勾选确认。不会修改 GitHub 的访问权限或飞书的公开分享。飞书分表只读授权见下文。应用仍需拥有目标 Base 的数据表、字段与记录创建权限，以及记录读写权限。

- 当前兼容派工台现有结构图：一个 Project 对应一个公开父 Issue，子任务限定主仓的公开原生子 Issue。项目以 GitHub 节点 ID 绑定，父 Issue 编号只是让旧版结构图识别批次。未读全、串批、重复或发现老记录不再属于 Project 时停写，不删除。
- 单独创建每个项目的分表。回读任务和依赖成功后才在现有索引新增该项目，不改变旧批次记录、不建全量子任务表。若建表后中断，按稳定名称找回分表。自动建表不会指定飞书侧栏文件夹，可在飞书界面将表移至「Issue 汇总」。
- 认领使用 Issue 的真实负责人，前置使用 GitHub 原生阻塞关系，仅批次内画线；只接受 GitHub 已确认且所在仓库公开的关联 PR。一个 PR 时结构图可直接跳转，多个在任务明细列出。仅 completed 算完成，取消或关闭原因不详不算完成。
- 这一工作流未开启定时或自动发现写入，旧同步工作流不变。公开 Actions 日志不输出任务、项目私有元数据或表记录。若写入中断，重新只读预检后可继续；不会自动删除孤立表、任务或历史记录。

### 项目分表的系统角色只读权限

新 Project 同步从目标 Base 高级权限中识别两个内置角色：编辑者（`editor`）和阅读者（`reader`）。不需要创建“普通用户”或分配新成员。应用使用飞书 [官方 CLI 同款 v3 角色接口](https://github.com/larksuite/cli/blob/main/skills/lark-base/references/lark-base-role-config.md)，须具备应用身份的 `base:role:read`、`base:role:update` 以及目标 Base 的管理权限。

预检不写入。正式同步只为已获授权的当前项目分表增量授予这两个角色只读，不修改其他表、自定义角色、成员或分享设置。目标表已有更高权限或特殊阅读限制时停下，不自动覆盖。两个角色回读均符合预期、分表数据也核对成功后，才更新项目索引。若其中一个角色失败，可修正后重跑；已确认只读的角色不会重复写入。
