import { Button } from 'animal-island-ui';
import { AppTooltip as Tooltip } from './AppTooltip';
import { Files, Search, Settings, Trash2 } from 'lucide-react';

interface QuickRailProps {
  onFiles: () => void;
  onSearch: () => void;
  onTrash: () => void;
  onSettings: () => void;
}

export function QuickRail({ onFiles, onSearch, onTrash, onSettings }: QuickRailProps) {
  return (
    <nav className="quick-rail" data-slot="panel" aria-label="快捷功能">
      <Tooltip title="文件" placement="right-start"><Button type="text" size="small" icon={<Files size={20} />} aria-label="文件" onClick={onFiles} /></Tooltip>
      <Tooltip title="搜索" placement="right-start"><Button type="text" size="small" icon={<Search size={20} />} aria-label="搜索" onClick={onSearch} /></Tooltip>
      <Tooltip title="回收站" placement="right-start"><Button type="text" size="small" icon={<Trash2 size={20} />} aria-label="回收站" onClick={onTrash} /></Tooltip>
      <div className="quick-rail-bottom">
        <Tooltip title="设置" placement="right-end"><Button type="text" size="small" icon={<Settings size={20} />} aria-label="设置" onClick={onSettings} /></Tooltip>
      </div>
    </nav>
  );
}
