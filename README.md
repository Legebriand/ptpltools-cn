

<div align="center">

<img src="server/data/ui/app-192.png" alt="星布谷地 本地抓包助手" width="140" height="140" />

# 星布谷地 · 本地抓包助手

**简体中文**

《星布谷地》（Petit Planet）纯本地封包雷达与自动化小助手（ptpltools 国服 / 多区服增强分支）

[![Stars](https://img.shields.io/github/stars/Legebriand/ptpltools-cn?color=d6a24a)](https://github.com/Legebriand/ptpltools-cn/stargazers)
[![平台](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-237483)](https://github.com/Legebriand/ptpltools-cn)
[![运行环境](https://img.shields.io/badge/Node.js-内置运行时%20·%20零第三方依赖-2f7d57)](https://github.com/Legebriand/ptpltools-cn)
[![区服](https://img.shields.io/badge/区服-国服%20CN%20·%20NA%20·%20EU%20·%20Asia%20·%20港澳台-4a9f76)](https://github.com/Legebriand/ptpltools-cn)
[![边界](https://img.shields.io/badge/网络-纯本地运行%20·%20仅监听%20127.0.0.1-54665e)](https://github.com/Legebriand/ptpltools-cn)

基于本机 UDP 封包抓取与协议解析，覆盖实时生物雷达、自适应自动捕捉、砍树挖矿瞬移采集、自动料理与进食、12 来源每日领奖、飞流星/漂流星事件与密钥热管理。

Fork 自 [ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools) · 纯 Node.js 内置模块 · WinDivert 封包捕获 · 游戏术语参照 [MaaPetit](https://github.com/architect9331/MaaPetit)

[打开本地仪表盘](http://127.0.0.1:8787/) · [快速开始](#快速开始) · [功能一览](#功能一览) · [每日领奖](#每日领奖来源对照) · [配置说明](#配置说明) · [故障排查](#故障排查)

</div>

> [!CAUTION]
>
> 本项目基于 [ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools) 修改，仅供个人学习与技术研究使用，与游戏官方无任何关联。

## 免责声明与风险提示

> [!NOTE]
>
> 本工具在本机通过 WinDivert 抓取并解密游戏自身的 UDP 封包，通过回放或构造协议请求实现自动化，**不向游戏进程注入代码、不修改游戏文件**。核心作弊逻辑基于网络数据包；部分区服按上游方式一次性读取 4096 字节 XOR 密钥表，国服（China）因进程内存保护改为从流量自动推导会话密钥 K0。

1. **用途声明**：本项目仅用于个人学习网络协议分析与自动化技术，属于非营利性的开源学习工具，请勿用于商业盈利或任何非法用途。
2. **版权归属**：游戏名称、图标与文本素材的著作权均归游戏开发商与运营商所有。本项目与《星布谷地》官方运营团队没有任何隶属关系。
3. **完全免费**：本项目在 GitHub 免费公开。若你付费购买了本工具的打包或整合版本，请立即向商家申请退款。
4. **风险自担**：请遵守《星布谷地》用户协议与相关法律法规。因使用本工具导致的账号异常、功能限制、收益追缴、封禁或物品误耗等风险，均由使用者自行承担。

> [!CAUTION]
>
> 「不注入代码、不改游戏文件」**不等于**运营方许可。游戏官方仍可能依据用户协议与反外挂规则采取限制或封禁措施。官方条款可参考：国服 [《用户协议》](https://planet.mihoyo.com/terms/user) / [《隐私政策》](https://planet.mihoyo.com/terms/privacy) ｜ 国际服 [《用户协议》](https://planet.hoyoverse.com/en-us/terms/user) / [《隐私政策》](https://planet.hoyoverse.com/en-us/terms/privacy)。

## 运行环境与获取

- **系统要求**：Windows 10 / 11（64 位），已安装《星布谷地》并能正常登录游戏。
- **无需环境配置**：已内置 `runtime\node.exe`（Node.js 26），纯原生 ESM，零第三方 npm 依赖。
- **获取方式**：直接下载本仓库 ZIP 完整解压，或执行 `git clone https://github.com/Legebriand/ptpltools-cn.git`。**请完整解压整个文件夹后再运行**，不要只把 `.cmd` 单独拷出来。
- **权限要求**：启动时需要管理员权限（UAC），供 WinDivert 网络抓包驱动挂载使用。

## 快速开始

1. **解压文件夹**：放到任意普通目录（例如 `C:\PetitPlanet-Tool`），避免放在需要特殊权限的系统目录深处。
2. **启动本工具**：双击 `Start-PetitPlanet.cmd` 并同意 UAC 提示。
   - 首次运行会提示选择游戏服务器区服：

     | 选项 | 区服 | 时区 | 覆盖范围 |
     | --- | --- | --- | --- |
     | 1 | America | EST / UTC-5 | 北美、中美、南美 |
     | 2 | Europe | CET / UTC+1 | 英国、欧洲及周边地区 |
     | 3 | Asia | SGT / CST / UTC+8 | 东亚、东南亚、南亚、大洋洲 |
     | 4 | TW, HK, MO | TST / HKT / UTC+8 | 台湾、香港、澳门 |
     | 5 | **China (CN)** | CST / UTC+8 | **中国大陆国服**（从 cmd 102 密钥下发包推导 K0） |

   - 选择保存在 `client-config.json` 的 `region` 字段中，之后不再询问（删掉该字段即可重选）。国服玩家请选 `5` 或直接用环境变量 `PP_REGION=cn`。
   - 启动器会自动拉起本地中继、网页仪表盘和 WinDivert 代理：

     | 服务 | 地址 |
     | --- | --- |
     | 网页仪表盘 | `http://127.0.0.1:8787/`（自动打开浏览器） |
     | 本地中继（relay） | `127.0.0.1:9443` |

3. **启动游戏**：运行《星布谷地》（进程名 `PetitPlanet`）。若游戏先于工具启动，进游戏后请**切换一次场景**以抓到新的场景包。
4. **确认状态**：网页顶部状态胶囊显示「每秒自动刷新」即已就绪。页面是**简体中文暖色纸感界面**，保留原版配色与图标。

> [!TIP]
>
> 国服密钥通过登录时的 `cmd 102` 流量推导，因此**国服强烈建议先启动本工具、再登录游戏**。启动后服务日志在两个**保持可见的控制台窗口**（`PetitPlanet-Relay` / `PetitPlanet-Proxy`）中实时滚动，主控制窗口不再自动关闭，**按 S 一键停止全部服务并退出，按 R 重启全部服务，按 Q 仅关控制窗口保留后台运行**。也可运行 `Start-PetitPlanet.cmd stop` 或双击 `Stop-PetitPlanet.cmd` 停服（两者共用同一份完整停服逻辑，含 `windivert-pipe` 清理）。

## 功能一览

- 🧭 **仪表盘分组页签与聚焦栏布局**：左侧为分组页签导航（自动化 / 角色 / 世界 / 系统），「自动刷新场景」卡放在顶部「星布谷地 · 本地中继」框架右端（与品牌框等高拉宽），右侧聚焦栏固定放「自动进食 / 实时生物 / 捕捉记录」三张卡。左导航中的「路线」「换装」「镜头与世界」「建造」当前为无实际功能的占位标签，入口已隐藏（保留内部页签键与面板 DOM；若本地记忆页签指向隐藏项会自动回到默认「采集」页）。
- 🛰️ **独立「生物雷达」页（原「透视 ESP」，内部键仍为 `esp`）**：采用 migu 风格竖向排布——紧凑筛选（名称搜索 / 品质按钮 / 显示鱼类 / 区域下拉）、三态排序统计胶囊（稀有度 / 数量 / 名称）、选中信息+同排操作横条、全宽 560px 大画布、固定列宽列表（行内「定位」「捕捉」复用 `/api/capture`）与底部状态栏。地图为**固定坐标平面投影**（`+x` 向右、`+z` 向上，与游戏 WorldGrid 朝向一致；已删除随视角旋转开关、跟随玩家居中和同心距离圆环，BTID 色块按左闭右开格边界零偏移对齐），衬底来自本地 `BlockTerrainInfo` 分层地块色块（沙滩/开阔地/农田/陡崖/河岸等）叠加 `Navmesh` 多边形网格（接口 `GET /api/radar-basemap` 按场景缓存，前端离屏烘焙渲染），支持全地形自由拖拽平移、滚轮缩放、「回到玩家」/双击一次性定位到玩家当前位置与玩家朝向箭头（镜头不锁定跟随玩家）；切到本页自动隐藏右侧三张聚焦卡并让面板铺满全宽。详情栏也可「手动捕捉」或点「传送到位置 / 返回原位」——**注意：该位置上报（`cmd 150`）当前在实机不会让游戏角色真正移动（代码已标 FIXME 待换协议），按钮仅为后续修复保留。**
- 🍽️ **自动进食与自动浇水/自动拾花直连升级**：自动进食支持快捷栏耗尽后自动挑背包基础强度最高的食物、金/可食食材保护开关及互斥「固定料理」模式；自动浇水走协议直连（使用官方 `sceneConfigId` 与 `1619/3601`），跟踪 `CropPlantInfo (f42)` 与 `FlowerEntityInfo`，带 120m 搜索范围与 6 目标上限，找不到可浇节点时退避并用 `5026` 静默重同步，另带可选「自动拾花」（`2614/992/125/990` 流程、`987` 确认与混合星级保护）。
- 🎁 **每日领奖直连内置与采集页重构**：每日领奖改为官方协议直连内置来源（去掉采样学习与遗忘样本按钮，默认勾选全部来源并默认选中抽奖轮）；「采集」页重组为象限卡片，陨星挖掘拆为独立 `914/915` 任务且目标修正为土堆 `Dirt Mound 10202`，新增季节雪堆清扫采集（`4325/4326`），并支持识别 `dropped_player_uid (f48)` 的玩家掉落物。
- 🎯 **自适应自动捕捉与优先级**：手动抓一只生物学会请求模板后，按服务器限速自动收紧间隔、提高并发；支持鱼类、赶海生物与昆虫，可选「跳过普通品质」（只跳过稀有度为普通的物种，与个体体型星级无关）。「捕捉优先级」可选**距离最近 / 优先鱼王 / 稀有度优先 / 新物种优先**，服务端 `callLimitMap`（cmd `22`）会约束实际并发上限，页面同时显示用户设置的并发与生效并发。返回码 `145`（力气为 0）时自动停捕保护。
- 🪓 **砍树挖矿与瞬移采集**：默认采用 [Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) 风格 `auto_seek` 瞬移靠近采集并自动拾取掉落（斧头 `796`、镐斧 `796`，陨星矿 `39009` 自动切铲子 `5628`）；默认每棵砍 4 刀、每矿挖 6 刀，支持「仅挖陨星矿」与纯就近手动模式，结束自动还原位置。
- 🌠 **流星事件**：独立开关自动捕捉「飞流星」（捕虫网 `236` / cmd `125`，0.45s/2 次节奏与目标退避）与拾取「漂流星」（cmd `943` / `0x03af`）。
  - **漂流星自动瞬移（默认开启，可单独关闭）**：关闭「自动瞬移」时保持旧的 0.30s/3 次原地拾取；开启时，距当前位置 ≤ `4m`（`pickRangeM`）的漂流星原地拾取，超出 `4m` 但在作用范围（默认 `120m`）内的目标按 `auto_seek` 方式上报位置（cmd `150`）站到目标约 `2m` 站位（`standoff`），等待 `settleMs`（默认 `400ms`）站稳后再发 `943`（每颗间隔 `300ms`）；当前站位附近捡完后会链式瞬移向作用范围内下一颗，范围内没有可拾目标并空闲 `4s`（`idleRestoreMs`）后自动上报还原到本次瞬移前的**真实玩家起点坐标**（连续多颗也只回最初起点）。
  - **安全互斥**：关闭「拾取漂流星」或关闭「自动瞬移」会立即还原原点；瞬移后玩家手动走位（客户端真实 `cmd 150`）会立即取消瞬移锚点且**不会拉回旧坐标**；砍树/挖矿任务运行或场景加载时暂停漂流星瞬移（不触碰 `toolJob.serverPos`，只复用位置帧构造器）；`POST /api/star-events` 支持可选布尔 `pickTeleport`，省略该字段时保持当前设置。
- 🐚 **贝壳与珊瑚采集（943 拾取 + 可选赶海钳抓海岸生物，参考 Photon 2.6.3）**：独立卡片「贝壳与珊瑚采集」，采集 **贝壳 `42014–42016`** 与 **珊瑚枝 `42017–42018`**（`entityType=22`、`kind="shell"`），可分别勾选子项。
  - **贝壳/珊瑚本身永远用拾取协议，不用 `992` 前缀、不消耗体力**：单目标用 `cmd 943`（`f1=目标 guid, f3=玩家 guid`）。11:15:03 国服客户端手动单捡贝壳实包已核对：客户端也只发一个 `943`（hex `08edf90218e1bdc7cb8180808010`，与回放逐字节一致），36ms 后 `5017` 移除 + `1631` 入包 `30050` 碎贝壳。
  - **贝壳单捡与通用 `990` 批量拾取**：贝壳/珊瑚因刷点间距限制，已改为始终逐个 `943` 单捡（移除贝壳合并 `990` 及对应批量开关）；而砍树/挖矿掉落、蘑菇杂草、杂项掉落与浇水自动拾花的合并拾取仍走原生 `cmd 990`（`f1` packed varint guid 列表），每包上限统一收紧为最多 **6 个**目标，相关卡片均保留「批量拾取」开关（默认开启）与 `991` 确认对账。
  - **赶海钳模式（勾选「赶海钳」后开启，对应内部 `catchSea`，默认关）**：贝壳/珊瑚继续用 `943` 拾取，同时追踪作用范围内 `creatures` 表中 `kind="shore"` / `entityType=26` 的**海岸生物**（海胆/螃蟹/寄居蟹/对虾/海葵/龙虾/螺等 `43xxx`，即 Photon 里处理采集后刷出海产的那套用途），对它们用 `petit-pro` 验证过的钳子短包 **`cmd 125, f2=520`**（`f1=玩家 guid, f3=海岸生物 guid, f11=1, f14={889,441,1}`，消耗体力，服务端按 `f2` 选工具、不要求改客户端手持）进行抓取，超距同样通过瞬移站位靠近。移动中的海岸生物每次按实时坐标重选。
  - **分开统计与体力保护**：`picked` 只记贝壳/珊瑚拾取成功（`5017` 移除或 `944 ret 0` 确认、`confirmed` 防双计）；`seaCaught` / `seaAttempts` 只记海岸生物抓取成功（`124 ret 0` 或 `5017` 移除确认）与出钳次数。`124` 回包按目标 `objGuid`（`f4`）优先精确匹配，不吞自动捕捉回包；`retcode 145`（体力 0）**只暂停钳子抓海岸生物**，贝壳/珊瑚的 `943` 拾取照常继续（界面显示「体力 0：抓生物暂停，拾取继续」），`autoEat` 补回体力后自动恢复抓生物。`944` 被拒退避、超时退避统一作用于合并候选池。
  - **瞬移与站位（默认开启，可关闭改为原地采集）**：以真实玩家坐标为中心、在作用范围（默认 `120m`）内选目标；`4m`（`gatherRangeM`）内原地拾取/出钳，超出则上报位置（`cmd 150`）站到目标旁 `1.6m`（`standoff`）站位，站稳 `350ms`（`seek_settle_ms`）后按 `0.45s` 一批、每批最多 2 个目标执行。重试退避 `1.4s` 起指数退避（封顶 `30s`），重选冷却 `4s`。空闲 `4s` 还原真实起点；手动关闭或玩家手动走位立即取消锚点（关闭时还原，走位不拉回）；砍/挖矿、场景加载、场景重同步时暂停并还原/清锚点；不修改 `toolJob.serverPos`。参数保存在 `state-cache.json`。另修复多人同岛场景下他人 UID 误判换账号的问题：他人进出岛/动作携带的 UID（`8967`/`10337`）仅在尚未学到 `playerUid` 时兜底学习，已识别本机 `playerUid` 后绝不覆盖，避免误触发 `setPlayerUid` 清空 `playerGuid`/`gatherNodes`/缓存背包导致回放停摆，`POST /api/shell-gather` 接受 `catchSea` 等参数。
- 🍄 **蘑菇与杂草（复刻客户端真包 992→943，可瞬移靠近，不耗体力）**：卡片「蘑菇与杂草」同时支持两类目标，可分别勾选「采蘑菇」（默认开）与「采杂草（不耗体力）」（默认开）。
  - **蘑菇目标（`type=69`）**：香菇 `50130`、金针菇 `50131`、平菇 `50132`、杏鲍菇 `50138`、鸡枞菌 `50139`；竹笋 `30268` 需砍/摇竹子，不纳入。
  - **杂草目标（严格 `type=3` 植株）**：`50000`（杂草）、`50107–50110`（杂草株）、`50111–50124`（普通杂草）、`50263–50266`（杂草株）及 **黄杂草株 `50276–50279`**、**蓝杂草株 `50280–50283`** 共 **31 个 configId**（实测当前星球上的地面杂草即为 `50276` 黄杂草株、`type=3`，产出材料 `50000`；Photon ESP 的层级 Tag 号属游戏内存分类句柄，网络 `EntityData` 不下发，网络侧对应 `configId` + `type` 判定）；要求 `entityType === 3` 且非玩家丢弃物，**不会误捡地上 `type=8` 的杂草材料掉落物或其它植物**（如伴生草 `50129`、粟杂草 `54000–54003`）。杂草真机验证（11:11:06）走与蘑菇**完全相同的 `992`（`f2=31, f3=964550612`）→ 约 300ms 后 `943`** 协议，入包 `50000`（堆叠 59→60），全程无 `3403` 体力消耗。
  - **分项统计与防双计**：内部仅记录 `mushroomPicked` 与 `weedPicked`（`pend` 条目带目标 `configId`，`5017` 移除或 `944 ret 0` 确认时按 `confirmed` 标记只计一次），`picked` 由两者相加派生；界面同时显示「已采：蘑菇 X · 杂草 Y」与场上两者实时数量。参数（含 `includeMushrooms/includeWeeds`）保存在 `state-cache.json`，`POST /api/mushroom-gather` 做布尔/数值边界校验。
  - **瞬移与安全**：开启「自动瞬移靠近」（默认开）时，超出 `4m`（`gatherRangeM`）的目标瞬移到旁 `1.6m` 站位、站稳 `350ms` 后采集，站位锚定期间按**距当前站位最近**就近链式清扫（限制在真实玩家 `rangeM` 内）；范围空闲 `4s` 还原真实起点；手动走位立即取消锚点不拉回；砍/挖矿、场景加载及贝壳瞬移锚定期间自动让位。
- 🧭 **砍树 / 挖矿 / 漂流星瞬移改为 Photon 式就近链式（`auto_seek`）**：此前上游 `toolJob` 在启动时按距玩家起点的曼哈顿距离固化目标数组再顺序遍历，容易出现「先跳起点东侧再折返起点西侧」的跨原点来回跳；现改为在**未处理的目标中按距当前站位（`toolJob.serverPos`）欧氏距离最近**动态选下一个（漂流星 `anchored` 阶段同样按当前站位选最近下一颗），与蘑菇、贝壳、杂项掉落卡统一为 Photon `auto_seek` 的局部最近邻清扫风格。保留原有安全契约：每个目标每轮最多处理一次（`doneGuids` 跟踪）、冷却/`seek_cd` 跳过与超距跳过计数语义不变、`planned`/`targetsTotal` 显示保持初始计划数、超 `rangeM`（以真实玩家为圆心）不越界。
- ✨ **焕彩/炫彩维度与金边鱼影彻底分离（字段与实机双重确认）**：
  - 结论：`EntityData.f46`（官方 `color_id`，实测 `color_id=1`）是**焕彩/炫彩个体**标记，入包后对应 `Item.color_variant_id`；`f61`（官方 `is_fish_king`）是**金边鱼影**标记（水面金圈特殊鱼影，易出金/紫品质但本身不一定是焕彩）。本仓库 `capture-evidence.jsonl` 中也独立存在 `rarity=1` 物种带 `colorId=1` 且 `f61` 为空的记录，与土山雷达实机钓出“焕彩个体”记录交叉吻合。
  - 自动捕捉：优先级新增「优先焕彩」（`priority: "shiny"`），新增「不抓焕彩(保留)」与「只抓焕彩」独立筛选（与稀有度、跳过普通品质互不干扰）；生物表格名称行对 `colorId>0` 显示粉色「✨焕彩」标签并在稀有度筛选器新增「焕彩（炫彩）」快捷过滤。
  - 出现提示音（Web Audio 合成提示音，无需外部音频文件）：「焕彩出现时响铃」和「金边/金品质响铃」**默认全部关闭**；设置存 `localStorage`；首次快照或换场景只登记已知 guid 不响（防进图或重同步时炸响一片）。
- 🎒 **1634（`PlayerAllBagsNotify`）全量背包快照支持**：按官方 proto 解 `bagInfoList -> itemManager -> itemList`（支持 `ZSTD` 压缩正文），GUID 优先取 `f5` 再 `f2`、数量取 `f4`（忽略物品种类常量 `f19`）、记录 `f20 color_variant_id`；**只有 `bagManagerType (f2) == 1` 才全量替换背包，`== 2`（仅容量下发）绝不清空现有物品**。快照状态 `bagFull` 同步到 `snapshot()` 与自动烹饪状态，自动吃/煮/卖进图即可拿到完整堆叠 GUID。
- 🎣 **自动捕捉按类别匹配工具参数、免手动模板与细分回执处理**：
  - `autoToolMatch`（默认开）：`125` 直接按目标类别带匹配的工具配置 ID（鱼竿 `160`、捕虫网 `236`、赶海钳 `520`）、`f11=1` 和真包验证过的类别专属 `f14` 三元组（鱼/赶海 `(888,400,1)`、昆虫 `(889,441,1)`），不再要求先手动抓一只学 `attackTemplate`（关闭 `autoToolMatch` 可回退旧模板模式）。同时过滤非可捕装饰实体 `50284`（测试浮萍）和 `81010000–81019999`（鱼群装饰）。
  - `autoEquipTool`（可选开关，默认关）：开启后当目标所需工具类别与当前装备不一致时，先发 `122`（`f2=工具configId`）切工具并等待 350ms 就位再发 `125`；同时从客户端手动 `122/125` 学习当前装备工具类别。
  - 回执细分：`retcode 145`（体力耗尽）不再拉黑目标；若开着自动进食则保留自动捕捉开关、短停 4 秒让自动进食补体力后自动续抓（没开自动进食则保持原有关闭保护）；新增 `retcode 146`（切场景/教程忙碌）识别——不计失败次数、不拉黑目标，1.2 秒后自动重试。
- 🍳 **官方槽位表 + 最小费用最大流（MCMF）烹饪凑料**：
  - 新增 `server/data/cook-official.json` 与纯函数规划器 `server/src/cook-flow.js`：导入官方提取的 **153 个完整槽位配方（421 个槽位）与 616 种食材标签/价格表**（匹配按 `accepts` 标签 OR 语义 + `slotQuality` 映射 `minQuality` 判定，不用只列最便宜前 5 名的 `cheapestIds` 截断列表）。
  - 选料算法用 SPFA 最小费用最大流（`源点 -> 槽位 -> (份,堆叠) -> 堆叠容量 -> 汇点`）：同一份菜绝不重复用同一个堆叠 GUID、每堆叠总用量不超背包数量、边成本 `价格*16+品质` 保证优先消耗便宜低品质食材；重叠槽位自动错开（测试实测“槽1水果/鲜花+槽2鲜花，包里1便宜花+1贵水果”贪心必败场景正确分配水果到槽1、鲜花留槽2），并预先算出「当前食材最多可做 N 份」（1–5 份协议单包上限）。
  - 食材保护：始终保护焕彩物品（`colorVariantId>0`）；额外支持可选「保护紫/金物种」「保护3★食材」及自定义保留 `configId` 列表；服务端返回 `601/609/15032` 时自动把本次堆叠 GUID 加入 60 秒失效冷却，立即重排其他堆叠不原地死磕。
  - 接入「官方配方快捷烹饪」面板（自动料理卡片内）：直接按 `recipeId`（不强求出现在 `food-catalog`）从场景自动识别的烹饪台 `10261`（也支持手动指定 `stoveGuid`）发 `3935` 远程烹饪，按钮「算可做份数」调 `/api/cook-preview` 预览、「立即做一锅」调 `/api/cook-anywhere`；相关 HTTP 接口带严格参数边界校验（非法参数 HTTP 400）。
- 🏔️ **本地地形缓存（BTID / NVDB）只读集成：瞬移贴真实地面高度 + 生物表格区域标签与高差**（参照 MaaPetit `agent/navigation/game_cache.py` 已验证格式，纯只读解析、不碰游戏内存、不写游戏目录、不依赖 numpy）：
  - 新增 `server/src/terrain-cache.js`：解析 `%USERPROFILE%/AppData/LocalLow/miHoYo/星布谷地`（或 `MAAPETIT_GAME_CACHE_ROOT`）下 `BlockTerrainInfo/Uid_*/{scene}_{map_id}_{layer}.bin`（`BTID` v2）和 `Navmesh/Uid_*/navmesh_{scene}_{map_id}_{hash}.nav`（`NVDB` / `VAND` v16，`kind==0` 的 3–6 边多边形）。自动按当前场景的 `scene_id`（`SceneBaseData.f1`）与 `map_id = resource_id`（`SceneBaseData.f3`）匹配缓存集（同键 navmesh 多份 hash 取 mtime 最新），文件变更超过 5s 检查间隔才重读（内置 6m 空间哈希桶索引：约 1.1 万个多边形解析与建索引耗时数十毫秒级，单次地面高度查询约 1.1μs）。高度采用多边形最小二乘平面 `y = a*x + b*z + c`（夹在 `[minY, maxY]` 内）并取包含点的最高面（与 MaaPetit 上下层平台叠加规则一致）；图层掩码按区块中心 `gx = round(x/0.6 + 416)`、`gz = round(z/0.6 + 208)` 查询（已抽样与 MaaPetit 掩码矩阵逐点对拍一致）。
  - **瞬移落点 `y` 贴地（防掉进虚空/埋进高台/半空未落地就采集）**：修正上游 `jobTeleport` 及贝壳/蘑菇/杂项掉落/漂流星 `*ReportPos` 原先固定沿用 `playerPos.y` 或目标 `y=0` 的缺陷——只要当前场景有地形缓存且站位 `(x,z)` 能查到导航面高度，去程瞬移 `150` 的 `PosF.y` 就用 `地面高度 + 0.15m`；查不到则完全回退原有逻辑。**所有还原原点（`*RestoreOrigin`）显式关闭贴地覆盖，严格保留玩家原始真实坐标 `y`**。
  - **生物地形区域标签与高差（已迁移展示位置）**：实时生物列表与生物雷达区域筛选沿用图层主标签优先级 `陡崖 > 赶海海面 > 河岸 > 沙滩 > 农田 > 钓鱼区 > 开阔地` 与中文区域标签；「赶海海面」（`SeaCatchingArea`）仅作区域标签展示，不当作不可走区过滤鱼/螃蟹。旧的「9 列 ESP 表格」已重做为左侧「生物雷达」独立平面地图页（见上方「独立『生物雷达』页」条目）。
  - **安全降级与测试隔离**：没有本地缓存文件、只加载到部分图层（如某些地图只有 `navmesh` 没有 `BTID`）、或缓存文件损坏时全部安静回退为 `null` 与原逻辑，不影响任何主功能。单元测试默认 `terrainCacheRoot: null` 完全隔离；另有本机真实缓存集成测试（无本地缓存时自动 skip）校验地面高度、7 类图层与区域中文标签；多边形总数会随客户端缓存重写小幅浮动，因此只断言合理区间而不写死单一数值。
- 🧪 **上游 `3d64c90` 代码权威评审与协议对齐（以 `1F1FC/PetitPlanetServer` 官方核验 proto/实现为准，非推测改动）**：
  - **修正 `deep.js` 64 位 varint 浮点精度丢失（上游原生 bug，实测证实）**：上游 `parseDeep` 的 `readVarint` 用 JS `Number` 浮点累加，超过 `2^53` 的值被静默四舍五入（例如 64 位玩家 GUID 实测读偏 `+96`；本地 2,160 条真实抓包切片中 27,131 个 varint 有 1,967 个值不精确）。现改为全链路 `BigInt` 精确累加并给 wire-0 条目写入 `big`（修复上游 `bigOf` 读取了从未被赋值的 `entry.big` 这一未完成实现）；`numOf` 对超出安全整数范围的值返回精确十进制字符串（与 `proto.js` 惯例一致），负数按补码归一为精确整数；`varintBigOf` 直接返回精确 `big`。`varintFieldBig` 同步改为精确 BigInt 与长度边界校验。
  - **补齐 `deep.js` 与 `rawFields` 的 protobuf 字段号上限（`2^29-1 = 536870911`）与解析边界**：上游 `deep.js` 漏了 `proto.js` 中已有的最大字段号检查，实测在误解析字节串时产出过 `field_290020912063840260` 这类非法巨型字段号；`decoder.js` 内部 `rawFields` 原先复用同一计数器做浮点 varint 扫描，现统一用精确 `readVarintBig` 重写并严格校验 wire 长度边界。
  - **清理上游孤儿死文件 `server/src/pb.js`**：全仓库 0 处 import 或路径引用，且是与 `deep.js` 重复的旧版拷贝（带同样的浮点 varint 缺陷），已移除避免误引用。
  - **修正 `schema.js` packed 标量解码混淆**：上游 `decodeSchema` 把 packed `rv`（varint）、`rd`（packed double）、`rf`（packed float）合并进同一个 `readVarint` 循环；接入全量官方描述表后 packed double/float 会被错解为 varint 数字。现拆开为 varint 循环 / 8 字节 `readDoubleLE` / 4 字节 `readFloatLE` 独立解码。
  - **`KcpStream` 分片链连续性保护（对齐 `PetitPlanetServer/server/kcp_transport.py` 的 `expected_fragment` 与 `MAX_FRAGMENTS=128`）**：原实现仅按 `frg>0` 攒片段、见 `frg==0` 就拼接，断链残片可能被拼进下一条完整消息；现严格跟踪 `expectedFrg` 递减序列，遇到跳号立即丢弃不完整残片并干净接收后续独立消息（计入 `stats.fragmentDrops`），并忽略 `frg >= 128` 的非法 PUSH 片段。改动仅在解码器的 `KcpStream` 消费侧，`parseSegments` 与 relay 转发行为不变。
  - **中继出口 UDP 绑定防自循环加固（修正违反自身约定的回退分支）**：`local-proxy.js` 的 WinDivert 过滤器只排除源端口 `40000–40099`（`relay.js` HELP 亦声明必须落在该区间），但上游 `getUdp` 在绑定失败时回退 `bindAt(0)` 随机端口，一旦 40000 被占就会触发中继包被代理二次抓取的 c2s 自循环。新增 `udpBindCandidates` 严格在 `40000–40099` 内依次尝试，全部失败则明确报错并允许下次重试，绝不绑定区间外端口。
  - **按官方 `retcode.proto`（1,830 项）核对返回码并修正文案术语**：`retcode.proto` 证实 `43=RET_PROTO_FREQ_LIMIT`、`145=RET_PLAYER_STAMINA_NOT_ENOUGH`、`601=RET_ITEM_NOT_EXIST`（证实剔除失效食材堆叠正确）、`151=RET_PLAYER_BAG_FULL`、`179=RET_INTERACT_DISTANCE_EXCEED`、`15001/15029/15030` 均为烹饪台实体码；`146` 官方名为 **`RET_NO_PERMISSION`**（日志与 `lastError` 术语已对齐，保留对 146 短退避重试不计失败的行为不变）。上游逃逸掩码 `0x100000000401n` 精确对应 `{504, 514, 548}` = `{RET_ENTITY_NOT_EXIST, RET_ENTITY_TAKE_SLOT_NO_CHANGE, RET_SCENE_ENTITY_LOCATION_IS_NOT_FREE}`，语义成立未改动。`schema.js` 新增 `retcodeName()` 官方名查询。
  - **补充官方 `SceneBaseData.scene_id` 字段暴露（不破坏旧语义）**：真实 `5001` 抓包证实 `SceneBaseData.f1 = scene_id`（主星为 `2`）、`f3 = resource_id`（如 `10000030`），上游 `semantic.sceneId` 实际存的是 `resource_id`（`f3`）。为免破坏现有场景匹配/刷新契约，`semantic.sceneId` 保持原值不变，另增 `semantic.sceneConfigId`（= 官方 `scene_id`）供需要真实场景 ID 的场景使用；`UseItemReq.f3` 官方字段名确认为 `scene_id`（浇水参数本就从手动包学习，仅更正注释）。
  - **评审确认无需改动的部分（有权威证据背书，避免盲改）**：`cmd-names.json` 全部 1,949 条命令名与官方 `CMD_ID` 一致（0 不匹配）；`PacketHead` 字段与 `packet_head.proto` 一致；包帧格式 `45 67 | cmd u16be | headLen u16be | bodyLen u32be | … | 89 AB` 与 `MAX_BODY = 0x200000`（2 MiB，原生解析器 RVA `0x8e62860`）一致；KCP 32 字节段头 `<IIBBH5I>` 字段偏移、`conv@0 / token@4`、`frg` 递减计数与 `relay.js` 隐藏服务器分片时按 `sn` 标记并逐个替换为独立 noop 消息的处理均与 KCP 语义自洽；`shared/ip-udp.js` 的 IPv4/UDP 伪首部校验和算法（含 `checksum==0` 写 `0xffff`）经 RFC 和检验证正确（仅补了 IPv4 总包长不超过 65,535 的前置边界检查）。
- 🔒 **锁定保护（本地独立锁定清单，覆盖自动吃/煮/卖全路径）**：经核实官方 1,949 命令/3,839 消息与设置 KV，游戏内背包锁标记只存在客户端 C# 内存对象（`ItemData.isLock`/`GetItemLockStateByBagShowType`）而**不随网络背包 `Item` 或设置同步下发**，纯网络中继无法直接读取该内存标记。因此新增本地持久化保护清单：支持按物品 `configId`（整类保护）或具体堆叠 `itemGuid` 锁定，存于本地 `state-cache.json`（git 忽略、重启保留、随写随存）。自动捕捉外全部背包消耗/出售路径（自动吃包括快捷栏与严格目标/背包最佳/lastGuid 共 6 处分支、`foodsInBag` 候选池，自动烹饪新旧选料与 MCMF 候选池，自动出售队列生成时与队列弹出消费前双重检查）统一经 `bagItemIsProtected` 跳过本地锁定与焕彩物品；并补齐了出售队列原先未直接检查焕彩函数的问题（焕彩现在同样绝不进入出售队列）。页面新增「锁定保护（防误吃/误煮/误卖）」卡片：下拉选当前背包物品一键「锁此物品(整个ID)」或「只锁这一堆」、手动输 ID/GUID、点标签 `×` 单独解锁或一键清空；配套 `GET /api/bag-protection` 与 `POST /api/bag-lock`（严格参数校验）。
- 📅 **持久化每日捕获统计（渔获日报）**：新增 `server/src/daily-stats.js`，按本地日期记录 `125` 攻击次数（含手动与注入且不重复计）和雷达确认的捕获（品质分布：白/紫/金/焕彩、金边鱼影数、鱼类/昆虫/赶海分类、物种次数排行）；采用 `.tmp` + 原子重命名写入 `server/daily-stats.json`（已加入 `.git/info/exclude` 仅本地保存；单元测试默认 `dailyStatsFile: null` 隔离，绝不污染真实统计）。页面新增「每日捕获统计」卡片显示今日、累计、近 7 天概览及自选日期物种明细，并提供 `GET /api/daily?date=YYYY-MM-DD` 查询接口。
- 🛡️ **多人同岛检测升级为官方 proto 精确语义（修正 `world_id` 误报，横幅直接显示访客昵称）**：
  - 移除 `10337` 监听：官方协议中 `10337` 是 `UpdateNpcClientEntityDataReq`（NPC 客户端数据更新），其 `f2.f3` 是 `scene_index.world_id`（世界 ID）而非玩家 UID，此前会被误当成访客 UID 触发告警或误学 `playerUid`；现对 `10337` 完全忽略。
  - 进场景花名册直接读 `5001`（`SelfEnterSceneNotify -> scene_data -> player_data -> sync_data_list`）的 `PlayerSyncData`（`player_uid`、`player_guid`、`nickname`）：跳过与自身 `player_uid`/`player_guid` 匹配项，其余记为在场玩家并把昵称显示在顶部横幅；花名册玩家为 `sticky`（安静站立不因 30 秒无信号被误判离开），由 `5005`（`OthersLeaveSceneNotify`）或下一次 `5001` 花名册精确移除/重建。
  - `8967`（`ClientAuthorityBriefChangeNotify`）遍历全部 `brief_data_list`（`f2`）项（`f1 entity_guid`、`f2 authority_uid`）而非只读第一条；`authority_uid` 只作非粘性（30s 过期）辅助信号，**绝不**用于学习/覆盖 `playerUid`。
- 🧬 **本地扩展官方协议 schema 表（1,949 个命令 / 3,839 个消息，本地专用不上传）**：基于 `CNRELWin1.0.0` 官方恢复描述集 `protocols.desc`（protoc 重编译逐份核验一致）离线生成 `server/data/proto-schema-extra.json`（生成脚本 `scripts/build-local-schema.mjs`）。两者均写入 `.git/info/exclude` 只保留在本地；`schema.js` 检测到该 JSON 时合并（`CMD_MESSAGE` 由内置 25 个扩至 **1,949** 个命令，`FIELD_TABLES` 由 90 个扩至 **3,839** 个消息，内置旧字段名保留以保证 `decodeSchema` 字段名兼容，字段线类型/子消息引用以官方为准并自动修正 `Item.f2001`、`EntityData.f505/f900` 等旧误标）；文件不存在时自动回退内置子集，不影响 GitHub 精简根目录运行。实测本地 2,160 条真实抓包（95 种命令）：`messageForCmd` 覆盖从 25 种升至 **95/95（100%）**，按 `applySceneData` 方式解压 `ZSTD` 后 schema 结构校验通过率 **100%**。官方 `EntityData` 亦实锤第 61 号字段官方名为 `is_fish_king`（即金边鱼影），第 20 号 `size_scale`、第 45 号 `is_dropped_by_player` 均与本工具解码一致。
- 📚 **物品中文名完整采用 CNRELWin1.0.0 官方 `ItemCfg` + `TextMap` 成果**：`zh-names.json` 中所有 `items` 分类（5,436 个物品 ID）的名称全部以官方 `ItemCfg` 提取结果为准覆盖/补齐（新增 1,290 个原本缺失的物品名称，`zh-names.json` 由 5,081 增至 6,371；非物品类实体配置 ID 保留原名称），并新增 `server/data/item-catalog.json`（含官方名称、类型、背包分类、堆叠上限 `stack_limit`、稀有度 `rank`），`catalog.js` 新增 `itemInfo(configId)` 查询接口，生物/食物/材料的 `nameZh` 自动同步。
- 🛡️ **多人同岛自动保护（页面顶端横幅 + 风险确认弹窗，默认开启，参考 Photon `pause_nearby_player`）**：检测到同岛/场景内有其他玩家时**立刻关闭所有自动化**并还原全部瞬移位置，在页面最顶部（顶栏下方）显示红色告警横幅；再开启前必须确认风险。
  - **纯网络检测源**：`8967` 玩家实体绑定（`uid ≠ 本机 playerUid`）、`5004`（`OthersEnterSceneNotify`）他人进岛、`10337` 动作中的他人 UID 更新在场活跃时间；`5005`（`OthersLeaveSceneNotify`，`f1` = 离开玩家 UID）立即移除，`5001` 全量场景重建清空重计，外加 30s 无信号兜底过期。默认 `radiusM = 0` 表示全岛检测（`POST /api/multiplayer-guard` 支持可选 `radiusM` 0..200，与 Photon 半径模式类似）；保护开关只持久化 `enabled`/`radiusM`，**重启后 `tripped` 与放行状态默认不恢复**，不会卡死锁定。
  - **触发关闭范围**：快照当前开启项后统一关闭自动捕捉、自动采集、自动浇水、自动进食、自动烹饪、定时出售、自动刷新场景、飞流星/漂流星、贝壳与珊瑚、蘑菇与杂草、杂项掉落，中止正在运行的砍树/挖矿任务，并依次调用各瞬移模块的原点还原（`jobFinish` + 各模块 restore origin，均回真实玩家位置）。
  - **再开启双重风险确认**：① 顶部横幅「恢复自动化（需确认风险）」按钮与风险弹窗（必须勾选「我已理解风险」才能点确认）；② 触发锁定期间，页面上任何单个自动化开关/按钮尝试开启时都会被前端 `post` 包装器统一拦截并弹出同一风险弹窗；③ 服务端 `POST /api/multiplayer-guard` 强制校验 `resume: true` 必须携带 `confirmRisk: true`，否则返回 HTTP 400（`needRiskConfirm: true`）。
  - **同批放行与人员变化重触发（G.4 状态清晰）**：风险确认恢复后记录当前在场玩家 UID 集合签名 `overrideSig`——同一批玩家仍在场时不反复强关，横幅转为琥珀色「风险放行中」（提供「立即关闭所有自动化」手动急停按钮）；一旦有**新玩家加入或离开后重进导致在场 UID 集合变化**，立即重新触发全关保护。`resume` 支持 `restorePrev: true`（恢复触发前快照开关，不自动重启砍挖批次任务）或 `false`（仅解除锁定，保留用户随后单选）。
- 🪵 **杂项掉落拾取（参考 Photon `loot_on` 独立掉落循环，不耗体力）**：独立卡片「杂项掉落拾取」负责全局地面掉落（砍树残余的木材 `30104` 碎木、`30108` 原木、`30109` 竹子及其它 `category="drop"` 掉落物），与砍树/挖矿解耦。
  - **照抄 Photon `loot_on` 干净逻辑**：每 `0.30s` 一轮，在原地拾取半径（`gatherRangeM`，默认 `6.5m`，对应 Photon `loot_range_m`）内按距离从近到远取最多 **`3` 个**目标逐个发 `cmd 943`（`f1=目标 guid, f3=玩家 guid`），**不做串行单包死等锁**——一树周围掉十来个木材约 `0.6s` 就能全部发出拾取；每个目标独立 `1.3s` 起步指数退避（封顶 `30s`），以 `5017` 移除或 `944 ret 0` 确认（`confirmed` 防双计）。
  - **过滤与 `auto_seek`**：默认「跳过玩家丢弃的物品」（`ignoreDropped`，排除 `droppedByPlayer` 的丢弃物，天然木材/矿物掉落不受影响）；支持掉落关键字过滤（`filterText`，逗号/空格分隔、中英文都匹配，留空全捡，如 `碎木,原木,竹子`）；开启「自动瞬移清扫」（默认开）时，对真实玩家 `rangeM`（默认 `120m`）内远处掉落按 `1.4m` 站位（Photon `Drop` standoff）瞬移、`350ms` 站稳后由掉落循环扫空，站位间就近链式、空闲 `4s` 还原真实起点。
  - **与自动砍树协同（Photon 式并存）**：自动砍树/挖矿（`toolJob`）运行时本卡片**不抢占瞬移**，而是在砍树当前服务端站位（`toolJob.serverPos`）`6.5m` 内持续实时捡掉刚爆出的木材；砍树结束后自动接管把场上残余掉落扫干净。与其它瞬移卡片互斥让位，手动走位优先不拉回。参数保存在 `state-cache.json`（`POST /api/loot-pickup`）。
  - **砍树 `-1` 空转根因修复**：`124` 的 `retcode = -1` 在线上是补码 uint64 varint（`2^64-1`），旧代码未转有符号导致 `ret === -1` 永不成立，已砍完/不可砍的树被当普通拒绝反复重试（实测一次砍树 327 次 `-1` 拒绝、`skippedUnavailable` 为 0）。现已在 `124` 解析层统一做 `BigInt.asIntN(64)` 归一化，`-1` 正确进入 `skippedUnavailable` 长冷却跳过并继续推进任务。
- 🍳 **自动料理（自动烹饪 + 自动进食）**：灶台手动做一次菜、手动吃一次食物即可学习模板；保持常备料理库存，在**力气 ≤ 阈值**（默认 `5`）时优先吃 0–2 号便携餐格（或背包食物）与「便携餐食包」（快捷键 `Z`）；带恢复确认（3 秒 +3）与连续失败 60 秒熔断保护。面板显示食物恢复体力值、菜谱熟练度、上次出品（星级/完美/佳作/首次）与中文缺料清单。烹饪返回码 `504` 触发至少 5 秒的重试退避。
- 💰 **自动出售**：去一次格连商店或手动卖一次物品学会出售 NPC（格连）；一键按每批最多 99 只卖出全部可出售生物（含**焕彩**个体），保留作物、料理与工具，支持每 1–10 小时定时出售。参考观察到的商店收购价目（`366`）给出预估/实收金币统计，卖前回退与限速退避受共享限速保护。
- 🧭 **快速传送**：自动记录游戏内每一次真实传送点位，支持重命名、删除与一键传送。
- 📅 **每日领奖**：内置 6 个实机验证来源开箱即用，其余 6 个来源手动领一次即可自动学习模板回放，支持一键领取所选与随时停止。
- 🔍 **实时生物雷达与捕捉记录**：实时附近生物表（官方中文名 `nameZh`、类别、稀有度、星级、距离与坐标）。稀有度（普通 / 紫 / 金）与体型星级（1★–3★）是**两个独立属性**，筛选栏可分别按稀有度和星级检索，方便筛出 3★ 大体型个体逐行手动「捕捉」；鱼王行带 `♛` 标记与变体/掉落提示。捕捉记录对**焕彩**个体显示「焕彩 ✨」标记与提示音，并展示持久化收藏汇总（累计捕获、物种数、焕彩数、鱼王数、最佳稀有度）以及「新物种」「鱼王」徽标；徽标以服务端奖励包 `colorVariantId` 等权威字段判定，不伪造焕彩。
- 🔑 **密钥热管理**：会话卡片显示密钥来源与字节长度，支持热重读 `keys-key1.bin`、网页直接导入密钥（`.bin` / hex / base64 / read-key JSON）立即生效并自动开启「手动密钥锁定」。
- 🐛 **调试模式**：详细同步/封包注入决策日志、「记录所有数据包」全量 JSONL 抓包开关、一键复制与清空；关闭调试模式不会丢失已记录日志（同步镜像到 `server\debug.log`）。诊断栏与调试日志导出同时包含协议字段漂移（protocol drift）、shadow 解析一致性、共享限速退避与注入 schema 警告计数。

<details>
<summary>📸 看看本地仪表盘界面（简体中文 · 官方译名标签）</summary>

![星布谷地本地仪表盘：自动化、每日领奖、自动出售与快速传送](server/data/ui/readme-dashboard.png)

</details>

<details>
<summary>🧭 首次学习与各功能上手细节（展开查看）</summary>

大多数功能通过回放一次真实请求来保持与游戏协议兼容，首次使用建议按下面顺序学习：

- **自动捕捉**：游戏内手动抓一只生物 → 开启「自动捕捉」。起始间隔与流水线并发只是初值，之后按服务器限速反馈自动调节。
- **自动料理**：灶台手动烹饪一次常吃的菜（学习批量菜谱模板）+ 手动吃一次食物（学习进食请求与快捷栏）。优先直发进食请求，服务器回 `601` 时才重设 0 号格；3 秒内力气未 +3 记为未确认并换食物重试，连续 2 次未确认熔断 60 秒。自动吃按快捷栏 0–2 号格顺序挑选候选，`601` 会把该食物 GUID 临时拉黑。
- **自动出售**：去一次**格连商店**找 NPC **格连**（或手动出售一件物品）。「一键出售生物（每批 99）」只卖生物堆叠，包含焕彩个体，不动装备/工具/料理/作物。
- **快速传送**：游戏内地图传送一次，点位自动入库，之后可重命名并一键传送。
- **自动砍树 / 挖矿**：默认参数即可用；每棵 4 刀 / 每处 6 刀可按地图树矿硬度微调，勾选「自动瞬移采集」时按 `auto_seek` 参数跑图，取消勾选则只在身边 `6.5m` 内原地采集（不注入任何 `cmd 150` 位置包）。
- **隐藏的自动刷新场景 / 快速 5001 同步**：引擎仍保留可用（cmd `5026` 原地重同步场景），卡片默认隐藏且全新配置保持关闭，不会后台自行循环刷场景。

</details>

## 每日领奖来源对照

每日领奖只发送真实可构包的领取请求，逐条核对回包返回码（请求间隔 `0.35s`、模块间 `1.2s`），已被领过的奖励会被服务器自动拒掉，不会重复领取，也不会替你点击「前往」或「购买」。

| 来源键 | 卡片勾选框标签 | 协议依据与说明 | 默认状态 |
| --- | --- | --- | --- |
| `lomi` | 络米足迹 | `ClaimFootStepReward`：常驻/每日足迹与绕星球圈数奖励 | ✅ 内置已验证，勾选 |
| `mail` | 飞件箱 | `FetchAllMail` / `TakeMailAttachment`：日常飞件与系统飞件附件 | ✅ 内置已验证，勾选 |
| `express` | 星订单 | StarDash（协议 `StarExpress`）：`StarExpressClaimRiderReward` 配送能力奖励 | ✅ 内置已验证，勾选 |
| `codex` | 万象收藏 | `CodexTakeSubTypeReward`：分类与收集度里程碑奖励 | ✅ 内置已验证，勾选 |
| `market` | 星空街市 | `BazzarDailyRewardTake` / `TakeBazzarStartupReward`：每日交游与落地签到 | ✅ 内置已验证，勾选 |
| `chef` | 烹饪能力等级 | `ReceiveChefLevelReward`：烹饪能力升级奖励 | ✅ 内置已验证，勾选 |
| `act` | 活动中心 | `ActivityCenter...`：每日签到与活动进度奖励 | 手动领一次学习模板后勾选 |
| `hab` | 星球建设 | 建设等级奖励（协议 `HabitatArchitect`，手机「星球建设」应用） | 手动领一次学习模板后勾选 |
| `wheel` | 好运转盘 | 礼帽魔术大转盘奖励领取（协议 `PrizeWheel`） | 手动领一次学习模板后勾选 |
| `season` | 赛季每日任务 | 协议 `SeasonDailyMission`，支持代入当前 TrackerId 领取 | 学习模板或代入 TrackerId 后勾选 |
| `tree` | 星球树 | 星球树升级条件奖励（协议 `PlanetTree`） | 手动领一次学习模板后勾选 |
| `stall` | 摊位收款 | 摊位收益收取（协议 `StallCollectMoney`） | 手动领一次学习模板后勾选 |

> [!NOTE]
>
> 游戏日常与签到按服务器时区每日 **06:00** 刷新。学习模板由开启抓包后的真实手动请求自动记录（缓存于本地状态文件），不需要你手动填写任何包体。赛季每日任务还会自动匹配 `SeasonDailyMissionNotify` 里的 TrackerId 字段批量代入。

## 中文名称与术语说明

- **界面与物品名**：生物、料理、物品显示名来自 `server/data/zh-names.json`（5081 条 ID→中文名对照，与官方物品中文名表同源一致）。后端内部匹配保持英文 `name` 不变，前端展示中文 `nameZh`。
- **稀有度（物种品质）**：分 `普通`（`rarity=1`，普通品质）/ `紫`（`rarity=2`，紫色品质）/ `金`（`rarity=3`，金色品质）三种，是物种固定属性，与 MaaPetit `fish_rarity` 品质库（`normal` / `purple` / `gold`）的分档一致。
- **星级（个体体型）**：分 `1★` / `2★` / `3★`，取自每只生物 `EntityData` 字段 `20` 的 `sizeScale`（体型倍率，fixed64 double），按游戏 `GalleryModule.GetStarLevelBySizeScale` 规则换算：`≤3 → 1★`、`≤52 → 2★`、`>52 → 3★`。同一物种的不同个体可以有不同星级（例如普通品质的草鱼也有 3★ 大体型个体，金色品质的鱼也可能是 1★ 小体型）。「自动捕捉」里的「跳过普通品质」跳过的是 `rarity=1`（普通品质）物种；「rarest / 稀有度优先」排序和收藏汇总里的「最高稀有度」也只看物种稀有度。
- **焕彩个体**：`colorVariantId > 0` 的颜色变异特殊个体官方叫**焕彩**，与基础星级独立。
- **菜谱与槽位词**：菜谱配料槽位已按官方槽位词（贝类、海鱼、海鲜、水果类、蔬菜类、谷物类、荤菜、鲜花等）全量汉化；品质标签 `(Rare)` / `(Stellar)` 显示为官方食材品质「**特优紫** / **顶级金**」。
- **术语参考**：界面文案中的专有名词（飞件箱、星订单、星空街市、络米足迹、万象收藏、烹饪能力、力气、便携餐食包、镐斧、格连商店等）均参考游戏官方文本及 [MaaPetit](https://github.com/architect9331/MaaPetit) 公开中文术语校准。本项目与 MaaPetit 实现路线完全独立（MaaPetit 走图像识别 + 模拟键鼠，本项目走网络封包），并非其分支。

## 便携与密钥持久化说明

- 所有路径均相对于本文件夹，整目录可随意移动或拷贝到其他电脑。
- 设置、学到的模板、背包缓存、自动捕捉优先级、收藏统计与最近 100 条捕捉记录（`captureLog`）保存在 `server\state-cache.json`；**停止运行后删除该文件**即可恢复干净配置。重启中继后最近捕捉列表不再丢失。旧版本缓存缺少新字段时会按默认值兼容加载，**不会从缓存恢复生物 GUID**（生物列表始终由当前会话实时包填充）。
- 会话封包密钥缓存在 `server\keys-key1.bin`；手动密钥锁定状态保存在 `server\key-mode.json`（不改动 `client-config.json`）。
- 手动密钥锁定开启期间，代理推送的实时密钥和国服流量推导的 K0 都不会覆盖你导入的密钥；取消勾选即恢复自动流量推导。
- 同一时间只运行一个中继，启动器会先停掉旧的 relay / proxy 实例；本地 UDP 出口内部使用 `40000-40099` 端口段避免抓到自己。

## 配置说明

`client-config.json` 支持的字段（除首次选择的 `region` 和自动生成的 `token` 外通常无需改动）：

| 字段 | 说明 | 默认值 |
| --- | --- | --- |
| `gameProcess` | WinDivert 监控的游戏进程名 | `"PetitPlanet"` |
| `relayPort` | 代理与中继之间的 TCP 端口 | `9443` |
| `token` | 本地认证令牌（为空时首次启动自动生成） | 自动生成 |
| `serverHost` | 服务监听地址，请保持 `127.0.0.1` | `"127.0.0.1"` |
| `region` | 区服标识：`america` \| `europe` \| `asia` \| `tw-hk-mo` \| `china` | 首次启动询问 |

<details>
<summary>⚙️ 环境变量覆盖与密钥导入进阶用法</summary>

`Start-PetitPlanet.cmd` 支持以下环境变量（在启动前通过 `set PP_...=...` 设置）：

| 环境变量 | 作用 |
| --- | --- |
| `PP_PORT` | 中继 TCP 端口（默认 `9443`） |
| `PP_HTTP` | 仪表盘 HTTP 端口（默认 `8787`） |
| `PP_RELAY_ONLY` | 设为任意非空值时仅启动中继 + 仪表盘，不启动 WinDivert 代理 |
| `PP_SKIP_STOP` | 启动前不结束已有的 relay / proxy 进程 |
| `PP_REGION` | 预选区服（`america`/`europe`/`asia`/`tw-hk-mo`/`china` 或缩写 `na`/`eu`/`cn`/`tw/hk/mo`），适合脚本化首次启动 |

**密钥导入文件格式**（在「会话状态」卡片点击「导入密钥」选择本地文件）：
- 原始二进制 `.bin` 文件（长度需在 `16..65536` 字节之间）；
- 纯十六进制文本（hex，允许空白分隔）；
- Base64 文本；
- read-key JSON：`{ "key1": "<base64>" }`。

导入成功会立即写入 `server/keys-key1.bin` 并热应用到当前解码会话，无需重启中继。

</details>

## 协议校验、共享限速与诊断端点

- **schema 与 shadow 解析**：`server\src\schema.js` 内置反编译派生的常用消息字段表（如 125/1619/3932/3935/3936/1631/364/178/366/902/903 等）。发送特定自动请求（生物捕捉 125、进食 1619、快捷栏 3932、出售、做菜 3935）前会做 schema 校验，校验异常时回退到最近学到的原始模板并改写关键字段；通用 `injectCommand` / `injectRaw` 只记录 `injectionSchemaWarnings` 警告，**不改写你构造的请求内容**。shadow 对比和未知字段记录仅用于诊断，不会拦截或丢弃任何游戏封包。
- **共享限速 governor**：消费服务端 `cmd 22`（`callLimitMap`）与 `cmd 34`（`ProtoFreqLimitNotify`）通知，维护各命令独立退避窗口。自动捕捉、自动进食（`1619/3932`）、自动做菜（`3935/3926`）、自动出售（`178`）与场景请求遵守各自退避；砍树/挖矿工具挥砍触发的 `125` 限速仍走工具任务自己的退避分支，不抬高自动捕捉的间隔下限。
- **返回码约定**：`145` 关闭自动捕捉并记录当前力气为 0；`43` 触发捕捉间隔退避（可重试）；`601` 临时拉黑被拒食物并刷新快捷栏；`620/601` 出售被拒按不可出售跳过；`582` 给传送点加冷却并暂缓场景请求；`504` 退避做菜重试；全局 escape 类返回码视为非致命跳过，不计入对应功能失败。

<details>
<summary>🔌 常用本地 HTTP 接口补充</summary>

| 方法与路径 | 参数 | 返回 / 行为 |
| --- | --- | --- |
| `POST /api/auto-capture` | `{ enabled?, governorMs?, intervalMs?, depth?, skipOneStar?, priority? }` | `priority` 只允许 `nearest` / `fishking` / `rarest` / `unseen`；不传 `priority` 保持当前值；非法值或非布尔开关返回 400 |
| `POST /api/dev/decode`（也支持 `GET ?cmdId=&body=`） | `{ cmdId: 1..65535 整数, body: "<hex 或 base64>" }` | 只读 schema 解析，返回 `summary`、`decoded`、`fields`、`unknown`、`error`；不改写流量 |
| `GET /api/dev/protocol-drift` | 无 | 返回最近 `protocolDrift`、`rateGovernor`、`shadow` 统计与 `injectionSchemaWarnings` |

## 捕获取证文件（字段 61 含义验证中）

- `isFishKing`（`EntityData` 字段 `61`，内部兼容字段名仍保留）确认为**「金边鱼影 / 金边高品质鱼影」个体标记**：指水面外圈带金色光晕的特殊鱼影，**不是物种稀有度（金/紫/普通）也不是体型星级**——MaaPetit 官方统计把「金品质 / 紫品质 / 金边」三项并列分开计数，且真机 `captureCollection` 曾在 3 条捕获（1 金 + 2 紫）中出现 2 次 `f61=1`（含紫品质个体），与金边标记独立于品质完全吻合。自动捕捉优先级 `fishking` 显示为「优先金边鱼影」，收藏徽标显示为「金边」（界面 `value='fishking'`、`isFishKing`、`fishKingCount` 键名保持不变以兼容 API 与旧缓存）。MaaPetit 自动钓鱼「鱼影目标策略」中的「优先金边高品质鱼影」与本优先级逻辑一致（有金边优先、无金边钓普通）。（说明：MaaPetit 文档未写明金边鱼影每日固定刷新配额的具体数字。）
- 为便于直接取证，每次**自动/追踪确认捕获**（`checkCaptureConfirmed`）以及**手动捕获收到生物 `364` 奖励**（`5017` 移除后到达的 `364`，会自动关联最近移除的同种实体快照）都会往 `server\capture-evidence.jsonl` **追加一行 JSON**。每行包含：
  - `source`：`capture-confirmed` 或 `manual-364`；`configId` / `nameZh`；物种 `rarity`（1 普通 / 2 紫 / 3 金）；
  - `sizeScale` / `sizeStar`（体型原始值与 1–3 星）、`isFishKing` 与原始 `f61`；
  - `entityFields`：该生物 `EntityData` 的**全部标量字段号 → 数值**（嵌套字段记为 `len:NB` 存在标记），方便横向对比任何候选字段；
  - `reward`：对应 `364` 的 `starLevel`（个体星级）、`colorVariantId`（焕彩色）、`itemGuid`、数量变化等。
- 该文件**纯本地写入、不上传**，已加入 `.gitignore`，大小超过 **4MB** 自动截断重写；写盘失败只会累计 `snapshot().evidenceWriteErrors` 计数，绝不中断捕获。用文本编辑器或 JSON 工具筛出 `isFishKing: true` 与 `false` 两组对比 `entityFields` 和 `reward.starLevel` 的分布即可验证字段含义。

所有接口只监听本机回环地址 `127.0.0.1`，不向外发送任何数据。JSON POST 请求体上限 64KB，非对象 JSON 或损坏 JSON 直接返回 4xx，不会静默当作空对象处理。

</details>

## 故障排查

- **仪表盘打不开**：看两个可见控制台窗口 **`PetitPlanet-Relay`** 和 **`PetitPlanet-Proxy`** 里实时滚动的报错日志（或按 R 重启观察启动输出）。多半是 `8787` 端口被占用，启动前设 `PP_HTTP=8790` 和 `PP_PORT=9444` 换端口再试。
- **顶部一直停在「连接中」**：查看 `client\client.err.log` 和 `client\client.log`。确认游戏进程名与 `gameProcess` 一致、已同意 UAC；若杀毒软件拦截 WinDivert 驱动加载，请手动放行。
- **没有生物 / 场景列表为空**：工具是在进场景之后才启动的。切换一次场景或重新登录即可；也可调用 `POST /api/refresh-scene`（JSON `{"mode":"resync"}`）立即重同步一次当前场景。
- **国服自动捕捉报 retcode 145 后停了**：这是力气耗尽的正常保护，吃点食物恢复力气后重新打开自动捕捉开关即可。
- **传送点位或缓存计数异常**：停止工具，删除 `server\state-cache.json` 后重新启动。

<details>
<summary>🔬 协议与参数实现细节（国服坐标修复 · <a href="https://github.com/TunAnh0711/PetitPlanet-Photon">Photon</a> auto_seek）</summary>

**砍树 / 挖矿国服协议修正**：
- 实体位置字段 `f4.f101` 是种植网格 `{gx, gz}`，世界坐标公式为 `x = (gx - 989) * 0.3 + 47.4`、`z = (gz - 509) * 0.3 + 28.2`（早期按 `gx/100` 换算导致目标偏离几十米）。
- 距离判定实时使用客户端移动上报 `PlayMoveReq`（cmd `150`）中的真实浮点坐标，而非过期的实体初始坐标。
- 挥击模板从手动 cmd `125` 挥击包学习（提取 `f4` 长度段与 `f16`），与捕捉模板分开持久化；内置国服实测砍树默认模板 `f2=1960, f16=2333, 4 个 f14 + 21 个 f15`。
- 工具作业的 ACK 与 `cmd-34` 限速包独立处理，不再干扰自动捕捉的限速状态机。

**[Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) `auto_seek` 瞬移采集参数**：
- 距目标曼哈顿距离 ≤ `gather_range`（默认 `6.5m`）时原地直接采集；超出范围但在 `seek_radius`（默认 `120m`，上限 `500m`）内时瞬移过去。
- 瞬移落点为朝当前玩家位置后方偏移 `2.0m` 的站位点，落点上报后等待 `seek_settle_ms`（默认 `350ms`）站稳再挥击。
- 单目标瞬移冷却 `4s` 并按顺序锁定目标，避免多目标之间来回跳动；任务完成、停止或异常退出都会把位置上报恢复为真实玩家坐标。

</details>

## 本地规范门禁与离线测试

公开 `main` 分支仅保留运行代码以保持根目录精简；完整离线测试套件（`test/`）与规范门禁脚本（`scripts/verify-core-guidelines.mjs`）在 **`dev` 分支**维护。自带 Node.js 运行时已对齐官方最新 LTS **v26.15.1**（`package.json` 声明 `engines.node >=26.15.1`，SHA-256 与官方 `win-x64/node.exe` 一致），测试与门禁均零第三方 npm 依赖。

在 `dev` 分支检出目录（例如本机 worktree `D:\ptpltools-cn-dev`）的根目录执行：

```bat
runtime\node.exe scripts\verify-core-guidelines.mjs
runtime\node.exe --test test/
```

- **门禁**：语法检查覆盖全部 JS 模块、页面内嵌脚本与 `package.json`；G.5「禁止嵌套条件表达式」全仓清零（基线 `files` 为空对象 `{}`，只减不增，`--prune` 仅清理陈旧条目，且门禁脚本自身也受零嵌套检查）；同时校验变更文本为 LF 换行、恰好一个末尾换行且无冲突标记。详细的规则口径与测试约定见 `dev` 分支的 `README.md`。
- **测试**：基于 `node:test`，覆盖会话密钥流量推导与手动密钥锁、`schema.js` 与 `PacketHead` map、自动捕捉优先级与跳过 1★、`145`/限速/并发上限交互、收藏统计与缓存兼容、贝壳/蘑菇/掉落拾取瞬移采集、每日领奖与 MCMF 烹饪、本地锁定与多人保护、`BTID`/`NVDB` 本地地形缓存高度贴地与区域标签、仪表盘中文渲染与 `rateGovernor` 数据契约。测试状态文件使用系统临时目录并在结束后自动清理；个别依赖本机抓包文件或游戏本地缓存的用例在对应文件不存在时自动跳过。

## 目录结构


| 路径 | 说明 |
| --- | --- |
| `Start-PetitPlanet.cmd` / `Stop-PetitPlanet.cmd` | 一键启动（可见日志窗口 + 常驻控制台 S 停/R 重启/Q 退出）/ 停止入口（已合并进 Start，Stop 转发兼容） |
| `runtime\node.exe` | 内置 Node.js 运行时 |
| `client\` | WinDivert 抓包代理（`local-proxy.js`）与辅助脚本 |
| `server\src\` | 本地中继（`relay.js`）、协议解码与自动化引擎（`decoder.js`）、紧凑协议 schema（`schema.js`）、网页仪表盘（`page.js`） |
| `server\data\` | 官方中文名表 `zh-names.json`、UI 图标素材、协议命令名、引导密钥 |
| `server\state-cache.json` | 运行时生成的学习状态与设置缓存（停止后可删除重置） |
| `server\keys-key1.bin` | 运行时生成的当前会话封包密钥 |
| `server\key-mode.json` | 运行时生成的手动密钥锁定标记 |
| `server\capture-evidence.jsonl` | 取证用捕获字段级 JSONL（4MB 封顶、gitignore、纯本地） |
| `server\debug.log` / `server\packet-capture.jsonl` | 调试日志镜像与开启 trace 后的全量抓包（均已 gitignore，可随时删除） |
| `shared\` | 本地隧道分帧与共享辅助模块 |
| `scripts\`（位于 `dev` 分支） | 零依赖规范门禁脚本（`verify-core-guidelines.mjs`）与 G.5 空基线 |
| `test\`（位于 `dev` 分支） | `node:test` 离线单元与端到端接口测试 |
| 本地忽略规则 | 运行时密钥/缓存/日志/抓包文件通过本地 Git 排除规则（`.git/info/exclude`）忽略，不入公开库 |

## 致谢

感谢以下项目及其作者（按 GitHub 仓库建立时间先后排序）：

- **[MaaPetit](https://github.com/architect9331/MaaPetit)**：《星布谷地》图像识别自动化小助手，为本项目提供了官方中文玩法、物品与品质术语的重要参照。
- **[PetitPlanet-Iris](https://github.com/thunderpub/PetitPlanet-Iris)**：Iris 游戏内辅助面板，为采集、钓鱼等功能玩法与交互设计提供参考。
- **[PetitPlanetServer](https://github.com/1F1FC/PetitPlanetServer)**：开源服务端项目，为本项目提供了官方核验用的协议定义与实现参照（`protocols.desc`、`.proto` 消息定义、`retcode.proto` 返回码、`packet_head.proto` 封包头字段，以及 KCP 分片链连续性与协议字段语义核对基准）。
- **[migu-assistant（米谷助手）](https://github.com/frigidluck/migu-assistant)**：只读内存生物雷达（附带图鉴与历史记录），为生物图鉴展示提供参考。
- **[PetitPlanet-Photon](https://github.com/TunAnh0711/PetitPlanet-Photon)**：[Photon](https://github.com/TunAnh0711/PetitPlanet-Photon) 游戏内辅助套件，为自动捕捉节奏与 `auto_seek` 瞬移采集参数提供参考。
- **[mheiris](https://github.com/goodbyeandgoodriddance/mheiris)**：上游作者早期的本地抓包伴侣（自动捕捉、进食、烹饪与场景重载），是 ptpltools 系列的同门前身。
- **[petit-pro](https://github.com/yoko008/petit-pro)**：PC 协议挂与安卓逆向移植研究项目，为砍树/挖矿协议实现及中文名目录数据提供参考。其中国服固定启动密钥表 `xor-bootstrap-key.bin` 转引自该项目。
- **[ptpltools](https://github.com/goodbyeandgoodriddance/ptpltools)**：本项目直接 fork 的上游基础，提供本地抓包中继、WinDivert 代理与网页仪表盘框架。

### 特别感谢

- **[@tushansuzu](https://discord.com/users/1102218627358400532)**（Discord ID：`1102218627358400532`）：感谢提供土山《星布谷地雷达 2.1》源代码压缩包（`星布谷地雷达2.1源代码.zip`）。本分支的焕彩 `f46`/`colorId` 与金边 `f61` 分离、焕彩提示音（默认关闭）、防 `mode=2` 误清空的 `1634` 背包全量快照处理、自动捕捉类别匹配（`f2`/`f14`）与工具切换细分、MCMF 烹饪流程（`cook-flow.js`）及每日统计等多项改进均参考或移植自该源码。
