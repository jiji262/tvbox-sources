# 当当TV 影视与直播源配置

[当当TV (DangDangTV)](https://github.com/jiji262/DangDangTV) 的远程影视与电视直播源配置。APK 启动时在后台拉取 `sources.json`，校验通过后替换内置线路并缓存到本机。增删线路、换地址、停用失效源只需要修改本仓库，**不需要重新发布 APK**。

| 地址 | 用途 |
| --- | --- |
| https://tv.navs.dpdns.org/sources.json | 影视与总配置主地址（Vercel 部署，Cloudflare DNS） |
| https://tv.navs.dpdns.org/live.m3u | 定时探活清洗后的精选电视直播源（每台 Top 10） |
| https://tv.navs.dpdns.org/live-health.json | 直播源池规模、复活统计与各频道可用摘要 |
| https://raw.githubusercontent.com/jiji262/tvbox-sources/main/generated/sources.json | 备用配置地址 |
| https://cdn.jsdelivr.net/gh/jiji262/tvbox-sources@main/generated/sources.json | 最后备用（CDN 有缓存，更新可能延迟数小时） |

> 请确保配置中的影视与直播接口具备合法授权。本仓库只保存接口地址，不托管任何影视内容。

## 电视直播源自动清洗与复活

直播源采用「**全量源池 + 分层探活 + 精选发布**」模式，与客户端下发解耦：

1. **外部参考源与频道映射**：人工维护 `live/upstreams.json`（含 `best-fan`、`bjzhou`、`20.205.10.127:8787/tvbox/result.txt`、`yanghanhanyingshi` 等上游参考源）与 `live/channels.json`（统一 CCTV/卫视/少儿/港澳台别名与稳定 `tvg-id`）。
2. **全量池与复活状态机**：GitHub Actions（`.github/workflows/live-health.yml`）每 6 小时增量拉取外部源并做 L1 真实流探测（HLS 最新分片 / 直连 TS·FLV / AES-128，按 Host 限流与熔断）。连续失败的源进入 `quarantine` 观察池并按 12h → 24h → 48h → 72h 指数退避复检，一旦重新可用立即复活；仅当连续失效 30 天且所有上游已移除 14 天才归档。完整状态快照保存在单提交 orphan 分支 `live-pool`，不膨胀 `main` 历史。
3. **精选下发**。每个频道按历史可用率、首字节延迟与拉流速率综合评分，优先 IPv4 并分散同一主机的线路，最多发布 10 条到 `generated/live.m3u`，由 Vercel 发布至 `/live.m3u`。`live/channels.json` 里的 `pinnedUrls` 到期优先检测，检测通过的固定线路排在前面，未测的标为“待测”。失败的固定线路排到末尾，有余位时保留为“备用”，复检通过后恢复优先。整轮可用频道骤降时拒绝覆盖上一份有效清单。
4. 本地测试：`node --test scripts/live/*.test.mjs`；本地干跑：`node scripts/live/run.mjs --dry-run --max-probes 100`。

## 更新流程

1. 只人工维护根目录 `sources.json`，它始终保留为完整基准，定时检测不会覆盖。
2. 修改基准时把 `configVersion` 调大并更新 `updatedAt`。生成版本自动取基准与上次产物版本的最大值再加一。
3. 本地校验：`node scripts/build.mjs --check-bump`；测试：`node --test scripts/build.test.mjs scripts/health/*.test.mjs`（Node.js 22+，无第三方依赖）。
4. 提交并推送到 `main`，GitHub Actions 检测基准并提交 `generated/sources.json` 和 `generated/health.json`；Vercel 从生成产物发布片源配置，检测完成后的部署通常需要约一分钟。
5. 电视端在下次启动、回到前台（距上次检查超过 6 小时，上次检查失败时为 15 分钟）或在“设置 → 视频接口 → 影视源配置 → 检查更新”时获取新配置。

GitHub Actions 每隔一天在北京时间 09:17 左右执行检测，按连续 UTC 日期判断，跨月仍相隔 48 小时；GitHub 调度可能延迟。修改基准或检测脚本会立即检测，也可在 Actions → `source-health` → Run workflow 手动执行。

MacCMS 检查目录、搜索、详情和实际媒体数据。JZ 和华谊按渠道 ID 分开检测，各自使用独立的发现入口、握手会话和目录缓存，再逐渠道解析并检查媒体。只读取少量媒体数据，不下载完整视频。每条源最多 30 秒，最多三条源并行，整个任务上限 10 分钟。检测节点是 GitHub 网络，可用不等于家庭电视网络一定可播放。

线路**连续 3 轮**检测失败才在生成配置里设为 `enabled: false`（包括 JZ，保留 ID，不能删除后让 APK 补回内置渠道）；连续失败 1、2 轮仍保持启用并保留完整地址，避免一次误判让线路消失两天。通过一轮即清零并自动重新启用，人工停用的条目始终保持停用。连续失败轮数记在 `generated/health.json` 每条结果的 `failStreak`（含本轮，通过或人工停用为 0）；旧记录没有该字段时，上一份生成配置里已停用的线路按已达阈值起算，其余从 0 起算。基准里标了 `"pinned": true` 的线路例外：检测失败不停用，`baseUrls` 也保持基准顺序，只有人工改成 `enabled: false` 才停用。默认首页线路只在本轮检测通过时沿用，否则改用第一条通过的线路。整轮异常、结果不完整或全部失败时不发布，保留上一份有效产物。状态可查看 https://tv.navs.dpdns.org/health.json 或 Actions 运行摘要。

华谊缺少有效配置、启动失败或未能取得匹配的剧集时，健康报告标记为 `unchecked`。这包括找到样本前的详情错误和超时。此时保留上次启停状态、真实失败计数和成功时间，不计为通过。找到匹配剧集后，搜索、解析或媒体检测失败均按原规则计数。旧版从 JZ 目录查询华谊产生的 `no_channel_sample` 误判不再累计。

JZ 和华谊分别使用仓库 Secret `JZ_PROTOCOL_CONFIG` 和 `HUAYI_PROTOCOL_CONFIG`，仅在 `main` 分支的片源检测步骤中注入，不能写进公开 JSON 或日志。公开仓库使用免费的标准 Ubuntu runner，不使用付费 runner、缓存或制品上传。片源检测由 GitHub Actions 定时执行。Vercel 构建也会校验生成配置，失败时线上继续使用上一份配置。

### 回滚

撤销错误的基准修改后重新运行检测，由任务生成高于当前产物的版本；不要直接把旧生成文件部署上线。APK 只接受版本号不低于本机已缓存配置的远程配置，用来避免 CDN 旧缓存把电视上的配置“倒退”回去。

## 应用发布与强制更新

应用更新独立于影视源配置，Modern 使用 `https://tv.navs.dpdns.org/updates/modern.json`，Legacy 使用 `https://tv.navs.dpdns.org/updates/legacy.json`。两份清单初始均为 `enabled: false`，不会下发虚假安装包或触发强更。首次必须先分发支持该策略的新 APK；旧版仅修改远端配置不会获得强更能力。

1. 构建并签名对应渠道的 APK，保持既有安装包的签名，上传至电视可以访问的 HTTPS 下载地址。
2. 使用下面的命令生成清单。需要 Node.js 18+、JDK 17 和 Android SDK Build Tools；可通过 `--sdk /path/to/sdk` 指定 SDK。
3. 运行 `node --test scripts/*.test.mjs` 和 `node scripts/build.mjs --check-bump`，再按既有流程提交部署。生成清单前会下载远端 APK，比对大小和 SHA-256；地址不可用、HTTPS 降级或内容不匹配时拒绝写入。

```bash
# 普通发布：保留已有最低版本，允许仍受支持的版本继续使用。
node scripts/publish-update.mjs --flavor modern \
  --apk /path/to/modern.apk --apk-url https://你的下载域名/modern.apk --optional

# 所有旧版本必须更新至本次发布版本。
node scripts/publish-update.mjs --flavor modern \
  --apk /path/to/modern.apk --apk-url https://你的下载域名/modern.apk \
  --force --message '当前版本已不兼容，请更新后继续使用'

# 仅淘汰指定版本以下的客户端；设为 0 可撤销强更。
node scripts/publish-update.mjs --flavor legacy \
  --apk /path/to/legacy.apk --apk-url https://你的下载域名/legacy.apk \
  --min-supported-version-code 10314 --message '请升级到受支持的版本'

# 一键停用当前渠道更新并解除强更（自动保留历史 APK 元数据并递增修订号）。
node scripts/publish-update.mjs --flavor modern --disable
```

1.3.14 之后的应用在主清单地址连不上时，会直接读取本仓库 `main` 分支上的 `updates/*.json`（GitHub Raw，其次 jsDelivr）。也就是说，清单一推送到 `main` 就对这部分电视生效，不经过 Vercel 构建时的校验；提交前务必先跑 `node scripts/build.mjs --check-bump`。jsDelivr 的分支缓存可能滞后数小时，客户端只接受修订号不低于本机已知值的清单，旧缓存不会把策略顶回去。

需要多个下载地址（如主站加镜像）时重复传入 `--apk-url`，第一个是主地址并写入 `apkUrl`，全部地址写入 `apkUrls`（最多 5 个，不重复，第一个必须等于 `apkUrl`，旧版应用只认 `apkUrl`）；只传一个时清单与以前完全一致。非预览模式下每个地址都会逐一校验大小和 SHA-256。

添加 `--dry-run` 只预览本地 APK 信息、不检查远端也不改清单；`--changelog '更新说明'` 可重复传入。脚本从真实 APK 提取版本、包名、最低系统、签名证书、大小及 SHA-256，自动递增 `policyRevision`，不会上传 APK、提交或部署。两个渠道分别执行，不能交叉使用安装包。

客户端按 `minSupportedVersionCode` 判强更，`force` 用于兼容旧清单；清单缺少最低版本字段且 `force: true` 时要求升级到清单中的发布版本。普通更新仍在设置内提示，强更检查不受启动检查开关影响。首次无有效策略且断网时放行；已有有效强更缓存时继续拦截。

撤销强更时可保留同一 APK，使用 `--min-supported-version-code 0` 重新生成清单；也可将 `enabled` 改为 `false`，同时将最低版本设为 `0`、`force` 设为 `false` 并递增 `policyRevision`。停用时须保留已发布 APK 的元数据，后续仍检查版本和签名兼容。不要回退修订号；客户端会拒绝旧缓存恢复已撤销的限制。改应用更新清单无需修改 `sources.json` 的 `configVersion`。生成部署产物时始终校验策略历史；浅克隆至少需获取两个提交，避免校验不全时上线。

## 字段说明

```jsonc
{
  "schemaVersion": 1,                 // 结构版本。APK 只认识 1；改结构必须先发布支持新结构的 APK
  "configVersion": 2026110901,        // 配置版本，只能增大
  "updatedAt": "2026-11-09T19:00:00+08:00",
  "defaultHomeLineId": "liangzi",     // 默认首页线路，必须是一条启用的线路
  "configUrls": ["https://..."],      // 下次拉取时优先尝试的地址，只允许 https；APK 内置地址会作为兜底
  "lineDefaults": {
    "hiddenCategoryIds": [41, 42, 43, 44], // 默认隐藏的分类 ID
    "defaultTypeId": 13                     // 首页“全部”默认请求的分类 ID，0 表示不按分类过滤
  },
  "lines": [
    {
      "id": "liangzi",                // 唯一且永久不变；观看历史按 id 关联线路
      "name": "量子",                 // 电视上显示的名称
      "protocol": "maccms-json",      // MacCMS JSON；JZ 原生渠道使用 juzi-native
      "enabled": true,                // false：从线路列表和搜索中隐藏，已有观看历史仍可续播
      "searchable": true,             // 可选，false：不参与多来源搜索和详情补源
      "keepBackupUrls": true,         // 可选，健康检测通过的端点排首位，其余地址保留供电视回退
      "pinned": true,                 // 可选，国内家庭网络实测可用：海外检测失败不停用，baseUrls 顺序不变；不写入生成配置
      "hiddenCategoryIds": [41],      // 可选，覆盖 lineDefaults
      "defaultTypeId": 13,            // 可选，覆盖 lineDefaults
      "baseUrls": [                   // 按顺序尝试，前一个失败自动用下一个
        "https://cj.lziapi.com/api.php/provide/vod/"
      ]
    }
  ],
  "contentFilter": { "blockedKeywords": ["伦理", "电影解说"] }, // 只能追加屏蔽词，APK 内置屏蔽词始终生效
  "live": {
    "sourceUrls": ["http://..."],                              // 主频道表按顺序回退
    "extraChannels": [                                        // 1.3.17 起在主表后追加；同组同名可补线路
      {"id": "local-news", "group": "地方台", "name": "本地新闻", "url": "https://example.com/live.m3u8"}
    ]                                                         // 独立补充频道改名或换流时保留 id；并入主表后使用主表身份
  },
  "platformLive": { "serviceUrl": "http://..." },              // 平台直播服务；为空时使用 APK 构建参数
  "drama": {                                                   // 可选：短剧备用源（速博）
    "subo": {
      "enabled": true,                                         // 可选，布尔
      "baseUrls": ["https://..."],                             // 可选，1–5 个不重复的 http/https 地址，不能带 ? 或 #
      "humanCategoryIds": [38, 40],                            // 可选，1–20 个不重复的正整数
      "comicCategoryIds": [45]                                 // 同上
    }
  },
  "features": {                                                // 可选：按功能的开关与最低版本，未知键只告警
    "shortDrama": {
      "enabled": true,                                         // 可选，布尔
      "minVersionCode": 10315,                                 // 可选，0–2147483647；低于该版本的 APK 不开放此功能
      "message": "旧版本短剧接口已失效，请更新后使用短剧"          // 可选，首尾无空白，最长 120 字；enabled 为 false 或 minVersionCode > 0 时必填
    }
  }
}
```

### 线路 id 规则

- 只能包含字母、数字、`_`、`.`、`-`，长度 1–64。
- 已发布的 id 不要改名、不要复用。线路失效时优先改 `enabled: false` 或替换 `baseUrls`，这样用户的首页选择和观看历史不会丢失。
- `custom_` 前缀保留给用户在电视上扫码添加的自定义接口。
- `baseUrls` 必须以 http/https 开头，不能带 `?` 或 `#`；缺少结尾 `/` 时 APK 会自动补上。

### JZ 原生渠道

`juzi-native` 与 MacCms 条目放在同一个 `lines` 数组中。首次安装支持远端 JZ 渠道的新 APK 后，可直接在这里新增同协议渠道、改名、停用、排序和设置 `defaultHomeLineId`，无需重新打包；电视端不增加配置项，已保存的首页选择继续保留。旧 APK 会跳过不认识的渠道和字段。

```json
{"id":"juzi_shvip","name":"JZ·VIP蓝光","protocol":"juzi-native"}
```

渠道 ID 使用 `juzi_` 加上游真实渠道标识，如 `shvip` 对应 `juzi_shvip`；标识首字符为字母、数字或下划线，完整 ID 最多 64 字符。上游必须已支持该渠道并继续使用相同的 JZ 协议；配置校验通过不代表上游一定可播放。条目不能填写 `baseUrls` 或密钥字段，`enabled`、`searchable` 省略时均为 `true`。

自营 JZ 渠道共用根节点 `juzi.bootstrapUrls`。华谊渠道使用独立配置中的发现入口，新增华谊渠道时需同步客户端和 `scripts/health/huayi.mjs` 的 ID。下面是自营 JZ 的配置片段。

```json
"juzi": {
  "bootstrapUrls": ["https://example.com/jz-discovery.json"]
}
```

发现入口返回 `{"enabled":true,"domain":"https://api.example.com"}`。`bootstrapUrls` 最多 10 个，只允许不含凭据和片段的 HTTPS 地址；远端入口优先，发现或握手失败后自动尝试 APK 内置入口。省略 `juzi`、省略该数组或设置为空数组均使用内置入口。更新入口后，新请求会重新握手，已经开始的请求继续完成。

协议密钥、签名、加解密和解析器仍留在 APK，不能放进此公开配置；协议本身变化时仍需更新 APK。

JZ 不继承 MacCms 的默认分类 ID；可在条目中单独设置 `defaultTypeId`（0 表示全部）和 `hiddenCategoryIds`。未列出的内置渠道仍保留，停用请显式设置 `enabled: false`；NN 备用角色由 APK 固定，始终放在普通和自定义线路之后。旧 JSON 无 JZ 条目时仍使用内置 JZ 顺序和默认源，远程失败时保留最近有效缓存或 APK 内置值。

## APK 端行为

- 首次安装：使用 APK 内置配置（与本仓库首个版本一致），后台拉取远程配置。
- 拉取顺序：上一份配置的 `configUrls` → APK 内置地址（主域名 → GitHub Raw → jsDelivr），任一地址成功即停止。
- 校验失败、网络失败或远程版本低于本机缓存时，保留当前配置，不影响正常使用。
- 已缓存的配置与 APK 内置配置比较版本，取较新的一份；升级 APK 后不会被旧缓存覆盖。
- 首页线路被停用或删除时，自动切换到 `defaultHomeLineId`；用户扫码添加的自定义接口不受远程配置影响。

## 部署

- Vercel 项目 `djiteam/tvbox-sources` 已连接本仓库，推送 `main` 自动部署生产环境；构建命令和输出目录见 `vercel.json`。
- Vercel 默认域名 `tvbox-sources-rho.vercel.app` 在国内常无法访问，所以不写进 `configUrls`。
- 自定义域名 `tv.navs.dpdns.org` 的 DNS 在 Cloudflare（区域 `navs.dpdns.org`）：
  - CNAME `tv` → `46da4ca9d640ed5c.vercel-dns-017.com`，代理状态保持“仅 DNS”，由 Vercel 签发和续期 HTTPS 证书。
  - TXT `_vercel` 是 Vercel 的域名所有权验证记录，不要删除。

### 家庭同步

同一个 Vercel 项目在 `/v1/family/*` 提供配对和历史同步。家庭记录保存在项目关联的 Turso 主库。生产环境通过 Marketplace 提供 `TURSO_DATABASE_URL` 和 `TURSO_AUTH_TOKEN`，两项均留在服务端。创建家庭时分配唯一的八位数字家庭码，已有家庭首次查看时自动分配。任何知道家庭码的电视都可随时加入，加入后通过设备令牌同步影视和短剧进度。家庭码不过期，请只与家人分享。最后一台已确认设备退出时清除家庭数据，原码作废且不再分配。

接入新部署时，先在生产域名验证创建、加入、同步和退出，再把该域名的 HTTPS 基础地址写入基准配置的 `platformLive.familySyncUrl` 并递增版本。直播仍由 `platformLive.serviceUrl` 指定。

## 本地预览

```bash
node scripts/build.mjs
npx serve dist   # 或任意静态文件服务器
```

构建读取已提交的 `generated/sources.json`。本地重新检测时，通过环境变量 `JZ_PROTOCOL_CONFIG` 和 `HUAYI_PROTOCOL_CONFIG` 分别注入两个后端的配置，执行 `node scripts/health/run.mjs`，不要把密钥写入仓库。
