import { useEffect, useState } from 'react';
import { Button } from 'animal-island-ui';
import { Copy, Minus, Square, X } from 'lucide-react';
import { getCurrentWindow } from '@tauri-apps/api/window';

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    const window = getCurrentWindow();
    void window.isMaximized().then((value) => { if (active) setMaximized(value); });
    void window.onResized(() => {
      void window.isMaximized().then((value) => { if (active) setMaximized(value); });
    }).then((listener) => { unlisten = listener; });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return (
    <div className="window-controls" aria-label="窗口控制">
      <Button type="text" size="small" className="window-control" icon={<Minus size={17} />} aria-label="最小化窗口" title="最小化" onClick={() => void getCurrentWindow().minimize()} />
      <Button
        type="text"
        size="small"
        className="window-control"
        icon={maximized ? <Copy size={15} /> : <Square size={15} />}
        aria-label={maximized ? '还原窗口' : '最大化窗口'}
        title={maximized ? '还原' : '最大化'}
        onClick={() => void getCurrentWindow().toggleMaximize()}
      />
      <Button type="text" size="small" className="window-control" icon={<X size={17} />} aria-label="关闭窗口" title="关闭" onClick={() => void getCurrentWindow().close()} />
    </div>
  );
}
