import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';

export function editorScrollbar(host: HTMLElement, rail: HTMLElement): Extension {
  return ViewPlugin.fromClass(class {
    private readonly cleanup: () => void;
    private readonly scheduleUpdate: () => void;

    constructor(view: EditorView) {
      const scroller = view.scrollDOM;
      const overlay = rail;
      const thumb = document.createElement('div');
      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      let frame: number | null = null;
      let hideTimer: ReturnType<typeof setTimeout> | null = null;
      let dragging = false;
      let hovering = false;
      let dragOffset = 0;
      let boundaryFrame: number | null = null;

      host.classList.add('has-custom-scrollbar');
      scroller.id = `moni-editor-scroller-${crypto.randomUUID()}`;
      overlay.classList.add('editor-scrollbar');
      overlay.dataset.slot = 'scrollbar';
      overlay.setAttribute('role', 'scrollbar');
      overlay.setAttribute('aria-label', '正文滚动条');
      overlay.setAttribute('aria-controls', scroller.id);
      overlay.setAttribute('aria-orientation', 'vertical');
      overlay.tabIndex = 0;
      thumb.className = 'editor-scrollbar-thumb';
      thumb.dataset.slot = 'scrollbar-thumb';
      overlay.append(thumb);

      const updateMetrics = () => {
        const scrollHeight = scroller.scrollHeight;
        const clientHeight = scroller.clientHeight;
        const maximum = Math.max(0, scrollHeight - clientHeight);
        const trackHeight = overlay.clientHeight;
        const overflowing = maximum > 1 && trackHeight > 0;
        const thumbHeight = overflowing
          ? Math.min(trackHeight, Math.max(32, trackHeight * clientHeight / scrollHeight))
          : 0;
        const top = overflowing
          ? (trackHeight - thumbHeight) * scroller.scrollTop / maximum
          : 0;
        overlay.classList.toggle('is-overflowing', overflowing);
        overlay.setAttribute('aria-valuemin', '0');
        overlay.setAttribute('aria-valuemax', String(Math.round(maximum)));
        overlay.setAttribute('aria-valuenow', String(Math.round(scroller.scrollTop)));
        thumb.style.height = `${thumbHeight}px`;
        thumb.style.transform = `translateY(${top}px)`;
      };

      const schedule = () => {
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          updateMetrics();
        });
      };

      const reveal = () => {
        if (!overlay.classList.contains('is-overflowing')) return;
        overlay.classList.add('is-visible');
        if (hideTimer) clearTimeout(hideTimer);
      };

      const hideSoon = () => {
        if (hideTimer) clearTimeout(hideTimer);
        if (dragging || hovering) return;
        hideTimer = setTimeout(() => overlay.classList.remove('is-visible'), 720);
      };

      const scrollToPointer = (event: PointerEvent) => {
        const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const trackHeight = overlay.clientHeight;
        const thumbHeight = thumb.getBoundingClientRect().height;
        const available = Math.max(1, trackHeight - thumbHeight);
        const top = Math.max(0, Math.min(available, event.clientY - overlay.getBoundingClientRect().top - dragOffset));
        scroller.scrollTop = top / available * maximum;
        updateMetrics();
      };

      const stopBoundaryCorrection = () => {
        if (boundaryFrame !== null) cancelAnimationFrame(boundaryFrame);
        boundaryFrame = null;
      };

      const scrollToBoundary = (direction: 'start' | 'end') => {
        stopBoundaryCorrection();
        let frames = 0;
        let previousHeight = -1;
        let stableFrames = 0;
        const step = () => {
          const height = scroller.scrollHeight;
          scroller.scrollTop = direction === 'end' ? height : 0;
          const atBoundary = direction === 'end'
            ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
            : scroller.scrollTop <= 0;
          stableFrames = previousHeight === height && atBoundary ? stableFrames + 1 : 0;
          previousHeight = height;
          frames += 1;
          if (stableFrames >= 3 || frames >= 90) {
            boundaryFrame = null;
            return;
          }
          boundaryFrame = requestAnimationFrame(step);
        };
        boundaryFrame = requestAnimationFrame(step);
      };

      overlay.addEventListener('pointerenter', () => {
        hovering = true;
        reveal();
      }, options);
      overlay.addEventListener('pointerleave', () => {
        hovering = false;
        hideSoon();
      }, options);
      overlay.addEventListener('pointerdown', (event) => {
        stopBoundaryCorrection();
        if (event.button !== 0 || !overlay.classList.contains('is-overflowing')) return;
        event.preventDefault();
        updateMetrics();
        dragging = true;
        overlay.classList.add('is-dragging');
        dragOffset = event.target === thumb
          ? event.clientY - thumb.getBoundingClientRect().top
          : thumb.getBoundingClientRect().height / 2;
        overlay.setPointerCapture(event.pointerId);
        reveal();
        scrollToPointer(event);
        overlay.focus({ preventScroll: true });
      }, options);
      overlay.addEventListener('pointermove', (event) => {
        if (dragging) scrollToPointer(event);
      }, options);
      const endDrag = (event: PointerEvent) => {
        if (!dragging) return;
        dragging = false;
        overlay.classList.remove('is-dragging');
        if (overlay.hasPointerCapture(event.pointerId)) overlay.releasePointerCapture(event.pointerId);
        hideSoon();
      };
      overlay.addEventListener('pointerup', endDrag, options);
      overlay.addEventListener('pointercancel', endDrag, options);
      overlay.addEventListener('keydown', (event) => {
        let next: number | null = null;
        if (event.key === 'ArrowUp') next = scroller.scrollTop - 48;
        if (event.key === 'ArrowDown') next = scroller.scrollTop + 48;
        if (event.key === 'PageUp') next = scroller.scrollTop - scroller.clientHeight * 0.85;
        if (event.key === 'PageDown') next = scroller.scrollTop + scroller.clientHeight * 0.85;
        if (event.key === 'Home') {
          event.preventDefault();
          event.stopPropagation();
          stopBoundaryCorrection();
          scroller.scrollTop = 0;
          reveal();
          schedule();
          return;
        }
        if (event.key === 'End') {
          event.preventDefault();
          event.stopPropagation();
          const position = view.state.doc.length;
          view.dispatch({
            selection: { anchor: position },
            effects: EditorView.scrollIntoView(position, { y: 'end' }),
          });
          scrollToBoundary('end');
          reveal();
          schedule();
          return;
        }
        if (next === null) return;
        event.preventDefault();
        event.stopPropagation();
        scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, next));
        reveal();
        schedule();
      }, options);
      overlay.addEventListener('focus', reveal, options);
      overlay.addEventListener('blur', hideSoon, options);
      scroller.addEventListener('wheel', stopBoundaryCorrection, { ...options, passive: true });
      scroller.addEventListener('scroll', () => {
        reveal();
        schedule();
      }, { ...options, passive: true });

      const observer = new ResizeObserver(schedule);
      observer.observe(host);
      observer.observe(scroller);
      observer.observe(view.contentDOM);
      observer.observe(rail);
      schedule();
      this.scheduleUpdate = schedule;

      this.cleanup = () => {
        if (frame !== null) cancelAnimationFrame(frame);
        stopBoundaryCorrection();
        if (hideTimer) clearTimeout(hideTimer);
        listeners.abort();
        observer.disconnect();
        overlay.replaceChildren();
        overlay.classList.remove('editor-scrollbar');
        overlay.removeAttribute('role');
        overlay.removeAttribute('aria-label');
        overlay.removeAttribute('aria-controls');
        overlay.removeAttribute('aria-orientation');
        overlay.removeAttribute('tabindex');
        host.classList.remove('has-custom-scrollbar');
      };
    }

    update() {
      this.scheduleUpdate();
    }

    destroy() {
      this.cleanup();
    }
  });
}
