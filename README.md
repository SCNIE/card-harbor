# 角色卡仓库 · Card Harbor

## 1.7.9

- **大图查看器点空白只回上一级**：从悬浮球第二层图片网格点开大图后，点空白（或按 Esc）只收起大图，回到这张卡的图片网格，不再把整个悬浮窗一起关掉；从图库页进入大图时仍然只收大图、保留图库弹层。
- **浮窗按球的位置决定上下**：球在屏幕上半边时，第一层卡片网格和第二层图片网格都向下展开；球在下半边时都向上展开，不再出现「上面放不下就改放下面」导致的方向乱跳。第二层图片清单是异步加载的，网格铺好后会重新算一次高度和位置，不会再停在「正在读清单…」时那个矮框的位置。

## 1.7.8

- **妹魔都字段位置修正**：1.7.7 把 `meimo` 的原始统计（`statusbar` / `pageDepth` / `personalityWordCount` / `prologue` …）整个嵌在了 `extensions.missai` 里面，`extensions.meimo` 根本不存在。现在 `missai` / `meimo` 是同级字段，旧卡重新导入（或跑一次更新）即可归位。
- **不再拿简介顶替开场白**：原来 `beginning` / `beginningZh` 都为空时会用 `roleDesc` 当 `first_mes`，聊起来像"卡坏了"。现在 first_mes 只来自 `beginning` / `beginningZh`，都空就留空并在 `creator_notes` 里写明。
- **中文开场白不再塞进 alternate_greetings**：`beginningZh` 常是另一版给 AI 看的正文（带 `<jh-load>` / 隐藏设定），放进备用开场白会让用户滑到一段"设定说明"。改为原样存进 `extensions.meimo.beginningZh`。
- **示例双语都留**：`example` 和 `exampleZh` 是两份独立文本，现在拼成「【原文示例】…【中文示例】…」一起放进 `mes_example`，不再只取一份。
- **补回丢掉的字段**：`statusbar`（状态栏标签）、`publicDesc`（公开简介）、`pageDepth`、`fixedTransferWordCount`、`extraFlag`、`customUsFlag`、`personalityWordCount`、`prologue`、`equippedBadges` 全部写进 `extensions.meimo`；`creator_notes` 里也列出作者提示（逐条一行）、状态栏标签、人格缺失（原站 `personality=null` 但给了字数）、4000 字截断、无开场白等提示。
- **HTML 围栏判据放宽**：以前只认 `<script>`，妹魔都大量开场白是「`<style>` + div 面板、没有脚本」的样式面板，裸着进气泡会把 CSS 漏到聊天界面、把整页布局顶坏。现在文档壳（`<!DOCTYPE`/`<html>`/`<head>`/`<body>`）、`<style>` + 常见块级标签、`<link rel=stylesheet>` 都会围成 ```html 代码块，交给 html-doctor / 前端卡渲染器接管。已围栏的判定也改成容忍前导空白。
- **旧妹魔都卡自动重写**：`MAP_VERSION.meimo` 从 `1.7.0` 提到 `1.7.8`，重复导入同一张卡时会用新映射覆盖旧卡，不用手动删。

## 1.7.7

- **魔法棒不再被抢**：1.7.6 是直接劫持内置魔法棒的点击，结果别的扩展都进不去了。现在只往原生扩展菜单最前面插一条「角色卡仓库 · 图库」，点魔法棒照常弹原生菜单，别的扩展入口都在。
- **入口改成悬浮球**：左下角一个紫色小球（可拖动，记住位置），点一下才弹浮窗；浮窗第一层是「有内置图片的角色卡」头像，4 列网格（一次能看 4×4），可上下滑；点某个头像进第二层，看这张卡里的全部内置图，同样 4 列可滑；点图片进全屏大图，左右滑翻页。
- **头像彻底不算图**：头像的本地副本常常换了扩展名（.gif → .png）或换了目录，光比文件名对不上；现在按「主名」比对，并且把卡顶层的 `avatar`、`extensions.cardharbor.avatarUrl` 都登记进排除表。动图头像不会再被算成图库图片，也不会出现「每一帧算一张」。
- **图库不再白屏等很久**：打开图库立刻出列表（已经算过数的卡先画），剩下的卡显示「正在检测 N 张…」，检测出有图的一条条插到最前面，不用干等；单次会话的 80 张上限去掉，会一直补到全部算完。算过的结果落盘，下次打开直接出，不用再算一遍。
- **列表不被清、缓存不白留**：记录一直在本地库里，只有你手动删图 / 清空才会少；缩略图按需加载，列表本身只存头像，不再一次性把几百张缩略塞进内存。
- **可以删图了**：图片弹层里点「选图删除」逐个勾，再点「删除选中（n）」；或者「清空本卡图片」一次全删。删的时候本地文件一起删，正文 / 开场白 / 世界书里引用那些图的地方也会清掉（不会留一堆空 `<img>` 和裂图）。
- **导入不再排队等人**：导入进行中按钮不锁死，你可以继续翻页挑卡，点「导入选中」只是往队列里追加，前面导完自动接着导，进度条按总数走（`导入中 3/10（可继续加）`）。
- **浮窗缩小 + 自己找位置**：浮窗从 392×520 收到 352×420，而且按内容自适应——只有一排卡时就压到 140 左右高，不留一大块黑。位置贴着悬浮球算：球在左半边就左对齐、右半边就右对齐，优先摆在球的正上方，上面放不下才放下面，最后一律夹进屏幕内边距，绝不压住球；球被拖动、屏幕转屏时会重新算。
- **点哪里都能关**：再点一次悬浮球关掉，点浮窗外的空白处也会关（不会误伤设置里正在点的按钮）。

## 1.7.6

- **记录不再「重开就没」**：安卓 WebView 会把 localStorage / IndexedDB 清掉，台账一空图库就是白页。现在①每次导入 / 更新立刻落盘（不再只靠 400ms 防抖）；②每张导入的卡里盖一个 `extensions.cardharbor{site,id,name}` 标记；③记录库空了时，记录页 / 图库页会自动「从角色卡反向重建」缺失的记录（只认本扩展导入过的卡，别的扩展的卡一律不碰）；④记录页新增「从卡重建记录」按钮，随时手点。
- **头像不再被当成插图**：`/characters/` 下的图就是角色卡头像本体（很多卡把它用 `<img src="/characters/xx.png">` 塞进正文），一律不计入图片清单；顺带修掉老版本把 `{url}` 对象整个 push 进来、在清单里留下 `[object Object]` 的坏条目。计数口径变了，旧记录的 `imgCount` 会自动重算一次。
- **只有头像的卡不再写记录**：正文里没有真插图（只有一张头像）的卡导入后不登记台账，图库也不会再冒出「图 1」的占位记录。设置里可关（「只记录带图的卡」）。
- **图库不再卡**：每张图都做一张 260px 的静帧缩略图（动图只取第一帧），存 IndexedDB 复用；导入下载图片时顺手就生成，图库打开即用。动图在缩略上打「动」角标，点开大图还是原图、照旧会动。图库页 / 小窗都走缩略。
- **缺图可复查补下**：下载改成单轮失败自动重试 3 轮（0.4s / 1.1s / 1.8s 退避），记住的图床通道失效会自动清掉重摸；仍然失败的，图片弹层里出现「复查缺图（N 张）」，点一下重抓并把抓到的图写回卡里，同时把开场白 / 正文 / 世界书里的外链一并换成本地路径。
- **大图左右滑**：点开任意一张图进入全屏查看器，左右滑动（或点两侧箭头、键盘 ←/→）切换，顶部有「第几张 / 共几张」，点空白处关闭。
- **入口改成软件内置的魔法棒**：不再自己造图标。默认点左下角那个魔法棒（`#extensionsMenuButton`，fa-magic-wand-sparkles）就直接打开仓库，再点收起；同时往原生扩展菜单顶部插了一条「角色卡仓库 · 图库」（带记录数），设置里关掉「点魔法棒直接打开」后就只弹原生菜单、从这一条进。
- **悬浮球换小窗**：原来的悬浮球取消，左下角常驻一个「图库小窗」，横向铺最近那张卡的缩略图，点图看大图、拖标题条挪位置、✕ 收起、⛶ 直接展开到图库页。
- **开场白外链图漏换的兜底**：先按整条地址模糊替换（能连查询串一起吃掉，不会留下 `?x=1` 这种尾巴），再走精确替换 + `&amp;` 转义替换；带查询串、大小写不同、HTML 转义、后面跟中文标点都能对上。
## 1.7.5

- 修「CG 卡导入后拿不到图」：实测蜜丝AI 那张 `（100+CG）宗门给你分配的双修箩莉` 的 44 张图里，**32 张在 description，另外 12 张只出现在 `character.customCSS` 的 `url(...)` 里**。旧代码只扫正文 → 少一半；`uniqImages` 还有 40 张上限；静态面板降级时 `imageBlock` 又只吐 12 张。
- 现在：图片清单改成对整张卡深度遍历（description / first_mes / 示例 / customCSS / 世界书 entries / 各来源 gallery），头像字段照旧排除；40 张上限全部去掉；面板降级按实际数量全量输出；世界书条目里的外链也换成本地路径。
- 下载提速：同一图床第一次成功走哪条通道（直连 / wsrv.nl / 宿主 /proxy）就记住，后面的图直接走它，不再每张都白等一次直连超时；并发从 3 路提到 6 路。
- 实测同一张 44 图卡：改前 148.5 s，改后 11.2 s（约 13 倍），42 张落本地库（另 2 张是源站本身就 404 的坏链）。
## 1.7.4

- 手机端布局再压一档：来源 / 分类 / 每页 三个下拉并排一行（不再各占一行），搜索框和「搜索」并排一行，列表整体占到抽屉高度的 70% 以上，一屏能多看两三张卡。
- 记录页卡片重排：头像是 44px 小圆、和标题同一行，副标题、标签、按钮各占一行，标题不会再被按钮挤成「淫..」两个字。
- 「每页」下拉的文案改成 `50/页`，窄屏不再被截断。

## 1.7.3

- 修「动图头像的卡导入后头像空白、进不了聊天」：宿主 `/api/characters/import` 只回不带扩展名的文件名（例：`我可以借你一样东西吗？12人×8场景×7级借物`），而酒馆角色列表和 `/characters/<avatar>` 取图都按带 `.png` 的名字找，于是头像 404、按头像找卡也找不到。现在导入返回处、PNG 兜底处统一补 `.png`，比对角色时两边都先规整，老记录里不带 `.png` 的 avatar 也能认出来。
- 动图头像按 APNG 处理：帧数上限 40、边长上限 512，编码只做一次，避免先落单帧卡、后落动图卡、两张同名卡并存。
- 图库改成存「所有来源、所有非头像图片」：统一抽 `extensions.cardharbor.images`、`extensions.missai.images`、SoulAI 的 `gallery` 与 `greetingMedia[].image`、Chub 的 `gallery`（字符串 / 数组 / `{sfw,nsfw}` 嵌套），再把 description / first_mes / mes_example / scenario / system_prompt / post_history_instructions / alternate_greetings 里的 HTML、Markdown 图一起收；四个来源的头像字段一律排除。图片清单同时写进 `extensions.cardharbor` 和 `extensions.missai` 两份，老记录照样能看图。
- 老记录没有 `imgCount` 时，图库页会边看边补算（每次最多 10 张、单次会话上限 80 张），不用整库重扫。
- 浏览页入口精简：去掉「导入 JSON 卡」「标签筛选」「按 ID 导入」三个入口，三个搜索栏合并成一个（标题 / 正文 / 标签都认）。
- 布局重排：抽屉宽度放到 `min(600px, 100vw)`，标题、标签页、按钮、封面整体压小，列表 `min-height: 66%`，卡片区不再被顶部按钮挤扁。
- 左侧快速滑动条：可见轨道从 12px 收到 4px（原来的三分之一），判定区保留 20px，照样好点。

## 1.7.2

- 浏览页新增「标签筛选」输入框（搜索框下面一行），留空不筛，停手 0.8 秒生效：蜜丝AI、Chub.ai 把标签发给服务端（服务端精确过滤；蜜丝只认单标签，Chub 的「全部」会自动改成 trending，否则服务端会忽略 tags）；SoulAI、妹魔都没有标签接口，改按条目自带标签本地筛，空格 / 逗号分隔时任一命中即算。
- 修「改了筛选没反应」：上一次请求未返回时，新请求不再被丢弃，而是在当前请求结束后自动补一次。
- 调试钩子 __cardHarborInternals 增加 chubSite / missaiSite / UI / loadPage。

## 1.7.1

- 妹魔都分类里的「全部」固定排第一，并做去重：服务端自带的空 id「全部」会被丢掉，同 id 分类只留一条，不会再出现两个「全部」或者分类里找不到「全部」的情况。

## 1.7.0

- 新增来源「妹魔都」：走网页版（uni-app H5）的公开接口 `meimoai15.com / meimoai14.com`，匿名可读、带完整 CORS，不需要登录、不需要签名，也不用装 App。
  - 列表：`/api/role/list`，`page` + `size`（服务端每页最多 100，选 200 会自动按 100 拉），`categoryId` 过滤有效。
  - 详情：`/api/role/query`，一次拿到名字、简介（中英）、开场白（原文 + 中文版）、示例、性格、作者提示、封面、头像、分类、话题、评分、开局数、玩家数、评论数、徽章、首公开/创建时间。
  - 分类：`/api/role/category/list`，55 个分类会铺进「榜单」下拉，切来源时自动拉取并缓存。
  - 图片：相对路径统一补成 `https://r2.<当前镜像域名>`，封面（常是动图 gif）和正文图一起进本地图片库；镜像会轮换，当前域名连不上会自动试 `meimoai14.com` 并把能用的那个记成新默认（设置里的输入框也能手动改）。
  - 搜索：站内接口把 keyword 全忽略，所以沿用 SoulAI 的做法——连续翻页 + 本地按标题/作者/简介/标签过滤，搜完还能继续往下扫。
- 列表条目直接显示热度：`作者 · ★评分(评分人数) · 玩 N 人 · 开 N 次`，标签来自分类名 + 话题名，一眼能判断值不值得导。
- 新增「按 ID 导入」：粘 `159771`、`…?id=159771` 或整条卡片链接都行，不用翻列表直接落卡；其他来源也支持填自己的 ID（Chub 填 `author/name`）。
- 设置页新增「妹魔都 域名」，默认 `meimoai15.com`；改域名后分类缓存会自动重拉。
- 记录里的来源链接、统计、徽章、时间戳都原样存进卡内 `extensions.missai.meimo`，以后核对/做更新检测不用再回站。
- 已知限制（站点侧，不是扩展的锅）：`beginning` 字段被后端截在 4000 字，超长开场白会缺尾，尾部带的插图也就抓不到；`total` 恒为 0，只能用「本页是否满页」判断还有没有下一页；`/api/role/list/hot`、`/api/role/top` 不稳定（top 只返回配置里那一张）。卡里会写明「开场白可能被截断」。
- 关于账号：网页版的登录态只认 `rptoken` 这个 HttpOnly Cookie（`SameSite=Strict`），浏览器里跨域拿不到、也写不回去，接口里翻遍也没有只认 token 的入口，所以账号在扩展里帮不上忙——能看的卡、能拿的字段，匿名请求就已经全给了。

## 1.6.6

- 浏览页新增「导入 JSON 卡」：把抓包拿到的角色详情 JSON（或酒馆 V2 卡 JSON）丢进来就能落卡，支持一次多选文件、多张卡数组、`{data:{...}}` 包裹、以及带日志前缀的响应文本（会自动截取 `{...}`）。
- 字段映射走同义词表：`name / characterName / roleName`、`characterSetting / persona / description`、`firstMessage / opening / first_mes`、`images / pics / gallery` 等都能认；全对不上时把顶层字段按「键: 值」转成正文，并把完整原始 JSON 存进 `creator_notes`，内容不丢。
- 图片处理沿用本地化那套：头像和正文图逐张下载 → 存进本地图片库 → 卡里地址换成本地路径；头像地址是 base64 `data:` 时直接解码，不走网络。
- 卡通过 PNG 内嵌导入落库（宿主的 `/api/characters/create` 只建空壳、不读表单正文，实测会丢 description/first_mes），导入后正文、标签、图库清单都在。
- 记录里这类卡来源显示「本地导入」，照样能看图、能绑定、能进聊天。
- 不设数量 / 大小限制。

## 1.6.5

- 浏览页、记录页左侧各加一条快速滑动条：细条做视觉，判定区整条 36px（手机 40px），点条上任意位置直接跳到对应位置，按住短棒可以一直拖；列表滚轮 / 手指滑动时短棒同步跟随。
- 列表给滑动条留了专用左侧槽位，条不会压住卡片的勾选圈和导入按钮。
- 取消 1.6.4 里的图片限制：不再有「单图 8MB」「单卡最多 12 张」的截断，卡里的正文图有多少存多少（仍会跳过 data: 内嵌图和重复地址）。

## 1.6.4

- 新增本地图片库：导入卡时把正文插图（立绘 / CG / 面板图）下载下来，存进酒馆自己的 `user/images/<图片库子目录>/`，默认子目录 `card-harbor`，可在设置里改。
- 存好后把卡里所有指向外站的图片地址换成本地路径（`/user/images/<子目录>/xxx.png`），描述、开场白、备用开场白、对话示例、HTML 面板里的 `<img src>` 一起替换；外链仍保留在图片清单里，本地文件丢了会自动回退。
- 新增「图库」页：列出所有带正文图的记录，一眼看到图片库的酒馆内路径与磁盘路径（桌面端为 `<安装目录>/data/default-user/user/images/<子目录>/`，安卓为 `/sdcard/Android/data/com.tauritavern.client/data/default-user/user/images/<子目录>/`），可复制路径、点卡看图片墙。
- 「图库」页带「补存已有卡的图」：已经导入过的卡不用重导，逐张读卡把还挂着外链的图下载进本地库，再把新地址写回卡里。
- 手机端可用性：下载图片走「直连 → wsrv.nl 图床代理 → 宿主 /proxy」三条通道，任一条能读到字节就成，不依赖桌面独有的 Tauri 能力；路径展示会自动识别安卓数据目录，图片墙用自适应网格，复制有 textarea 兜底。
- 设置页新增「导入时把正文插图存到本地图片库」开关（默认开）与「图片库子目录」输入框；子目录会过滤非法字符，避免写出界。
- 蜜丝来源映射版本升到 1.6.4：已有卡片在「检查更新 / 重新导入」时会按新规则重写一遍，顺带把图片落到本地库。

## 1.6.3

- 正文插图不再丢：导入时从 description / 开场白里的 `<img src>`、`data-src`、`srcset`、`background-image:url()` 和 Markdown `![]()` 抽出图片地址，正文原位保留 Markdown，清单另外写进卡内 `extensions.missai.images`（最多 40 条，只存 http(s) 地址，不含 data: 内嵌图）。
- 新增「图片」查看入口：记录行出现「图 N」徽标和「图片 N」按钮，弹层里网格预览全部插图，点图看大图，支持复制单条 / 全部链接、打开原站；图裂会先自动走宿主 `/proxy` 再试一次，仍失败则标记破图。
- 无 `<script>` 的静态图文面板（纯 HTML 拼图那种）改为「正文文字 + Markdown 图片」，不再整段落进 first_mes 被当纯文本转义导致看不到图。
- 取详情改成三段重试（自动 → 宿主 `/proxy` → 直连，间隔 600 / 1500ms），取回 description 最长的一份，>=400 字符提前收工：修掉手机端偶尔只拿到列表级内容、正文图全丢的问题。
- 记 `imgCount` / `inlineImages`（内嵌 data URI 张数）到映射元信息和记录快照，便于判断卡里有没有图。
- 蜜丝来源映射版本升到 1.6.3：老卡在「检测更新 / 批量导入」时会按新规则重写一遍，补上图片清单。

## 1.6.2

- 布局重排：浏览页和记录页的「筛选 / 搜索 / 批量操作 / 翻页条」固定在抽屉顶部，卡片列表单独占一块区域滚动，往上滑时上面的按钮不再跟着滚走。
- 删掉列表下方的翻页条：翻页只留顶部一条，始终可见；翻页条同时显示「第 x / y 页 · 共 n 张」。
- 翻页条去掉「跳到第几页」输入和跳转按钮，460px 宽的抽屉里不会再折成两行。
- 翻页、换来源、重新搜索时列表自动回到顶部，不会停在上一页的滚动位置。
- 记录页的「导出 / 导入 / 清空」按钮移入列表滚动区末尾，不再固定占底部空间；设置页仍是整页滚动。

## 1.6.1

- 修“同一张动图卡被导入两次、单帧卡和动图卡共存”：
  - APNG 编码提速：抽帧上限从 120 降到 40、边长压到 512，每编几帧让出一次主线程（`yieldToUi`）。编码时间从几分钟降到几秒，宿主不会在中途先落一张单帧卡。
  - APNG 编码结果按头像 URL 缓存 30 分钟（`APNG_CACHE`），失败结果也缓存，重试不再重算。
  - 批量导入默认 3 路并发会同时编 3 张动图，手机内存吃紧、编码容易失败。APNG 编码改为串行队列（`withApngLock`），一张编完再编下一张。
  - 卡一落库就登记进前端角色列表（`registerCharCache` / `syncCtxChar`），后续校验失败也不会让它在重试时被当成“新卡”再建一张。
  - 建卡结果校验失败且**删不掉**半成品时，不再重建第二张，直接返回库里那张（同名双卡比内容校验没过更难收拾）。
  - `importOne()` 的失败分支加“认领”：报错前先按卡名/指纹在库里找回，找得到就按成功登记，断点续传不会把已建的卡再导一遍。
  - 断点续传（`resumeJob`）重试前先 `claimJobItem()` 确认这张是不是上次已经导进去了。
  - 导入成功后 `dedupeSameNameCards()` 会清掉本次会话里多出来的同名、同内容、无聊天的副本，只留刚导入的这张（用户原有的卡和带聊天的卡一律不动）。
- 动图头像仍走 `/api/characters/import`（chunk 级替换，保留 `acTL` / `fcTL` / `fdAT`），`create` / `edit` 会把多帧压成单帧。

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












