import { useEffect } from 'react';
import { notificationOpen } from 'animal-island-ui';
import { subscribeNotices } from '../lib/notify';

/** 把应用各处发出的通知显示为右下角提示。启动器与工作区各挂载一个。 */
export function Notifier() {
  useEffect(() => subscribeNotices(({ message, type }) => {
    notificationOpen({ message, type, position: 'bottomRight', duration: type === 'error' ? 7 : 4 });
  }), []);
  return null;
}
