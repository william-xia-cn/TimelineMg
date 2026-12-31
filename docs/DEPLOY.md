# TimeWhere 部署指南

本文档记录 TimeWhere 扩展从本地开发完成到最终发布上线所需补充和完成的工作。

> Current stage warning (2026-05-15): This document is future release reference plus Google data sync setup reference. Product Owner has approved D-019 Google data sync planning and v0.1 implementation work, but not public release. Chrome Web Store submission, public deployment, tag, push, merge, publish, deploy, upload, or submit remain unapproved.

---

## macOS 内部自签名路线（限定机器）

当前另有一条 **限定 Mac 机器内部使用** 的 macOS 路线，详见：

- `docs/release/MACOS_INTERNAL_SELF_SIGNED_RELEASE.md`

该路线只适用于管理员管理的少量 Mac，并且只覆盖 TimeWhere.app：

- 使用内部自签名 Code Signing 证书；
- 目标机器手动导入并信任证书；
- 签名、验证、打包和 SHA256 都针对最终 TimeWhere.app 内部产物；
- Usage Agent 是外部项目，不在本仓库开发、安装、签名、配置或管理；
- TimeWhere 未来如需读取 usage 数据，必须等待外部接口文档明确后再做单独计划。

边界：

- 自签名内部包不是 Developer ID signed build；
- 自签名内部包不能等同 notarized public build；
- 不创建 GitHub Release；
- 不做 Developer ID notarization / stapling；
- 不实现自动更新；
- 不引入 Network Extension / Endpoint Security / System Extension；
- 不在本仓库实现 Usage Agent 安装、LaunchAgent、保活、权限或日志保留策略。

公开 macOS 发布仍需要 Apple Developer Program、Developer ID Application certificate、hardened runtime、notarization、stapling 和 Gatekeeper 验证。

---

## 一、部署前准备

### 1.1 创建 Google Cloud 项目

1. 访问 [Google Cloud Console](https://console.cloud.google.com/)
2. 创建新项目：`TimeWhere`
3. 启用以下 API：
   - Google Drive API

### 1.2 创建 OAuth 2.0 客户端（Google 数据同步）

Google OAuth client 是 TimeWhere 这个扩展应用的身份标识，不是开发者账号的数据存储位置。用户授权后，TimeWhere 读写的是该用户自己的 Google Drive `appDataFolder`；开发者不拥有、不托管、不读取用户同步数据。

1. 进入 **APIs & Services** → **Credentials**
2. 点击 **Create Credentials** → **OAuth client ID**
3. 选择 **Chrome Extension** 类型
4. 填写信息：
   - Name: `TimeWhere OAuth`
   - Application ID / Extension ID: 使用当前固定开发 ID `ogdjmelmfkfahppahhkkggdejjainbnd`
   - **不要填写重定向 URI**（Chrome 扩展类型自动识别）
5. 保存生成的 `CLIENT_ID`（格式：`[xxx].apps.googleusercontent.com`）

Current development OAuth client:

- Project: `TimeWhere`
- Extension ID: `ogdjmelmfkfahppahhkkggdejjainbnd`
- Google Drive API: enabled
- OAuth scope: `https://www.googleapis.com/auth/drive.appdata`

Current CWS OAuth client:

- Project: `TimeWhere`
- Extension ID: `bokjekfjghliieopghopibmhjokgkjkb`
- OAuth client ID: `541406150907-u6pvenpfdpgfmgnv8h9f126l4hc4oru9.apps.googleusercontent.com`
- Google Drive API: enabled
- OAuth scope: `https://www.googleapis.com/auth/drive.appdata`

---

## 二、配置 Manifest

### 2.1 添加 OAuth 配置（Google 数据同步）

当前 Google 数据同步只使用 Google Drive `appDataFolder`。不要为第一阶段添加 Google Tasks、Google Calendar 或 email/profile scope。

`manifest.json` 应包含：

```json
{
  "oauth2": {
    "client_id": "[configured Chrome Extension OAuth client ID].apps.googleusercontent.com",
    "scopes": [
      "https://www.googleapis.com/auth/drive.appdata"
    ]
  }
}
```

真实授权 smoke 前，需要在 Chrome 里重新加载 unpacked extension，确认实际扩展 ID 为 `ogdjmelmfkfahppahhkkggdejjainbnd`。没有真实 client ID 时，TimeWhere 应显示 `未配置`，本地功能不受影响。

### 2.2 固定开发扩展 ID

为确保开发期 OAuth client 稳定，需要在 `manifest.json` 中保留 `key` 字段。`key` 是公钥，可提交；对应私钥必须保存在 repo 外，不能提交。

当前固定开发扩展 ID：

```text
ogdjmelmfkfahppahhkkggdejjainbnd
```

`manifest.json` 已包含：

```json
{
  "key": "<public key>"
}
```

如果未来重新生成 key，扩展 ID 会改变，必须同步重建 Google Cloud Chrome Extension OAuth client。

### 2.3 CWS 包 OAuth 配置

源码 `extension/manifest.json` 保留开发扩展 ID 对应的 OAuth client 和 `key`，用于未发布 / unpacked 扩展真实授权测试。Chrome Web Store 上传包必须移除 `key`，因此 CWS 包需要使用商店扩展 ID 对应的 OAuth client。

0.4.1 受控升级：先运行离线契约测试，再按需生成本地待核对包。生成 ZIP 不会部署网关、登记设备或提交商店。普通打包命令在 0.4.1 会拒绝生成旧直写包。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/google-sync-cws.ps1
npm run package:cws -- -Version 0.4.1 -ControlledGateway
```

完整 0.4.1 源码可另运行 `tests/google-sync-cws.ps1 -OfflineRuntime`。依赖 Playwright 和 Chromium，可分别通过 `TIMEWHERE_PLAYWRIGHT_MODULE` 和 `TIMEWHERE_CHROMIUM` 指定。测试只在临时目录解压本轮生成的商店 ZIP，以全新离线配置核对权限、网关和失败后本地修改，不触碰日用浏览器。临时扩展 ID 不是商店 ID，不能据此批准生产授权、设备登记或送审。只含自动同步频率的独立补丁不包含完整网关和打包保护，不能作为 0.4.1 分发。

该脚本会在 staging manifest 中：

- 移除 `key`；
- 设置 CWS OAuth client ID；
- 保留 Drive `appDataFolder` scope；
- 核对版本与源码一致，拒绝隔离绑定、预设网关和测试名称，去掉单列的 Drive 上传路径，指定正式服务的 `/sync/v1/*`。实际分流依赖控件代码和运行时主机权限，不把删掉路径当作禁止直写的保证；
- 输出 `dist/TimeWhere-[version]-private-cws-sanitized-[timestamp].zip`。

**送审前置条件**：按 D-055 确认正式网关已独立验收、商店扩展 ID 对应的设备登记流程可用、各空间的旧写方能排空停用、主机权限变更和数据流已复核。受控包没有登记时不能上传，不能直接把隔离试点的首台自动登记机制当作正式登记。任何一项未满足，不向用户分发。详见[切换和退回](../services/cloud-mcp/README.md)。

#### 0.4.1 受控切换演练清单（待单独批准）

固定解包目录不是数据隔离边界。同一 Chrome 配置、同一扩展 ID 下，重载不清空业务库、同步元数据或设备密钥。隔离包与正式解包包沿用同一 ID，文件选择由构建时的隔离标记决定。不能在仍连接隔离文件的配置上直接换正式包，也不能仅关闭标签页：后台闹钟仍可运行。以下步骤不是部署授权。

1. **封存试点。** 保留隔离包摘要、登记数量、待处理数量、最后成功记录和删除标记计数，核对无未决锁。清点加载固定路径的每个配置，未清点完不得替换目录。进入正式阶段前须能证明测试配置不会运行正式包且业务库不会被复用；不清库、不卸载、不导入试点备份。若要在原测试配置原地切换，先独立评审库隔离或迁移方案。
2. **正式空间预检。** 逐空间确认旧写方（包括离线设备）均已排空并停写、无在途请求，记录当前服务修订、流量、登记代次、文件修订及删除标记摘要。仅在获批后对已核验的正式配置登记设备。公钥、凭据和文件标识不放入仓库。先核对本人空间只读结果及错绑拒绝，再按另行批准的合成任务范围串行核对上传、合并、删除和回读。无法确定绑定、设备、待上传内容或文件头时不切换。
3. **商店升级。** 正式解包版与商店版的扩展 ID、OAuth 客户端和设备登记不可互换。审核通过不代表装机升级。每个受控空间单独核对实际版本、主机权限和设备登记，验证网关不可用时不直写、离线修改可恢复、明确删除不复活后再开放该空间；不能只依赖商店版本号。未通过的空间不得与新版混写。
4. **回退。** 身份不符、异常覆盖、无法确认的回执或持续失败时，先停该空间所有写入（含后台），保留本地修改，核对在途请求、持锁操作、头修订及回执，未收敛不解锁。恢复已核验的服务修订和设备配置须独立批准。切回旧版前先排空并撤销对应新登记，仅恢复一个已核验的旧写方；不把整份备份覆盖到 Drive，不以恢复程序目录代替数据核对。

### 2.4 少量可信测试者本地包

0.4.1 隔离试点使用已核验的固定解包目录，参见[验收记录](release/CHROME_041_SYNC_LOCAL_ACCEPTANCE.md)。不要用普通本地包或商店 ZIP 覆盖它。0.4.1 本机包必须指定 `-ControlledGateway`，未指定时拒绝打包；直接加载源码也不能上传正式同步文件。

- 隔离包：`npm run package:local -- -Version 0.4.1 -ControlledGateway -IsolatedSyncId <已核验的隔离标识>`。不得省略隔离参数，传空值会被拒绝。
- 正式网关包：`npm run package:local -- -Version 0.4.1 -ControlledGateway`。仅构建，不自动登记、安装或授权。安装脚本默认只接受隔离包；`-AllowProductionSync` 仅选择正式渠道，仍须满足上面的切换条件，不能跳过校验。两种包必须匹配各自的唯一网关、文件标记和版本，不保留显式 Drive 上传路径权限。
- 回归：`tests/google-sync-packaging.ps1` 在临时目录核对打包与安装；加 `-OfflineRuntime` 后用离线 Chromium 分别加载两种包，需要先编译本地 Cloud MCP 和测试替身。不会切换固定目录。旧客户端仍能直写，不能与受控包混写。

以下普通解包命令只适用于历史非网关版本：

```powershell
npm run package:local
```

该包会输出 `dist/TimeWhere-[version]-local-unpacked-[timestamp].zip`，zip 内只有一个 `extension/` 文件夹。测试者应解压后在 `chrome://extensions` 开启开发者模式，选择解压后的 `extension` 文件夹进行“加载已解压的扩展程序”。

安装后必须确认扩展 ID 为：

```text
ogdjmelmfkfahppahhkkggdejjainbnd
```

如果显示其他 ID，说明加载错包、加载错目录或 `manifest.key` 丢失；不要继续测试 Google 同步。

---

## 三、打包扩展

### 3.1 历史打包步骤（不适用于 0.4.1）

1. 打开 Chrome，访问 `chrome://extensions/`
2. 开启 **开发者模式**
3. 点击 **打包扩展程序**
4. 选择扩展目录：`D:\Opencode\TimelineMg\extension`
5. 点击 **打包扩展程序**
6. 生成两个文件：
   - `.crx` 文件（可分发的扩展）
   - `.pem` 文件（私钥，妥善保管）

### 3.2 获取 Public Key（可选）

如果需要固定扩展 ID：
1. 上传 `.crx` 到 [Chrome 开发者后台](https://chrome.google.com/webstore/developer/dashboard)（不发布）
2. 进入 **Package** 标签
3. 点击 **View public key**
4. 复制密钥（去除换行）填入 manifest.json 的 `key` 字段

---

## 四、清理调试代码

### 4.1 移除调试日志

在部署前移除以下文件中的调试代码：

- `popup/popup.js` - 移除 console.log 调试语句
- `shared/js/db.js` - 移除调试日志
- `pages/settings/script.js` - 移除调试日志
- 其他页面脚本中的调试语句

### 4.2 检查代码

确认以下文件没有敏感信息泄露：
- API 密钥（如有）
- 测试用的占位符
- 临时注释

---

## 五、测试清单

### 5.1 功能测试

| 功能 | 测试项 | 状态 |
|------|--------|------|
| Popup | 点击设置按钮跳转 | ☐ |
| Popup | 点击打开完整页面跳转 | ☐ |
| Focus 页面 | 加载 IndexedDB 数据 | ☐ |
| Focus 页面 | 添加任务功能 | ☐ |
| Focus 页面 | 完成/删除任务 | ☐ |
| Tasks 页面 | 任务列表显示 | ☐ |
| Calendar 页面 | 周视图显示 | ☐ |
| Settings 页面 | 初始化向导 | ☐ |
| Settings 页面 | 保存设置 | ☐ |
| Settings 页面 | 本地 JSON 导入/导出 | ☐ |
| Settings 页面 | 本地 `.ics` 文件导入 | ☐ |
| Google 授权 | OAuth 登录流程（future only; not current MVP; do not execute for current stage） | N/A |
| 同步功能 | 数据同步（future only; current `sync.js` is a local-first stub） | N/A |

### 5.2 兼容性测试

- [ ] Chrome 最新版
- [ ] Chrome 备用版
- [ ] Edge 浏览器（基于 Chromium）

---

## 六、发布到 Chrome Web Store

### 6.1 上传流程

1. 访问 [Chrome 开发者后台](https://chrome.google.com/webstore/developer/dashboard)
2. 点击 **添加新商品**
3. 上传扩展的 `.zip` 包（打包时选择创建 ZIP）
4. 填写商店信息：
   - 名称：TimeWhere
   - 描述：个人时间管理与任务规划系统
   - 截图：至少 1 张（1280x800 或 640x400）
   - 图标：128x128 PNG
5. 提交审核

### 6.2 审核注意事项

- 确保没有违规内容
- 提供有效的隐私政策链接（如收集数据）
- 描述清晰的功能说明

---

## 七、上线后配置

### 7.1 更新客户端 ID（可选）

如果上线后发现 OAuth 配置需要调整：
1. 在 Google Cloud Console 更新客户端设置
2. 重新打包扩展
3. 发布更新版本

### 7.2 监控与维护

- 定期查看 Chrome 开发者后台的统计数据
- 收集用户反馈
- 及时发布 bug 修复版本

---

## 八、常见问题

### Q1: OAuth 客户端创建时没有填写重定向 URI 选项？
A: 选择 **Chrome Extension** 类型后，不需要填写重定向 URI。Google 会通过扩展 ID 自动识别。

### Q2: `chrome.runtime.getURL()` 返回 file:// 格式？
A: 确保 manifest.json 中已添加 `key` 字段，并且扩展是通过"加载已解压的扩展程序"方式加载的（而非直接打开 HTML 文件）。

### Q3: 扩展发布后需要更新？
A: 每次更新需要：
1. 修改 version 字段（manifest.json）
2. 重新打包
3. 在开发者后台上传新版本

---

## 九、文件清单

部署时需要包含的文件：

```
extension/
├── manifest.json          # 扩展配置（Google data sync uses optional OAuth）
├── background.js          # Service Worker
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── shared/
│   ├── js/
│   │   ├── dexie.js      # IndexedDB 库
│   │   ├── db.js         # 数据库层
│   │   ├── sync.js       # 同步引擎（如已实现）
│   │   └── icons.js      # 图标库
│   ├── styles/
│   └── images/
└── pages/
    ├── focus/
    ├── tasks/
    ├── calendar/
    └── settings/
```

---

*文档版本：v1.0*
*更新时间：2026-04-02*
