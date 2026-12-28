# TimeWhere 云端只读 MCP

P1 服务通过 Streamable HTTP 提供四个工具。

| 工具 | 输入 | 输出 |
| --- | --- | --- |
| `timewhere_spaces_list` | 空对象 | 当前操作者和客户端获准读取的自有空间及任务访问能力 |
| `timewhere_space_status` | `space_id` | 云端文档时间、Drive 文件更新时间、读取时间、空间权限、时区及任务访问能力 |
| `timewhere_tasks_list` | `space_id`，可选 `progress`、`date_from`、`date_to`、`plan_id`、`source`、`limit`、`cursor` | 任务摘要和 `next_cursor` |
| `timewhere_task_get` | `space_id`、`task_id` | 自有空间的任务详情，包含备注和描述，保留正文中的链接 |

日期范围按截止日计算，边界包含当天。有日期过滤时排除无截止日的任务。翻页须保持原筛选条件及页大小。若返回 `stale_cursor`，从第一页重新查询。`tasks.read` 即可读取自有空间的任务详情；列表不返回备注或描述。链接作为原文本返回，服务不打开链接。结果以已上传到 Google Drive 的文档为准。

`task_access` 为 `read`（只读）或 `read_write`（可读写），由开放写工具的同一资格检查决定。`permissions` 仍列 OAuth 权限，不用于推断任务写入能力；`["tasks.read"]` 也可能对应 `read_write`。兼容旧服务时，以核验后的连接实际提供的写工具为准。可读写不保证单次写入成功，仍须通过实时安全检查。

`timewhere_task_create` 和 `timewhere_task_update` 都接受 `start_date`（开始日）和 `due_date`（结束日/截止日）。只填写一个日期时，另一端未传且原本为空才补为同一天；已有值不覆盖，两个日期都不传就不补。两个都填时按原值保存，显式传 `null` 表示清空。

手工任务可在创建时提交 `notes`，或用 `patch.notes` 替换备注（最多 4096 个 UTF-16 代码单元）。备注和链接按原文保存并由 `timewhere_task_get` 返回。省略保持不变，空字符串清空；追加链接前应先读取并合并现有备注。独立存储的 `description` 不随备注更新。

手工任务可在创建时传 `duration`，或用 `patch.duration` 单独修改。单位为分钟，只接受 `5–480` 的整数；创建省略时仍是固定 `45`，不读取客户端默认时长设置，更新省略时保留原值。不自动从标题或备注推断。时长写入沿用版本校验、写锁、幂等与回读，不改变同步记录格式。

手工任务可在创建时传 `schedule_time`，或用 `patch.schedule_time` 单独修改。使用 24 小时制本地钟表时间 `HH:mm`，例如北京时间上午九点传 `"09:00"`；原样保存，不转成 UTC。单改时段不修改开始日、截止日或排程日。创建省略时留空，更新省略时保留原值，显式传 `null` 清空。用 `timewhere_task_get` 回读。

### 任务字段对照

下表的云端契约适用于获得写资格的 A/B/C；各空间使用同一套 schema，不各自放宽权限。Desktop MCP 是 `codex/mdp-agent-interface` 的实现参考，当前云端分支不含该 stdio 入口。Planner 表示 Chrome 与 Electron 共用的本地任务界面或排程。

| 字段 | 云端 MCP（本地候选） | Desktop MCP 参考实现与 Planner |
| --- | --- | --- |
| `title`、`plan_id`、`start_date`、`due_date`、`notes` | 创建、修改；原地迁移及日期补齐按上述规则 | Desktop 可创建和修改，创建须有截止日；Planner 经本地任务与计划操作维护。 |
| `duration` | 创建、修改；详情回读 | Desktop 创建接受数值并给出 `45` 回退，更新允传但没有相同的范围校验；Planner 详情时长输入声明 `5–480`，本地新增入口可能采用配置值。 |
| `progress` | 创建固定 `not_started`；可用补丁或开始、完成、重开操作修改，服务维护 `status` 和 `completed_at` | Desktop 同样固定创建状态并提供修改；Planner 可操作进度。 |
| `schedule_time` | 创建、修改、清空；详情回读 | Desktop 和 Planner 使用同一个本地时段字段。 |
| `priority`、`bucket_id`、`checklist`、`labels` | 详情可读，不能通过云端创建/更新传入；新建仍保留原默认值 | Desktop 支持创建和修改；Planner 可编辑。Bucket 和标签依赖所属 Plan；清单可能含客户端附加字段，不能安全地把详情投影当作全量写回。 |
| `arranged_date` | 详情可读，不能创建/修改；不等于 `start_date` | Desktop 创建 schema 未开放，更新允许；本地排程可维护。 |
| `description` | 详情可读，不能直接写。与 `notes` 分别存储，读取时仅在对应字段缺失时回退到另一字段 | Desktop 允许传入两字段；Planner 主要编辑 `notes`，也能显示旧描述里的链接。 |
| 系统与来源字段 | `id`、时间戳、`status`、兼容字段 `deadline`、派生学科、来源标识、只读标记及同步元数据不作为自由补丁字段 | 不从本地实现继承额外写权限。云端对 ManageBac 仍只允许进度更新，其他来源/只读任务继续受保护。 |

## 本机开发与测试

需要 Node.js 22 或更新版本。在仓库根目录执行以下命令。

```powershell
npm --prefix services/cloud-mcp ci
npm --prefix services/cloud-mcp test
```

测试使用真实 MCP SDK 客户端经回环 HTTP 访问服务，使用测试签名密钥、合成同步数据及模拟 Google 响应。

## 服务配置

集成环境需要 OAuth 2.1 授权服务器、Firestore、Cloud KMS 及该环境自身的 Google Web OAuth 客户端。服务通过 Google Application Default Credentials 访问 Firestore 和 KMS。使用环境变量注入配置。

| 变量 | 内容 |
| --- | --- |
| `TIMEWHERE_MCP_ORIGIN` | HTTPS 服务 origin。开发可用 `http://127.0.0.1:8787` |
| `TIMEWHERE_MCP_ISSUER` | MCP 授权服务器的 HTTPS issuer，与令牌 `iss` 一致 |
| `TIMEWHERE_MCP_JWKS_URL` | 授权服务器的 HTTPS 公钥集地址 |
| `TIMEWHERE_MCP_CURSOR_KEY` | 至少 32 个随机字节的 base64url 编码，各实例一致 |
| `TIMEWHERE_MCP_KMS_KEY` | Cloud KMS 对称 CryptoKey 的完整资源名 |
| `TIMEWHERE_MCP_GOOGLE_CLIENT_ID` | TimeWhere Google 项目下的 Web OAuth Client ID |
| `TIMEWHERE_MCP_GOOGLE_CLIENT_SECRET` | 对应 Web OAuth 密钥，由 Secret Manager 注入 |
| `PORT`、`TIMEWHERE_MCP_BIND` | 默认 8787 和 127.0.0.1。容器环境按需绑定 0.0.0.0 并在边缘终止 TLS |

运行 `npm --prefix services/cloud-mcp start` 前先构建。访问端点为 `/mcp`，`/healthz` 用于存活检查。使用外部授权服务签发的 RFC 9068 JWT access token。服务校验签名、签发方、唯一资源受众 `<origin>/mcp`、过期时间、`sub`、`client_id` 和 `scope`。客户端通过 `/.well-known/oauth-protected-resource/mcp` 发现授权服务。Google Drive 令牌只由服务端使用。

## 配置并连接空间

1. 用独立的管理员身份将空间配置 JSON 通过 stdin 传给 `npm --prefix services/cloud-mcp run connection`。字段为 `id`、`alias`、IANA `timezone`、授权服务的 `ownerSubject` 和 `grants`。每个 grant 包含 `clientId` 和 `scopes`。读取任务需 `tasks.read`，管理连接需 `access.manage`；任务写入仍由逐空间开关控制。请在仓库外配置真实账号。
2. 在测试服务同源的 `/google/connect` 页面输入测试空间 ID 和具有 `access.manage` 权限的 MCP 访问令牌。页面发起同源请求，将令牌从输入框移除，并前往 Google 授权。浏览器保留完成回调所需的 HttpOnly Cookie。
3. 将 Google 回调配置为 `<origin>/google/callback`。回调使用一次性 state、浏览器 Cookie、PKCE 和空间当前授权，确认 Google 用户主体并绑定唯一同步文件。Firestore 保存 KMS 加密后的刷新令牌。在 `timewhereMcpGoogleAttempts` 集合组为 `deleteAt` 设置 TTL，清理过期未完成的请求。
4. 每次读取复核当前空间授权。重新授权须使用相同的 Google 账号，绑定期间文件 ID 变化需人工复核。通过同样的所有者授权调用 `POST /google/disconnect`，即可清除服务端 Google 凭据并使未完成的连接请求失效。Google 项目级撤权由账号所有者在 Google 管理。

试点使用专用 OAuth issuer。跨所有者委托、Dashboard 和公开发布不在 P1 范围内。Google OAuth 项目处于 External + Testing 时，试点应保留重新授权流程。

## P1 部署和回滚

仅用于已批准的 `timewhere` 内部试点，区域为 `asia-east1`，不适用于 `timewhere-auth`。现网修订、镜像和验收边界见 [P1 收尾记录](../../docs/specs/FEATURE_SPEC_CLOUD_MCP.md#p1-收尾记录)。下列云端变更命令需要另行批准；只核对状态时不要执行它们。

1. 在仓库根目录运行 `npm --prefix services/cloud-mcp ci`、`npm --prefix services/cloud-mcp test` 和 `node --check services/cloud-mcp/test/codex-pilot-smoke.mjs`。进入 `services/cloud-mcp`，用 `gcloud meta list-files-for-upload` 确认只上传 Dockerfile、忽略规则、构建配置、依赖锁文件和 `src/*.ts`。记录已审查的源码提交及部署前两个服务的流量修订。
2. 提交构建，记录构建 ID、上传归档的对象版本和成功产物的完整镜像摘要。以摘要部署，不用可变标签部署。

```powershell
gcloud builds submit . --project=timewhere --region=asia-east1 --default-buckets-behavior=REGIONAL_USER_OWNED_BUCKET --tag=asia-east1-docker.pkg.dev/timewhere/timewhere-mcp/pilot:<reviewed-tag>
gcloud builds describe <build-id> --project=timewhere --region=asia-east1 --format="value(status,results.images[0].digest)"
```

3. 对已有服务优先使用 `gcloud run services update`，保留入口、运行账号、环境变量和 Secret 引用。先让 MCP 识别同一批空间，再发布 issuer。若白名单有批准的变更，只在 issuer 更新时明确设置已审核的 Secret 版本，不使用 `latest`。重建环境前按下文的[专用测试授权服务](#专用测试授权服务)逐项复核配置和权限。

```powershell
$image = 'asia-east1-docker.pkg.dev/timewhere/timewhere-mcp/pilot@sha256:<digest>'
gcloud run services update timewhere-cloud-mcp --project=timewhere --region=asia-east1 --image=$image
gcloud run services update timewhere-mcp-issuer --project=timewhere --region=asia-east1 --image=$image
```

4. 用 `gcloud run services describe <service> --project=timewhere --region=asia-east1 --format="table(status.traffic.revisionName,status.traffic.percent)"` 核对流量。运行 OAuth 预检，并确认未授权访问 `/mcp` 返回 HTTP 401。验收脚本的运行方式与权限预期见[逐空间写权限验收](#逐空间写权限验收)。默认只输出通过状态，不需要重新撤权，不向 Drive 写数据。

**回滚。** 如果 OAuth 预检失败、未授权请求不是 401，或出现串号，暂停联调；按部署前记录把两个服务的流量恢复到匹配的已知可用修订。以下是上一个仅支持 A/B 的基线示例，不是无影响的回滚。回滚后 C 不能新登录或重新绑定，但已签发给 C 的访问令牌可能仍然可用，不要把回滚当成撤权。旧修订恢复流量不会删除已有空间或撤销 Google 授权；如要立即停用某个账号，应走单独授权撤销流程。[Cloud Run 回滚与流量切换](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration)

```powershell
gcloud run services update-traffic timewhere-mcp-issuer --project=timewhere --region=asia-east1 --to-revisions=timewhere-mcp-issuer-00006-jn6=100
gcloud run services update-traffic timewhere-cloud-mcp --project=timewhere --region=asia-east1 --to-revisions=timewhere-cloud-mcp-00003-cfg=100
```

回滚后重新检查流量、OAuth 元数据、401 和仍受支持账号的只读隔离。不删除 Firestore、KMS、Secret 或 Drive 文件。回到更新版时显式把两个服务的流量指向已审核的新修订，避免只更新镜像但流量仍固定在旧修订。

## 逐空间写权限验收

逐空间扩围须另行批准。只修改 MCP 查询服务，不调整 issuer 或 OAuth scopes。每个空间使用独立的 `TIMEWHERE_PILOT_<A|B|C>_WRITE`、`_WRITE_SUBJECT`、`_WRITE_FILE_ID`。开关缺省或为 `0` 时只读；启用必须为 `1`，且账号和文件不得在已启用配置中重复。A 保留现有配置；B/C 绑定值由运维从各自已验证的空间取得，不存入仓库。写入前校验当前主体、Codex 客户端、现有读授权、Google 主体和绑定文件。

1. 本地先跑 `npm --prefix services/cloud-mcp test` 和 `node --test services/cloud-mcp/test/pilot-smoke-contract.test.mjs`。真实账号的验收留到部署确认后。
2. A 用既有会话运行 `node services/cloud-mcp/test/codex-pilot-smoke.mjs pilot-a --global --expect-write`，不重新登录。B/C 分别在已存在的独立 `CODEX_HOME` 下运行，不改全局 A。例：`node services/cloud-mcp/test/codex-pilot-smoke.mjs pilot-b --expect-read-only`；经批准开启 B 后改用 `--expect-write`，C 仍为 `--expect-read-only`。C 获准后同样执行。脚本验证授权空间、跨空间读拒绝、工具清单和自身详情版本；写工具只做发现核对，不调用。历史只读修订可用 `--expect-read-only` 检查 A。
3. 需要真实写入验收时，先 B 后 C；各用一条标记任务验证现有 Chrome 控件和正式同步文件中的新增、修改和删除，复查两端清理。该步骤不由只读脚本执行。若出现 `write_review_required` 或遗留写锁，不重试上传；关闭该空间的写开关并保留其他空间配置，再按[方案的故障处理](../../docs/specs/FEATURE_SPEC_CLOUD_MCP.md#p2-最小试点同一-drive-同步文件控件零修改)人工核对。

仅对已有已验证回执的删除，重试可以更新 `expected_snapshot_version`，前提是同一幂等键及其他参数不变。服务用回执中保存的写前版本核对原请求，再只读检查当前删除结果；不再删除。任务重现或删除标记缺失时返回 `replay_delete_not_confirmed`。新的删除仍须匹配当前快照，未验证的回执和其他请求不适用这个例外。

## 写入可观测性

- `task_write_result` 记录已验证、幂等回放或失败。可用字段为试点代号、操作类别、结果、耗时、限定理由和必要的锁龄。开始、完成及重开归为 `update`。不记录任务正文、请求/响应原文、账号、任务或文件 ID、幂等键、摘要、凭据、密文及上游异常详情。
- `write_review_required` 立即记录 ERROR（`alert=review_required`）。`write_busy` 平时为 INFO；阻塞它的锁或遗留操作记录达到 5 分钟后为 ERROR（`alert=persistent_busy`）。它衡量阻塞记录的年龄，不把不同实例的瞬时并发重试累加成持续故障。
- 构建后可用 `npm --prefix services/cloud-mcp run locks:scan` 扫描一次。它依赖环境配置的 Firestore 读权限；不要用现网凭据运行本地测试。扫描只读取 A/B/C 锁文档的状态和创建时间，不读取回执、不开 Drive，也不因空间关写而跳过。超过或达到 5 分钟的锁、无效状态/时间分别报告 `stale_write_lock`、`invalid_lock_metadata`；扫描失败报告 `scan_failed` 并返回非零退出码。

经批准上线时，建议以独立 Cloud Run Job 每 5 分钟执行扫描，由 [Cloud Scheduler](https://docs.cloud.google.com/run/docs/execute/jobs-on-schedule) 触发。只授予 Job 所需的 Firestore 读权限。按 [Cloud Run 结构化日志](https://docs.cloud.google.com/run/docs/logging) 配置告警过滤：服务的 `jsonPayload.event="task_write_result"` 且 `jsonPayload.alert` 为 `review_required` 或 `persistent_busy`；扫描 Job 的 `jsonPayload.event="write_lock_alert"`，以及 ERROR 的 `write_lock_scan`。按试点空间和事件归并重复通知。没有请求时仍由 Job 检测遗留锁；应用服务不依赖空闲容器的定时器。本轮未配置 Job、定时器或云告警策略。告警只用于人工核对，不自动解锁或重传。

## P1 测试环境联调

将 `services/cloud-mcp` 单独作为 Cloud Run 构建上下文。Dockerfile 以 Node 22 构建并运行服务，运行容器使用非 root 用户。上传前在服务目录执行 `gcloud meta list-files-for-upload` 并核对清单。`.gcloudignore` 和 `.dockerignore` 只包含构建配置、依赖锁文件及源码。

1. 在获准且已启用计费的测试项目配置 Cloud Run、Firestore、KMS 和 Secret Manager。为测试实例使用专用服务账号，只授予所需的数据库、密钥及指定 Secret 访问权限。启用 Firestore 的过期清理。OAuth 回调 URL 可能包含授权码，开放回调前检查请求日志和日志导出配置，确保该路径的查询参数不进入持久日志。
2. 配置支持 MCP 授权的 HTTPS issuer。预注册 Codex 客户端，确认 PKCE、资源受众为完整 `/mcp` URL，且签发的 access token 包含 `client_id` 和 `tasks.read`。另配有 `access.manage` 的测试管理客户端来绑定 A、B。测试用 Web OAuth Client 需和 P0 的 Drive 文件处于同一个 Google OAuth 项目，并登记测试实例的 `/google/callback`。确认 HTTPS 路由、未授权请求的 401、授权元数据及两个空间的文件绑定。
3. 关闭 TimeWhere Chrome 页面和 Desktop。分别用两个测试账号验证工具发现、空间列表、状态、任务列表与详情。两个空间都须已有同步文件及测试任务。用 Codex 验证至少一次完整的远程授权、工具发现与查询。
4. 使用 A、B 各自的短期 MCP 访问令牌做自动复验。令牌由调用进程注入 `TIMEWHERE_SMOKE_TOKEN_A`、`TIMEWHERE_SMOKE_TOKEN_B`，不要放进命令行、仓库或日志。

```powershell
npm --prefix services/cloud-mcp run smoke -- https://mcp.example.invalid/mcp space_a space_b before-revocation
npm --prefix services/cloud-mcp run smoke -- https://mcp.example.invalid/mcp space_a space_b after-revocation
```

先运行第一条，在隔离通过后由 B 确认撤销 Google 项目授权，再运行第二条。期间保持原文件绑定和空间配置。第二轮验证 A 仍可查询，B 的查询返回 `reauthorization_required`。两次命令只读，输出检查项与通过状态，不输出文件 ID、任务、凭据或原始错误响应。撤权可能影响 B 在同 Google 项目下的其他 TimeWhere 客户端。

验收记录包括测试服务版本、使用 Codex 发现的工具、A 和 B 的两轮结果，以及 Drive 适配器与请求方法的核对结果。真实环境部署和验收分别记录。

### OAuth 部署前检查

构建后，配置 `TIMEWHERE_MCP_ISSUER` 和 `TIMEWHERE_MCP_JWKS_URL`，运行 `npm --prefix services/cloud-mcp run preflight`。检查使用 HTTPS GET 验证公开发现文档、issuer、授权码流程、PKCE S256 和可读取的签名公钥，并检查发现文档声明的读取权限。该命令不需要令牌。签发令牌的受众、作用域和 Codex 回调兼容性仍通过实际登录验收。

### 专用测试授权服务

- 在 `timewhere` 的 `asia-east1` 用同一镜像启动两个 Cloud Run 服务。默认镜像入口运行只读 MCP；授权服务使用 `node build/src/issuer-main.js`。分别使用 `tw-cloud-mcp`、`tw-mcp-issuer` 运行身份。不要修改 `timewhere-auth` 或现有产品 OAuth Client。
- 授权服务通过 Google OIDC 确认身份，只放行白名单中的测试账号。它不申请 Drive 权限。用该项目内新建的 Web OAuth Client 登记 `<issuer>/authorize-ui`。首次成功登录后创建对应的 `pilot-a`、`pilot-b` 或 `pilot-c`；已绑定的所有者不可被另一个 Google 主体替换。
- 设置 `TIMEWHERE_ISSUER_ORIGIN`、`TIMEWHERE_MCP_ORIGIN`、`TIMEWHERE_CODEX_REDIRECT`。后者为预注册 Codex 客户端的完整本机回调 URL。将 `TIMEWHERE_LOGIN_GOOGLE_CLIENT_ID`、`TIMEWHERE_LOGIN_GOOGLE_CLIENT_SECRET`、`TIMEWHERE_ISSUER_JWKS`（含 ES256 与 RS256 私钥）、`TIMEWHERE_ISSUER_COOKIE_KEY`（至少 32 字节随机数的 base64url）和 `TIMEWHERE_PILOT_ACCOUNTS` 从 Secret Manager 注入。白名单为 `{"id":"pilot-a","email":"..." }` 对象数组，必须保留 `pilot-a` 和 `pilot-b`，可新增 `pilot-c`。ID 和邮箱都不可重复，不得在仓库填真实邮箱。
- MCP 另用同项目的 Web OAuth Client 登记 `<origin>/google/callback`，服务配置保留原有 Drive 变量，另设 `TIMEWHERE_PILOT_CONNECT=1`。试点账号分别在 `<origin>/google/pilot` 绑定自己的 Drive；页面不要求复制令牌。Drive 授权账号必须与 MCP 登录账号一致。查询 C 时使用独立的 Codex 主目录和 `timewhere_cloud_pilot_c` 注册，不覆盖 A 的全局登录。
- 客户端 `timewhere-codex-pilot` 只允许请求 `tasks.read`；用于绑定空间的客户端 `timewhere-connection-pilot` 只能请求 `access.manage`，不能调用 MCP 查询。必须在 Codex 的 MCP OAuth 配置中使用预注册客户端、对应回调和 `<origin>/mcp` 资源受众。
- 在两个服务允许公网到达之前，设置并验证请求日志规则，避免带一次性授权码或 state 的回调 URL 被持久化。容器对外可达不等于免授权：先验证无令牌的 `/mcp` 返回 401，再使用测试账号。每个测试服务建议最少实例为 0、最多实例为 1。

联调前先确认 A、B 各自已有历史同步文件。按 A、B 的顺序完成 Codex 登录和四个工具的查询验证，再交叉尝试空间 ID。完成第一轮后，只允许撤销已确认的 B 测试账号的 Google 项目授权；检查 B 返回 `reauthorization_required`、A 原空间仍可读，且没有 Drive 写请求。不将任务明细、账号、文件 ID 或凭据写进验收记录。

首次授权时，操作者只需在 Google 中确认本人账号及权限。Drive 授权会以已验证的 Google 主体作为账号选择提示，回调仍强制核对主体，提示不授予权限。试点登录及连接窗口为 30 分钟，授权码、state、PKCE 和浏览器绑定校验不变。服务端负责检查空间是否实际绑定，发现工具、调用查询、隔离检查及撤权后的复测，不以浏览器点击或用户口头确认替代结果。

### Codex 全局注册

使用当前 Windows 用户的 `~/.codex/config.toml`，保留已有 Desktop MCP 注册：

```toml
[mcp_servers.timewhere_cloud_mcp]
url = "https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/mcp"
enabled = true
scopes = ["tasks.read", "offline_access"]
startup_timeout_sec = 30
tool_timeout_sec = 60

[mcp_servers.timewhere_cloud_mcp.oauth]
client_id = "timewhere-codex-pilot"
callback_url = "http://127.0.0.1:48937/callback"
callback_port = 48937
```

首次执行 `codex mcp login timewhere_cloud_mcp`，用已绑定 Drive 的试点账号授权。当前 Codex 会从资源元数据取得受众，不要重复设置同一个 `oauth_resource`，也不要将访问令牌或客户端密钥写入 TOML。用 `codex mcp get timewhere_cloud_mcp --json` 检查注册，新会话可用该 Windows 用户已保存的 OAuth 授权。查询先调用 `timewhere_spaces_list`，再用返回的 `space_id` 调用任务工具。认证失效时重新登录 Codex；只有 Drive 返回 `reauthorization_required` 时才需要重新绑定 Drive。云端查询不依赖 Chrome 控件或 Desktop 打开。
