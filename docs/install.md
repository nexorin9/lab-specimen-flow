# 院内安装说明（内网 · 离线）

> 这份文档给**信息科装机的人**：从拿到离线包开始，到检验科能在工位机上看见主窗口、托盘常驻、回传结果为止。

本产品是**桌面常驻小工具**：装在检验科的工位机（或一台常开机的回传工作站）上，开机就在托盘待命，窗口关了也不退出。它**不监听对外的服务端口**，采集端口只绑本机回环；与 LIS / HIS 的往来全是**本机出站**。

---

## 1. 装在哪

| 项 | 说法 |
|----|------|
| 装在哪台机器 | 检验科回传工作站（建议 1 台常开机的机器专门跑回传），或技术组长工位机 |
| 装几个 | 一台机器一个实例；多台工作站各自独立，**不共享事件流**（谁收到谁处理） |
| 要不要管理员权限 | Windows 逐用户安装，**不需要**管理员；macOS 拖进「应用程序」需要一次管理员口令 |
| 要不要联网 | **不需要**。运行期只访问院内 LIS / HIS 地址与本机回环端口，不引用任何公网 CDN、不下载字体 |

---

## 2. 离线包里有什么

装机前先对一遍文件，缺东西别硬装：

| 文件 | 说明 |
|------|------|
| `LabSpecimenFlow-<版本>-win-x64.exe` | Windows 安装包（NSIS，逐用户） |
| `LabSpecimenFlow-<版本>-mac-arm64.dmg` | macOS 安装包（Apple 芯片） |
| `LabSpecimenFlow-<版本>-mac-x64.dmg` | macOS 安装包（Intel） |
| `LabSpecimenFlow-<版本>-mac-<arch>.zip` | macOS 免安装包（不想拖进「应用程序」时用） |
| `.env.example` | 凭据与现场参数模板（21 个变量位，值全留空） |
| `docs/install.md` | 本文件 |
| `SHA256SUMS.txt` | 上面每个文件的 sha256，拷贝时校验用 |

校验（Windows PowerShell）：

```powershell
Get-FileHash .\LabSpecimenFlow-0.1.0-win-x64.exe -Algorithm SHA256
```

校验（Linux / macOS）：

```bash
shasum -a 256 LabSpecimenFlow-0.1.0-win-x64.exe
```

对不上就**别装**：拷贝过程断过，文件是残的。

---

## 3. 安装

### 3.1 Windows（主路径）

1. 把 `.exe` 拷到工位机（U 盘或内网共享目录均可）。
2. 双击安装。安装向导会让你**选安装目录**，默认是
   `C:\Users\<用户名>\AppData\Local\Programs\检验标本流转与回传系统`，可改。
3. 安装完在**开始菜单**和**桌面**各有一个「检验标本流转与回传」快捷方式。
4. 双击启动。第一次启动会在托盘出现图标（托盘图标是黑色试管剪影，Windows 深浅色任务栏都可见）。

> **杀毒软件拦截**：内网机器常装终端管控或 360，未签名的 exe 可能被拦。
> 两种正规做法：①让安全科把该文件加白（推荐，一次性）；②用
> `msiexec` 无关的 NSIS 静默安装参数 `LabSpecimenFlow-0.1.0-win-x64.exe /S`。
> 不要教现场「关掉杀毒软件」。

### 3.2 macOS

1. 拷 `.dmg`（或 `.zip`）到工位机。
2. 挂载 `.dmg`，把「检验标本流转与回传系统」拖进「应用程序」。
3. 首次打开会被 Gatekeeper 拦一次（**未做代码签名**）。两种处理：
   - 右键点应用 → 选「打开」→ 再点「打开」（只这一次）；
   - 或在终端执行：

     ```bash
     xattr -dr com.apple.quarantine "/Applications/检验标本流转与回传系统.app"
     ```

4. 院内 macOS 工位机少，Windows 才是主路径；macOS 包主要给做验证的开发同事。

---

## 4. 配置环境变量（`.env`）

桌面应用是**双击启动**的，现场不会先在终端 export 一堆变量。配置写在 `.env` 文件里，
程序启动时读入。**真实环境变量优先于 `.env`**（现场临时改一个值用系统环境变量覆盖即可）。

### 4.1 `.env` 放哪（按优先级找，找到第一个就用）

| 优先级 | 位置 | 怎么写 |
|--------|------|--------|
| 1 | `LAB_ENV_FILE` 指定的绝对路径 | 设一个系统环境变量 `LAB_ENV_FILE=D:\conf\lab.env`，配置放 U 盘 / 网络盘都行 |
| 2 | **可执行文件旁边**的 `.env` | Windows：`C:\Users\<用户名>\AppData\Local\Programs\检验标本流转与回传系统\.env` |
| 3 | Electron `userData` 目录下的 `.env` | Windows：`C:\Users\<用户名>\AppData\Roaming\检验标本流转与回传系统\.env`；macOS：`~/Library/Application Support/检验标本流转与回传系统/.env` |
| 4 | 项目根下的 `.env` | 开发态用；打包态是只读的 asar，一般不存在 |

程序启动时会在日志里打印**用的是哪一个文件**（只打印路径，不打印值）。

### 4.2 变量位

从 `.env.example` 复制一份改。**必填的只有两项**（不填则出站写回整个不可用）：

| 变量 | 必填 | 说明 |
|------|------|------|
| `LAB_LIS_BASE_URL` | ✅ | LIS 出站地址，如 `https://lis.internal.example`（结果与危急值都发到这里） |
| `LAB_LIS_API_KEY` | ✅ | 出站凭据；只在内存出现，日志只留末 4 位 |
| `LAB_HIS_BASE_URL` | 选填 | HIS 只读查询地址，用于按标本号查申请单做绑定 |
| `LAB_HIS_API_KEY` | 选填 | HIS 查询凭据 |
| `MLLP_BIND_HOST` | 选填 | 默认 `127.0.0.1`；**只允许本机地址**，填非本机地址一律回落并提示 |
| `MLLP_BIND_PORT` | 选填 | 默认 `5157` |
| `LAB_DROP_DIR` | 用文件投递时必填 | 仪器导出表的投递目录，如 `\\fileserver\lis-export` |
| `LAB_CRITICAL_LIST` | **强烈建议填** | 院内危急值清单文件；**不填则不出危急值判定**，只标「阈值来源缺失」 |
| `LAB_SQL_VIEW` / `LAB_SQL_*` | 选填 | 院内只给只读账号 + 视图时走这条通道（与 HTTP 二选一） |
| `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` | 选填 | 失败归因模型网关（OpenAI-compatible 协议）；不配则该列显示「未归因（模型不可达）」 |
| `LAB_DATA_DIR` | 选填 | 事件流落盘目录；不填则用系统每用户数据目录下的 `data/` |

其余（超时、重试次数、每台仪器在途上限、限速、巡检间隔等）都有默认值，
写在 `.env.example` 里，不改也能跑。

### 4.3 权限

- `.env` 里有 API Key，**别放在共享盘上给所有人可读**。放本机用户目录，
  或按院内要求设 NTFS 权限只给运行账号可读。
- 真实环境变量可以完全代替 `.env`（信息科喜欢用组策略推环境变量的话）。

---

## 5. 放行采集端口（MLLP）

本工具**只绑本机回环地址**（`MLLP_BIND_HOST` 默认 `127.0.0.1`，填非本机地址会被拒绝并回落）。
所以：

- **仪器 / 前置机与本工具同机**时：回环地址即可，**不需要**开防火墙入站规则。
- **前置机在另一台机器**、要把它推过来的报文接住：需要在**工位机**上放行
  `MLLP_BIND_PORT`（默认 5157）的**入站**规则，并在前置机上把目标地址改成
  工位机的内网 IP 与该端口。此时要向院内网络组申请
  「前置机 → 回传工作站 5157/TCP」的单向白名单。

```bash
# 确认端口在监听（本机自检）
nc -vz 127.0.0.1 5157
```

Windows 防火墙加 inbound 规则（管理员 PowerShell）：

```powershell
New-NetFirewallRule -DisplayName "检验标本采集 5157" -Direction Inbound -Protocol TCP -LocalPort 5157 -Action Allow -Profile Domain
```

> **别开对外端口**。本产品没有对外服务面，5157 是院内采集通道，不是互联网服务。

---

## 6. 指向仪器导出投递目录

`LAB_DROP_DIR` 指向仪器导出表落地的目录（如 `\\fileserver\lis-export`）。要求：

| 要求 | 原因 |
|------|------|
| 目录**存在** | 不存在会报「投递目录不存在」 |
| 运行账号对该目录**可写** | 不可写会报「投递目录不可写」，仪器导出的表落不下去 |
| 目录里放各家的导出表（xlsx / csv） | 列名各家不同，程序按别名表认列；**缺列会报列名差集，不猜列** |
| 编码可能是 GB18030 / GBK | 程序会自动探测；生僻字会按 UTF-8 之外编码正确还原 |

仪器侧配置（各厂商大同小异）：**导出格式选 CSV 或 XLSX、结果含审核态字段、不加密压缩**。
程序不会修改目录里的原始文件。

---

## 7. 启动与自检

### 7.1 启动

双击桌面快捷方式即可。启动后：

- 托盘出现图标（**常驻**）；
- 主窗口打开后是标本清单，顶部四个数字（待回传 / 卡住 / 最久等待 / 挂起待确认）；
- 关掉窗口**不会退出**程序 —— 这是设计如此：回传高峰时它得一直盯着。

### 7.2 装机自检（不开界面）

装机现场最常见的三个问题 —— `.env` 没填对、端口没放行、投递目录不可写 —— 都能在不开界面的情况下查出来：

```powershell
# Windows：跑一次自检，报告写到文件（同时打到终端）
& "$env:LOCALAPPDATA\Programs\LabSpecimenFlow\LabSpecimenFlow.exe" --doctor --out "$env:TEMP\doctor.txt"

# macOS
/Applications/检验标本流转与回传系统.app/Contents/MacOS/检验标本流转与回传系统 --doctor
```

报告长这样（**逐项通过 / 不通过 / 未核对**，不通过的项带错误码）：

```
标本流转 · 配置与连通性自检
  通过  LIS 出站地址已配置
        https://lis.internal.example
  不通过  投递目录不可写  [DROP_DIR_NOT_WRITABLE]
        投递目录不可写：\\fileserver\lis-export（仪器导出的表落不下去）
  合计  6 项通过 · 1 项不通过 · 2 项未核对
```

不通过项按「该找谁」分两类：**配置类找信息科**（`.env` 没填、路径写错），
**连通性类先看对方起没起**（LIS / HIS 服务、投递目录共享、网络策略）。

界面上也能看同一份结果：主窗口 →「连接配置」页。

### 7.3 跑一次真实链路（可选）

有测试报文时，用一份真实形态报文走一遍，确认「读进来 → 判定 → 落盘」这条主路径是通的：

```bash
npm run slice -- --input tests/fixtures/oru-sample.hl7 --out out/verdicts.jsonl
```

> 这一步需要开发环境（源码 + Node）。**装机机器上不需要**——日常用界面即可。

---

## 8. 离线环境的注意事项

| 事项 | 说明 |
|------|------|
| 不下载字体 | 界面字体走系统字体栈（`system-ui` / 苹方 / 微软雅黑），不引公网字体，缺字体也不掉样式 |
| 不引 CDN | 图标是随包分发的矢量图标（lucide），脚本与样式全部本地打包；打包前有自动检查（`npm run check:offline`）扫描产物里的公网引用，命中即失败 |
| 不做自动更新 | 不连任何更新服务器；升级靠信息科换安装包重装 |
| 不联外网 | 只有出站到院内 LIS / HIS 与本机回环；不需要开外网策略 |
| 时钟 | 危急值与回执都带院内本地时间，机器时间要跟 NTP 对齐（时间不对，审计链就对不上） |

---

## 9. 常见安装问题

| 现象 | 多半是 | 怎么办 |
|------|--------|--------|
| 装完报 `Electron failed to install correctly` | npm ≥ 11.17 默认拦截依赖的安装脚本，桌面运行时（electron 二进制）没下载 | 仓库已在 `package.json` 的 `allowScripts` 里放行 electron；仍报错就 `npm approve-scripts electron && npm rebuild electron` 再重试 |
| 窗口打开是白屏 | 渲染产物没随包装进去 | 用正式安装包；开发态先 `npm run build:renderer` 再 `npm run app` |
| 托盘没有图标 | 图标文件缺失 | 重新安装；或设 `LAB_TRAY_ICON` 指向本机 `tray-icon.png` |
| 自检报「LIS 出站地址未配置」 | `.env` 没读到 | 看启动日志里打印的是哪个 `.env` 路径；用 `LAB_ENV_FILE` 显式指定 |
| 自检报「投递目录不存在/不可写」 | 共享目录没连上或权限不足 | 用运行账号手动建一个文件试试；UNC 路径要用 `\\服务器\共享`，别用盘符映射（映射盘在服务账号下可能不可见） |
| 采不到报文（端口不通） | 防火墙 / 端口被占 | `nc -vz 127.0.0.1 5157`；本机端口冲突就改 `MLLP_BIND_PORT` |
| 危急值一直不判 | 没配院内危急值清单 | 配 `LAB_CRITICAL_LIST`；不配时清单会标「阈值来源缺失」，**不会**瞎判 |
| 重启后记录丢了 | 数据目录不可写 | 启动日志会打印「数据目录：…」，确认那个路径可写；或显式设 `LAB_DATA_DIR` |
| 杀毒软件拦截安装包 | 未签名 | 让安全科加白，或用静默安装参数 `/S`（不要关杀毒软件） |

---

## 10. 升级 · 卸载 · 数据目录

| 事项 | 路径 / 做法 |
|------|-------------|
| 数据目录（Windows） | `C:\Users\<用户名>\AppData\Roaming\检验标本流转与回传系统\data\`（append-only 事件流、快照、归档） |
| 数据目录（macOS） | `~/Library/Application Support/检验标本流转与回传系统/data/` |
| 升级 | 退出托盘程序 → 装新包 → 重新启动。数据目录**不动**，事件流续着跑，索引会自动重建 |
| 卸载 | Windows：控制面板卸载。**默认保留数据目录**（`deleteAppDataOnUninstall=false`），要清干净由信息科手动删 |
| 备份 | 停程序后整目录拷贝即可（事件流是 append-only 的 JSONL，拷走就能在别的机器上重建索引） |

---

## 11. 信息科自己出包（可选）

有源码环境时：

```bash
npm install                 # 装依赖（首次需要联网）
npm run package             # 出当前平台的安装包到 release/
npm run package:mac         # macOS（dmg + zip，arm64 与 x64）
npm run package:win         # Windows（NSIS，x64）
```

> npm ≥ 11.17 会默认拦截依赖的安装脚本，electron 的桌面运行时正是靠这条脚本下载的。
> 仓库已在 `package.json` 的 `allowScripts` 里放行 electron；若装完仍报
> `Electron failed to install correctly`，先 `npm approve-scripts electron && npm rebuild electron`。

出包流程里有三道闸门：渲染与主进程构建 → **离线检查**（产物里不许有公网引用）→
打包。出包目录 `release/` 已进 `.gitignore`，不会污染仓库。出包成功会顺手写一份
`release/SHA256SUMS.txt`（每个安装包的 sha256），随包拷给现场时用它校验。

**下载源**：默认走 npmmirror 镜像（国内速度实测 1–2 MB/s；直连 GitHub 只有十几 KB/s，
一个包要等两小时）。信息科若有自己的内网镜像，设这两个环境变量即可覆盖：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

**完全离线的机器**（连不上任何镜像）：用本地已装好的 Electron，一个字节都不下载：

```bash
npm run package -- --config.electronDist=node_modules/electron/dist
```

（`node_modules/electron/dist` 里就是本机平台对应的那份 Electron；
跨平台 / 跨架构出包时不能用这个办法。）

安装包未做代码签名：macOS 首次打开要右键「打开」，Windows 可能被终端管控拦截（需加白）。
正式对外分发建议走院内安全科签名流程。
