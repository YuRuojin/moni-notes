import { LegacyMigrationDialog } from './LegacyMigrationDialog';
import { SettingsDialog } from './SettingsDialog';
import type { Vault } from '../types';

/** 启动器与工作区都需要设置的迁移入口：设置窗口与原型数据迁移向导。 */
export function SurfaceDialogs({ vault }: { vault: Vault | null }) {
  return (
    <>
      <SettingsDialog vault={vault} />
      <LegacyMigrationDialog />
    </>
  );
}
