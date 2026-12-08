# Agent Note: 开屏标记的描边改由边框绘制

Status: implemented

## Problem

开屏界面的标记用 22 像素圆角的容器显示方形 Logo。描边原本由容器底色从图片四周露出形成：容器内容盒 76 像素、图片 72 像素，四周各露出 2 像素薄荷色。容器的圆角把图片四角裁掉，露出的底色在四个角消失，看起来像描边在边角处淡化；方形 Logo 的描边在四角是完整的。

同一处还有第二个缺陷：开屏样式内联在 `index.html` 中，应用样式表加载后 `* { box-sizing: border-box }` 生效，标记从内容盒变成边框盒，内容盒缩到 72 像素，与图片同大，底色不再露出，描边整体消失，外框由 80 像素变成 76 像素，位置移动约 1.8 像素。首帧与前端显示不一致。

启动器标记与仓库切换标记也有 `background: var(--animal-primary-color-bg)`：图片铺满标记，底色只在圆角边缘透出一圈浅色痕迹。

## Decision

`index.html` 的 `.moni-splash-mark` 用边框绘制描边：`border: 2px solid var(--splash-accent-soft)`，边框跟随圆角，四个角的粗细与直边一致。图片改为 `width: 100%; height: 100%; object-fit: cover` 铺满内容盒，不再依赖固定像素尺寸。

开屏界面与失败提示自己写死盒模型：`#moni-splash, #moni-splash *, .moni-fatal, .moni-fatal * { box-sizing: border-box; }`。`#moni-splash` 增加 `font-weight: 500`，与应用正文字重一致；`.moni-splash-card` 固定 `width: 320px; max-width: 100%`，字体就绪前后文字宽度变化时标记位置不动。样式表加载前后标记、卡片、状态文字与装饰的几何完全一致。

`src/app/app.css` 的 `.launcher-mark` 与 `.vault-switcher-mark` 去掉被图片完全盖住的底色。启动器标记保留原有的 `border: 3px solid var(--animal-bg-color-secondary)`，切换器标记不加描边环：按钮底色本身是浅色，加环只会缩小图标。

## Alternatives considered

### 给图片加同样的圆角，继续用底色露出描边

图片圆角与容器圆角相同时，四个角露出的是外圆与内圆之间的月牙形，比直边薄，痕迹仍然存在。边框由浏览器沿圆角路径绘制，厚度处处相等。

### 用外扩阴影绘制描边

`box-shadow: 0 0 0 2px` 也能画出跟随圆角的环。阴影画在布局盒之外，标记的可见尺寸比布局尺寸大 4 像素，与启动器标记用边框绘制的外框不一致，窗口缩放时还可能被相邻的裁剪边界切掉。

### 只在样式表加载之后补上描边

首帧由内联样式决定，样式表加载后再改标记尺寸会让标记在启动过程中跳动一次。开屏自己写死盒模型后，加载前后是同一套几何。

## Consequences

描边在四个直边与四个角都是 2 像素。样式表加载前后的差异只剩字体就绪带来的名称字形变化与装饰动画相位。启动器与切换器标记的圆角边缘不再有浅色痕迹。

克隆开屏做测量时必须保留 `#moni-splash` 这个 id：调色板变量由 `vite.config.ts` 挂在带 id 的选择器上，去掉 id 之后边框与底色都会失效。

## Testing

- `node .scratch/e2e/splash-diff.mjs release`：样式表加载前后标记、卡片、状态文字与装饰的几何一致；首帧与加载后的标记截图用 `.scratch/tools/compare-png.ps1` 比较，不同像素 0 个。
- `.scratch/tools/stroke-report.ps1` 读取截图像素：开屏标记四个直边各 2 像素描边，圆角对角线上有完整描边像素；启动器四个直边各 3 像素；切换器四个直边 0 像素。
- `node .scratch/e2e/run-all.mjs release`：10 个场景、242 项全部通过。

开屏界面的加载与替换时机见[单仓库启动器与启动流程](../architecture/2026-12-05-single-vault-launcher-and-startup.md)。
