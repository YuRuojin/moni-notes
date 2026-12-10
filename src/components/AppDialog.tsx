import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Button } from 'animal-island-ui';
import { X } from 'lucide-react';
import './AppDialog.css';

interface AppDialogProps {
  open: boolean;
  title: string;
  description?: string;
  size?: 'default' | 'settings';
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}

interface DialogView {
  title: string;
  description?: string;
  size: 'default' | 'settings';
  footer?: ReactNode;
  children: ReactNode;
}

export function AppDialog({ open, title, description, size = 'default', footer, onClose, children }: AppDialogProps) {
  const clipId = `moni-dialog-${useId().replace(/:/g, '')}`;
  const [mounted, setMounted] = useState(open);
  const [seenOpen, setSeenOpen] = useState(open);
  const [reopened, setReopened] = useState(false);
  const latest = useRef<DialogView | null>(null);
  if (open) latest.current = { title, description, size, footer, children };

  // 退出阶段里重新打开：遮罩与面板已经可见，直接回到最终状态，不重播入场动画
  if (open !== seenOpen) {
    setSeenOpen(open);
    setReopened(open && mounted);
  }

  // 记录指针按下那一刻对话框是否已经打开。组件库把外部按下的关闭动作推迟到随后的点击事件处理，
  // 退出阶段里按下的那一次点击（例如点了重新打开对话框的按钮）会在对话框打开之后才到达，不能让它把对话框关掉
  const openRef = useRef(open);
  const openAtPointerDown = useRef(false);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  useEffect(() => {
    const record = () => { openAtPointerDown.current = openRef.current; };
    document.addEventListener('pointerdown', record, true);
    return () => document.removeEventListener('pointerdown', record, true);
  }, []);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    // 系统或应用设置要求减少动态效果时没有退出动画，立即卸载；应用内选择“完整动效”时覆盖系统偏好
    const attribute = document.documentElement.dataset.motion;
    const reduced = attribute === 'reduced' || (attribute !== 'full' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const duration = reduced ? 0 : 180;
    const timer = window.setTimeout(() => setMounted(false), duration);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  const view = open ? { title, description, size, footer, children } : latest.current;
  const shouldRender = open || mounted;
  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen && open) onClose(); }}>
      {shouldRender && view ? (
        <Dialog.Portal forceMount>
          {/* 组件库给遮罩写死了内联的 pointer-events: auto；关闭过程中必须放开点击，否则淡出期间整个界面点不动 */}
          <Dialog.Overlay forceMount className="app-dialog-overlay" data-state={open ? 'open' : 'closed'} data-instant={reopened ? 'true' : undefined} style={{ pointerEvents: open ? 'auto' : 'none' }} />
          <Dialog.Content
            forceMount
            className={`app-dialog${view.size === 'settings' ? ' app-dialog-settings' : ''}`}
            data-slot="dialog"
            data-state={open ? 'open' : 'closed'}
            data-instant={reopened ? 'true' : undefined}
            aria-hidden={!open}
            onPointerDownOutside={(event) => { if (!openAtPointerDown.current) event.preventDefault(); }}
          >
            <div className="app-dialog-frame">
            <div
              className="app-dialog-bubble"
              style={{ '--moni-dialog-clip': `url(#${clipId})` } as CSSProperties}
            >
              <svg className="app-dialog-clip" aria-hidden="true">
                <defs>
                  <clipPath id={clipId} clipPathUnits="objectBoundingBox">
                    <path d="M0.501,0.005 L0.501,0.005 L0.523,0.005 L0.549,0.006 C0.704,0.01,0.796,0.017,0.825,0.027 L0.827,0.028 C0.872,0.045,0.939,0.044,0.978,0.17 C1,0.254,1,0.365,0.99,0.505 L0.988,0.513 C0.979,0.558,0.971,0.598,0.965,0.633 C0.956,0.689,0.979,0.77,0.964,0.865 C0.953,0.928,0.921,0.966,0.869,0.979 C0.821,0.986,0.773,0.992,0.726,0.995 L0.712,0.996 L0.694,0.997 C0.648,1,0.586,1,0.507,1 L0.501,1 L0.464,1 C0.385,1,0.325,0.998,0.283,0.995 C0.234,0.992,0.184,0.987,0.133,0.979 C0.081,0.966,0.05,0.928,0.039,0.865 C0.023,0.77,0.047,0.689,0.037,0.633 C0.031,0.595,0.023,0.552,0.013,0.505 C-0.006,0.365,-0.002,0.254,0.024,0.17 C0.064,0.045,0.13,0.045,0.174,0.028 L0.175,0.028 C0.204,0.017,0.303,0.009,0.474,0.005 L0.501,0.005" />
                  </clipPath>
                </defs>
              </svg>
              <div className="app-dialog-header">
                <Dialog.Title className="app-dialog-title">{view.title}</Dialog.Title>
                <Dialog.Description className={view.description ? 'app-dialog-description' : 'visually-hidden'}>
                  {view.description ?? `${view.title}对话框`}
                </Dialog.Description>
              </div>
              <div className="app-dialog-body">{view.children}</div>
              {view.footer ? <div className="app-dialog-footer">{view.footer}</div> : null}
            </div>
              <Dialog.Close asChild>
                <Button type="primary" className="app-dialog-close" icon={<X size={20} />} aria-label={`关闭${view.title}`} tabIndex={open ? 0 : -1} />
              </Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      ) : null}
    </Dialog.Root>
  );
}
