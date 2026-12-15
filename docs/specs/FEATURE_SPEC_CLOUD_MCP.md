# TimeWhere 云端只读 MCP 设计方案

| 项目 | 内容 |
| --- | --- |
| 编号 | SPEC-CLOUD-MCP-001 |
| 日期 | 2026-12-14 |
| 状态 | P0 已通过。P1 已部署到试点环境，真实 Codex 查询、双向隔离和旧 Drive 凭据撤权已验证 |
| 责任角色 | Product&Project Mg |
| 依据 | [D-019、D-020、D-035、D-045](../../DECISIONS.md)、[平台边界](../PLATFORM_BOUNDARY.md)、[项目状态](../../PROJECT_MASTER.md) |

## 1. 首期目标与范围

让获得授权的 Agent 在用户电脑关机、Chrome 和 Desktop 均离线时，仍能按用户查询 TimeWhere 任务。查询结果代表已上传到 Google Drive 的数据，附带云端更新时间。设备尚未上传的修改不可见。

- **Chrome 控件和 Windows / macOS Desktop 零改动。** 云端服务直接访问已同步的 Google Drive 文档。继续使用现有客户端版本、权限、本地 IndexedDB、Google Sync v1 协议及文件格式，交付无需客户端升级、打包或重新发布。
- **云端 MCP 只提供查询。** 首期覆盖数据空间状态、任务列表和详情，以及基于已同步数据计算的 Dashboard、今日、逾期和未来任务。服务端对 Drive 仅发起文件查询和下载。授权连接、时区及访问权限存放在云端服务自己的管理存储。
- **云端写入延期，另行评审。** 创建、编辑、删除、状态变更、同步协议升级、统一写入入口及数据迁移均从本方案的接口、排期和验收中移除。方案不预设后续写入架构。

P0 实测了现有同步文件的访问权限。P1 实现独立只读服务，以模拟 Google 响应验证访问边界。服务端处理真实用户数据、托管 Google 授权凭据及部署需在试点前评审。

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
| P2 | `timewhere_dashboard_current`、`timewhere_tasks_today`、`timewhere_tasks_overdue`、`timewhere_tasks_upcoming` | 计算 Dashboard 或按截止日查询 |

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
| P2 | 支持跨空间委托及撤销，验证日期边界、分页和 Dashboard 与相同输入的本地结果一致 | 3–5 |
| P3 | 只读内部试点。验证授权、监控、故障恢复、成本及敏感数据过滤，确认现有 Chrome 和 Desktop 版本可直接使用 | 3–5 |

预计总计 10–17 人日，未包含外部 OAuth 审核等待时间。实际排期取决于 P0 结果和服务端授权方案。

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

本次验证的是 Codex 进程重启和访问令牌到期后续期，非桌面界面重启测试。访问令牌有效期仍为 **10 分钟**，刷新令牌有效期仍为 **1 小时**，均未调整；**隔夜免登录尚未验证**。本节仅记录验收结论，不保留账号标识、凭据值或任务内容。
