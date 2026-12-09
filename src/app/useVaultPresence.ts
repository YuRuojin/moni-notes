import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness.js';
import { failureMessage, onPresence, vaultApi } from '../lib/vaultApi';
import { showNotice } from '../lib/notify';

export interface PresencePeer {
  clientId: number;
  name: string;
  color: string;
  documentId: string | null;
}

type PresenceUpdateHandler = (delta: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => void;

const PRESENCE_COLORS = ['#e0704a', '#3f9a63', '#3f7fbf', '#a86bc9', '#c99a2e', '#2f9c9c'];
const PRESENCE_ORIGIN = 'moni-presence';

function presenceColor(seed: string) {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  return PRESENCE_COLORS[hash % PRESENCE_COLORS.length];
}

export function useVaultPresence(vaultId: string, openDocumentId: string | null, releasedRef: RefObject<boolean>) {
  const [deviceName, setDeviceName] = useState('我');
  const [peers, setPeers] = useState<PresencePeer[]>([]);
  const presenceRef = useRef<{ doc: Y.Doc; awareness: Awareness; onUpdate: PresenceUpdateHandler } | null>(null);

  useEffect(() => {
    let active = true;
    void vaultApi.syncProfile(vaultId)
      .then((view) => {
        if (active) setDeviceName(view.profile.deviceName.trim() || '协作者');
      })
      .catch((error: unknown) => {
        if (active) showNotice(`同步配置无法读取：${failureMessage(error)}`, 'error');
      });
    return () => { active = false; };
  }, [vaultId]);

  useEffect(() => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const onUpdate: PresenceUpdateHandler = (delta, origin) => {
      if (origin === PRESENCE_ORIGIN || releasedRef.current) return;
      const update = encodeAwarenessUpdate(awareness, delta.added.concat(delta.updated, delta.removed));
      void vaultApi.publishPresence(vaultId, Array.from(update)).catch((error: unknown) => showNotice(`协作状态无法发送：${failureMessage(error)}`, 'error'));
    };
    const onChange = () => {
      const next: PresencePeer[] = [];
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID) return;
        next.push({
          clientId,
          name: typeof state.name === 'string' ? state.name : '协作者',
          color: typeof state.color === 'string' ? state.color : PRESENCE_COLORS[0],
          documentId: typeof state.documentId === 'string' ? state.documentId : null,
        });
      });
      setPeers(next);
    };
    awareness.on('update', onUpdate);
    awareness.on('change', onChange);
    presenceRef.current = { doc, awareness, onUpdate };
    return () => {
      awareness.off('update', onUpdate);
      awareness.off('change', onChange);
      awareness.destroy();
      doc.destroy();
      presenceRef.current = null;
    };
  }, [vaultId, releasedRef]);

  useEffect(() => {
    const presence = presenceRef.current;
    if (!presence) return;
    presence.awareness.setLocalStateField('name', deviceName);
    presence.awareness.setLocalStateField('color', presenceColor(deviceName));
  }, [deviceName]);

  useEffect(() => {
    presenceRef.current?.awareness.setLocalStateField('documentId', openDocumentId);
  }, [openDocumentId]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void onPresence((event) => {
      const presence = presenceRef.current;
      if (active && presence && event.vaultId === vaultId) {
        applyAwarenessUpdate(presence.awareness, new Uint8Array(event.update), PRESENCE_ORIGIN);
      }
    }).then((stop) => {
      if (active) unlisten = stop;
      else stop();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [vaultId]);

  const detach = useCallback(() => {
    const presence = presenceRef.current;
    if (presence) presence.awareness.off('update', presence.onUpdate);
  }, []);

  return { peers, detach };
}
