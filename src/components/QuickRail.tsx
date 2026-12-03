import { Button, Tooltip } from 'animal-island-ui';
import { FilesIcon, SearchIcon, SettingsIcon, TrashIcon } from 'naive-icons';

interface QuickRailProps {
  onFiles: () => void;
  onSearch: () => void;
  onTrash: () => void;
  onSettings: () => void;
}

export function QuickRail({ onFiles, onSearch, onTrash, onSettings }: QuickRailProps) {
  return (
    <nav className="quick-rail" aria-label="快捷功能">
      <Tooltip title="文件" placement="right"><Button type="text" size="small" icon={<FilesIcon size={20} />} aria-label="文件" onClick={onFiles} /></Tooltip>
      <Tooltip title="搜索" placement="right"><Button type="text" size="small" icon={<SearchIcon size={20} />} aria-label="搜索" onClick={onSearch} /></Tooltip>
      <Tooltip title="回收站" placement="right"><Button type="text" size="small" icon={<TrashIcon size={19} />} aria-label="回收站" onClick={onTrash} /></Tooltip>
      <div className="quick-rail-bottom">
        <Tooltip title="设置" placement="right"><Button type="text" size="small" icon={<SettingsIcon size={20} />} aria-label="设置" onClick={onSettings} /></Tooltip>
      </div>
    </nav>
  );
}
