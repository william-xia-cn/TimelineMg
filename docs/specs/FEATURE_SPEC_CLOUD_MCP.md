# TimeWhere 云端只读 MCP 设计方案

| 项目 | 内容 |
| --- | --- |
| 编号 | SPEC-CLOUD-MCP-001 |
| 日期 | 2026-12-14 |
| 状态 | 云端 MCP 基础读写已就绪，进入正常使用观察（内部试点） |
| 责任角色 | Product&Project Mg |
| 依据 | [D-019、D-020、D-035、D-045](../../DECISIONS.md)、[平台边界](../PLATFORM_BOUNDARY.md)、[项目状态](../../PROJECT_MASTER.md) |

## 1. 首期目标与范围

让获得授权的 Agent 在用户电脑关机、Chrome 和 Desktop 均离线时，仍能按用户查询 TimeWhere 任务。查询结果代表已上传到 Google Drive 的数据，附带云端更新时间。设备尚未上传的修改不可见。

- **Chrome 控件和 Windows / macOS Desktop 零改动。** 云端服务直接访问已同步的 Google Drive 文档。继续使用现有客户端版本、权限、本地 IndexedDB、Google Sync v1 协议及文件格式，交付无需客户端升级、打包或重新发布。
- **云端 MCP 只提供查询。** 首期覆盖数据空间状态、任务列表和详情，以及基于已同步数据计算的 Dashboard、今日、逾期和未来任务。服务端对 Drive 仅发起文件查询和下载。授权连接、时区及访问权限存放在云端服务自己的管理存储。
- **空间默认只读；仅明确获准的 A/B/C 开启云端基础 CRUD。** 按到期日查询暂停，Dashboard 和跨账号委托另行排期。目标是即使用户电脑关机，Agent 也能通过云端 MCP 读写。Chrome 控件不改、不打包、不上架、不要求用户升级；不依赖 Desktop。经确认，A/B 在各自的正式同步文件上各验收一条标记任务；C 只做开通和只读核验。

P0 实测了现有同步文件的访问权限。P1 实现独立只读服务，以模拟 Google 响应验证访问边界。服务端处理真实用户数据、托管 Google 授权凭据及部署需在试点前评审。

### 当前里程碑收尾

**云端 MCP 基础读写已就绪，进入正常使用观察。** 本结论仅覆盖已获准的内部试点，不表示公开发布或扩大权限范围。

- **已完成：** P1 只读权限、空间隔离及试点 A 隔夜续期已验收。A/B/C 均已开通自有空间读写；A/B 已完成现网增改删、Chrome 手动同步验证及两端清理。每 5 分钟的只读锁龄扫描、三类合成告警的邮件与 Pub/Sub 双路投递均已验收。
- **等正常使用再验证：** C 尚未实写，首次实际写入后回读确认。A 的 Chrome 自动同步尚未判定，等正常使用时对照自然同步记录；两项均不另建测试任务，不阻塞本次收尾。
- **后续规划：** 到期查询、Dashboard、跨空间委托和自托管另行排期。现有控件仍可能整文件覆盖并发改动；不承诺实时同步、不把告警当成防覆盖机制，扩围前单独评审一致性风险。

## 2. 只读架构与数据来源

```mermaid
flowchart LR
    A[Agent] -->|HTTPS / Streamable HTTP| B[TimeWhere Cloud MCP]
    B --> C[访问授权与数据空间校验]
    C --> D[任务查询与调度计算]
    D -->|只读 Drive API| E[用户的 appDataFolder]
    C --> F[授权与凭据存储]
    G[Chrome Extension] <-->|现有 v1 同步| E
    H[Windows / macOS Desktop] <-->|现有 v1 同步| E
```

建议用 Node.js、TypeScript 和官方 MCP SDK 实现独立服务，部署候选为 Google Cloud Run。对外提供 `/mcp`，服务名为 `timewhere-cloud-mcp`，客户端注册名建议为 `timewhere_cloud_mcp`。远程客户端应支持 [Streamable HTTP](https://modelcontextprotocol.io/specification/latest/basic/transports) 和 [MCP 授权协议](https://modelcontextprotocol.io/specification/latest/basic/authorization)。

| 组件 | 负责内容 |
| --- | --- |
| Google Drive | 保存用户的同步文档。首版按请求读取，不长期缓存任务正文 |
| Firestore | 保存用户、空间绑定、访问授权、时区及加密凭据 |
| Secret Manager / Cloud KMS | 保存服务端应用密钥，管理用户刷新凭据的加密密钥 |
| Cloud Logging | 记录请求标识、工具名、耗时和错误分类。禁止记录请求正文、原始响应、账号、订阅地址或凭据 |

服务端读取 [Google Sync v1](../../extension/shared/js/google-sync.js) 的 `timewhere-sync-v1.json`。文档用 `entities` 保存按表和 ID 索引的记录，用 `tombstones` 表示删除。计划、任务、时间容器、日历、习惯、日记及部分设置共存于一份文件中。服务端可能接触整份文件，包括 ManageBac 订阅配置，必须在开通时说明这一隐私变化。

### 读取流程

1. 校验 MCP 调用者、客户端、目标空间及工具权限，解析该空间对应的 Google 授权。拒绝任意邮箱、用户 ID、Drive File ID 或查询表达式。
2. 在 `appDataFolder` 内按固定文件名查找。结果唯一时绑定文件 ID。多份同名文件返回 `ambiguous_sync_document`，禁止直接取第一份。已绑定文件失效时要求复核绑定。
3. 下载并校验 schema、版本、实体及删除记录。文档缺失返回 `sync_document_missing`，格式不兼容返回 `unsupported_sync_schema`。首版不自动改读旧快照，避免把旧备份当作当前数据。
4. 仅提取工具需要的记录，排除已删除任务。对返回字段做白名单过滤，包含 checklist 等嵌套字段。备注及描述受独立权限控制。
5. 返回 `space_id`、数据来源、`cloud_updated_at`、读取时间及结果。区分文件更新时间和客户端最后成功同步时间，无法确认设备状态时标记未知。授权失败、文件损坏或超时均不得返回伪装成成功的空列表。

## 3. 身份、权限与首次验证

**Google 授权**决定服务可以访问哪个 Google 账号的应用数据。建议在 TimeWhere 现有 Google Cloud 项目内创建独立的 Web OAuth Client，使用授权码流程申请 `openid` 与 `drive.appdata`，请求离线访问。校验回调和身份令牌后，以受信任的签发方和用户主体标识建立绑定。服务端加密保存刷新凭据，支持用户断开连接及重新授权。

**MCP 授权**决定哪个操作者可以通过哪个 Agent 调用哪些工具。使用支持 OAuth 2.1 的授权服务，校验令牌签发方、受众、有效期和权限。MCP 令牌与 Google 凭据分离。每次调用取数据所有者授权、操作者权限和 Agent 权限的交集，撤权后立即拒绝新调用。

每个数据空间默认仅所有者可见。其他操作者需经所有者明确委托。多个家庭成员分别授权后，同一个 Agent 可以逐个查询获准的空间。所有业务工具要求显式传入已授权的 `space_id`。时区、账号绑定及委托均通过云端管理页面设置。

| 权限 | 可执行的操作 |
| --- | --- |
| `tasks.read` | 查询任务摘要和详情 |
| `tasks.notes.read` | 在已有任务读取权限基础上查看备注和描述 |
| `dashboard.read` | 配合任务读取权限计算当前 Dashboard |
| `access.manage` | 仅所有者通过授权管理页面分配或撤销委托，首版不提供 Agent 管理工具 |

### P0 验证门槛

- 使用专用测试账号，由已有客户端同步一条合成任务，记录预期文件标识及测试记录摘要。使用同项目的 Web Client 独立授权，验证能找到同一文件并读取同一条任务。再用第二个账号验证隔离。
- 关闭客户端，验证刷新凭据后仍能查询。检查 OAuth 发布状态。若为 External + Testing，涉及 Drive 的刷新凭据通常七天到期，需评估长期授权方案。
- 验证 Google 撤权后，旧刷新凭据无法换取访问令牌，并确认旧访问令牌停止读取 Drive。P1 再验收服务是否将这类错误映射为 `reauthorization_required`。Google 撤权可能使该测试账号在同项目下的其他客户端重新授权，使用允许承担该影响的专用账号。记录脱敏结果。
- 若历史文件不可见，复核应用项目归属、用户及授权范围。仍不可见则记录 P0 阻塞，并停止依赖此路线的开发。任何需要客户端改动的替代方案均另行评审。

Google 的[跨客户端身份说明](https://developers.google.com/identity/protocols/oauth2/cross-client-identity)支持按项目组织多个客户端，实际文件可见性仍需实测。参见 [appDataFolder 约束](https://developers.google.com/workspace/drive/api/guides/appdata)、[Web OAuth 离线授权](https://developers.google.com/identity/protocols/oauth2/web-server)和[刷新凭据有效期](https://developers.google.com/identity/protocols/oauth2)。[drive.appdata 权限](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)包含管理能力，首版必须在 Drive 适配器中只允许文件查询和下载，并测试禁止写入。

### P0 实测结果

2026-12-14 使用同项目的 `TimeWhere Cloud MCP P0` Web OAuth Client 和一个测试账号完成历史文件读取与刷新复测。

| 检查项 | 结果 |
| --- | --- |
| 历史文件可见性 | 通过。找到并下载一份测试前已存在的 `timewhere-sync-v1.json`，格式符合 v1，包含任务记录 |
| 刷新与重新下载 | 通过。刷新凭据交换成功，再次查询命中相同 Drive 文件 ID，下载正文的 SHA-256 与首次一致 |
| Drive 只读 | 通过。复测发出 4 次 GET 和 0 次写请求。证据仅保存脱敏结果 |
| 跨账号隔离 | 通过。确认 A、B 为不同 Google 用户。A 成功下载原同步文件。B 的列表不包含 A 的文件，按 A 的文件 ID 下载返回 HTTP 404 |
| Google 撤权 | 通过。撤权前 B 可以刷新令牌并查询 Drive。Google 撤权请求返回 HTTP 200，B 用原刷新令牌重试时收到 `invalid_grant`，用原访问令牌查询 Drive 收到 HTTP 401 |
| 撤权后 A 的读取 | 通过。B 撤权后，A 仍可下载测试开始时记录的同一个 Drive 文件 |

双账号补测于 2026-12-14 完成，共 7 次 Drive GET、0 次 Drive 写请求。授权及撤权调用仅发往 Google OAuth 端点。方案仅记录脱敏证据，产品客户端无需参与该探针的查询。

OAuth 控制台显示项目为 External + Testing。即时刷新复测已通过，长期凭据有效期仍受测试状态约束。项目范围撤权和生效延迟以 [Google 撤权文档](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke) 为准。

## 4. MCP 接口及业务规则

| 阶段 | 工具 | 行为 |
| --- | --- | --- |
| P1 | `timewhere_spaces_list`、`timewhere_space_status` | 返回已授权空间的别名、权限、时区及云端文档状态 |
| P1 | `timewhere_tasks_list`、`timewhere_task_get` | 查询任务列表和单条详情 |
| P2 逐空间试点 | `timewhere_plans_list`、`timewhere_task_create`、`timewhere_task_update`、`timewhere_task_delete`、`timewhere_task_start`、`timewhere_task_complete`、`timewhere_task_reopen` | 仅获准试点的自有空间；复用 P1 列表和详情 |
| 暂缓 | `timewhere_dashboard_current`、`timewhere_tasks_today`、`timewhere_tasks_overdue`、`timewhere_tasks_upcoming` | 计算 Dashboard 或按截止日查询 |

列表保留 `progress`、`date_from`、`date_to`、`plan_id`、`source`、`limit`，增加不透明游标。默认 20 条，每页最多 200 条。按截止日、标题、ID 稳定排序，游标绑定空间、过滤条件及文档版本。翻页期间版本变化返回 `stale_cursor`，要求从第一页重新查询。

以一个获授权空间的进行中任务为例，`timewhere_tasks_list` 接收以下参数。

```json
{
  "space_id": "space_demo",
  "progress": "in_progress",
  "limit": 20
}
```

返回字段示例使用合成数据。

```json
{
  "status": "ok",
  "space_id": "space_demo",
  "data_source": "google_drive",
  "cloud_updated_at": "2026-12-14T08:20:00Z",
  "read_at": "2026-12-14T08:22:00Z",
  "count": 1,
  "next_cursor": null,
  "tasks": [
    {
      "id": "task_demo",
      "title": "示例任务",
      "progress": "in_progress",
      "due_date": "2026-12-15"
    }
  ]
}
```

日期按空间配置的 IANA 时区计算。逾期为截止日早于当地今天且未完成，今日为今天到期且未完成，未来为今天之后到期且未完成。缺少截止日的任务不进入这三类统计。Dashboard 复用 [Focus 页面](../../extension/pages/focus/script.js)和[调度模块](../../extension/shared/js/scheduling.js)的任务池、当日容器及 `dailySettle`，不能只过滤进行中任务。响应标明计算时间和时区。本地自动排程派生字段可能未上传，云端计算结果与实时界面可能不同。

协议错误按 MCP 规范处理。工具执行失败返回 `isError` 及可供程序判断的 `reason`，包括无权限、授权过期、文件不可用、游标过期及请求超时。区分允许重试、需要重新授权和需要人工处理的情况。

## 5. 实施与验收

建议后续使用独立分支 `codex/cloud-mcp`，实现和测试放在 `services/cloud-mcp/`。现有同步格式和调度行为作为兼容依据。Desktop MCP 分支上的工具契约可作参考，交付不依赖合并该分支，也不通过修改 Chrome 或 Desktop 源码来提取共享逻辑。

| 阶段 | 交付与通过条件 | 初估人日 |
| --- | --- | --- |
| P0 | 两个测试账号验证历史文件可见性、隔离、离线访问和撤权。失败则停止依赖此授权路径的开发 | 1–2 |
| P1 | 完成只读 MCP，远程客户端发现工具并查询任务。客户端全部关闭时能读取已同步内容，Drive 写请求数为零 | 3–5 |
| P2 | 优先验证个人空间的云端基础 CRUD；按到期日查询暂停，Dashboard 与跨空间委托另行排期。真实写入须先满足并发和删除安全门槛 | 待验证后重估 |
| P3 | 只读内部试点。验证授权、监控、故障恢复、成本及敏感数据过滤，确认现有 Chrome 和 Desktop 版本可直接使用 | 3–5 |

原只读路线估算为 10–17 人日，不含外部 OAuth 审核等待。加入云端写入后，该估算不再作为最新交付承诺。

### 必测场景

- 单元测试覆盖 schema 校验、空文档和重复文件、已删除任务不可见、字段过滤、时区跨日和夏令时。
- 协议与授权测试覆盖工具发现、调用错误、伪造空间 ID、同一用户多个 Agent 权限差异、撤销授权、凭据过期及敏感日志检查。
- 集成测试覆盖 200 条以上分页和翻页期间的文档变化。由现有客户端按原流程同步，再关闭 Chrome 与 Desktop，验证远程查询可用。重新同步后，云端可读到新内容。
- 只读边界测试核对 `tools/list` 只包含查询工具，直接调用新增、编辑、删除或状态变更工具均被拒绝。校验所有 Drive 请求仅用于列表和下载。对照测试文件的 ID 和内容摘要，确认查询前后文件未变化。
- 故障演练覆盖 Drive 超时、文档缺失、授权失效及云端服务重启。回滚通过停用 Cloud MCP 或撤销其服务端连接完成，无需迁移数据或替换客户端。
- 验收对照现有 Google Sync 和 Dashboard 行为，并检查 Chrome 控件及 Desktop 的代码、权限、数据格式和发布产物均无变更。测试使用合成数据及专用账号，报告记录脱敏结果。

### 评审事项

本轮先评审 P0 的授权实验和 P1 的服务端隐私边界。试点前确认凭据托管、多用户委托与部署成本。后续如需云端写入，单独立项评审并发一致性、客户端兼容性和迁移方案。

### P1 本机开发与测试

独立服务位于 [`services/cloud-mcp`](../../services/cloud-mcp/README.md)。P1 实现四项 Streamable HTTP 查询、OAuth 资源发现与 JWT 校验、按所有者及 Agent 权限隔离空间、Google 授权回调和服务端断开连接。每次查询按固定名称查找文件并校验已绑定的文件 ID，Drive 访问仅使用 GET 请求。当前使用外部 OAuth 授权服务和管理员配置空间，跨所有者委托及 Dashboard 留在 P2。

本机通过 `npm --prefix services/cloud-mcp test`，覆盖工具发现、拒绝写和跨空间请求、敏感字段过滤、任务分页、删除标记、Google 凭据撤销后的错误、授权回调及 Drive 失败处理。Google Sync、平台边界和安全基线测试通过。全量旧测试在 ManageBac 两项任务删除检查失败，该两项在与 `master` 相同的客户端与旧测试文件上复现。Cloud Run、外部授权服务、Firestore、KMS 及真实账号的 P1 端到端联调待在批准的试点环境完成。

### P1 真实环境联调准备

2026-12-14 只读核查确认 `timewhere` 和 `timewhere-auth` 均未启用计费，Cloud Run 和 Firestore API 均未启用。当前工作区没有已配置的 MCP OAuth issuer 或测试实例地址。

新增 Cloud Run 构建上下文和远程验收脚本。用 Google Cloud CLI 核对了源码上传清单。P1 本机测试 8 项通过，新增用例覆盖两个不同空间、撤权仍可读取时判定失败，以及撤权后 B 需要重新授权且 A 仍可读取。远程测试实例、实际 Codex OAuth、真实 Firestore、KMS 和 Drive 联调均待完成。参见 [测试环境联调步骤](../../services/cloud-mcp/README.md#p1-测试环境联调)。

部署前补充了同源测试空间绑定页面。使用合成账号和模拟 Google 响应验证页面发起授权、回调完成绑定及拒绝跳转到非 Google 地址，本机测试共 9 项通过。同日复查计费仍处于未启用状态，当前登录可见的计费账号数为 0。

以 Cloud Run 上传清单复制到独立目录，验证了依赖安装、TypeScript 构建及生产依赖裁剪。已加入 OAuth issuer 预检，覆盖发现文档、PKCE S256 和签名公钥，组合本机测试 11 项通过。容器部署和实际 Codex 登录仍待实测。

### 专用 OAuth 路线进展

2026-12-14：`timewhere` 已关联有效结算账号，确认使用 `asia-east1`。Cloud Run、Firestore、Cloud Build、Artifact Registry、Cloud KMS、Secret Manager API 已启用。未找到可复用的 MCP issuer；Google Web OAuth 继续负责 Drive 授权，不作为 MCP 令牌签发方。

新增独立的测试授权服务，使用 `oidc-provider` 实现授权码、PKCE 及面向 MCP 的 JWT access token，复用 Google 身份确认两个测试账号。12 项本机测试通过。已确认 Firestore Native 位于 `asia-east1` 且开启防删除保护；TTL 清理已提交。专用运行账号、KMS 密钥和私有镜像仓库已创建。Cloud Build 成功，从白名单上传 22 个源码及构建文件，不包含凭据与测试数据。

部署确认后已配置限定范围的 Firestore、KMS 和 Secret Manager 权限；Cloud Run 请求日志排除只匹配两个新服务带 `code` 或 `state` 的 OAuth 回调。已向 P0 Web OAuth Client 添加云端回调，保留本机回调，并创建独立的测试身份登录客户端。两个 Cloud Run 服务已部署到 `asia-east1`；远程证实资源元数据指向专用 issuer，无有效令牌的 MCP 请求返回 HTTP 401。真实 Codex 登录、隔离、撤权和 Drive 只读复核仍待完成。

账号 A 的首轮真实复测已通过：Firestore 确认 Drive 绑定存在；Codex CLI 完成专用 OAuth 登录；Codex App Server 发现且只发现四个只读工具，并成功读取 A 的同步状态、任务列表及单条详情。A 查询 B 空间返回 `access_denied`；B 在这轮尚未建立绑定，因此仍须在 B 绑定后复查双向隔离，再做撤权复测。以上检查只输出通过状态，不记录任务正文、文件标识或凭据。

双账号绑定后，使用独立的 Codex 登录和验收脚本复测：A、B 均发现四项只读工具，能读取各自同步状态、列表和任务详情。两边的空间列表只包含自己的空间，三项跨空间查询均返回 `access_denied`。未写入 Drive。B 的授权尚未撤销，撤权后 A 正常、B 需要重新授权这一项仍待真实环境确认。

同日完成撤权复测。B 在 Google 的 TimeWhere 数据权限页撤销访问；A 用 Codex App Server 再次成功读取原有绑定，且仍不能查询 B。撤权后的 B 若重新登录 Codex，Google 会提示重新同意身份共享。为不再授权 B，本次改用 `asia-east1` 的一次性私有 Cloud Run 检查任务，在现有 MCP 服务身份下对 B 原绑定仅发起一次 OAuth 刷新。结果 `old_credential_rejected`，即服务使用该旧凭据会得到 `reauthorization_required`。检查不下载或修改 Drive 文件，不清除 Firestore 原绑定，也没有重新授权 B。证据为 A 的实际 Codex 调用和 B 的后端凭据刷新结果；未将撤权后 B 的 Codex 工具调用记为通过。

### P1 收尾记录

**收尾结论（2026-12-17，北京时间）：P1 内部只读试点验收完成。** 两项验收分别采用已有现网证据，不要求同一会话同时满足只读工具清单和隔夜续期：

| 验收项 | 结论与证据 |
| --- | --- |
| 只读权限与空间隔离 | **通过。** 沿用写权限开放前的 P1 基线：仅发现四个只读工具，可查询自有空间，跨空间读取被拒绝。各试点及撤权证据的适用范围见下表。 |
| 隔夜免登录续期 | **通过。** 试点 A 空闲约 12 小时 46 分钟后，新启动的独立 Codex 进程无需重新授权即可续期；实际完成 Drive 只读查询，跨空间读取仍被拒绝。细节见[隔夜续期现网验收](#试点-a隔夜续期现网验收)。 |

隔夜复测时 A 已有 P2 写权限，保留该配置；工具发现结果不作为 P1 只读权限证据。此次仅依据已有证据收尾，不重跑验收，不重新部署，不写入 Drive，不涉及 P2 写入验收。

2026-12-15（北京时间）核对。本记录覆盖 `timewhere` 的内部只读试点，不表示公开发布，不包含 P2 的跨账号委托、Dashboard 或任务写入。身份仅用 A/B/C 别名记录。

| 范围 | 已取得的真实环境证据 | 边界 |
| --- | --- | --- |
| A | 全局注册 `timewhere_cloud_mcp`。新 Codex 会话复用已保存的授权，发现四个只读工具并读到同步状态、任务列表及详情；B 撤权后 A 仍可读 | A 会话只能看到自己的空间 |
| B | 独立 Codex 会话读到同步状态、任务列表及详情；A 和 B 已双向验证跨空间调用返回 `access_denied`；旧 Drive 刷新凭据被 Google 拒绝，之后 B 由本人重新绑定并复测只读成功 | 撤权后的 B 工具调用未直接执行；旧凭据检查由私有后端探针实测 |
| C | 使用独立 Codex 会话完成授权，实际读到未完成任务及截止日期；脚本确认只发现四个只读工具、只看到 C 自己的空间，访问 A/B 的三种查询均被拒绝 | 未做 C 撤权测试，也未在 C 新修订上把 A/B → C 反向访问单独计为实测 |
| 候选范围 | 15 项本机自动测试通过，包含授权、隔离、绑定、Drive 仅用 GET 和任务查询；本轮未部署或回滚，也未写入 Drive | 不动 Chrome 控件、Desktop、`timewhere-auth`；不记录任务正文、邮件、凭据或 Drive 文件 ID |

| Cloud Run 服务（`timewhere / asia-east1`） | 2026-12-15 基线修订 | 当日流量 | 上一个仅支持 A/B 的可回滚修订 |
| --- | --- | --- | --- |
| `timewhere-cloud-mcp` | `timewhere-cloud-mcp-00004-75c` | 100% | `timewhere-cloud-mcp-00003-cfg` |
| `timewhere-mcp-issuer` | `timewhere-mcp-issuer-00007-xjx` | 100% | `timewhere-mcp-issuer-00006-jn6` |

当日两项服务和两项旧修订均已核对为 Ready。该基线的两项服务当时使用同一镜像 `asia-east1-docker.pkg.dev/timewhere/timewhere-mcp/pilot@sha256:8be19d8d823d7fb8fcba7bfe004dd2b46d7e8918f9abf928dc65321fd9625035`，issuer 的白名单引用固定版本 `2`。Cloud Build `96f3301a-e0fa-415a-89b8-4eae8d627153` 返回 `SUCCESS`；从该构建读取解析后的源码归档并按对象版本下载，归档内 23 个构建输入的 SHA-256 与固定仓库逐文件一致。这是已部署镜像到当时源码的可核对证据，不是从 Git 提交构建的证明，也不保证以后重建出的镜像摘要相同。

操作详见 [P1 部署和回滚](../../services/cloud-mcp/README.md#p1-部署和回滚)。待确认的独立提交只包含本方案与 `services/cloud-mcp/` 的源码、锁文件、构建配置、测试和说明；不带构建产物、凭据或其他现有改动。当前尚未暂存、提交、推送或重新发布。

#### 试点 A：自动上传与云端读取复测

- 2026-12-15（北京时间），试点 A 重新安装并配置已有的 TimeWhere Chrome 控件后，本机同步历史显示 `local_write`（本地变更自动触发）、`synced`，对应的快照时间为 `02:31:57.032`。随后只读核对 Drive，快照正文时间与本机记录一致，晚于 2026-07-16 的旧快照。此次复测未手动触发同步。
- 随后通过 `timewhere_cloud_mcp` 的 HTTP 入口查询试点 A。`timewhere_space_status` 与 `timewhere_tasks_list` 返回的快照时间均为 `02:49:50.025`，Drive 文件修改时间为 `02:49:52.298`，确认 MCP 读到了比 `02:31:57.032` 更新的快照。已对未完成状态完成分页查询；仅记录查询结果与版本一致性，不记录任务内容。本轮未验证 `02:49:50.025` 这版的上传触发方式。
- 已确认的自动上传来自现有 Chrome 控件；MCP 查询和诊断均未写入 Drive，未修改 Chrome 控件、Desktop 或同步协议，也未重新部署。

#### Issuer 单服务部署与试点 A 续期验收

2026-12-16（北京时间），仅部署 `timewhere / asia-east1` 的 `timewhere-mcp-issuer`。这次修复为 Codex 请求 `offline_access` 的授权码流程补上 `consent` 提示；已有 `prompt=none` 或 `consent` 时不修改。管理客户端仍不签发刷新令牌。Cloud Build `69324207-0209-40f1-a118-e820f5759d53` 成功，构建输入校验与候选源码 `fa695af` 一致，镜像摘要为 `sha256:5f092e833d080b4ec1057770e48c9b3d3536031c3bc25de8f0cd67cb7ebaf488`。

- **部署：**新修订 `timewhere-mcp-issuer-oa-fa695af` 无流量发布后切至 100%。MCP 查询服务仍由 `timewhere-cloud-mcp-00004-75c` 承接 100% 流量，未部署或切流。`timewhere-auth`、Chrome 控件和 Desktop 未改动；联调未写入 Drive。
- **回滚点：**`timewhere-mcp-issuer-00007-xjx` 是此次切流前承接 100% 流量的修订。需要回滚时只切回 issuer，不回滚 MCP 查询服务。以下命令仅作记录，验收未执行回滚。

```sh
gcloud run services update-traffic timewhere-mcp-issuer --project=timewhere --region=asia-east1 --to-revisions=timewhere-mcp-issuer-00007-xjx=100
```

| 试点 A 现网验收 | 结果（北京时间） |
| --- | --- |
| 签发与保存 | `01:14:44` 完成 Codex CLI 授权，确认 issuer 签发刷新令牌、Codex 已将其写入本地加密凭据存储。 |
| 立即重启后查询 | `01:15:02` 启动新的 Codex 进程，无需重新登录，只读查询成功。 |
| 访问令牌到期后续期 | 原访问令牌于 `01:24:40` 到期。`01:25:11` 新启动的 Codex 进程无需交互即可完成只读查询；确认新访问令牌已保存，刷新令牌已轮换并保存。 |

本次验证的是 Codex 进程重启和访问令牌到期后续期，非桌面界面重启测试。此修订的访问令牌有效期仍为 **10 分钟**，刷新令牌有效期仍为 **1 小时**，均未调整。本节仅记录验收结论，不保留账号标识、凭据值或任务内容。

#### 试点 A：1 小时策略的历史失败基线与 24 小时部署

- 2026-12-16（北京时间），issuer 最后一次观测到来自 Codex 的成功换票为 `02:42:34`，本机共享凭据存储于 `02:42:35` 写入。`03:44:52` 在连续约 62 分钟未写入后启动新的、独立的 Codex 进程，沿用 `timewhere_cloud_mcp`，未登录或重新授权。
- `03:45:03`，现网修订 `timewhere-mcp-issuer-oa-fa695af` 对 Codex 换票请求返回 HTTP 400。新会话报告 `notLoggedIn`，未发现 MCP 工具，未发出 Drive 查询。结合现有 1 小时策略及本地验证的存储到期边界，最可能是 issuer 刷新令牌超期，而非未保存凭据或 Drive 撤权。现网日志未提供具体 OAuth 错误码，不能将超期记为服务端已明确返回的原因。这是超过现有 1 小时上限的真实空闲复测，未证明完整隔夜可用。
- 另以合成凭据、内存适配器和可控时钟复现旧版 issuer 的 `/token` 行为：签发后 `59 分 50 秒` 换票成功，独立凭据在 `60 分 10 秒` 换票返回 `invalid_grant`；重放已轮换的旧凭据后，新凭据也返回 `invalid_grant`。这是对旧版实现的本地 HTTP 复现，不是现网具体错误码，也不是 24 小时方案的验收结果。

**已批准的最小修复：**仅将 Codex 只读客户端的新签发及轮换刷新令牌有效期改为 **24 小时**，作为自最近一次签发或轮换起算的空闲窗口，不承诺永久免登录。保持访问令牌 10 分钟、浏览器会话有效期、只读权限、受众校验及刷新轮换与重放保护不变；管理客户端仍不签发刷新令牌。不复活旧凭据、不延长 Google Drive 授权，也不引入定时保活。参考 [OAuth 2.0 安全最佳实践：刷新令牌保护](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2)。部署状态见下方记录。

1. 本地用合成凭据和可控时钟覆盖：空闲超过 1 小时但不足 24 小时仍可换票；满 24 小时拒绝；成功后旧令牌不能复用，重放后该授权下的新刷新令牌也失效；管理客户端仍不能换票。区分 issuer 授权失效与 Google Drive 撤权；后者即使 MCP 令牌仍有效，也必须无法读取。
2. 实现和本地验收获准后，部署另行确认。仅部署 `timewhere / asia-east1` 的 issuer；记录切流前修订作为回滚点。MCP 查询服务、`timewhere-auth`、Chrome 控件、Desktop 和 Drive 同步文件都不改动。
3. 部署后试点 A 重新授权一次。保持无中间换票，隔夜后在 24 小时窗口内启动新 Codex 进程，不交互地续期并查询；只记录脱敏结果。仅超过 1 小时但未跨过实际隔夜时段的成功，不作为隔夜验收通过；无法排除后台换票时，记作样本无效。隔夜实测通过前，P1 不收尾。

**回滚限制：**刷新令牌签发时，原到期时间和存储截止时间随凭据保存；鉴权时按已保存的时间判断，切回 1 小时修订不会把已签发的 24 小时令牌缩短为 1 小时。切流回滚只恢复后续签发和轮换策略。如需让已签发的令牌提前失效，必须另行确认并定向撤销受影响的试点授权；不把清空共享存储或撤销 Google Drive 授权纳入常规回滚。部署前用合成授权验证切回旧策略后的既有令牌行为和定向撤销。

**候选策略本地演练（未落地）：**不修改仓库实现，在内存中替换 issuer 的 TTL 策略，使用现有 `IssuerStore`、模拟 Firestore 和可控时钟。通过本地 `/token` 验证：8 小时后可续期，24 小时前 1 秒可换票，满 24 小时拒绝；轮换后的刷新令牌获得新窗口，访问令牌仍为 10 分钟；重放旧令牌使轮换后的凭据失效；切到候选策略不会复活已超期的旧令牌，切回旧策略仍接受未超期的既有 24 小时令牌，但轮换后只签发 1 小时令牌。仅为可行性证据，不代替正式回归测试、定向撤销验证或试点 A 的现网隔夜验收。

**正式实现的本地回归：**在当前 `codex/cloud-mcp` 工作区复跑 `npm --prefix services/cloud-mcp test`，共 47 项通过。新增 issuer HTTP 测试覆盖空闲 8 小时续期、24 小时到期、以轮换时刻计算新窗口、重放导致同授权凭据失效且不影响独立授权，以及访问令牌仍为 10 分钟和续期后仍为原资源的只读权限。管理端拒绝换票和模拟 Google Drive 撤权的现有回归继续通过。测试没有使用试点凭据、访问 Drive 或执行部署；现网隔夜证据见后文。

**正式实现的本地回滚与定向撤销演练：**在同一份模拟 Firestore 上切换 24 小时和 1 小时的 issuer，确认切回后旧的 24 小时令牌仍按原期限校验，新轮换回到 1 小时。对合成授权仅删除该 issuer 授权记录和它的刷新记录后，被撤销的刷新令牌返回 `invalid_grant`，独立授权仍可续期。此验证仅覆盖禁止后续换票；查询服务按签名和到期时间验证已签发的访问令牌，撤销 issuer 刷新授权不会立即作废这些尚未到期的访问令牌（剩余有效期最多 10 分钟）。未操作现网凭据或存储。

**24 小时策略发布前基线（2026-12-16，北京时间）：**已获准仅部署 `timewhere / asia-east1` 的 `timewhere-mcp-issuer`。部署前核对 issuer 修订 `timewhere-mcp-issuer-oa-fa695af` 为 Ready 且承接 100% 流量，作为本次回滚点；查询服务继续由 `timewhere-cloud-mcp-00004-75c` 承接 100% 流量，不切流。先用不可变镜像摘要创建无流量修订，验证后再切换 issuer。

**24 小时策略部署结果（2026-12-16，北京时间）：**Cloud Build `4f20af96-477a-4fea-8013-e0fdebdad41c` 成功；按解析出的存储对象版本取回构建源码，23 个白名单文件的 SHA-256 逐项与候选源码一致。使用镜像 `asia-east1-docker.pkg.dev/timewhere/timewhere-mcp/pilot@sha256:c8d81744f96996d83e0e3ac835b2d1cf52d7171d87b4b560a1ede68ec58d7819` 创建 `timewhere-mcp-issuer-rt24-2441bb98`。验证无流量修订 Ready、运行配置仅镜像变化后，切换 issuer 至该修订 100%；查询服务修订和流量不变。切流后 OAuth 发现、PKCE 和签名公钥预检通过，未授权 MCP 初始化返回 HTTP 401；没有改动 `timewhere-auth`、Chrome 控件或 Desktop，也未写入 Drive。试点 A 的隔夜免登录尚未验收。

**源码归档复核（2026-12-17，北京时间）：**只读核对该 Cloud Build 的产出摘要与承接 issuer 100% 流量的修订一致，回滚修订仍为 Ready。重新下载该构建锁定的源码对象版本 `1797372030050876`，确认本次纳入的 `services/cloud-mcp/src/issuer.ts` 与构建输入逐字节一致，SHA-256 为 `2441bb98aedb2f1410e227fb50be31444b3c692e471ea59bbdec603a4c12807a`。构建包未包含测试；本次归档的 `services/cloud-mcp/test/issuer.test.ts` 是本地回归证据。当前分支还包含后续 MCP 变更，不把本次提交视为整个线上镜像的原始构建输入。归档未重新部署或写入 Drive。

本次若需回滚，仅恢复 issuer 流量，不回滚查询服务。以下命令仅作记录，未执行：

```sh
gcloud run services update-traffic timewhere-mcp-issuer --project=timewhere --region=asia-east1 --to-revisions=timewhere-mcp-issuer-oa-fa695af=100
```

**试点 A 隔夜验收起点：**同日 `13:19:36`，独立 Codex 环境完成授权并保存加密凭据；当次只发现四个只读工具，自有空间查询和任务详情读取成功，跨空间访问均被拒绝。独立进程已关闭。隔夜验收将确认凭据在等待期间未被改写，再启动新进程测试自动续期；即时只读查询成功不计为隔夜通过。

**试点 A 超过旧上限的现网续期复测：**同日 `17:14:29`，凭据连续约 235 分钟未被改写。启动新的独立 Codex 进程，不重新登录；`17:14:40` 新 issuer 修订的换票请求返回 HTTP 200，加密凭据随即更新。确认四个只读工具、自有空间查询和任务详情读取成功，跨空间访问被拒绝。已验证修复可跨过原 1 小时上限，但本次未跨夜，不计为隔夜通过；下一次独立空闲起点更新为 `17:14:42`。未操作 Drive 写入，不记录账号、凭据或任务内容。

#### 试点 A：隔夜续期现网验收

上一修订的 1 小时刷新窗口是历史基线；以下为 24 小时策略部署后的现网证据。

**实测（2026-12-17，北京时间）：**`06:00:59` 启动新的独立 Codex 进程。启动前核对独立加密存储的最后写入时间仍为前一天 `17:14:42.888`，空闲约 **12 小时 46 分钟**，处于 24 小时窗口内，未发现中间改写。没有登录或重新授权；`06:01:04`，承接 issuer 100% 流量的修订 `timewhere-mcp-issuer-rt24-2441bb98` 对 `POST /token` 返回 HTTP 200；`06:01:05` 确认独立加密存储已在此次调用中更新。仅通过只读工具成功查询自有空间、任务列表及详情，跨空间读取被拒绝。未调用写工具、未写入 Drive。

**验收边界：**本次通过的是隔夜续期、续期后的 Drive 只读查询和空间隔离。工具清单为 5 个只读工具、6 个写工具，符合已开通 P2 写权限的试点状态，不作为 P1 只读权限或 P2 实际写入的证据。不承诺超过 24 小时空闲后仍可免登录。

### P2 优先项：云端任务 CRUD 验证

本地合成环境经 MCP SDK 调用现有列表和详情，以及仅在测试服务注册的 `timewhere_task_create`、`timewhere_task_update`、`timewhere_task_delete`。原型只允许显式获准的所有者和客户端写入，且仅支持普通手工任务。创建指定已有 `plan_id`，可选截止日；修改限标题、截止日和进度；删除必须显式确认。`tasks.write` 只在合成授权中使用，生产发行端不签发它，生产入口仍只注册四个读取工具。

- 创建、修改、删除都要求 `idempotency_key`。同键同请求返回原结果而不重写；同键不同请求返回 `idempotency_conflict`。合成存储把回执与快照变更一起提交，尚不证明跨实例、重启或真实外部存储的一致性。
- 修改和删除要求详情返回的 `snapshot_version`；写入时重新比较版本。两个请求读到同一版本时只能有一个成功，另一方收到 `snapshot_conflict`，须重读后再决定是否提交。成功后用原读取工具可以看到更新，且不会改变其他空间或非任务记录。
- 删除移除实体并保留 v1 墓碑。测试验证重复删除和重放原创建不会复活任务，过期或当前版本的更新均不能恢复已删任务；现有 `planSyncMerge` 会在看到墓碑后删除干净副本，把有未同步修改的副本报为冲突。

**真实 Drive 的上线门槛未通过。** 用现有 `runAutoSync` 和模拟 Drive 重现：客户端在最后一次版本读取后，云端删除了任务；旧客户端随后的整文件无条件写入覆盖了墓碑，任务重新出现。只给云端写操作加事务或锁，不能约束既有客户端。测试通过表示成功复现了这个已知风险，不表示生产写入安全。

本地验证：Cloud MCP 20 项测试通过（包含上述风险复现），Google Sync 174 项检查、平台边界 35 项检查通过。未调用真实 Drive，未部署。

### P2 试点 A：真实 Drive 隔离文件验证

使用试点 A 的 P0 Web OAuth 客户端，在真实 `appDataFolder` 内创建单独的随机命名 JSON 文件。探针校验账号，按新生成的文件 ID 操作，清理前核对文件名、空间和随机标记。仅用合成数据模拟控件与 MCP 的先后写入，不是两个真实客户端端到端联调。未查找、读取或写入正式同步文件，未修改客户端、未部署。

| 检查 | 实测结果 | 判断 |
| --- | --- | --- |
| 条件写入 | 元数据和正文 GET 均未返回 ETag。在现有上传路径 `PATCH ...?uploadType=media` 传入明确不匹配的 `If-Match`，返回 HTTP 200，回读确认正文已被替换 | **该路径不能依赖条件写入防止覆盖。** 未取得真实 ETag，未执行同一真实版本双写；不外推到所有 Drive 接口 |
| 修订列表与下载 | 列表返回 200，找到中间修订且校验值一致。未固定时下载返回 200；将该修订的 `keepForever` 设为 true 并核实后，再次下载返回 200。两次均与原合成内容逐字节一致 | 未固定可下载仅为此次观察，不作为产品保证；固定修订是 Drive 元数据写入 |
| 覆盖与恢复 | 用旧快照覆盖模拟的控件改动，随后从中间修订提取缺失任务和删除标记，保留 MCP 对另一任务的更新，写回隔离文件并回读验证。再次无条件上传后，恢复的任务又消失 | 能找回部分内容，不能阻止再次覆盖，也不能证明用户原意 |
| 清理 | 删除本次测试文件后，按同一 ID 复查返回 404 | 清理完成；未保留试验文件 |

**历史版本只用于人工恢复。** [Drive 修订管理说明](https://developers.google.com/workspace/drive/api/guides/manage-revisions)要求下载旧版普通文件内容前先固定修订，且列表可能不完整。合成实验已验证：即使翻完所有页面，若恰好漏掉用户删除的修订，仍可能错误建议恢复。只允许呈现差异供人工核对，不自动重放、不整库回滚、不自动固定正式文件修订。人工确认也不能绕过正式文件禁写限制。写前复查、MCP 请求排队和写后校验都不能阻止未改造的旧控件无条件上传，也无法确保发现 MCP 覆盖了此前未见的控件改动。

### P2 最小试点：同一 Drive 同步文件，控件零修改

独立试用空间方案已取消，因为无法将写入结果同步回现有控件。经批准，试点版先在 A 的现有 v1 文件上启用直写，随后按空间扩围至 B/C。继续接受控件最后一次读取与整文件上传之间的残余覆盖风险，不改 Chrome 或 Desktop，不迁移数据。

- **权限和开关。** 每个试点使用独立的 `TIMEWHERE_PILOT_<A|B|C>_WRITE` 开关、`_WRITE_SUBJECT` 和 `_WRITE_FILE_ID` 配置，缺省关闭，A 的原配置兼容。要求现有 Codex 访问令牌、本地空间授权、指定空间、Google 绑定身份及固定文件 ID 全部匹配；不采用客户端传入的账号或文件 ID，拒绝重复主体或文件绑定。身份供应端保持不变，不给非试点空间、跨空间请求或管理客户端开放写入。
- **最小工具集。** 列出 Plan/Bucket/Label，创建手工任务，修改标题、截止日期或进度，开始、完成、重开及单条确认删除。仅允许 ManageBac 修改进度，不开放来源事实或删除。任务以外数据保持原值，Task 和删除标记使用现有 v1 结构。现有控件下次正常同步时才有机会收到更新；不承诺实时或无冲突。
- **写保护。** Firestore 事务持久化空间锁和幂等回执。修改和删除要求读取时的快照摘要。写入前比较 Drive 正文修订和校验值，单次上传后按字节回读；恢复信息用 KMS 加密，只保留目标任务所需差异或删除标记，不持久化整份文件。不将版本检查描述为原子条件，也不缓存或自动回写历史修订。幂等回执表示当时已验证，不保证之后未被旧控件覆盖。
- **故障处理。** 上传未核实、回读不一致或回执提交失败时保留写锁，返回 `write_review_required`，停止进一步写入；进程若在准备阶段中止，也可能留下 `write_busy`。不按时间自动抢锁。现场先关闭写开关并确认无正在提交的实例，再由运维核对 `timewhereMcpWriteLocks` 的状态及关联操作、Drive 当前和可读历史版本，明确是否已提交后再受控修复回执或解除锁；不得因为超时直接重发。正式试点前明确操作记录的访问与保留责任。
- **上线前验证。** 本地 Cloud MCP 38 项通过，覆盖实际 HTTP MCP 工具发现、B/C 隔离、读后版本检查、跨实例模拟串行和幂等、未知上传状态暂停、ManageBac 来源保护、旧同步合并识别墓碑。真实隔离文件使用试点 A 和实际业务/Drive 适配器，使用本地替代授权存储及回执：新建、回读、改日期并完成、重复请求不再上传、删除、保留非目标内容和 v1 墓碑通过，文件删除后复查 404。第一轮用通用版本号发生预检冲突，未写任务，文件也已清理；改用正文修订后复验通过。

#### 试点 A 正式双向同步与清理验收

2026-12-16 至 12-17（北京时间）。`timewhere / asia-east1` 的 MCP 服务新修订 `timewhere-cloud-mcp-crud-a-20261216` 就绪后接管 100% 流量，回滚点为 `timewhere-cloud-mcp-00004-75c`。只启用 A 的写入配置；用 A 请求向 B/C 写入均被拒绝。未修改授权服务、Chrome 控件或 Desktop。回滚只停止后续云端写入，不撤销此前已提交的写入。

| 验收 | 结果 |
| --- | --- |
| MCP → Chrome 新增 | MCP 在正式 Drive 写入并回读唯一标记的测试任务；用户在现有控件的 Planner 找到同一条任务 |
| Chrome → MCP 修改 | 用户在控件修改标题并手动同步；MCP 按同一任务 ID 回读到修改后的标题 |
| MCP → Chrome 修改 | MCP 再次修改同一标题，正式 Drive 回读确认；用户在控件确认看到云端版本 |
| MCP → Chrome 删除与清理 | MCP 删除测试任务，回读返回 `task_not_found`；用户手动同步并刷新 Planner 后确认任务不再显示。12-17 00:58:20 从正式 Drive 复查同一 ID 仍为 `task_not_found`，当时快照更新时间为 00:57:18，晚于原删除。这次复查未发现复活，不保证未来任何旧快照都不会复活任务 |

结论：单任务双向同步及两端清理通过（控件显示采用用户手动证据）；没有验证控件侧新增或删除回流、自动同步时延或高并发。

#### 试点 B 正式双向同步与清理验收

2026-12-17（北京时间）。`timewhere / asia-east1` 的 MCP 修订 `timewhere-cloud-mcp-crud-b-20261217` 接管 100% 流量。回滚点为 `timewhere-cloud-mcp-crud-a-20261216`。仅新增 B 的写入配置，A 维持原状，C 当时仍只读。B 的独立 Codex 会话开启前验收 4 个只读工具，开启后验收 5 个只读工具和 6 个写工具；均只能读取自己的空间，跨空间读取被拒绝。

| 验收 | 结果 |
| --- | --- |
| MCP → Chrome 新增 | 在 B 的正式同步文件创建并回读一条标记任务；用户在现有控件找到同一条任务 |
| Chrome → MCP 修改 | 用户在控件改标题并手动同步；B 的独立 Codex 会话按原任务 ID 回读到该标题 |
| MCP → Chrome 修改 | MCP 再改同一条任务并回读验证；用户手动同步并刷新后在控件看到新标题 |
| MCP → Chrome 删除与清理 | MCP 删除同一条任务并回读 `task_not_found`；用户同步并刷新后确认控件不再显示。随后通过 B 的独立会话从正式 Drive 复查同一 ID，仍为 `task_not_found`，未发现复活 |

结论：B 的单任务双向同步及两端清理通过；控件显示采用用户手动证据。不把手动同步结果计为自动同步验收。

#### 试点 C 写权限开通与只读核验

2026-12-17（北京时间）。开通前核对 C 的所有者、Google 主体、Drive 文件绑定及无遗留写锁，在 C 的独立 Codex 会话发现 4 个只读工具、可读自有空间，跨空间拒绝。MCP 修订 `timewhere-cloud-mcp-crud-c-20261217` 沿用 B 修订的镜像，仅增加 C 的写入配置，核对后接管 100% 流量；A/B 配置不变，回滚点为 `timewhere-cloud-mcp-crud-b-20261217`。两次扩围均未重部署授权服务、修改控件或 Desktop，也未切换全局 A 会话。

切流后，C 的独立 Codex 会话只列出自有空间，状态、任务列表、详情及写入所需快照版本可读；发现 5 个只读工具及 6 个写工具，向 A/B 发出的跨空间读取均被拒绝。C 开通验收没有调用写工具、建测试任务、写入 Drive 或触发 Chrome 同步。

**状态：写权限已开通，尚未实写。** 不另建测试任务，待 C 第一次实际使用云端写入功能时，再通过回读确认结果。工具发现不计为实写证据。

#### 云端写入观测部署与验收（`dde263e`）

**部署（2026-12-17，北京时间）。** 在 `timewhere / asia-east1` 仅更新云端 MCP 应用服务 `timewhere-cloud-mcp`。从提交 `dde263e` 构建不可变镜像，创建零流量修订 `timewhere-cloud-mcp-write-obs-dde263e`；确认就绪、运行配置除镜像外一致后切至 **100%** 流量。A/B/C 的空间绑定及读写权限保持不变；三个独立 Codex 会话均能只读查询各自空间、发现写工具，跨空间读取被拒绝。未调用写工具，也未变更授权服务、`timewhere-auth`、Chrome 控件或 Desktop。

**回滚点。** 切流前承接 100% 流量的修订为 `timewhere-cloud-mcp-crud-c-20261217`。下列命令仅作记录，未执行。切流回滚只恢复 MCP 应用版本；独立的定时扫描、告警策略和通知渠道不会随之停用，若需调整须另行确认。

```sh
gcloud run services update-traffic timewhere-cloud-mcp --project=timewhere --region=asia-east1 --to-revisions=timewhere-cloud-mcp-crud-c-20261217=100
```

**只读锁龄扫描。** Cloud Scheduler 每 **5 分钟**（`*/5 * * * *`）触发同区域的 Cloud Run Job `timewhere-mcp-write-lock-scan`。独立运行身份只授予默认 Firestore 数据库的文档读取权限，扫描器仅按三个试点空间的固定路径读取锁状态和创建时间，不访问 Drive、不修改锁、不自动解锁。首轮真实定时执行于北京时间 `04:50` 成功，汇总为 **0 个锁异常**；这是该次扫描结果，不是无锁保证。

| 合成告警 | 日志与通知验收 |
| --- | --- |
| `write_review_required` | 人工复核事件入库，收到告警通知 |
| 持续 `write_busy` | 用阻塞锁龄超过 300 秒的合成事件验证，事件入库并收到告警通知 |
| `stale_write_lock` | 用遗留锁合成事件验证，事件入库并收到锁龄告警通知 |

首次部署验收时，三条通知都实收于项目内 Pub/Sub 拉取订阅 `timewhere-mcp-write-alerts-ops`；当时尚未接入邮件、聊天或外部 webhook。验证使用独立的合成日志和临时策略；临时策略已清理，三条正式策略仍启用。未制造现网写冲突、创建或解锁测试锁，也未写入 Drive。

#### 告警邮件与 Pub/Sub 双路投递验收

2026-12-17（北京时间），三条正式 Cloud Monitoring 策略保留项目内 Pub/Sub，并联原生邮件通知给主接收人。未改正式告警条件、锁龄扫描或应用部署。

| 合成告警 | 邮件收件箱 | 项目内 Pub/Sub |
| --- | --- | --- |
| `write_review_required`（人工复核） | 实收 | 实收 |
| 持续 `write_busy` | 实收 | 实收 |
| `stale_write_lock`（遗留锁） | 实收 | 实收 |

三类合成事件均使用独立测试日志和临时策略验收。三条临时策略已清理，复查三条正式策略均启用且保留双路投递。本轮未部署、未建测试任务、未手动触发同步、未写入 Drive，也未修改或解锁现网锁。不记录收件地址、凭据、任务内容或原始锁数据。

#### Chrome 自动同步观察（待诊断）

- **现象：** 验收期间用户多次观察到自动同步没有及时反映变化；手动同步并刷新 Planner 后，更新和删除可见。没有取得对应时段的本机同步记录，不能判定是未触发、同步未成功，还是仅列表未刷新。
- **代码核对：** [Chrome 同步包装层](../../extension/shared/js/chrome-sync-service.js)只在 TimeWhere 页面内运行，不是实时推送或 MV3 后台常驻。[页内同步运行时](../../extension/shared/js/sync-runtime-service.js)默认每 3 分钟尝试一次，也会在页面可见、窗口获焦或网络恢复时尝试；冲突可暂停，失败可进入退避。旧备用路径另有 3 分钟节流，不能据此认定页内运行时在本次被节流。
- **显示与同步是两件事：** [Planner 启动流程](../../extension/pages/tasks/script.js)先渲染本地列表，再异步检查同步；该检查完成时只刷新同步状态 UI，不主动重载任务列表。遇到类似现象，先在「设置 → Google 同步 → 同步记录」对照触发来源、完成状态、失败原因和下载/应用数；若同步成功但列表仍旧，再刷新 Planner。当前只记录问题，不改控件。
- **试点 A 同轮观察（2026-12-17，北京时间）：未能判定。** 两次只读查询的云端快照时间一致，本轮未取得控件内的同步记录。快照未变不能证明未触发或失败，也可能是同步成功但没有新数据。等下次正常使用出现自然同步记录时，再核对触发来源、结果、下载和应用数及当时的 Planner 显示；不为验收另建任务或手动同步。

#### 任务部分修改与原地换计划

- **部分修改契约。** `timewhere_task_update` 只改 `patch` 明确提供的字段以及相应的派生字段和更新时间。省略截止日表示保留，显式传 `due_date: null` 才清空；截止日与 `deadline` 一致，进度与 `status`、`completed_at` 一致。只改标题、日期或进度不会重新归属任务，也不会重写备注、清单或排程。
- **原地换计划。** 手工任务可显式传 `patch.plan_id`；目标须存在且未删除。原任务 ID 不变，派生学科字段随目标计划更新。若原 Bucket 或标签不属于目标计划，返回 `plan_attachment_conflict`，不会清空附件或上传；来源保护、快照版本检查、幂等与写后校验保持原样。现有客户端整文件并发覆盖的限制仍然存在。
- **合成回归。** 逐字段比较只改标题、修改或清空截止日、只改进度和原地迁移后的任务；验证其他记录与删除标记不变。覆盖不存在或已删除的计划、Bucket/标签冲突、受保护来源、跨空间请求、过期版本、重复请求和 MCP 输入契约。 在以远端分支为基底的独立提交候选上运行 `npm --prefix services/cloud-mcp test`，49 项通过。
- **部署记录（2026-12-19，北京时间）。** 仅更新 `timewhere / asia-east1` 的 `timewhere-cloud-mcp`。基于当时线上基线 `15b6ffa` 构建并按摘要更新镜像；Cloud Build ID `d1238b16-c1c3-446b-ac56-34ce9d476ebe`，镜像摘要 `sha256:598c9fbf239faa8e9428f653847c1d143257dec5c0ee30f2b9d3a64dacce11a9`。新修订 `timewhere-cloud-mcp-plan-move-dfa5cead` 承接 100% 流量；回滚点为 `timewhere-cloud-mcp-task-notes-15b6ffa`。服务回滚只切换流量，不撤销已写入的任务关联。未更新授权服务、Chrome 控件或 Desktop。
- **现网验收：通过。** 使用试点 B 的既有连接，先确认仅能访问自己的空间，再仅对两条预先确认的任务原地换计划。每条写后立即回读，两条完成后再次复查；新计划关联正确，原 ID、备注、描述及其中的链接、进度、日期、排程、清单和其他接口可见的非关联字段保持原样。未写其他任务或空间；不保留任务正文、标识符、原始快照或账号信息。本次归档未重新部署或写入 Drive。
