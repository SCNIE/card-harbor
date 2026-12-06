# 角色卡仓库 · Card Harbor

## 1.6.0

- 动图头像改为尽量保留动画：GIF / 动 WebP / 动 AVIF / APNG 会转成 APNG，再用 `/api/characters/import` 的 PNG 内嵌卡路径导入。
  - 原因：`/api/characters/create` 和 `/api/characters/edit` 会在 Rust 端用 `image` 重新编码头像，APNG/GIF 的多帧会变成单帧；只有 `/api/characters/import` 是 chunk 级替换 `chara` / `ccv3`，能保留 `acTL` / `fcTL` / `fdAT`。
  - `fetchAvatar()` 同时准备静态 PNG 和 APNG：静态 PNG 失败时可直接把 APNG 交给导入路径；静态 PNG 正常时把 APNG 挂在 `__apng` 上。
  - `createWithFallback()` 检测到动图优先走 APNG 导入；校验失败才回退静态建卡。
  - `updateExisting()` 对动图跳过 `editCharacter()`，直接删除重建，避免编辑接口把动画压成单帧。
  - `ImageDecoder` 不可用、帧数不足 2、或 APNG 编码失败时，仍回退 1.5.1 的静态首帧方案，不会让头像变成酒馆默认图。
- 限制：
  - 角色列表缩略图可能仍是静态首帧；聊天页直接读取 `/characters/<name>.png` 时才会播放 APNG。
  - 已经有卡需要重新导入或强制重导才会换成 APNG；普通“检查更新”在映射版本未变时会跳过。
  - APNG 文件会比静态图大；当前最多取 240 帧，并按 `avatarMax` 缩放。

## 1.5.1

- 修动图头像导入失败：GIF / 动 WebP / APNG / AVIF 不再原样当 `avatar.png` 上传。
  - `toPngBlob()` 现在区分普通 PNG 和 APNG；APNG 以及 GIF / 动 WebP / AVIF 都先取第一帧转成静态 PNG。
  - `canvas.toBlob()` 失败或返回空时，用 `canvas.toDataURL('image/png')` 再转 Blob，避免 Tauri WebView 下直接返回原图。
  - 转换仍失败时，让 `wsrv.nl` 以 `output=png` 重新取一张单帧 PNG，再走同一套校验。
  - 上传前强制校验字节头必须是静态 PNG；不是就不再冒充 `avatar.png`，避免建卡接口或 PNG 内嵌兜底把它变成酒馆默认头像。
  - 新增 AVIF 字节头识别，覆盖 `avif` / `avis`。

## 1.5.0

- 映射版本与扩展版本拆开：`MAP_VERSION` 按来源记录，只有 SoulAI / Chub 这次按新规则重导；蜜丝保持 1.4.14，不会因为扩展升级把 500+ 张蜜丝卡再写一遍。
- 修 `postJson()` 的 `transport is not defined`：POST 返回非 JSON 时不再抛 `ReferenceError`，只按当前通道重试直连 POST，不再错误地发 GET。
- Chub 列表 `updated` 改取 `lastActivityAt`（之前取 `createdAt`，按“最近更新”排序实际按创建时间）。
- 头像下载补站点 `Referer`：Chub → `https://chub.ai/`，SoulAI → 站点根，蜜丝 → 当前 host；直连取不到再走图片代理。
- 创建/更新后的校验不再只看“字段非空”：长 `description` / `first_mes` 被宿主截断、`character_book` 条目变少、`extensions` 丢失都会判失败，走删除重建兜底。
- SoulAI：
  - `first_mes` 不再用 `remark`（简介）顶替。源脚本 `to_ccv2()` 在没有任何开场白文本时就是空 `first_mes`；旧逻辑会把简介顶到开场白，和 `description` 里的「简介」段落重复。863 张源卡里只有 1 张完全没有 `greetingList` / `screen` / `message`，但兜底规则本身已经改回与源脚本一致。
  - 世界书 `keys` 去重（同一条目重复 key 只留一次），不改 `constant` 与正文。
  - `reviewRemark`、`chatMode`、`relatedVideos` 落到 `ext.soulai` 元数据，不混入正文。
- Chub：
  - 世界书条目行为字段补迁：`excludeRecursion`、`prevent_recursion`、`useProbability`、`weight` / `group_weight`、`role`、`group`、`vectorized`、`displayIndex`、`addMemo`、`characterFilter`。
  - `related_lorebooks` 先写入 `ext.chub.relatedLorebooks`；公开网关取不到正文时，记录页显示「关联世界书 N 本未导入」，不再静默丢。
  - `node.name` / `project_name`、`voice` / `voice_id`、`bound_preset`、`hasGallery` 和画廊 URL 存 `ext.chub`；卡名仍用 `definition.name`。
  - 列表标签不再截 16 字（只影响展示，卡内标签早已全量）。
- 文档修正：批量导入实际是默认 3 路并发（`importConcurrency` 可调 1–4），台账存 IndexedDB（小库镜像 localStorage）。

## 1.4.14

- 世界书通用转换（SoulAI / Chub 共用）修三处：
  - `content` 不再做 HTML 转纯文本。SoulAI 的 `<status_bar>` / `<Status>` 占位符、Chub 的面板 HTML 都属于正文，之前会被 `htmlToText` 吃掉。
  - 条目标题补认 `name` 字段。SoulAI 的 `comment` 是空的、标题在 `name`（如「状态栏定义」「空行分割器」），之前全部退化成「条目 N」。
  - 只有正文、没有触发词/标题的空条目不再被丢弃，保持原条目顺序与编号；纯空条目仍然不写入。
- SoulAI：没有 `keys` 但有正文的条目自动补 `constant: true`。源数据 1170 条世界书里有 821 条「无 keys + constant=false」，导入酒馆后永远不会触发；这些本来就是状态栏/规则/开头类常驻内容。
- SoulAI 标签不再截断到 16 字（`接定制/拜师+3930232425（…` 这类会被切）；条数上限 12 不变。
- Chub：
  - `description` 原样保留卡内 HTML（面板、配图、样式），不再转纯文本；之前一张 23KB 的描述会掉成 6.6KB，12 张配图全丢。
  - 世界书名称改用 `embedded_lorebook.name`（如 `Ruby's lorebook`），不再统一叫「角色名 世界书」；有原始描述时一并写入。
  - `tags` 取完整 `topics`，不再截 16 字、不再只留 20 个（热门卡常有 50+ 标签）。
  - `first_mes` 没有 `first_message` 时不再拿整段 description 顶替（避免开场白重复整份设定）；`example_dialogs` 支持数组。
- 字段核对方式：SoulAI 取 `cards.jsonl` 原始记录 25 条，与 `soulai_hall_crawler.py` 的 `to_ccv2()` 逐字段比对；世界书正文、标题、位置、启用、插入顺序全部一致（差异仅为脚本把 `keys` 留成字符串、本扩展转成了数组）。Chub 取网关 8 张真实卡（含 14 条世界书、59 标签的样本）跑通映射。

## 1.4.13

- 蜜丝卡字段落位重新对齐 `py-work/miss/missai_to_st.py` 的 `build_st_card()`，以 `dsh-archive` 里已导入的存档卡逐字段核对过：
  - `description` ← 整页正文转纯文本（不再按 `<h2>` 切段，也不再只留 300/400 字）
  - `first_mes` ← `firstMes` → 展示页 HTML（带 `<script>` 才包 ` ```html ` 围栏）→ `alternateGreetings[0]` → 正文；空开场白占位不再使用
  - `scenario` ← 只取原卡 `scenario`（`promptData.worldViewPrompt` 改为追加到 `description` 末尾）
  - `creator_notes` ← 只取 `creatorComment` / `summary`（不再拼【世界书】【怎么玩】等段）
  - `personality` / `system_prompt` / `post_history_instructions` ← 原卡字段，空则用 `promptData` 的 `aiIdentityStylePrompt` / `systemPrompt` / `breakArmorWord+writingStylePrompt+postPrompt`
  - `character_book` ← 详情接口 `data.worldbook`（它和 `data.character` 同级，1.4.12 只取了 character，世界书整段丢掉）
  - `extensions.missai` 补回 `characterID/url/avatarURL/hasPanel/panelKind/panelChars/firstMesSource/panelFenced/worldBookEntries/formatVersion/promptData…`，原卡 `extensions` 的 `orientation/type/personality/source` 落到 `extensions.missai_source`
- 所有可能被渲染成 HTML 的字段统一过一遍体检（控制字符、`vh→px`、复制 shim），与脚本一致且幂等。
- 版本号带 `mapVer`：1.4.12 映射过的记录重新导入一次就会按本版规则重写。

## 1.4.12

- 蜜丝卡一律按展示页 `<h2>` 分块转纯文本，删掉「保留展示页」开关：description 里不再出现 HTML、`<style>`、代码围栏或整页代码。
- 卡片字段严格按酒馆 V2 角色卡：name / description / personality / scenario / first_mes / mes_example / creator_notes / system_prompt / post_history_instructions / alternate_greetings / character_book / tags / creator / character_version / extensions；没有世界书时不再写入 `character_book: null`；蜜丝卡的 extensions 保持为空，不再塞 promptData 或站点元数据。（extensions 这一条已被 1.4.13 覆盖：来源信息重新写回，方便从卡里还原）
- 编辑弹层去掉插入深度提示词三个字段，只保留酒馆原生字段 + 仓库备注；保存时不会清掉卡里已有的 extensions。
- 手机端详情偏短（description < 400 字）或返回不是 JSON 时，自动换直连再取一次，取更长的一份，避免手机抓到的内容比电脑少。
- 记录里写入映射版本 `mapVer`：老版本映射过的卡，即使站点没更新，重新导入一次也会按新规则重写字段，不再因为「内容未变化」被跳过。

## 1.4.11

- 彻底断掉「描述 = 开场白」：原卡没有开场白时不再拿 description 顶替，而是写入明确标注的占位（附摘要前 300 字），两栏不可能再相同。
- 按电脑端 Card Importer（TauriTavern 插件）的字段位置重排蜜丝卡：`description` 只留简介/在场的人等设定正文，`personality` 取「你的档案」，`scenario` 取「世界一角/世界设定」，`creator_notes` 取「怎么玩/规则」，`first_mes` 取「开场」分块或占位。
- 展示页里的多个「开场」卡片仍只取第一段进 first_mes，其余暂不塞 swipe，避免和描述重复。

## 1.4.10

- 修「角色描述和开场白内容一样」：蜜丝AI 详情接口里大部分卡的 `firstMes` 是空的，description 是整块展示页 HTML。现在按展示页的 `<h2>` 分块取：有「开场 / 开场白」分块就用它当开场白，其余分块（简介、在场的人、世界一角、你的档案……）拼成 description；「怎么玩 / 使用说明」挪进 creator_notes，不再混进描述。
- 没有开场分块的模拟器 / 表单类卡片才会退回描述文字兜底，并裁掉与开场白重复的前段，两者不再一模一样。
- 「世界一角 / 世界设定」不再追加在 description 尾部，改放 `scenario`；人物设定放 `personality`，作者说明与玩法说明放 `creator_notes`。
- 与酒馆原生列表严格一致：酒馆删卡后，扫描和删卡事件都会把对应记录（含站点记录）直接删掉，不再「解绑保留」；新增卡补记录，改名、复制、原生编辑都同步。
- 打开记录页做一次轻对账（只补缺、不重复导入）；每 20 秒静默比对原生头像集合，宿主不发事件也能发现删卡 / 新增。
- 扫描不会误删「avatar 坏了但卡还在」的记录：先按指纹、再按卡名宽松匹配，能对上就改绑到真实文件名。

## 1.4.9

- 修 1.4.8 引入的问题：导入后酒馆原生角色列表只显示头像和文件名、正文全空。原因是新建的卡只往前端列表推了 `{avatar, name: 文件名, data}`，而酒馆要的是带顶层 `name / description / first_mes ...` 的完整角色对象。
- 现在建卡后单读一次 `/api/characters/get`，把宿主返回的完整对象放进前端列表；编辑卡后也一样刷新这一项，原生列表和聊天里读到的都是完整正文。
- 仍然不整库刷新，代价只是每张新建卡多一次单卡请求（几十 KB）；建卡校验时已经读过这张卡，这一步直接复用，不重复请求。
- 在酒馆原生界面里改卡后，扩展会重读这一张，记录和前端列表一起更新。
- 打开记录页时先做一次轻量对账：酒馆里新建的卡立刻补一条本地记录，已有站点记录的不会重复补。

## 1.4.8

- 扫描角色库改成「对齐原生列表」：不再整库拉 `/api/characters/all`、也不再逐张 `/api/characters/get`，只用前端已加载的列表；几百张卡也是一次内存比对，秒完成。
- 扫描时一张卡只留一条记录：同一张卡同时有站点记录和本地记录时自动合并、删掉重复行；酒馆里已删除的卡，本地记录删掉，站点记录解绑保留（还能重新导入）。
- 跟酒馆原生列表长期保持一致：挂上酒馆的角色事件（进列表页刷新 / 删卡 / 改名 / 复制 / 编辑），扩展记录自动新增、删除、改名、解绑，不用再手动扫描。
- 批量导入完成时不再整库刷新角色列表（那是「完成时卡很久」的根源），新建的卡直接推进前端列表，一键聊天照样能用。
- 导入队列写进记录库，每完成几张就落盘；中途退出或被杀，下次打开自动接着导剩下的（断点续传）。
- 记录页加了内容指纹：切到别的界面再切回来，内容没变就不重画，切换不再卡顿。

## 1.4.7

- 修「记录里角色卡显示无卡、图片没进来」：导入时如果宿主没回头像文件名，或旧记录本来就没绑定，会按「文件名 → 内容指纹 → 主指纹 → 卡名（忽略空格/全半角）」在已加载的角色列表里把真实的卡找回来再写进记录；批量导入结束会自动补绑一次，打开面板也会补一次。
- 记录页遇到还没绑上的站点卡，先用抓卡时的站点封面占位，右下角标「未绑定」，不再是一排「无卡」空格。
- 重复导入不再冲掉收藏、备注和添加时间（原来整条记录被新对象覆盖）。
- 扫描角色库时，指纹对不上的记录再按名字宽松对一次，减少“卡明明在库里却显示无卡”。

## 1.4.6

- 记录页的选中反馈改成跟浏览页导入一致：不再在左侧放复选框，点卡片即可勾选，选中行整行描边并带「已选」标签。
- 新增「全选所有记录」（跨页选中全部台账，不只是当前页）。
- 删除可选范围细化：只删扩展记录 / 只删角色卡 / 只删本卡聊天记录 / 删角色卡+聊天记录 / 删角色卡+聊天记录+扩展记录。单条删除与批量删除共用这套选项。

## 1.4.5

- 台账改存 **IndexedDB**：手机端 localStorage 只有约 5MB，一扫描大库就报“记录库写入失败”，删除、收藏等凡是落盘的动作也跟着失败；现在内存里一份整库、写盘 400ms 防抖合并，小库仍会镜像一份到 localStorage 方便回退。
- 扫描角色库不再整库拉 `/api/characters/all`（大库一次几十 MB，手机上直接把 WebView 杀掉，表现就是闪退）：改用前端已加载的列表，缺正文的单张逐张补读。
- 删除、编辑时自愈 avatar 也去掉了整库重拉；删卡后只从内存列表摘掉，不再整库刷新。
- “检查并更新”不再听宿主 `/api/extensions/update` 的“已是最新”：先读远端 manifest 比版本，远端更高就删旧装新。
- 记录页新增多选删除：每行勾选框（点卡片空白处也能勾）、**全选本页**、**取消全选**、**删除所选**（可选只删记录 / 连角色卡一起删，聊天保留）。


## 1.4.4

- 关掉启动自动更新检查（`auto_update: false`）。以前宿主每次开启都会向 GitHub 问一次版本，国内手机网络/空闲 GitHub 会被卡住几分钟，直接拖慢进入。更新改为在设置页手动点「检查并更新到最新版」。


## 1.4.3

- 纠正 1.4.2 的默认：**导入确认弹层照旧**（默认确认）。「免二次确认」改成纯可选开关，想要才在设置页勾上。

## 1.4.2 更新（可选：导入免确认）

- **（可选）导入免二次确认**：设置页勾上「导入不再二次确认（点了就导）」后，单张/批量导入不再弹「再看看」。默认仍是确认。
- 设置页同时补了「列表封面走小图代理」开关，方便你在代理不可用时一键回退原图。
- 删除记录、清空台账这类不可逆操作仍然保留确认。

## 1.4.1 更新（卡顿与打开慢）

实测瓶颈不在扩展的 JS（2000 条记录渲染 50ms、200 行列表 50ms），而在三处：常驻悬浮球的 `backdrop-filter` 模糊、一页 50 张原图（蜜丝约 5MB）、首次打开等列表接口 1.5~3 秒。

- **去掉悬浮球的高斯模糊**：改成实色半透明。`backdrop-filter` 常驻在聊天上方，会让下面滚动的消息每帧重新模糊，手机 WebView 上是典型卡顿源。
- **封面改小图 + 进视口才加载**：列表封面默认走图片代理要 320px webp（约 18KB/张，原图 70~250KB），并用 `IntersectionObserver` 只在滚到附近时才发请求；代理失败自动回退原图。新增 `thumbProxy` 开关（默认开）。
- **第一页列表本地缓存**：打开抽屉先用上次缓存秒出列表（状态栏标注"缓存 · 正在刷新"），再后台刷新；慢网下不用再盯着空白等 2 秒。
- 抽屉阴影从 40px 收到 16px，滑入动画在低端机更顺。

## 1.4.0 更新（修「角色卡不存在」+ 全部分类 + 导入提速）

- **修「新导入的卡在记录页进不去 / 编辑不了」**：宿主建卡接口有时回的不是干净的文件名（JSON 串、带引号的串、完整 URL 都见过），旧版直接把原文当 `avatar` 存进台账，之后进聊天、编辑就报"角色卡不存在"。现在统一做 `normalizeAvatar()` 收敛，写入前再用 `/api/characters/get` 单卡复核；拿不到 avatar 的卡不会再登记（避免留下假绑定）。
- **旧记录自愈**：进聊天、编辑、删除时如果发现绑定的头像对不上，会按「同名卡」在角色列表里重新绑定并写回记录；记录页也新增 **「修复绑定」** 按钮，一次性把所有失效记录重新对一遍，并报出还有多少条是角色库里真没有的。
- **分类补「全部」**：Chub.ai 变成 全部（`sort=default`）/ 热门 / 随机；蜜丝AI 增加 全部（`works/public` 不带排序，全量 2.7 万+ 张），日榜/周榜/…原样保留。
- **导入提速**：批处理不再「每张卡读一次整库」。现在整批只在开始时读一次角色库，新建的卡直接增量写进缓存；单卡校验走 `/api/characters/get`；每张之间的 160ms 固定等待去掉；默认 **3 路并发**（`importConcurrency` 可调 1–4）。同一批 8 张卡，`/api/characters/all` 调用从 20+ 次降到 **1 次**，实测耗时约为原来的 1/3。
- 单张导入、批量导入都在批次结束时统一刷新一次酒馆角色列表，导完立刻就能点「聊天」。

## 1.3.1 更新（不用再手动删旧版）

- **设置页新增「检查并更新到最新版」**：先调酒馆自己的 `/api/extensions/update`（git pull），不行再自动走「删旧装新」（`/api/extensions/delete` → `/api/extensions/install`），全程不用你手动去扩展管理器删目录，装完自动刷新页面。
- **安全闸**：删旧之前先匿名探一次 `raw.githubusercontent.com` 上的 `manifest.json`；读不到（仓库私有）就只提示、不删除，避免把旧版本删掉后装不回来。
- **manifest 打开 `auto_update: true`**：仓库可匿名访问时，酒馆启动会自动 git pull 一次，平时根本不用点更新。
- 提醒：手机端安装器是匿名 clone，**仓库处于私有时无法更新**，更新窗口需要临时改 Public；改回私有后已装好的扩展照常能用。

## 1.3.0 更新（接入 Chub.ai）

- **第三个来源：Chub.ai**，直接打公开网关 `gateway.chub.ai`：列表 `/search`（page / first / sort / search），详情 `/api/characters/{fullPath}?full=true`。
- **不做任何内容过滤**：请求固定带 `nsfw=true`，NSFW、猎奇、任何标签的卡都照常列出与导入，只由你自己决定导哪张。
- **榜单**：热门（trending）、综合（default）、随机（random），每页 50/100/200 与上下翻页、跳页全部复用现有逻辑。
- **字段映射**：`first_message → first_mes`、`example_dialogs → mes_example`、`embedded_lorebook → character_book`（键名、位置、深度、概率、常驻/选择性都转过去）、`extensions.depth_prompt` 原样保留，作者取 `fullPath` 的用户名段，标签取 `topics`，记录里额外保存 `fullPath`、Star 数、聊天数、封面与整卡 PNG 地址。
- 注意：Chub 的搜索只认英文关键词（中文关键词返回 0 条），这是对方接口的限制。

## 1.2.0 更新（角色卡管理界面强化）

- **记录页 = 角色卡管理界面**：搜索、分页（每页 50/100/200）、8 种排序、收藏、一键进入该卡聊天。
- **编辑按需读取**：列表渲染只读记录里的元数据快照（名称/作者/标签/简介摘要），不读取角色卡正文；只有点「编辑」时才单独拉取这一张卡（`/api/characters/get`），保存后写回酒馆并释放内存。
- **编辑字段对齐酒馆原生面板**：角色名称、作者、版本、标签、创作者备注、角色描述、性格摘要、场景、开场白、对话示例、系统提示词、历史后指令、备用开场白、插入深度提示词/深度/角色，另加仓库备注（只存记录）。
- **翻页**：浏览页与记录页的列表上、下各一条翻页条（上一页 / 下一页 / 输入页码跳转）。
- **浏览分页**：浏览页新增每页 50/100/200；切页即整页替换，状态栏显示「第 N 页 · 本页 X 条 · 共 Y 条」。
- **批量导入**：底部新增「全选本页」「取消全选」，配合原有的导入确认弹层。

把 `py-work/miss`（蜜丝AI 抓卡）和 `py-work/soulai`（SoulAI 下载器）两个 Python 项目的能力搬进酒馆，
并接入 Chub.ai 的公开网关：在酒馆界面里浏览蜜丝AI / SoulAI / Chub.ai 的角色卡，一键导入成带头像、带角色书、带开场白的完整卡，
并按**内容指纹**判重、检测更新、原地更新已有卡。

适用 TauriTavern / SillyTavern，电脑与手机共用同一套界面。

---

## 安装

扩展目录已经就位：

```
tauritavern/data/default-user/extensions/card-harbor/
├── manifest.json
├── index.js
├── style.css
└── README.md
```

重启（或刷新）酒馆即可加载。

## 打开

两种入口，内容一样：

- 扩展设置面板里的「打开角色卡仓库」按钮
- 右下角的圆形「卡」悬浮按钮（手机上也在这里）

打开后是右侧抽屉（手机上是全屏面板），三个页签：

| 页签 | 作用 |
|---|---|
| 浏览 | 选来源和榜单，看列表，勾选后批量导入 |
| 记录 | 台账：已导入的卡、绑定到的头像、可更新的卡；扫描现有角色库；导出/导入记录 |
| 设置 | 域名、token、请求通道、中继、映射开关 |

## 浏览

- **蜜丝AI**：日榜 / 周榜 / 月榜 / 热度榜 / 精选榜 / 最新作品 / 热门作品 / 黄金展示位 / 低消耗专区
- **SoulAI**：大厅全部 / 最新上架 / 今日上新 / 官方推荐 / 优秀作品

关键词只有蜜丝支持服务端搜索；SoulAI 是拉一页后在本地按名称、简介、标签过滤。

每张卡右下角的「导入」是单张导入；勾选多张后点底部「导入选中」是批量导入（默认 3 路并发，设置里 `importConcurrency` 可调 1–4，避免把站点打崩）。

## 判重与更新

判重分三层，**先看内容再看名字**：

1. **来源 + id**：`missai|char-xxx` 或 `soulai|16974083`。同一个 id 再来一次，就是"更新"而不是"新卡"。
2. **全指纹**（名称 + 开场白 + 正文，归一化后取哈希）：跨来源比对。同一张卡从蜜丝和 SoulAI
   各抓到一次，指纹相同 → 只留一份。
3. **主指纹**（只有名称 + 开场白）：内容不完全一致但看着像同一张，会提示"疑似同卡"，按新卡导入并标明。

更新判定用的是「站点版本号 + 内容哈希」双条件：站点更新时间变了会去拉详情，详情哈希变了才算真更新。

- 默认**原地更新**：走 `/api/characters/edit`，写回同一个 `.png`，聊天目录不变，历史对话保留。
- 编辑接口不可用时退回「删除（保留聊天）+ 重建」，同样保住 `chats/<stem>/`。
- 想要"更新另存为新卡"，在设置里把「检测到更新时」改成 `另存为一张新卡`（旧卡留着当存档）。
- 「记录」页检查完更新会冒出「应用全部更新（n）」按钮，一键批量更新；设置里还能打开
  「打开记录页自动检查更新」和「检查完自动应用更新」，变成全自动。

## 读取已有角色卡

第一次用的时候，点「记录」页的**扫描角色库**：把当前角色库里每张卡的名字、开场白、正文算成指纹写进台账。
这样：

- 之前用别的方式导入的卡，也会被认出来，不会再重复导一遍；
- 台账里只有来源记录、还没绑定头像的卡，会被自动绑定到库里那张卡上——之后检测到更新，就能直接更新它。

台账存在 **IndexedDB**（`card-harbor.db.v1` 同库名；小库仍镜像一份到 `localStorage` 方便回退），可以「导出记录」成 JSON 备份、「导入记录」合并回来。

## 请求通道（重要）

两个站点的跨域行为不一样，所以做了三级通道，设置里可以锁定其中一个：

| 通道 | 说明 |
|---|---|
| `tauri` | 用 `window.__TAURI__.http.fetch`，原生请求不吃 CORS。桌面端/安卓端如果 TauriTavern 暴露了这个对象就优先用它 |
| `direct` | 普通 `fetch`。SoulAI 返回了 `Access-Control-Allow-Origin: *`，这条路全平台可用 |
| `relay` | 用户自填的中继前缀，只支持 GET。给蜜丝兜底 |

默认 `自动`：Tauri → 直连 → 中继，前一个失败自动换下一个。状态栏会显示这次实际走的是哪个通道。

> **蜜丝的接口不带 CORS 头**，浏览器/WebView 直连读不到响应。所以手机上如果没有 Tauri HTTP，
> 就需要在设置里填一个中继前缀。**默认留空**——公网免费代理（codetabs、allorigins 之类）实测经常挂，
> 填了也用不久。建议自建一个几十行的反代，比如 Cloudflare Worker：
>
> ```js
> export default {
>   async fetch(req) {
>     const target = decodeURIComponent(new URL(req.url).searchParams.get('url'));
>     const r = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0' } });
>     return new Response(await r.text(), {
>       headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' }
>     });
>   }
> }
> ```
>
> 然后把 `https://你的worker.workers.dev/?url=` 填进「中继前缀」。
> （前缀里带 `{url}` 的话会原位替换，否则就直接拼在末尾。）
> SoulAI 直连没问题，手机上可以直接用。

## SoulAI 的 token

匿名接口只有 25 个字段：没有世界观、世界书、示例对话，卡片会薄一些（扩展会在 `creator_notes` 里明说）。
在设置里填上 `token` 后重新导入，就会拿完整的 52 字段（`aiBackground` / `aiWorldBook` / `aiOutward` 等）。

token 失效时接口返回 `code:102`，扩展会自动降级到匿名接口，不会中断导入。

## 字段怎么落的

### 蜜丝AI

站点的 `description` 是**整页 HTML**（当展示页用）。现在的落位与 `missai_to_st.py` 的 `build_st_card()` 完全一致：

- `description` ← 整页 HTML 转纯文本（脚本/样式/注释整段丢弃，`promptData.worldViewPrompt` 追加到末尾）
- `first_mes` 优先级：`firstMes` → 展示页 HTML → `alternateGreetings[0]` → **description 正文**
  （开场白取自正文时，`description` 只留前 300 字 + 「完整设定见开场白」，避免同一段内容每轮送两遍）
- 带 `<script>` 的展示页会包成 ` ```html ` 围栏——酒馆助手只对 `<pre>` 里的内容挂 iframe，
  不包围栏就是"能看不能点"；围栏里还会顺手做三件事：视口单位 `vh` 换算成 `px`（否则 iframe 会滚雪球撑高）、
  去控制字符、注入"复制 → 酒馆输入框"的 shim
- `personality` ← `personality`，空则用 `promptData.aiIdentityStylePrompt`
- `scenario` ← 只取原卡 `scenario`（不再拿 `worldViewPrompt` 顶位）
- `system_prompt` ← `systemPrompt`，空则用 `promptData.systemPrompt`
- `post_history_instructions` ← `postHistoryInstructions` + `promptData` 的 `breakArmorWord` / `writingStylePrompt` / `postPrompt`
- `creator_notes` ← `creatorComment`，空则 `summary`
- `worldbook`（与 `character` 同级的根字段）→ `character_book`；条目字段用 ST 的 `convertCharacterBook()` 口径

### SoulAI

- `first_mes` = `greeting[0].screen` + `greeting[0].message`（画面 + 对白，两个都要），其余 greeting 进备用
- `description` = `aiBackground` + `aiDetailBackground`，再补齐【简介】【外貌】【职业】【人物关系】【年龄性别】【状态栏】【其他说明】
- `scenario` = `aiStatusMenus.initialStatus`
- `mes_example` = `aiAnswerExample` 拼成 `{{user}}: … / {{char}}: …`
- `system_prompt` = `aiOtherInstructions`，`post_history_instructions` = `aiNote`
- `aiWorldBook` → `character_book`（`position` 只有 `before_char` 被 ST 认，其余一律 `after_char`）

### 共同

头像会下载下来转成 PNG 一起写进去（超过设定边长会等比缩放），所以换设备、断网都不会变成空白头像。
三个站点的原始字段都留在 `extensions.missai` / `extensions.soulai` / `extensions.chub` 里，映射错了也能从那里还原。

## 已知限制

- 蜜丝公开接口拿不到 `promptData`（付费卡才有），所以免费卡的性格/系统提示常为空，靠正文撑。
- 蜜丝的正文里的配图在转纯文本时会丢；要保留视觉就打开「保留蜜丝展示页作为开场白」。
- SoulAI 无 token 时字段有限（见上）。
- 中继只做 GET，SoulAI 的 POST 走不了中继；如果连 Tauri HTTP 也没有、直连又被拦，那就只能等网络环境变化。
- 记录存 IndexedDB（小库镜像 localStorage），清浏览器数据会丢——重要的话先导出。
- 批量导入默认 3 路并发（设置里可调 1–4），单张大约 1～3 秒（详情 + 头像 + 写库）。

## 和 py-work 两个项目的关系

| | Python 项目 | 本扩展 |
|---|---|---|
| 运行位置 | 本地脚本，产物落盘 | 酒馆内，直接写角色库 |
| 判重 | 按文件名/短哈希 | 内容指纹（名称+开场白+正文）+ 来源版本号 |
| 更新 | 重新导出覆盖文件 | 检测站点版本 → 原地更新角色卡，聊天保留 |
| 展示页 | `--panel-fence` 等命令行参数 | 设置里勾选 |
| 移动端 | 需要 Python 环境 | 直接可用（受 CORS 约束，见"请求通道"） |

字段映射规则基本照搬 `missai_to_st.py` 的 `build_st_card()` 和 `soulai_hall_crawler.py` 的 `card_fields()`，
包括那几条踩过坑的判断（`<head>` 必须带尖括号、`position` 只认 `before_char`、开场白不能为空）。












