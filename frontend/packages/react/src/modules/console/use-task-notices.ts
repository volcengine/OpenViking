import { useEffect, useMemo, useState, type ReactNode } from 'react';

type TaskNoticeKind = 'info' | 'success' | 'warning' | 'error' | 'loading';

type TaskNoticeContent = {
  id: string;
  title: ReactNode;
  content: ReactNode;
  btn?: ReactNode;
  className?: string;
  duration?: number;
  onDismiss?: () => void;
};

export type TaskNotice = TaskNoticeContent & {
  type: TaskNoticeKind;
  expires?: number;
};

export function useTaskNotices() {
  const [notices, setNotices] = useState<TaskNotice[]>([]);
  const api = useMemo(() => {
    const show = (type: TaskNoticeKind) => (notice: TaskNoticeContent) => {
      const expires = notice.duration
        ? Date.now() + notice.duration
        : undefined;
      const next = { ...notice, type, expires };
      setNotices((current) =>
        current.some((item) => item.id === notice.id)
          ? current.map((item) => (item.id === notice.id ? next : item))
          : [...current, next],
      );
    };
    return {
      info: show('info'),
      success: show('success'),
      warning: show('warning'),
      error: show('error'),
      loading: show('loading'),
      remove: (id: string) =>
        setNotices((current) => current.filter((item) => item.id !== id)),
    };
  }, []);

  useEffect(() => {
    const expires = Math.min(...notices.flatMap((item) => item.expires ?? []));
    if (!Number.isFinite(expires)) return;
    const timer = setTimeout(
      () =>
        setNotices((current) =>
          current.filter(
            (item) => item.expires === undefined || item.expires > Date.now(),
          ),
        ),
      Math.max(expires - Date.now(), 0),
    );
    return () => clearTimeout(timer);
  }, [notices]);
  return [api, notices] as const;
}
