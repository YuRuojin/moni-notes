import { useEffect } from 'react';
import { notificationOpen } from 'animal-island-ui';
import { Info, X, XCircle } from 'lucide-react';
import { subscribeNotices } from '../lib/notify';

/** 通知类型对应的扁平图标，与界面其他位置的图标来自同一个图标库。 */
const noticeIcons = {
  info: Info,
  error: XCircle,
} as const;

const closeIcon = <X size={16} aria-hidden />;

/** 把应用各处发出的通知显示为右下角提示。启动器与工作区各挂载一个。 */
export function Notifier() {
  useEffect(() => subscribeNotices(({ message, type }) => {
    const Icon = noticeIcons[type];
    notificationOpen({
      message,
      type,
      position: 'bottomRight',
      duration: type === 'error' ? 7 : 4,
      icon: <Icon size={18} aria-hidden />,
      closeIcon,
    });
  }), []);
  return null;
}
