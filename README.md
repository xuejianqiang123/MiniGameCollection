# 🎮 H5 小游戏合集（MiniGameCollection）

纯 HTML5 + CSS + JavaScript 打造的小游戏合集，无任何构建工具与外部依赖，支持电脑和手机浏览器，可直接通过 GitHub Pages 在线游玩。

**在线地址（启用 Pages 后）：** <https://xuejianqiang123.github.io/MiniGameCollection/>

## 游戏列表

| 游戏 | 目录 | 玩法 |
|------|------|------|
| 🐍 贪吃蛇 | `games/snake/` | 方向键 / WASD / 滑动控制，吃食物变长 |
| 🧱 俄罗斯方块 | `games/tetris/` | 经典落块消行，带幽灵块与下一块预览 |
| 🎯 打砖块 | `games/breakout/` | 鼠标 / 触屏 / 键盘控制挡板，多关卡 |
| 🔨 打地鼠 | `games/mole/` | 30 秒限时，金鼠加分炸弹扣分 |
| ✈️ 飞机大战 | `games/plane/` | 竖版射击，自动开火，大型敌机更耐打 |
| 🐦 像素鸟 | `games/flappy/` | 点按飞行，穿过管道间隙 |
| 🦖 恐龙跑酷 | `games/dino/` | 无尽跑酷，跳过仙人掌和飞鸟 |
| 🎹 别踩白块 | `games/pianotiles/` | 音游式手速挑战，支持 DFJK 键 |
| 🎯 跳一跳 | `games/jumpjump/` | 蓄力起跳，落点中心连击加分 |
| 🕳️ 下100层 | `games/down100/` | 尖刺与传送带，血量制无尽下落 |
| 🚗 公路飞车 | `games/racing/` | 三车道躲避，速度渐增 |
| 🎵 记忆序列 | `games/simon/` | Simon Says，带 WebAudio 音效 |

## BLE 调试台（全局左侧常驻菜单栏）

`assets/ble.js` 在**所有页面**（游戏大厅 + 12 个小游戏）自动注入左侧常驻 BLE 工具栏：

- **① BLE 连接**：扫描连接 LiberLive C/U 系列、断开；连接后**仅订阅 0xA101 通知被动接收**，不向设备写任何命令（不发送 set_key / get_volume 等）。
- **密钥（运行时输入）**：源码中**不硬编码** BLE key。侧栏粘贴 `MGK1.` 密文 + 口令，用 WebCrypto（PBKDF2-SHA256 10 万次 + AES-GCM）解出 12 字节 key 才能解密通知；勾选「记住此设备」后密文与口令存本机 localStorage，下次自动解锁。侧栏自带「如何生成密文」工具：本机输入明文 key（24 位 hex）+ 口令即可生成密文，明文不入库、不上传。**会话授权 72 小时**：到期后自动清空内存中的 key、停止解密，并清除本机 localStorage 中的密文/口令、清空输入框，提示「请重新联系管理员获取密文和口令」——对方必须重新输入管理员新发的密文与口令才能继续；刷新页面不会重置到期时间。**安全边界**：密文/口令只在你的浏览器 localStorage，脚本无任何网络上传；对方在自己设备打开同一 Pages 链接拿不到你的 key，但若使用你的浏览器则可通过 DevTools 读取 localStorage——72h 机制只限制已解锁会话窗口，不防本机持有者。
- **② 拨片直连**：C2 / Neo 的 A、B 拨片各支持上下拨动，直接映射为方向键 **A上→↑、A下→↓、B上→←、B下→→**（四个目标键均可在下拉框改）。固件判定好的拨片事件不通过 BLE 上报，因此模块从 `noti_picks` 的角度序列自行判向：动态基线 + 窗口平均速度，复刻固件判据（默认 `角度阈 8°`、`速度阈 50°/s`，回零位才允许再次触发；阈值可调，A / B 各有独立「反向」开关，哪个拨片上下反了就单独勾选它）。配置存 localStorage，全游戏页通用；派发键盘事件的同时抛出 `ble-pick` 事件（`detail = {channel, dir, key, label}`）。
- **②b 按键映射**（可选）：把 `noti_*` 通知的**原始字节按条件映射为游戏键盘事件**（Arrow/WASD/空格等），规则存 localStorage 全页面通用。可配置通知类型（`noti_picks` / `noti_frets` / `noti_basic` / `noti_chord` / 任意）、字节下标（0 起）、条件（= / ≠ / > / < / 有数据）、比较值（0..255）、目标按键；支持启用/禁用/删除、120ms 节流防抖。
- **③ 解析结果**：按类别固定槽位覆盖刷新（不滚动堆砌），通知附带注释的字节网格（`下标:值` + 中文含义），便于配映射规则。三类主要通知按固件结构体逐字节标注：`noti_picks`（9B：状态恒0 + 拨片A/B 角度 f32 小端）、`noti_frets`（44B：旋钮 + 指板 12行×3列按键 + BPM + 6 弦，FF=未按）、`noti_basic`（14B：调性/BPM/音量/电量/模式/端口位等）。**注意**：`noti_picks` 是角度采样而非拨弦事件（state 固件恒 0），拨弦事件见 `noti_chord`（含 pickid）/ `noti_event`（type=4 双拨）。

桌面端 380px 展开 / 52px 导轨可切换，移动端为浮动按钮抽屉。需 Chrome/Edge 且 HTTPS/localhost。

游戏可通过 `window.MiniGameBLE` 与 `ble-notice`（`detail` 含 `tag/text/bytes/hits`）、`ble-pick`（拨片直连命中）、`ble-connection-state` 事件订阅通知；映射命中时自动向 `document` 派发 `keydown` + `keyup`，游戏原有的键盘监听无需改动即可响应。

### 各游戏的键盘 / 拨片适配

- 方向键可直接玩：贪吃蛇、俄罗斯方块、下100层、公路飞车、恐龙跑酷（↑ 起跳）。
- 需把拨片改映射为指定键：打砖块（方向键移动挡板，另需一键映射为空格发射）、像素鸟（空格）、别踩白块（D/F/J/K 四列）、跳一跳（空格：按一下开始蓄力、再按一下起跳；键盘长按松开仍可起跳）。
- 已补键盘控制：打地鼠（方向键选洞 + 空格/Enter 敲打，数字 1-9 直选）、飞机大战（方向键或 WASD 移动）、记忆序列（方向键选色 + 空格/Enter 确认，数字 1-4 直选）。

## 本地运行

无需安装依赖，任选一种方式启动静态服务器：

```bash
# Python
python3 -m http.server 8000

# 或 Node.js
npx serve .
```

然后浏览器打开 <http://localhost:8000> 即可。

## 部署到 GitHub Pages

Pages 已启用（Source 为 GitHub Actions），自动部署工作流为 `.github/workflows/static.yml`。每次推送到 `main` 分支都会自动发布，访问 <https://xuejianqiang123.github.io/MiniGameCollection/>。

## 项目结构

```
├── index.html              # 游戏大厅首页
├── assets/common.css       # 共享样式（主题色、HUD、弹窗等）
├── assets/ble.js           # BLE 共享模块（左侧常驻菜单栏，全页面自动注入）
├── games/                  # 每个游戏均为独立的单文件页面
│   ├── snake/  tetris/  breakout/  mole/  plane/
│   ├── flappy/  dino/  pianotiles/  jumpjump/  down100/
│   └── racing/  simon/
└── .github/workflows/static.yml  # Pages 自动部署
```

## 特性

- 📱 移动端适配：触屏滑动、长按、虚拟按键
- 💾 本地存档：最高分 / 战绩保存在 `localStorage`
- 🎨 统一的深色主题 UI
- ⚡ 零依赖、零构建，打开即玩
