// 指针光效：把指针位置写进玻璃表面，样式表据此绘制跟随指针的高光。
// 只有根元素带 data-light='on'（主题声明了 effects.pointerLight）并且没有关闭动效时才工作；
// 只在已有元素上写自定义属性，不新增节点，也不拦截指针事件。
import { lightSurfaceSelectors } from './adapter';

const selector = lightSurfaceSelectors.join(', ');

let installed = false;
let frame = 0;
let pending: { clientX: number; clientY: number; target: EventTarget | null } | null = null;
let active: HTMLElement | null = null;

function lightEnabled() {
  const root = document.documentElement;
  if (root.dataset.light !== 'on') return false;
  const motion = root.dataset.motion;
  if (motion === 'reduced') return false;
  return motion === 'full' || !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function clear(element: HTMLElement) {
  element.removeAttribute('data-light-surface');
  element.style.removeProperty('--moni-light-x');
  element.style.removeProperty('--moni-light-y');
}

function release() {
  if (!active) return;
  clear(active);
  active = null;
}

function paint() {
  frame = 0;
  const event = pending;
  pending = null;
  if (!event) return;
  const found = event.target instanceof Element ? event.target.closest(selector) : null;
  const surface = found instanceof HTMLElement ? found : null;
  if (active && active !== surface) clear(active);
  active = surface;
  if (!surface) return;
  const rect = surface.getBoundingClientRect();
  surface.setAttribute('data-light-surface', '');
  surface.style.setProperty('--moni-light-x', `${Math.round(event.clientX - rect.left)}px`);
  surface.style.setProperty('--moni-light-y', `${Math.round(event.clientY - rect.top)}px`);
}

export function installLightFx() {
  if (installed) return;
  installed = true;
  document.addEventListener(
    'pointermove',
    (event) => {
      if (!lightEnabled()) {
        release();
        return;
      }
      pending = { clientX: event.clientX, clientY: event.clientY, target: event.target };
      if (!frame) frame = window.requestAnimationFrame(paint);
    },
    { passive: true },
  );
  document.documentElement.addEventListener('pointerleave', () => {
    pending = null;
    release();
  });
  // 主题或动效设置变化时立即收掉光斑，避免上一个主题留下的高光停在界面上
  new MutationObserver(() => {
    if (lightEnabled()) return;
    pending = null;
    release();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-light', 'data-motion'] });
}
