# 绘幕 (CineFrame) v2.1.7

> SillyTavern 免后端直装四步视觉导演 & NovelAI / ComfyUI 同源生图扩展（纯前端直装 + 可选服务端加速双模合一）

---

## 一键安装（手机 / 云酒馆 / PC 通用）

无需命令行、无需装 Node 插件、无需额外编译。

1. 打开 SillyTavern 网页右上角 **扩展 (Extensions)** ➔ **安装扩展 (Install extension)**；
2. 粘贴本仓库 GitHub 链接并确认安装：

```text
https://github.com/lndexx33/st-cineframe
```

3. 刷新页面后，在右下角悬浮球或「扩展」面板打开 **绘幕工作台** 即可使用（扩展状态栏自动显示 `在线就绪 · 直装模式`）。

---

## 核心亮点

- **零配置双模运行**：默认零后端直装模式即可运行全部功能；若本机或服务器另行挂载了 `plugins/cineframe`，扩展会自动探测并无感切换为 `在线就绪 · 服务端模式`。
- **四步视觉导演管线**：
  1. **0-Token 本地认卡挂书**：自动匹配角色专属绘图世界书（`.cinebook.json`）与全局附加书，支持角色轨 DNA 硬锁、蓝绿灯与情境阀激活、互斥组与护栏保护词；
  2. **电影感视听分镜（Step 2）**：物理分离原文显式锁定事实与场景光影/动态构图，支持近楼机位去重；
  3. **本地 1,474 条结构化词库桥 + 扩充提示词（Step 3）**：支持 `V5 / V4.5 混合双轨` 与 `纯标签流`，内置确定性精修护栏；
  4. **NovelAI V5 / V4.5 与 ComfyUI 双引擎出图（Step 4）**：纯前端浏览器直连出图并自动经 ST `/api/images/upload` 落盘，零污染存放在 `mes.extra.cineframe`。
- **AI 世界书书写器**：内置 6 大分册「绘图转译知识书」（可按分册开关与自定义补充），支持新卡一键建书、多轮非破坏性 Upsert 精修与单角刷新。
- **跨设备同步与免 CORS 兜底**：
  - 配置、世界书与画廊索引自动同步保存至 SillyTavern `/user/files/`（配合本地 `IndexedDB` 镜像兜底），手机与电脑无缝接续；
  - 独立副 API（OpenAI 兼容 / Claude / Gemini / DeepSeek 等）与 ComfyUI 优先浏览器直连，遇浏览器 CORS 限制时自动降级走 SillyTavern 原生代理接口。
- **画师串一体化预设**：每条画师串独立承载正面前缀、正面后缀与专属负面词，支持多格式一键导入与原配参数零篡改。

---

## 快速上手（3 步出图）

1. **配置通道**：打开绘幕工作台 ➔ **「通道」** 页签：
   - 填写 NovelAI Key（或本地 ComfyUI 地址 `http://127.0.0.1:8188`）；
   - 大模型推理槽位默认跟随酒馆主接口（`tavern_host`），也可新建独立副 API 档案按阶段分流与调节思考等级。
2. **绑定或 AI 生成绘图世界书**：切到 **「世界书」** 页签，点击 **「AI 一键建书」** 或导入 `.cinebook.json` / 酒馆原生世界书，锁定角色外貌 DNA 与常备服装。
3. **开启配图**：在扩展抽屉或 **「总控」** 页签点击 **「最新楼配图」**（或开启 **「自动随楼配图」**），也可以直接在聊天框输入 `/cf-draw`、`/cf-wb`、`/cf-open`。

---

## 角色卡内嵌画框接入（零代码 / 小手机 iframe / 脚本三档）

支持在角色卡正文、状态栏或独立小手机页面中内嵌绘图画框，免算楼层号与轮询。可在工作台 **「总控」➔「角色卡内嵌画框向导」** 可视化生成代码或一键导出酒馆正则，并通过 **「响应卡片自动画框」** 开关控制是否允许自动槽位随剧情出图（单楼最多自动 2 框）。

### 1. 纯正则 · 零代码（通用卡片推荐）

在角色卡正文中直接放置占位标签，或配合向导导出的酒馆正则将 AI 输出的 `[插图: 画面描述]` 自动渲染为画框：

```html
<div data-cf-slot="forum_cover" data-cf-auto data-cf-ratio="landscape" data-cf-ui="compact" data-cf-text="画面描述"></div>
```

### 2. 小手机 · `iframe` 跨帧（`postMessage` 协议）

适用于独立 `iframe` 内嵌前端页面，通过 `postMessage` 发起生图并监听 `cineframe:slot-state` 回填图片：

```html
<img id="cf-img" hidden alt="剧情配图" />
<button type="button" id="cf-btn">生成配图</button>
<script>
(() => {
  const SLOT = 'forum_cover';
  const img = document.getElementById('cf-img');
  const btn = document.getElementById('cf-btn');
  btn.onclick = () => {
    btn.disabled = true;
    btn.textContent = '绘制中…';
    window.parent.postMessage({
      type: 'cineframe:draw-slot',
      slotId: SLOT,
      text: '黄昏雨夜街角，暖色橱窗微光',
      demand: '柔和电影感暖光',
      ratio: 'landscape'
    }, '*');
  };
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== 'cineframe:slot-state' || (d.slotId ?? d.slotGroupId) !== SLOT) return;
    if ((d.status === 'filled' || d.hasImage) && d.imageUrl) {
      img.src = d.imageUrl;
      img.hidden = false;
      btn.hidden = true;
    } else if (d.status === 'running') {
      btn.disabled = true;
      btn.textContent = d.message || '绘制中…';
    } else if (d.status === 'error') {
      btn.disabled = false;
      btn.textContent = d.error || '重试配图';
    }
  });
  window.parent.postMessage({ type: 'cineframe:get-slot', slotId: SLOT }, '*');
})();
</script>
```

### 3. 助手脚本 · 简写 JS

适用于同源脚本或 Tavern Helper 逻辑直接调用：

```js
window.CineFrame?.drawSlot('forum_cover', '黄昏雨夜街角，暖色橱窗微光', { ratio: 'landscape' });
```

### 核心属性与 `postMessage` 协议速查

| 标识 / 协议 | 作用与可选值 |
| --- | --- |
| `data-cf-slot` | 画框槽位标识（如 `forum_cover`）；留空时由绘幕自动按序编号 |
| `data-cf-auto` | 布尔属性；声明后在最新楼渲染时自动随剧情出图（需开启「响应卡片自动画框」） |
| `data-cf-ratio` | 画幅比例：`landscape`（3:2）/ `16:9`（宽屏）/ `portrait`（2:3）/ `square`（1:1）/ `9:16` / `宽x高` |
| `data-cf-ui` | 画框外观：`compact`（悬浮微栏，默认）/ `frameless`（纯净无框，点击开灯箱）/ `full`（完整底栏） |
| `data-cf-text` | 显式传入画面描述或正文片段；省略时自动提取所在楼层的剧情上下文 |
| `data-cf-text-from` | 从所在楼层 `.mes_text` 内按选择器提取画面文本（支持 `closest:.选择器` 向上查找，自动剔除脚本与嵌套画框） |
| `data-cf-demand` | 附加画面需求（如构图、氛围或镜头偏好补充） |
| `data-cf-trigger` | 声明式点击触发按钮属性（如 `<button type="button" data-cf-trigger="forum_cover">冲印配图</button>`），无需 `onclick` JS 即可委托触发指定或就近画框绘制 |
| `cineframe:get-slot` | 子帧向父窗口查询槽位当前状态：`{ type: 'cineframe:get-slot', slotId }`（回传 `cineframe:slot-state`） |
| `cineframe:draw-slot` | 子帧向父窗口发送：`{ type: 'cineframe:draw-slot', slotId, text, demand, ratio }` |
| `cineframe:slot-state` | 宿主向子帧回传：`{ type: 'cineframe:slot-state', slotId, slotGroupId, status, hasImage, imageUrl, message, error }` |

---

## 进阶：PC 本地服务端加速模式（可选）

如果你使用的是本机桌面端 SillyTavern，且希望启用本地 HTTP 代理隧道（如本地 `127.0.0.1:7890`）或由服务端持久执行长任务：

1. 将仓库中的 `server-plugin/` 复制到 `<SillyTavern>/plugins/cineframe/`（或在源码根目录执行 `node tools/deploy-to-tavern.mjs` 一键同步）；
2. 重启 SillyTavern 后，前端会自动识别 `/api/plugins/cineframe/bootstrap` 并切换为 `在线就绪 · 服务端模式`。

---

## 源码维护与构建

`server-plugin/core/` 与 `server-plugin/assets/` 为算法单一真源。修改核心逻辑后运行以下命令即可同步纯前端打包产物与静态资产：

```bash
node tools/build-browser-core.mjs
node --test tests/cineframe-integration.test.js
```
