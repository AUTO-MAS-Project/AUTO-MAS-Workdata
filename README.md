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
