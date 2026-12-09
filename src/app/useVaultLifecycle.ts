import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { flushVaultDocuments, holdVaultDocuments, releaseVaultDocuments, resumeVaultDocuments } from '../lib/documentStore';
import { markdownWorker } from '../lib/markdownWorker';
import { failureMessage } from '../lib/vaultApi';

export function useVaultLifecycle(
  vaultId: string,
  saveUiNow: () => Promise<void>,
  setSwitching: Dispatch<SetStateAction<boolean>>,
  releasedRef: RefObject<boolean>,
  detachPresence: () => void,
) {

  useEffect(() => {
    const current = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let closing = false;
    void current.onCloseRequested(async (event) => {
      if (closing) return;
      event.preventDefault();
      closing = true;
      setSwitching(true);
      try {
        await flushVaultDocuments(vaultId);
        await saveUiNow();
      } catch (error) {
        console.error('关闭窗口前无法完成保存', error);
      } finally {
        await current.destroy();
      }
    }).then((stop) => {
      unlisten = stop;
    });
    return () => {
      unlisten?.();
    };
  }, [vaultId, saveUiNow, setSwitching]);

  const release = useCallback(async () => {
    if (releasedRef.current) return;
    setSwitching(true);
    holdVaultDocuments(vaultId);
    try {
      await flushVaultDocuments(vaultId);
      await saveUiNow();
      await releaseVaultDocuments(vaultId);
    } catch (error) {
      resumeVaultDocuments(vaultId);
      setSwitching(false);
      throw new Error(`当前仓库的内容没有保存成功，仓库保持不变。${failureMessage(error)}`);
    }
    releasedRef.current = true;
    markdownWorker.release();
    detachPresence();
  }, [vaultId, saveUiNow, setSwitching, detachPresence]);

  return { release };
}
