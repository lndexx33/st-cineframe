/**
 * 绘幕 (CineFrame) v2.0 Shadow DOM 统一设计系统样式表
 * 风格定位：Studio Cine-Inspector（专业影视监视器 / Linear-Figma 高密度检视器美学）
 * 规范特性：暖瓷白 / 曜石深灰双主题 · 浅层级 2 层容器反套娃 · Zero-Shadow 静态面板
 *         · @container 双端自适应 · coarse-pointer 44px 热区 · 0px 横向溢出 · 零 :host-context()
 */

export const THEME_TOKENS_CSS = `
:host, .cf-theme-scope {
  /* 暖瓷白 Light 色板 */
  --cf-bg-canvas: #F7F6F3;
  --cf-bg-panel: #FFFFFF;
  --cf-bg-subtle: #EFEEEA;
  --cf-bg-hover: #E7E5DF;
  --cf-bg-control: #FFFFFF;

  /* 中性文字阶梯 */
  --cf-ink-1: #18181B;
  --cf-ink-2: #52525B;
  --cf-ink-3: #71717A;

  /* 1px 精密发丝线 */
  --cf-ln: rgba(24, 24, 27, 0.09);
  --cf-ln-strong: rgba(24, 24, 27, 0.18);

  /* 唯一主品牌强调色：青碧色（实心按钮稳过 4.5:1 对比度） */
  --cf-accent: #0F766E;
  --cf-accent-solid: #0F766E;
  --cf-accent-solid-hover: #115E59;
  --cf-accent-ink: #FFFFFF;
  --cf-accent-soft: rgba(15, 118, 110, 0.10);
  --cf-accent-bd: rgba(15, 118, 110, 0.28);

  /* 克制状态语义色 */
  --cf-ok: #15803D;
  --cf-ok-soft: rgba(21, 128, 61, 0.10);
  --cf-ok-bd: rgba(21, 128, 61, 0.26);
  --cf-warn: #B45309;
  --cf-warn-soft: rgba(180, 83, 9, 0.10);
  --cf-warn-bd: rgba(180, 83, 9, 0.28);
  --cf-err: #BE123C;
  --cf-err-soft: rgba(190, 18, 60, 0.09);
  --cf-err-bd: rgba(190, 18, 60, 0.28);

  /* 度量衡与物理曲线 */
  --cf-radius-shell: 12px;
  --cf-radius-panel: 10px;
  --cf-radius-ctrl: 6px;
  --cf-radius-pill: 999px;
  --cf-sh-hsl: 32deg 12% 14%;
  --cf-ease: cubic-bezier(0.32, 0.72, 0, 1);
  --cf-shadow-pop:
    0 2px 4px hsl(var(--cf-sh-hsl) / 0.06),
    0 8px 20px -4px hsl(var(--cf-sh-hsl) / 0.12);
  --cf-shadow-float:
    0 2px 6px hsl(var(--cf-sh-hsl) / 0.08),
    0 14px 32px -6px hsl(var(--cf-sh-hsl) / 0.16),
    0 28px 56px -12px hsl(var(--cf-sh-hsl) / 0.14);

  --cf-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
  --cf-font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", "SFMono-Regular", Consolas, monospace;

  font-family: var(--cf-font-sans);
  font-size: 13px;
  font-style: normal;
  font-weight: 400;
  line-height: 1.45;
  letter-spacing: normal;
  word-spacing: normal;
  text-transform: none;
  text-align: start;
  text-shadow: none;
  color: var(--cf-ink-1);
  color-scheme: light;
}

:host([data-theme="dark"]), .cf-theme-scope[data-theme="dark"] {
  /* 曜石深灰 Dark 色板 */
  --cf-bg-canvas: #0E1014;
  --cf-bg-panel: #15181E;
  --cf-bg-subtle: #1C2028;
  --cf-bg-hover: #242933;
  --cf-bg-control: #111419;

  --cf-ink-1: #F4F5F7;
  --cf-ink-2: #A1A7B3;
  --cf-ink-3: #8E96A8;

  --cf-ln: rgba(255, 255, 255, 0.08);
  --cf-ln-strong: rgba(255, 255, 255, 0.16);

  --cf-accent: #14B8A6;
  --cf-accent-solid: #0F766E;
  --cf-accent-solid-hover: #0D9488;
  --cf-accent-ink: #FFFFFF;
  --cf-accent-soft: rgba(20, 184, 166, 0.14);
  --cf-accent-bd: rgba(20, 184, 166, 0.34);

  --cf-ok: #34D399;
  --cf-ok-soft: rgba(52, 211, 153, 0.13);
  --cf-ok-bd: rgba(52, 211, 153, 0.30);
  --cf-warn: #FBBF24;
  --cf-warn-soft: rgba(251, 191, 36, 0.13);
  --cf-warn-bd: rgba(251, 191, 36, 0.30);
  --cf-err: #FB7185;
  --cf-err-soft: rgba(251, 113, 133, 0.13);
  --cf-err-bd: rgba(251, 113, 133, 0.32);

  --cf-sh-hsl: 222deg 36% 2%;
  color-scheme: dark;
}

:host([data-theme-switching]),
:host([data-theme-switching]) *,
:host([data-theme-switching]) *::before,
:host([data-theme-switching]) *::after,
.cf-theme-scope[data-theme-switching],
.cf-theme-scope[data-theme-switching] *,
.cf-theme-scope[data-theme-switching] *::before,
.cf-theme-scope[data-theme-switching] *::after {
  transition: none !important;
}

*, *::before, *::after {
  box-sizing: border-box;
}

button, input, select, textarea {
  font: inherit;
  color: inherit;
}

svg {
  flex: none;
  display: block;
}

[hidden] {
  display: none !important;
}

:focus-visible {
  outline: 2px solid var(--cf-accent);
  outline-offset: 2px;
}

.cf-sr-only {
  position: absolute;
  clip-path: inset(50%);
  overflow: hidden;
  inline-size: 1px;
  block-size: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  white-space: nowrap;
}

.cf-num {
  font-variant-numeric: tabular-nums;
}

.cf-mono {
  font-family: var(--cf-font-mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.cf-truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
`;

export const CONTROLS_CSS = `
/* ============================================================================
 * 1. 浅层级容器与 4px 布局原语（最多 2 层：底板 -> .cf-panel，静态零阴影）
 * ========================================================================== */

.cf-stack,
.cf-stack--sm,
.cf-stack--xs {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-stack--sm {
  gap: 12px;
}

.cf-stack--xs {
  gap: 6px;
}

.cf-panel {
  border-radius: var(--cf-radius-panel);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  box-shadow: none;
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-block-end: 1px solid var(--cf-ln);
  min-inline-size: 0;
}

.cf-panel-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--cf-ink-1);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
}

.cf-panel-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
}

.cf-panel-body {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-panel-foot {
  padding: 10px 14px;
  border-block-start: 1px solid var(--cf-ln);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-inline-size: 0;
}

.cf-divider {
  block-size: 1px;
  inline-size: 100%;
  border: 0;
  margin: 0;
  background: var(--cf-ln);
  flex: none;
}

/* 面板内部无外框微沉槽（替代嵌套圆角重框） */
.cf-subzone {
  padding: 10px 12px;
  border-radius: var(--cf-radius-ctrl);
  background: var(--cf-bg-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-subzone--accent {
  border-inline-start: 2px solid var(--cf-accent);
}

.cf-subzone--warn {
  border-inline-start: 2px solid var(--cf-warn);
}

.cf-subzone--err {
  border-inline-start: 2px solid var(--cf-err);
}

.cf-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-toolbar-grow {
  flex: 1 1 180px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-spacer {
  flex: 1 1 auto;
  min-inline-size: 0;
}

.cf-cluster,
.cf-cluster--between,
.cf-cluster--chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-cluster--between {
  justify-content: space-between;
  inline-size: 100%;
}

.cf-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  min-inline-size: 0;
  max-inline-size: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cf-fieldset > legend {
  padding: 0;
}

.cf-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-grow {
  flex: 1 1 0%;
  min-inline-size: 0;
}

/* ============================================================================
 * 2. Inspector 左标签右控件属性行与响应式网格
 * ========================================================================== */

.cf-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  align-items: center;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-row--top {
  align-items: start;
}

.cf-row-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--cf-ink-2);
  line-height: 1.35;
  min-inline-size: 0;
}

.cf-row-ctrl {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-field-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-inline-size: 0;
}

.cf-grid-2,
.cf-grid-3 {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-grid-num {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-grid-2 > *,
.cf-grid-3 > *,
.cf-grid-num > *,
.cf-row > * {
  min-inline-size: 0;
  max-inline-size: 100%;
}

/* ============================================================================
 * 3. 轻量折叠区块 <details class="cf-collapse">（零厚重套娃）
 * ========================================================================== */

.cf-collapse {
  border-block-start: 1px solid var(--cf-ln);
  padding-block-start: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-panel > .cf-collapse {
  border-block-start: 0;
  padding-block-start: 0;
}

.cf-collapse > summary,
.cf-collapse-sum {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-block-size: 32px;
  padding-block: 4px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--cf-ink-1);
  user-select: none;
  min-inline-size: 0;
  transition: color 140ms var(--cf-ease);
}

.cf-panel > .cf-collapse > summary,
.cf-panel > .cf-collapse > .cf-collapse-sum {
  padding: 10px 14px;
}

.cf-collapse > summary::-webkit-details-marker,
.cf-collapse-sum::-webkit-details-marker {
  display: none;
}

.cf-collapse > summary:hover,
.cf-collapse-sum:hover {
  color: var(--cf-accent);
}

.cf-collapse-sum:not(:has(.cf-collapse-chev))::after {
  content: "";
  inline-size: 6px;
  block-size: 6px;
  margin-inline-start: auto;
  border-inline-end: 1.75px solid var(--cf-ink-3);
  border-block-end: 1.75px solid var(--cf-ink-3);
  transform: rotate(-45deg);
  flex: none;
  transition: transform 160ms var(--cf-ease), border-color 140ms var(--cf-ease);
}

.cf-collapse[open] > .cf-collapse-sum:not(:has(.cf-collapse-chev))::after {
  transform: rotate(45deg);
  border-color: var(--cf-accent);
}

.cf-collapse-chev {
  display: inline-flex;
  align-items: center;
  color: var(--cf-ink-3);
  flex: none;
  transition: transform 160ms var(--cf-ease), color 140ms var(--cf-ease);
}

.cf-collapse[open] > summary .cf-collapse-chev,
.cf-collapse[open] > .cf-collapse-sum .cf-collapse-chev {
  transform: rotate(90deg);
  color: var(--cf-accent);
}

.cf-collapse-body {
  padding-block: 8px 2px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
}

.cf-panel > .cf-collapse[open] > summary,
.cf-panel > .cf-collapse[open] > .cf-collapse-sum {
  border-block-end: 1px solid var(--cf-ln);
}

.cf-panel > .cf-collapse > .cf-collapse-body,
.cf-panel > .cf-collapse > .cf-panel-body {
  padding: 12px 14px;
}

/* ============================================================================
 * 4. 按钮、图标按钮与下拉收纳菜单 (.cf-menu)
 * ========================================================================== */

.cf-btn {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  block-size: 32px;
  min-block-size: 32px;
  max-inline-size: 100%;
  padding-inline: 11px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1;
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease), color 140ms var(--cf-ease), transform 90ms var(--cf-ease);
}

.cf-btn:hover:not([disabled]):not([aria-disabled="true"]) {
  background: var(--cf-bg-hover);
}

.cf-btn:active:not([disabled]):not([aria-disabled="true"]) {
  transform: scale(0.985);
}

.cf-btn[disabled],
.cf-btn[aria-disabled="true"] {
  opacity: 0.46;
  cursor: not-allowed;
}

.cf-btn--sm {
  block-size: 28px;
  min-block-size: 28px;
  padding-inline: 9px;
  font-size: 12px;
  gap: 4px;
}

.cf-btn--primary {
  background: var(--cf-accent-solid);
  border-color: var(--cf-accent-solid);
  color: var(--cf-accent-ink);
}

.cf-btn--primary:hover:not([disabled]):not([aria-disabled="true"]) {
  background: var(--cf-accent-solid-hover);
  border-color: var(--cf-accent-solid-hover);
}

.cf-btn--soft {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-accent);
}

.cf-btn--soft:hover:not([disabled]):not([aria-disabled="true"]) {
  background: var(--cf-accent-soft);
  background: color-mix(in srgb, var(--cf-accent) 18%, transparent);
}

.cf-btn--ghost {
  background: transparent;
  border-color: transparent;
  color: var(--cf-ink-2);
}

.cf-btn--ghost:hover:not([disabled]):not([aria-disabled="true"]) {
  background: var(--cf-bg-hover);
  color: var(--cf-ink-1);
}

.cf-btn--danger {
  background: var(--cf-err-soft);
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

.cf-btn--danger:hover:not([disabled]):not([aria-disabled="true"]) {
  background: var(--cf-err-soft);
  background: color-mix(in srgb, var(--cf-err) 18%, transparent);
  border-color: var(--cf-err);
}

.cf-icon-btn {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 32px;
  block-size: 32px;
  padding: 0;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: transparent;
  color: var(--cf-ink-2);
  cursor: pointer;
  flex: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease), color 140ms var(--cf-ease);
}

.cf-icon-btn--sm {
  inline-size: 28px;
  block-size: 28px;
}

.cf-icon-btn:hover:not([disabled]) {
  background: var(--cf-bg-hover);
  border-color: var(--cf-ln-strong);
  color: var(--cf-ink-1);
}

.cf-icon-btn[aria-pressed="true"] {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-accent);
}

.cf-icon-btn.is-danger:hover:not([disabled]) {
  background: var(--cf-err-soft);
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

.cf-icon-btn[disabled] {
  opacity: 0.42;
  cursor: not-allowed;
}

/* 原生零 JS 收纳下拉菜单 <details class="cf-menu"> */
.cf-menu {
  position: relative;
  display: inline-block;
  flex: none;
}

.cf-menu > summary {
  list-style: none;
  user-select: none;
}

.cf-menu > summary::-webkit-details-marker {
  display: none;
}

.cf-menu[open] > summary {
  background: var(--cf-bg-hover);
  border-color: var(--cf-ln-strong);
  color: var(--cf-ink-1);
}

.cf-menu-pop {
  position: absolute;
  inset-block-start: calc(100% + 4px);
  inset-inline-end: 0;
  min-inline-size: min(168px, calc(100cqi - 24px));
  max-inline-size: calc(100cqi - 24px);
  max-block-size: min(260px, 50dvh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  box-shadow: var(--cf-shadow-float);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cf-menu.is-align-start .cf-menu-pop {
  inset-inline-start: 0;
  inset-inline-end: auto;
}

.cf-menu-item {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 30px;
  padding: 0 9px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--cf-ink-1);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  text-align: start;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms var(--cf-ease), color 120ms var(--cf-ease);
}

.cf-menu-item:hover:not([disabled]) {
  background: var(--cf-bg-hover);
}

.cf-menu-item.is-danger {
  color: var(--cf-err);
}

.cf-menu-item.is-danger:hover:not([disabled]) {
  background: var(--cf-err-soft);
}

.cf-menu-item[disabled] {
  opacity: 0.42;
  cursor: not-allowed;
}

.cf-menu-sep {
  block-size: 1px;
  background: var(--cf-ln);
  margin: 3px 4px;
}

/* ============================================================================
 * 5. 表单控件、分段开关、胶囊开关与药丸筛选
 * ========================================================================== */

.cf-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--cf-ink-2);
  line-height: 1.35;
}

.cf-hint {
  font-size: 11.5px;
  color: var(--cf-ink-3);
  line-height: 1.4;
  margin: 0;
}

.cf-meta {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--cf-ink-3);
  line-height: 1.35;
}

.cf-input,
.cf-select {
  inline-size: 100%;
  max-inline-size: 100%;
  min-inline-size: 0;
  block-size: 32px;
  min-block-size: 32px;
  padding-inline: 9px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-control);
  color: var(--cf-ink-1);
  font: inherit;
  font-size: 13px;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: border-color 140ms var(--cf-ease), box-shadow 140ms var(--cf-ease);
}

.cf-input--sm,
.cf-select--sm {
  block-size: 28px;
  min-block-size: 28px;
  padding-inline: 8px;
  font-size: 12px;
}

.cf-input--xs {
  inline-size: 72px;
  flex: 0 0 72px;
  padding-inline: 6px;
  text-align: center;
}

.cf-select--xs {
  inline-size: 62px;
  flex: 0 0 62px;
  padding-inline: 6px;
}

.cf-textarea {
  inline-size: 100%;
  max-inline-size: 100%;
  min-inline-size: 0;
  min-block-size: 84px;
  padding: 7px 9px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-control);
  color: var(--cf-ink-1);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.45;
  resize: vertical;
  overflow: auto;
  transition: border-color 140ms var(--cf-ease), box-shadow 140ms var(--cf-ease);
}

.cf-textarea--sm {
  min-block-size: 64px;
}

.cf-textarea--md {
  min-block-size: 96px;
}

.cf-textarea--lg {
  min-block-size: 168px;
}

.cf-input.cf-mono,
.cf-select.cf-mono,
.cf-textarea.cf-mono,
input.cf-mono,
textarea.cf-mono {
  font-family: var(--cf-font-mono);
}

.cf-input:focus,
.cf-select:focus,
.cf-textarea:focus {
  outline: none;
  border-color: var(--cf-accent);
  box-shadow: 0 0 0 2px var(--cf-accent-soft);
}

.cf-select[disabled],
.cf-input[disabled],
.cf-textarea[disabled] {
  opacity: 0.56;
  cursor: not-allowed;
}

.cf-slot-ctrl {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(132px, 168px);
  gap: 6px;
  inline-size: 100%;
  min-inline-size: 0;
}

.cf-wb-effort-wrap {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 1 auto;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-wb-effort-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--cf-ink-2);
  white-space: nowrap;
  flex: none;
}

.cf-wb-effort-select {
  inline-size: auto;
  min-inline-size: 118px;
  max-inline-size: 152px;
}

/* 世界书与总控出图范围联动控制条 */
.cf-wb-scope-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  min-inline-size: 0;
  max-inline-size: 100%;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease);
}

.cf-wb-scope-bar.is-active {
  border-color: var(--cf-accent-bd);
  background: var(--cf-accent-soft);
}

.cf-wb-scope-ctrl {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-wb-scope-hint {
  font-size: 11.5px;
  color: var(--cf-ink-2);
  line-height: 1.35;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-input:user-invalid,
.cf-select:user-invalid,
.cf-textarea:user-invalid {
  border-color: var(--cf-err);
}

.cf-input::placeholder,
.cf-textarea::placeholder {
  color: var(--cf-ink-3);
  opacity: 0.85;
}

.cf-input-group {
  display: flex;
  align-items: center;
  gap: 4px;
  inline-size: 100%;
  min-inline-size: 0;
}

.cf-input-group > .cf-input,
.cf-input-group > .cf-select {
  flex: 1 1 0%;
  min-inline-size: 0;
}

.cf-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-block-size: 28px;
  font-size: 12.5px;
  color: var(--cf-ink-1);
  cursor: pointer;
  user-select: none;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-check input[type="checkbox"],
.cf-check input[type="radio"] {
  inline-size: 15px;
  block-size: 15px;
  margin: 0;
  accent-color: var(--cf-accent);
  cursor: pointer;
  flex: none;
}

/* 精致胶囊开关 .cf-switch（零多余结构，直接包裹原生 checkbox） */
.cf-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-block-size: 28px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--cf-ink-1);
  cursor: pointer;
  user-select: none;
  min-inline-size: 0;
  touch-action: manipulation;
}

.cf-switch input[type="checkbox"] {
  appearance: none;
  position: relative;
  inline-size: 32px;
  block-size: 18px;
  margin: 0;
  border-radius: var(--cf-radius-pill);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-subtle);
  cursor: pointer;
  flex: none;
  transition: background-color 160ms var(--cf-ease), border-color 160ms var(--cf-ease);
}

.cf-switch input[type="checkbox"]::before {
  content: "";
  position: absolute;
  inset-block-start: 2px;
  inset-inline-start: 2px;
  inline-size: 12px;
  block-size: 12px;
  border-radius: 50%;
  background: var(--cf-ink-2);
  transition: transform 160ms var(--cf-ease), background-color 160ms var(--cf-ease);
}

.cf-switch input[type="checkbox"]:checked {
  background: var(--cf-accent-solid);
  border-color: var(--cf-accent-solid);
}

.cf-switch input[type="checkbox"]:checked::before {
  transform: translateX(14px);
  background: var(--cf-accent-ink);
}

/* Segmented 分段选择器（2–5 项互斥单选） */
.cf-seg {
  display: inline-flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  max-inline-size: 100%;
  min-inline-size: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}

.cf-seg::-webkit-scrollbar {
  display: none;
}

.cf-seg--full {
  display: flex;
  inline-size: 100%;
}

.cf-seg--full > .cf-seg-btn {
  flex: 1 1 0%;
}

.cf-seg-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  block-size: 26px;
  min-block-size: 26px;
  padding-inline: 10px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--cf-ink-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex: none;
  touch-action: manipulation;
  transition: background-color 140ms var(--cf-ease), color 140ms var(--cf-ease), border-color 140ms var(--cf-ease);
}

.cf-seg-btn:hover:not([aria-pressed="true"]):not(.is-active) {
  color: var(--cf-ink-1);
}

.cf-seg-btn[aria-pressed="true"],
.cf-seg-btn.is-active {
  background: var(--cf-bg-panel);
  border-color: var(--cf-ln);
  color: var(--cf-ink-1);
  box-shadow: 0 1px 2px hsl(var(--cf-sh-hsl) / 0.08);
}

:host([data-theme="dark"]) .cf-seg-btn[aria-pressed="true"],
:host([data-theme="dark"]) .cf-seg-btn.is-active,
.cf-theme-scope[data-theme="dark"] .cf-seg-btn[aria-pressed="true"],
.cf-theme-scope[data-theme="dark"] .cf-seg-btn.is-active {
  background: var(--cf-bg-hover);
  border-color: var(--cf-ln-strong);
  color: var(--cf-ink-1);
}

.cf-chip {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  block-size: 26px;
  min-block-size: 26px;
  min-inline-size: 0;
  max-inline-size: 100%;
  padding-inline: 9px;
  border-radius: var(--cf-radius-pill);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-2);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease), color 140ms var(--cf-ease);
}

.cf-chip > span {
  display: block;
  min-inline-size: 0;
  max-inline-size: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cf-chip:hover {
  background: var(--cf-bg-hover);
  color: var(--cf-ink-1);
}

.cf-chip[aria-pressed="true"],
.cf-chip.is-active {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-accent);
}

/* ============================================================================
 * 6. 状态圆点、克制微标、横幅、行内二次确认条、空态与代码块
 * ========================================================================== */

.cf-dot {
  display: inline-block;
  inline-size: 6px;
  block-size: 6px;
  border-radius: 50%;
  background: var(--cf-ink-3);
  flex: none;
}

.cf-dot.is-ok {
  background: var(--cf-ok);
}

.cf-dot.is-warn {
  background: var(--cf-warn);
}

.cf-dot.is-err {
  background: var(--cf-err);
}

.cf-dot.is-accent {
  background: var(--cf-accent);
}

.cf-dot.is-muted {
  background: var(--cf-ink-3);
  opacity: 0.55;
}

.cf-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  block-size: 20px;
  padding-inline: 7px;
  border-radius: var(--cf-radius-pill);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-2);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  max-inline-size: 100%;
  flex: none;
}

.cf-badge--accent {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-accent);
}

.cf-badge--ok {
  background: var(--cf-ok-soft);
  border-color: var(--cf-ok-bd);
  color: var(--cf-ok);
}

.cf-badge--warn {
  background: var(--cf-warn-soft);
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-badge--err {
  background: var(--cf-err-soft);
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

.cf-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 11px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-1);
  font-size: 12.5px;
  line-height: 1.4;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-banner.is-ok {
  background: var(--cf-ok-soft);
  border-color: var(--cf-ok-bd);
  color: var(--cf-ok);
}

.cf-banner.is-warn {
  background: var(--cf-warn-soft);
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-banner.is-err {
  background: var(--cf-err-soft);
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

.cf-banner.is-accent {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-ink-1);
}

.cf-confirm-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 11px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-err-bd);
  background: var(--cf-err-soft);
  color: var(--cf-err);
  font-size: 12.5px;
  line-height: 1.4;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-confirm-msg {
  flex: 1 1 160px;
  min-inline-size: 0;
  font-weight: 500;
}

.cf-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 22px 16px;
  border-radius: var(--cf-radius-ctrl);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-3);
  font-size: 12.5px;
  text-align: center;
  line-height: 1.45;
}

.cf-empty .cf-cluster,
.cf-empty .cf-inline {
  justify-content: center;
}

.cf-mono-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-1);
  font-family: var(--cf-font-mono);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-block-size: 160px;
  overflow-y: auto;
}

.cf-btn-badge {
  block-size: 17px;
  padding-inline: 5px;
  font-size: 10.5px;
}

.cf-kb-drawer {
  border: 1px solid var(--cf-ln);
}

.cf-kb-list {
  display: flex;
  flex-direction: column;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  overflow: hidden;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-kb-item {
  padding: 8px 10px;
  border-block-end: 1px solid var(--cf-ln);
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-kb-item:last-child {
  border-block-end: 0;
}

.cf-kb-item.is-off .cf-kb-item-title,
.cf-kb-item.is-off .cf-kb-item-summary {
  opacity: 0.56;
}

.cf-kb-item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-inline-size: 0;
}

.cf-kb-item-check {
  flex: 1 1 200px;
  min-inline-size: 0;
  font-weight: 600;
}

.cf-kb-item-title {
  overflow-wrap: anywhere;
}

.cf-kb-item-summary {
  padding-inline-start: 22px;
}

.cf-kb-pre {
  margin: 2px 0 0;
  padding: 9px 11px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-canvas);
  color: var(--cf-ink-1);
  font-family: var(--cf-font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-block-size: 260px;
  overflow-y: auto;
  max-inline-size: 100%;
}

/* ============================================================================
 * 7. 四步流水线指示条（总控页与楼层骨架屏共用）
 * ========================================================================== */

.cf-pipe {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-pipe-step {
  appearance: none;
  padding: 7px 9px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-2);
  font: inherit;
  text-align: start;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  min-block-size: 44px;
  min-inline-size: 0;
  max-inline-size: 100%;
  overflow: hidden;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease), color 140ms var(--cf-ease);
}

button.cf-pipe-step {
  cursor: pointer;
}

button.cf-pipe-step:hover {
  background: var(--cf-bg-hover);
  border-color: var(--cf-accent-bd);
}

.cf-pipe-step.is-active {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
  color: var(--cf-accent);
}

.cf-pipe-step.is-done {
  background: var(--cf-ok-soft);
  border-color: var(--cf-ok-bd);
  color: var(--cf-ok);
}

.cf-pipe-step.is-paused {
  background: var(--cf-warn-soft);
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-pipe-step.is-warn {
  border-color: var(--cf-warn-bd);
}

.cf-pipe-name {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--cf-ink-1);
  white-space: nowrap;
  overflow: hidden;
}

.cf-pipe-name > .cf-dot:last-child {
  margin-inline-start: auto;
}

.cf-pipe-step.is-active .cf-pipe-name,
.cf-pipe-step.is-done .cf-pipe-name,
.cf-pipe-step.is-paused .cf-pipe-name {
  color: currentColor;
}

.cf-pipe-step.is-active .cf-dot {
  background: var(--cf-accent);
  box-shadow: 0 0 0 3px var(--cf-accent-soft);
  animation: cf-pulse 1.35s ease-in-out infinite;
}

.cf-pipe-step.is-done .cf-dot {
  background: var(--cf-ok);
}

.cf-pipe-step.is-paused .cf-dot,
.cf-pipe-step.is-warn .cf-dot {
  background: var(--cf-warn);
}

.cf-pipe-sub {
  font-size: 11px;
  color: var(--cf-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.25;
}

@keyframes cf-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.8); }
}

/* 移动端粗指针：保持视觉紧凑，通过 ::after 扩展 44x44px 触控热区，输入框防放大 */
@media (pointer: coarse) {
  .cf-icon-btn::after,
  .cf-btn--sm::after {
    content: "";
    position: absolute;
    inset: -8px;
  }

  .cf-chip {
    block-size: auto;
    min-block-size: 38px;
    padding-inline: 12px;
  }

  .cf-chip::after {
    content: "";
    position: absolute;
    inset: -3px;
  }

  .cf-cluster:has(.cf-chip),
  .cf-cluster--chips {
    gap: 10px 12px;
  }

  .cf-input,
  .cf-select,
  .cf-textarea {
    font-size: max(15px, 1em);
  }
}

.cf-media-fallback {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 180px;
  padding: 24px 16px;
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-2);
  text-align: center;
  cursor: default;
}

.cf-media-fallback-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--cf-ink-1);
}
`;

export const CARD_SHADOW_CSS = `
${THEME_TOKENS_CSS}
${CONTROLS_CSS}

:host {
  display: block;
  margin-block: 10px;
  container: cf-card / inline-size;
}

.cf-card {
  position: relative;
  font-family: var(--cf-font-sans);
  inline-size: 100%;
  max-inline-size: 640px;
  border-radius: var(--cf-radius-panel);
  overflow: hidden;
  background: var(--cf-bg-panel);
  border: 1px solid var(--cf-ln);
  box-shadow: none;
}

:host([data-cf-variant="embedded"]) {
  margin: 0;
  width: 100%;
  max-width: 100%;
  border-radius: inherit;
}

:host([data-cf-variant="embedded"]) .cf-card {
  margin: 0;
  width: 100%;
  max-width: 100%;
  border-radius: inherit;
}

/* 三档内嵌皮肤：compact / frameless */
:host([data-cf-variant="embedded"][data-cf-ui="compact"]) .cf-card {
  border: 0;
  background: transparent;
  border-radius: inherit;
}

:host([data-cf-variant="embedded"][data-cf-ui="compact"]) .cf-media-wrap {
  border-radius: inherit;
  overflow: hidden;
  inline-size: 100%;
}

:host([data-cf-variant="embedded"][data-cf-ui="compact"]) .cf-media-img {
  inline-size: 100%;
  block-size: auto;
  max-block-size: none;
  object-fit: cover;
}

:host([data-cf-variant="embedded"][data-cf-ui="frameless"]) {
  display: block;
  inline-size: 100%;
  block-size: 100%;
  margin: 0;
  border-radius: inherit;
}

:host([data-cf-variant="embedded"][data-cf-ui="frameless"]) .cf-card-mount,
:host([data-cf-variant="embedded"][data-cf-ui="frameless"]) .cf-card,
:host([data-cf-variant="embedded"][data-cf-ui="frameless"]) .cf-media-wrap {
  inline-size: 100%;
  block-size: 100%;
  max-inline-size: 100%;
  border: 0;
  background: transparent;
  border-radius: inherit;
}

:host([data-cf-variant="embedded"][data-cf-ui="frameless"]) .cf-media-img {
  inline-size: 100%;
  block-size: 100%;
  max-block-size: none;
  object-fit: cover;
}

/* compact 档右上角悬浮微工具胶囊 */
.cf-compact-tools {
  position: absolute;
  inset-block-start: 8px;
  inset-inline-end: 8px;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--cf-radius-pill);
  background: rgba(14, 16, 20, 0.74);
  border: 1px solid rgba(255, 255, 255, 0.16);
  color: #F4F5F7;
  backdrop-filter: blur(8px);
  pointer-events: auto;
  opacity: 0.84;
  transition: opacity 150ms var(--cf-ease), background-color 150ms var(--cf-ease);
}

@media (hover: hover) and (pointer: fine) {
  .cf-compact-tools {
    opacity: 0;
  }

  .cf-card:hover .cf-compact-tools,
  .cf-card:focus-within .cf-compact-tools,
  .cf-compact-tools:focus-within {
    opacity: 1;
  }
}

.cf-compact-ver {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding-inline-end: 3px;
  margin-inline-end: 2px;
  border-inline-end: 1px solid rgba(255, 255, 255, 0.18);
}

.cf-compact-ver-txt {
  font-size: 11px;
  font-weight: 600;
  color: #F4F5F7;
  padding-inline: 2px;
  line-height: 1;
}

.cf-compact-btn {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 24px;
  block-size: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: #F4F5F7;
  cursor: pointer;
  flex: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 120ms var(--cf-ease), color 120ms var(--cf-ease);
}

.cf-compact-btn:hover:not([disabled]) {
  background: rgba(255, 255, 255, 0.16);
}

.cf-compact-btn[aria-pressed="true"] {
  background: var(--cf-accent-solid);
  color: var(--cf-accent-ink);
}

.cf-compact-btn[disabled] {
  opacity: 0.45;
  cursor: not-allowed;
}

@media (pointer: coarse) {
  .cf-compact-tools {
    opacity: 0.84;
  }

  .cf-compact-btn::after {
    content: "";
    position: absolute;
    inset: -10px;
  }
}

/* 声明式内嵌槽位：四态原地托管（empty / empty-fallback / running / error） */
:host([data-cf-kind="portal-state"]) {
  margin: 0;
  inline-size: 100%;
  max-inline-size: 100%;
  border-radius: inherit;
}

:host([data-cf-kind="portal-state"][data-cf-state="empty-fallback"]) {
  position: absolute;
  inset-block-end: 8px;
  inset-inline-end: 8px;
  z-index: 4;
  inline-size: auto;
  max-inline-size: calc(100% - 16px);
  pointer-events: none;
}

.cf-slot-empty-pill {
  appearance: none;
  pointer-events: auto;
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  block-size: 30px;
  padding-inline: 11px;
  border-radius: var(--cf-radius-pill);
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(14, 16, 20, 0.78);
  color: #F4F5F7;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  backdrop-filter: blur(8px);
  touch-action: manipulation;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease);
}

.cf-slot-empty-pill:hover {
  background: rgba(15, 118, 110, 0.9);
  border-color: rgba(255, 255, 255, 0.36);
}

@media (pointer: coarse) {
  .cf-slot-empty-pill::after {
    content: "";
    position: absolute;
    inset: -7px;
  }
}

.cf-slot-empty-card {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 132px;
  aspect-ratio: var(--cf-slot-aspect, auto);
  padding: 18px 14px;
  border-radius: inherit;
  border: 1px dashed var(--cf-ln-strong);
  background: var(--cf-bg-subtle);
  color: var(--cf-ink-1);
  font: inherit;
  text-align: center;
  cursor: pointer;
  touch-action: manipulation;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease), color 140ms var(--cf-ease);
}

.cf-slot-empty-card:hover {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
}

.cf-slot-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 36px;
  block-size: 36px;
  border-radius: 50%;
  background: var(--cf-bg-panel);
  border: 1px solid var(--cf-ln);
  color: var(--cf-accent);
  flex: none;
}

.cf-slot-empty-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--cf-ink-1);
  line-height: 1.35;
}

/* 遵循 Modern Web Guidance skeleton 规范的框内加载态 */
.cf-slot-skel {
  --skeleton-tone: var(--cf-bg-subtle);
  --skeleton-tone: color-mix(in oklab, var(--cf-bg-subtle) 82%, var(--cf-ink-1) 18%);
  --skeleton-highlight: var(--cf-bg-panel);
  --skeleton-highlight: color-mix(in oklab, var(--cf-bg-subtle) 56%, var(--cf-bg-panel) 44%);
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  inline-size: 100%;
  min-block-size: 132px;
  aspect-ratio: var(--cf-slot-aspect, auto);
  padding: 14px;
  border-radius: inherit;
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  overflow: hidden;
}

.cf-slot-skel-bars {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1 1 auto;
  justify-content: center;
  min-block-size: 42px;
}

.cf-slot-skel-bar {
  block-size: 10px;
  border-radius: 5px;
  background-color: var(--skeleton-tone);
}

.cf-slot-skel-bar.is-w85 { inline-size: 85%; }
.cf-slot-skel-bar.is-w62 { inline-size: 62%; }
.cf-slot-skel-bar.is-w40 { inline-size: 40%; }

@keyframes cf-skel-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

@media (prefers-reduced-motion: no-preference) {
  .cf-slot-skel[aria-busy="true"] .cf-slot-skel-bar {
    background-image: linear-gradient(
      110deg,
      transparent 0%,
      var(--skeleton-highlight) 45%,
      transparent 90%
    );
    background-size: 200% 100%;
    background-attachment: fixed;
    animation: cf-skel-shimmer 1.8s linear infinite;
  }
}

@media (forced-colors: active) {
  .cf-slot-skel[aria-busy="true"] {
    --skeleton-tone: GrayText;
    --skeleton-highlight: GrayText;
  }
  .cf-slot-skel[aria-busy="true"] .cf-slot-skel-bar {
    forced-color-adjust: none;
  }
}

.cf-slot-skel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-inline-size: 0;
}

.cf-slot-skel-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--cf-ink-2);
}

.cf-slot-skel-status > span.cf-truncate {
  min-inline-size: 0;
}

.cf-slot-err {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  inline-size: 100%;
  min-block-size: 112px;
  padding: 12px 14px;
  border-radius: inherit;
  border: 1px solid var(--cf-err-bd);
  background: var(--cf-err-soft);
  color: var(--cf-err);
}

.cf-slot-err-head {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.4;
}

/* 四步骨架屏 */
.cf-skel {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--cf-bg-panel);
}

.cf-skel-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cf-skel-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--cf-accent);
}

.cf-skel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cf-skel-msg {
  font-size: 12px;
  color: var(--cf-ink-2);
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 成图展示与极简工具栏 */
.cf-media-wrap {
  position: relative;
  background: var(--cf-bg-canvas);
  cursor: zoom-in;
  display: flex;
  align-items: center;
  justify-content: center;
}

.cf-media-img {
  display: block;
  inline-size: 100%;
  max-block-size: 560px;
  object-fit: contain;
  background: var(--cf-bg-canvas);
}

.cf-media-top-badges {
  position: absolute;
  inset-block-start: 8px;
  inset-inline: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  pointer-events: none;
}

.cf-glass-pill {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  block-size: 22px;
  padding-inline: 8px;
  border-radius: var(--cf-radius-pill);
  background: rgba(14, 16, 20, 0.76);
  color: #F4F5F7;
  font-size: 11px;
  font-weight: 500;
  backdrop-filter: blur(6px);
}

.cf-card-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 10px;
  border-block-start: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
}

.cf-card-bar-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-inline-size: 0;
}

.cf-ver-pager {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  border: 1px solid var(--cf-ln);
  border-radius: var(--cf-radius-ctrl);
  background: var(--cf-bg-subtle);
  padding: 1px;
}

.cf-ver-pager .cf-icon-btn {
  border-color: transparent;
  inline-size: 24px;
  block-size: 24px;
}

.cf-ver-pager-txt {
  font-size: 11.5px;
  font-weight: 600;
  padding-inline: 5px;
  color: var(--cf-ink-2);
}

/* 审片与微调内联抽屉（浅层级 .cf-subzone 排版，零厚重套框） */
.cf-drawer {
  padding: 12px 14px;
  border-block-start: 1px solid var(--cf-ln);
  background: var(--cf-bg-canvas);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
  max-inline-size: 100%;
  overflow-x: clip;
}

.cf-drawer-sec {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-inline-size: 0;
}

.cf-drawer-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cf-drawer-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--cf-ink-1);
}

.cf-err-box {
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--cf-bg-panel);
}

@container cf-card (inline-size >= 440px) {
  .cf-pipe {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .cf-grid-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .cf-row {
    grid-template-columns: 112px minmax(0, 1fr);
    gap: 10px;
  }
}
`;

export const OVERLAY_SHADOW_CSS = `
${THEME_TOKENS_CSS}
${CONTROLS_CSS}

/* ============================================================================
 * 1. 原生模态 <dialog> 壳层（基础态不设 display，只在 [open] 时设 flex）
 * ========================================================================== */

.cf-dialog {
  padding: 0;
  margin: auto;
  font-family: var(--cf-font-sans);
  color-scheme: inherit;
  border: 1px solid var(--cf-ln-strong);
  border-radius: var(--cf-radius-shell);
  background: var(--cf-bg-canvas);
  color: var(--cf-ink-1);
  box-shadow: var(--cf-shadow-float);
  inline-size: min(880px, calc(100vw - 12px));
  max-inline-size: 100%;
  max-block-size: min(calc(90dvh - env(safe-area-inset-bottom, 0px)), 840px);
  min-inline-size: 0;
  overflow: hidden;
  container: cf-shell / inline-size;
}

.cf-dialog--lightbox {
  inline-size: min(1140px, calc(100vw - 12px));
  max-block-size: min(calc(92dvh - env(safe-area-inset-bottom, 0px)), 900px);
}

.cf-dialog--updater {
  inline-size: min(540px, calc(100vw - 14px));
  max-block-size: min(calc(86dvh - env(safe-area-inset-bottom, 0px)), 680px);
}

.cf-upd-ver-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cf-upd-changelog {
  max-block-size: 300px;
  overflow-y: auto;
  overscroll-behavior: contain;
  gap: 10px;
}

.cf-upd-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cf-upd-sec + .cf-upd-sec {
  padding-block-start: 10px;
  border-block-start: 1px solid var(--cf-ln);
}

.cf-upd-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cf-upd-sec-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--cf-ink-1);
}

.cf-upd-list {
  margin: 0;
  padding-inline-start: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--cf-ink-2);
}

.cf-upd-subhead {
  list-style: none;
  margin-inline-start: -18px;
  font-weight: 600;
  color: var(--cf-ink-1);
  margin-block-start: 4px;
}

.cf-dialog[open] {
  display: flex;
  flex-direction: column;
}

.cf-dialog:modal {
  overscroll-behavior: contain;
}

.cf-dialog::backdrop {
  background: rgb(0 0 0 / 0.54);
  backdrop-filter: blur(4px);
  overflow: hidden;
  overscroll-behavior: contain;
}

/* 顶栏与单行防折行五页签 */
.cf-wb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  background: var(--cf-bg-panel);
  border-block-end: 1px solid var(--cf-ln);
  flex: none;
  min-inline-size: 0;
}

.cf-wb-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
}

.cf-wb-logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 26px;
  block-size: 26px;
  border-radius: 7px;
  background: var(--cf-accent-solid);
  color: var(--cf-accent-ink);
  flex: none;
}

.cf-wb-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.3;
  color: var(--cf-ink-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cf-wb-head-acts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.cf-tablist {
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding-inline: 10px;
  background: var(--cf-bg-panel);
  border-block-end: 1px solid var(--cf-ln);
  overflow-x: auto;
  overflow-y: hidden;
  scroll-snap-type: inline proximity;
  scrollbar-width: none;
  flex: none;
  min-inline-size: 0;
}

.cf-tablist::-webkit-scrollbar {
  display: none;
}

.cf-tab {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: none;
  min-inline-size: 0;
  block-size: 38px;
  padding-inline: 12px;
  border: 0;
  background: transparent;
  color: var(--cf-ink-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  scroll-snap-align: start;
  touch-action: manipulation;
  transition: color 140ms var(--cf-ease), background-color 140ms var(--cf-ease);
}

.cf-tab > span {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cf-tab:hover {
  color: var(--cf-ink-1);
  background: var(--cf-bg-subtle);
}

/* 选中态不改 font-weight 防止宽度抖动，::after 2px 实底线兼顾强制色彩模式 */
.cf-tab[aria-selected="true"] {
  color: var(--cf-accent);
}

.cf-tab[aria-selected="true"]::after {
  content: "";
  position: absolute;
  inset-inline: 10px;
  inset-block-end: 0;
  border-block-end: 2px solid var(--cf-accent);
}

/* 对话框内部 Top Layer 轻提示浮层（不顶动正文布局） */
.cf-inline-toast {
  position: absolute;
  inset-block-start: 54px;
  inset-inline-start: 50%;
  transform: translateX(-50%);
  z-index: 60;
  display: flex;
  align-items: center;
  gap: 7px;
  max-inline-size: min(480px, calc(100% - 24px));
  padding: 8px 14px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  box-shadow: var(--cf-shadow-float);
  font-size: 12.5px;
  font-weight: 500;
  min-inline-size: 0;
  pointer-events: auto;
  transition: opacity 160ms var(--cf-ease);
}

.cf-inline-toast.is-ok {
  background: var(--cf-bg-panel);
  background: color-mix(in srgb, var(--cf-ok) 14%, var(--cf-bg-panel));
  border-color: var(--cf-ok-bd);
  color: var(--cf-ok);
}

.cf-inline-toast.is-warn {
  background: var(--cf-bg-panel);
  background: color-mix(in srgb, var(--cf-warn) 14%, var(--cf-bg-panel));
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-inline-toast.is-err {
  background: var(--cf-bg-panel);
  background: color-mix(in srgb, var(--cf-err) 14%, var(--cf-bg-panel));
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

/* 滚动主区：[role="tabpanel"] 本体零 padding/border/background，全挂 .cf-tab-body */
.cf-wb-scroll {
  flex: 1 1 auto;
  min-block-size: 0;
  min-inline-size: 0;
  max-inline-size: 100%;
  padding-block-end: env(safe-area-inset-bottom, 0px);
  overflow-x: clip;
  overflow-y: auto;
  touch-action: pan-y;
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--cf-ln-strong) transparent;
}

@supports not (scrollbar-color: auto) {
  .cf-wb-scroll {
    scrollbar-width: auto;
  }
  .cf-wb-scroll::-webkit-scrollbar {
    inline-size: 6px;
  }
  .cf-wb-scroll::-webkit-scrollbar-thumb {
    background: var(--cf-ln-strong);
    border-radius: 99px;
  }
}

.cf-tabpanel,
[role="tabpanel"] {
  display: block;
  padding: 0;
  margin: 0;
  border: 0;
  background: transparent;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-tab-body {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-sandbox-img {
  display: block;
  max-inline-size: 100%;
  max-block-size: 240px;
  object-fit: contain;
  border-radius: var(--cf-radius-ctrl);
  background: var(--cf-bg-canvas);
}

/* ============================================================================
 * 2. 世界书浅层级条目流（以 1px 分割线分隔，彻底消灭 4 层套娃）
 * ========================================================================== */

.cf-entry-list {
  display: flex;
  flex-direction: column;
  border-block-start: 1px solid var(--cf-ln);
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-entry {
  border-block-end: 1px solid var(--cf-ln);
  background: transparent;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-entry.is-locked {
  box-shadow: inset 2px 0 0 var(--cf-accent);
}

.cf-entry.is-disabled > .cf-entry-head .cf-entry-toggle {
  opacity: 0.52;
}

.cf-entry-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-block-size: 40px;
  padding: 4px 10px;
  min-inline-size: 0;
  max-inline-size: 100%;
  transition: background-color 120ms var(--cf-ease);
}

.cf-entry-head:hover {
  background: var(--cf-bg-subtle);
}

.cf-entry-head input[type="checkbox"] {
  inline-size: 15px;
  block-size: 15px;
  margin: 0;
  accent-color: var(--cf-accent);
  cursor: pointer;
  flex: none;
}

.cf-entry-toggle {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  padding: 2px 0;
  margin: 0;
  flex: 1 1 0%;
  min-inline-size: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  text-align: start;
  cursor: pointer;
}

.cf-entry-icon {
  display: inline-flex;
  align-items: center;
  color: var(--cf-ink-3);
  flex: none;
}

.cf-entry-icon.is-accent {
  color: var(--cf-accent);
}

.cf-entry-icon.is-ok {
  color: var(--cf-ok);
}

.cf-entry-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--cf-ink-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-inline-size: 0;
  flex: 0 1 auto;
}

.cf-entry-toggle:hover .cf-entry-title {
  color: var(--cf-accent);
}

.cf-entry-sub {
  font-size: 11.5px;
  color: var(--cf-ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-inline-size: 0;
  flex: 1 1 0%;
}

.cf-entry-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.cf-entry-chev {
  display: inline-flex;
  align-items: center;
  color: var(--cf-ink-3);
  transition: transform 150ms var(--cf-ease);
}

.cf-entry.is-open .cf-entry-chev {
  transform: rotate(180deg);
  color: var(--cf-accent);
}

.cf-entry-body {
  padding: 12px 14px;
  border-block-start: 1px solid var(--cf-ln);
  background: var(--cf-bg-subtle);
  background: color-mix(in srgb, var(--cf-bg-subtle) 55%, var(--cf-bg-panel));
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.cf-outfit-item {
  padding-block: 8px;
  border-block-start: 1px solid var(--cf-ln);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
}

.cf-outfit-item:first-child {
  border-block-start: 0;
  padding-block-start: 0;
}

.cf-checklist {
  max-block-size: 220px;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  min-inline-size: 0;
}

.cf-check-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 10px;
  border-block-end: 1px solid var(--cf-ln);
  font-size: 12px;
  cursor: pointer;
  min-inline-size: 0;
}

.cf-check-item:last-child {
  border-block-end: 0;
}

.cf-check-item:hover {
  background: var(--cf-bg-subtle);
}

.cf-check-item input[type="checkbox"] {
  inline-size: 15px;
  block-size: 15px;
  margin-block-start: 2px;
  accent-color: var(--cf-accent);
  flex: none;
}

/* ============================================================================
 * 3. 通道页：厂商快捷网格与大模型档案列表
 * ========================================================================== */

.cf-provider-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  min-inline-size: 0;
}

.cf-provider-item {
  appearance: none;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 7px 9px;
  border-radius: var(--cf-radius-ctrl);
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  font: inherit;
  text-align: start;
  cursor: pointer;
  min-inline-size: 0;
  transition: background-color 140ms var(--cf-ease), border-color 140ms var(--cf-ease);
}

.cf-provider-item:hover {
  background: var(--cf-bg-hover);
}

.cf-provider-item[aria-pressed="true"],
.cf-provider-item.is-active {
  background: var(--cf-accent-soft);
  border-color: var(--cf-accent-bd);
}

.cf-provider-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--cf-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-inline-size: 100%;
}

.cf-provider-meta {
  font-size: 11px;
  color: var(--cf-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-inline-size: 100%;
}

.cf-profile-list {
  display: flex;
  flex-direction: column;
  border-block-start: 1px solid var(--cf-ln);
  min-inline-size: 0;
}

.cf-profile-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 4px;
  border-block-end: 1px solid var(--cf-ln);
  min-inline-size: 0;
}

.cf-profile-item.is-active {
  background: var(--cf-accent-soft);
  padding-inline: 8px;
  border-radius: var(--cf-radius-ctrl);
}

.cf-profile-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-inline-size: 0;
  flex: 1 1 0%;
}

.cf-profile-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--cf-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cf-profile-meta {
  font-size: 11.5px;
  color: var(--cf-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ============================================================================
 * 4. 画廊网格与全屏对比灯箱
 * ========================================================================== */

.cf-gallery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 10px;
  min-inline-size: 0;
}

.cf-gallery-card {
  border-radius: 8px;
  border: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  transition: border-color 140ms var(--cf-ease);
}

.cf-gallery-card:hover {
  border-color: var(--cf-ln-strong);
}

.cf-gallery-thumb-btn {
  appearance: none;
  border: 0;
  padding: 0;
  background: var(--cf-bg-canvas);
  cursor: zoom-in;
  display: block;
  inline-size: 100%;
  aspect-ratio: 3 / 4;
  overflow: hidden;
}

.cf-gallery-thumb {
  display: block;
  inline-size: 100%;
  block-size: 100%;
  object-fit: cover;
  transition: transform 200ms var(--cf-ease);
}

.cf-gallery-thumb-btn:hover .cf-gallery-thumb {
  transform: scale(1.02);
}

.cf-gallery-meta {
  padding: 7px 8px;
  border-block-start: 1px solid var(--cf-ln);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
}

/* 全屏对比灯箱 */
.cf-lb-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1 1 auto;
  min-block-size: 0;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior: contain;
}

.cf-lb-stage {
  position: relative;
  background: var(--cf-bg-canvas);
  display: flex;
  align-items: center;
  justify-content: center;
  min-block-size: 260px;
  padding: 12px;
  overflow: hidden;
}

.cf-lb-img {
  display: block;
  max-inline-size: 100%;
  max-block-size: 66dvh;
  object-fit: contain;
  border-radius: var(--cf-radius-ctrl);
}

.cf-compare-box {
  position: relative;
  display: inline-block;
  max-inline-size: 100%;
  max-block-size: 66dvh;
  user-select: none;
  touch-action: pan-y;
}

.cf-compare-base {
  display: block;
  max-inline-size: 100%;
  max-block-size: 66dvh;
  object-fit: contain;
}

.cf-compare-top {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  object-fit: contain;
  clip-path: inset(0 calc(100% - var(--cf-split, 50%)) 0 0);
}

.cf-compare-handle {
  position: absolute;
  inset-block: 0;
  inset-inline-start: var(--cf-split, 50%);
  inline-size: 2px;
  background: #FFFFFF;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.42);
  transform: translateX(-50%);
  cursor: ew-resize;
  border: 0;
  padding: 0;
}

.cf-compare-handle::after {
  content: "";
  position: absolute;
  inset-block-start: 50%;
  inset-inline-start: 50%;
  inline-size: 24px;
  block-size: 24px;
  border-radius: 50%;
  background: var(--cf-accent-solid);
  border: 2px solid #FFFFFF;
  transform: translate(-50%, -50%);
  box-shadow: var(--cf-shadow-pop);
}

.cf-lb-side {
  border-block-start: 1px solid var(--cf-ln);
  background: var(--cf-bg-panel);
  padding: 12px 14px calc(12px + env(safe-area-inset-bottom, 0px));
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-inline-size: 0;
}

/* ============================================================================
 * 5. @container cf-shell 双端自适应断点（860px 桌面 <-> 390px 手机 0px 溢出）
 * ========================================================================== */

@container cf-shell (max-width: 519px) {
  .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-wb-brand {
    gap: 6px;
  }

  .cf-wb-brand-en {
    display: none;
  }

  [data-cf-wb-status] {
    flex-wrap: nowrap;
    min-inline-size: 0;
  }

  .cf-wb-sub-badge,
  [data-cf-wb-status] > :nth-child(n+2) {
    display: none;
  }

  .cf-tablist {
    padding-inline: 6px;
    gap: 0;
    overflow-x: hidden;
  }

  .cf-tab {
    flex: 1 1 0;
    min-inline-size: 0;
    justify-content: center;
    padding-inline: 3px;
    gap: 3px;
    font-size: 12px;
  }

  .cf-tab[aria-selected="true"]::after {
    inset-inline: 4px;
  }

  .cf-kb-item-summary {
    padding-inline-start: 0;
  }

  .cf-slot-ctrl {
    grid-template-columns: minmax(0, 1fr);
  }
}

@container cf-shell (max-width: 390px) {
  .cf-dialog--lightbox .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-dialog--lightbox .cf-wb-brand {
    gap: 5px;
  }

  .cf-dialog--lightbox .cf-wb-brand .cf-badge {
    flex: 0 1 auto;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cf-dialog--lightbox .cf-wb-head-acts {
    gap: 4px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn {
    padding-inline: 7px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn > span {
    display: none;
  }
}

@media (max-width: 390px) {
  .cf-dialog--lightbox .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-dialog--lightbox .cf-wb-brand {
    gap: 5px;
  }

  .cf-dialog--lightbox .cf-wb-brand .cf-badge {
    flex: 0 1 auto;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cf-dialog--lightbox .cf-wb-head-acts {
    gap: 4px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn {
    padding-inline: 7px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn > span {
    display: none;
  }
}

@media (max-height: 540px) {
  .cf-lb-stage {
    min-block-size: 160px;
    padding: 8px;
  }

  .cf-lb-img,
  .cf-compare-box,
  .cf-compare-base {
    max-block-size: 52dvh;
  }
}

@media (max-width: 520px) {
  .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-wb-brand {
    gap: 6px;
  }

  .cf-wb-brand-en {
    display: none;
  }

  [data-cf-wb-status] {
    flex-wrap: nowrap;
    min-inline-size: 0;
  }

  .cf-wb-sub-badge,
  [data-cf-wb-status] > :nth-child(n+2) {
    display: none;
  }

  .cf-tablist {
    padding-inline: 6px;
    gap: 0;
    overflow-x: hidden;
  }

  .cf-tab {
    flex: 1 1 0;
    min-inline-size: 0;
    justify-content: center;
    padding-inline: 3px;
    gap: 3px;
    font-size: 12px;
  }

  .cf-tab[aria-selected="true"]::after {
    inset-inline: 4px;
  }

  .cf-kb-item-summary {
    padding-inline-start: 0;
  }

  .cf-slot-ctrl {
    grid-template-columns: minmax(0, 1fr);
  }
}

@container cf-shell (max-width: 390px) {
  .cf-dialog--lightbox .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-dialog--lightbox .cf-wb-brand {
    gap: 5px;
  }

  .cf-dialog--lightbox .cf-wb-brand .cf-badge {
    flex: 0 1 auto;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cf-dialog--lightbox .cf-wb-head-acts {
    gap: 4px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn {
    padding-inline: 7px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn > span {
    display: none;
  }
}

@media (max-width: 390px) {
  .cf-dialog--lightbox .cf-wb-head {
    padding: 8px 10px;
    gap: 6px;
  }

  .cf-dialog--lightbox .cf-wb-brand {
    gap: 5px;
  }

  .cf-dialog--lightbox .cf-wb-brand .cf-badge {
    flex: 0 1 auto;
    min-inline-size: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cf-dialog--lightbox .cf-wb-head-acts {
    gap: 4px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn {
    padding-inline: 7px;
  }

  .cf-dialog--lightbox .cf-wb-head-acts .cf-btn > span {
    display: none;
  }
}

@media (max-height: 540px) {
  .cf-lb-stage {
    min-block-size: 160px;
    padding: 8px;
  }

  .cf-lb-img,
  .cf-compare-box,
  .cf-compare-base {
    max-block-size: 52dvh;
  }
}

@container cf-shell (inline-size >= 520px) {
  .cf-tab-body {
    padding: 14px 16px;
  }

  .cf-row {
    grid-template-columns: 128px minmax(0, 1fr);
    gap: 10px;
  }

  .cf-grid-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .cf-grid-num {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .cf-pipe {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@container cf-shell (inline-size >= 680px) {
  .cf-grid-3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .cf-provider-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .cf-lb-body {
    grid-template-columns: minmax(0, 1.35fr) minmax(300px, 0.9fr);
    overflow: hidden;
  }

  .cf-lb-side {
    border-block-start: 0;
    border-inline-start: 1px solid var(--cf-ln);
    overflow-y: auto;
    overflow-x: clip;
    scrollbar-gutter: stable;
    overscroll-behavior: contain;
  }
}
`;

export const FLOATING_DOCK_CSS = `
${THEME_TOKENS_CSS}

:host {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 990;
}

.cf-dock-wrap {
  position: fixed;
  font-family: var(--cf-font-sans);
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  touch-action: none;
  margin-block-end: env(safe-area-inset-bottom, 0px);
}

.cf-dock-wrap.is-right {
  flex-direction: row-reverse;
}

.cf-dock-wrap.is-dragging .cf-orb {
  opacity: 1;
  transform: scale(1.08);
  border-color: var(--cf-accent);
  cursor: grabbing;
  transition: none;
}

.cf-dock-wrap.is-dragging .cf-orb-pill {
  opacity: 0.72;
}

.cf-orb {
  appearance: none;
  position: relative;
  inline-size: 36px;
  block-size: 36px;
  border-radius: 50%;
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  box-shadow: var(--cf-shadow-pop);
  opacity: 0.88;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  padding: 0;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
  transition: transform 150ms var(--cf-ease), border-color 150ms var(--cf-ease), opacity 150ms ease, color 150ms ease;
}

.cf-orb svg,
.cf-orb * {
  pointer-events: none;
}

.cf-orb:hover {
  opacity: 1;
  transform: scale(1.05);
  border-color: var(--cf-accent);
  color: var(--cf-accent);
}

.cf-orb.is-busy {
  opacity: 1;
  color: var(--cf-accent);
  border-color: var(--cf-accent-bd);
}

.cf-orb.is-paused {
  opacity: 1;
  color: var(--cf-warn);
  border-color: var(--cf-warn-bd);
}

.cf-orb.is-err {
  opacity: 1;
  color: var(--cf-err);
  border-color: var(--cf-err-bd);
}

@keyframes cf-orb-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.cf-orb-ring {
  position: absolute;
  inset: -3px;
  border-radius: 50%;
  background: conic-gradient(
    var(--cf-accent) calc(var(--cf-step-pct, 0) * 1%),
    transparent 0
  );
  -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1.5px));
  mask: radial-gradient(farthest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1.5px));
  pointer-events: none;
  opacity: 0;
  transition: opacity 180ms ease;
}

.cf-orb.is-busy .cf-orb-ring {
  opacity: 1;
  animation: cf-orb-spin 2.4s linear infinite;
}

.cf-orb.is-paused .cf-orb-ring {
  opacity: 1;
  animation: none;
  background: conic-gradient(
    var(--cf-warn) calc(var(--cf-step-pct, 0) * 1%),
    transparent 0
  );
}

.cf-orb.is-err .cf-orb-ring {
  opacity: 1;
  animation: none;
  background: conic-gradient(
    var(--cf-err) calc(var(--cf-step-pct, 100) * 1%),
    transparent 0
  );
}

@media (prefers-reduced-motion: reduce) {
  .cf-orb.is-busy .cf-orb-ring {
    animation: none !important;
  }
}

.cf-orb-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  block-size: 28px;
  padding-inline: 4px;
  border-radius: var(--cf-radius-pill);
  border: 1px solid var(--cf-ln-strong);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  box-shadow: var(--cf-shadow-pop);
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  max-inline-size: min(74vw, 320px);
}

.cf-orb-pill.is-busy {
  border-color: var(--cf-accent-bd);
}

.cf-orb-pill.is-paused {
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-orb-pill.is-err {
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}

.cf-orb-pill-main {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  block-size: 100%;
  padding: 0 7px;
  border: 0;
  border-radius: var(--cf-radius-pill);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-inline-size: 0;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}

.cf-orb-pill-main:hover {
  background: var(--cf-bg-hover);
}

.cf-orb-pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

.cf-orb-pill-close {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 20px;
  block-size: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--cf-ink-3);
  cursor: pointer;
  flex: none;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 120ms ease, color 120ms ease;
}

.cf-orb-pill-close:hover {
  background: var(--cf-bg-hover);
  color: var(--cf-ink-1);
}

.cf-orb-pill.is-err .cf-orb-pill-close {
  color: var(--cf-err);
}

@media (pointer: coarse) {
  .cf-orb {
    inline-size: 40px;
    block-size: 40px;
  }
  .cf-orb::after {
    content: "";
    position: absolute;
    inset: -4px;
  }
  .cf-orb-pill {
    block-size: 32px;
    gap: 4px;
  }
  .cf-orb-pill-close {
    inline-size: 24px;
    block-size: 24px;
  }
  .cf-orb-pill-close::after {
    content: "";
    position: absolute;
    inset: -8px -8px -8px 2px;
  }
}

.cf-toast-stack {
  position: fixed;
  font-family: var(--cf-font-sans);
  inset-block-start: auto;
  inset-inline-end: auto;
  inset-block-end: calc(18px + env(safe-area-inset-bottom, 0px));
  inset-inline-start: 50%;
  transform: translateX(-50%);
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  pointer-events: none;
  z-index: 2147482500;
}

.cf-toast {
  pointer-events: auto;
  padding: 7px 14px;
  border-radius: var(--cf-radius-pill);
  background: var(--cf-bg-panel);
  color: var(--cf-ink-1);
  border: 1px solid var(--cf-ln-strong);
  box-shadow: var(--cf-shadow-float);
  font-size: 12.5px;
  font-weight: 500;
  max-inline-size: min(92vw, 460px);
  text-align: center;
}

.cf-toast.is-ok {
  border-color: var(--cf-ok-bd);
  color: var(--cf-ok);
}

.cf-toast.is-warn {
  border-color: var(--cf-warn-bd);
  color: var(--cf-warn);
}

.cf-toast.is-err {
  border-color: var(--cf-err-bd);
  color: var(--cf-err);
}
`;
