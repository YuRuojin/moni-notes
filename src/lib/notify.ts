export type NoticeType = 'info' | 'error';

export interface Notice {
  id: number;
  type: NoticeType;
  message: string;
}

const NOTICE_EVENT = 'moni:notice';
const pending: Notice[] = [];
let listeners = 0;
let sequence = 0;

/** 通知通过事件交给当前挂载的界面显示，启动根组件因此无需依赖界面组件库。
 * 界面尚未挂载时产生的通知先保留，在第一个订阅者出现时补发。 */
export function showNotice(message: string, type: NoticeType = 'info') {
  const notice: Notice = { id: ++sequence, type, message };
  if (listeners === 0) {
    pending.push(notice);
    if (pending.length > 20) pending.shift();
    return;
  }
  window.dispatchEvent(new CustomEvent<Notice>(NOTICE_EVENT, { detail: notice }));
}

export function subscribeNotices(listener: (notice: Notice) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<Notice>).detail);
  listeners += 1;
  window.addEventListener(NOTICE_EVENT, handler);
  while (pending.length) listener(pending.shift()!);
  return () => {
    listeners -= 1;
    window.removeEventListener(NOTICE_EVENT, handler);
  };
}
