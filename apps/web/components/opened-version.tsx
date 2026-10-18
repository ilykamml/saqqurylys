"use client";

import { useEffect } from 'react';

/** Effects run on an opened screen, not when Next prefetches its server component payload. */
export function OpenedVersion({ token, csrf }: { token: string; csrf: string }) {
  useEffect(() => {
    let sent = false;
    const record = () => {
      if (sent || document.visibilityState !== 'visible') return;
      sent = true;
      const form = new FormData();
      form.set('csrf', csrf);
      form.set('token', token);
      void fetch('/api/work/version-seen', { method: 'POST', body: form, cache: 'no-store', keepalive: true }).catch(() => {});
    };
    record();
    document.addEventListener('visibilitychange', record);
    return () => document.removeEventListener('visibilitychange', record);
  }, [token, csrf]);
  return null;
}
