import { AppDialog } from '../components/AppDialog';
import { SettingsView } from '../components/SettingsView';
import { useApp } from './AppContext';
import type { Vault } from '../types';

export function SettingsDialog({ vault }: { vault: Vault | null }) {
  const { settingsOpen, closeSettings } = useApp();
  return (
    <AppDialog open={settingsOpen} size="settings" title="设置" description="管理编辑器、文件、外观、快捷键、插件、外部 Agent、数据与同步选项。" footer={null} onClose={closeSettings}>
      <SettingsView vault={vault} />
    </AppDialog>
  );
}
