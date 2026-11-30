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
