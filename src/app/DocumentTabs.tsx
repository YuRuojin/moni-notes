import { Button } from 'animal-island-ui';
import { FileText, X } from 'lucide-react';
import { AppTooltip as Tooltip } from '../components/AppTooltip';

export interface DocumentTab {
  id: string;
  name: string;
  /** 从仓库根目录到笔记的完整路径，包含目录名与笔记名。 */
  path: string[];
}

interface DocumentTabsProps {
  vaultId: string;
  tabs: DocumentTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

export function DocumentTabs({ vaultId, tabs, activeId, onSelect, onClose }: DocumentTabsProps) {
  if (tabs.length === 0) return null;
  return (
    <div className="document-tabs" role="tablist" aria-label="已打开的笔记">
      {tabs.map((tab, index) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            className={`document-tab${active ? ' is-active' : ''}`}
            data-slot="tab"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-menu-context="tree-note"
            data-shortcut-scope="tabs"
            data-vault-id={vaultId}
            data-node-id={tab.id}
            data-note-id={tab.id}
            onClick={() => onSelect(tab.id)}
            onAuxClick={(event) => {
              if (event.button === 1) onClose(tab.id);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(tab.id);
              }
              if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                event.preventDefault();
                const step = event.key === 'ArrowRight' ? 1 : -1;
                const next = (index + step + tabs.length) % tabs.length;
                onSelect(tabs[next].id);
                (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
              }
            }}
          >
            <FileText size={16} />
            <Tooltip title={tab.path.join(' / ')}>
              <span className="document-tab-name">{tab.name}</span>
            </Tooltip>
            <Button
              type="text"
              size="small"
              className="document-tab-close"
              icon={<X size={14} />}
              aria-label={`关闭 ${tab.name}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
            />
          </div>
        );
      })}
    </div>
  );
}
