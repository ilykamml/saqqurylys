"use client";

import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import { moveIn } from "./motion";

export function JobDialog({ children, title, selected, label }: { children: ReactNode; title: string; selected: boolean; label: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => { if (selected && dialog.current && !dialog.current.open) { dialog.current.showModal(); moveIn(dialog.current); } }, [selected]);
  return <><button type="button" className="text-button" onClick={() => { dialog.current?.showModal(); moveIn(dialog.current); }}>{label} →</button><dialog ref={dialog} className="job-dialog" aria-labelledby={heading}><div className="gallery-dialog-heading"><h2 id={heading}>{title}</h2><button type="button" className="icon-button secondary" aria-label="Закрыть задание" onClick={() => dialog.current?.close()}>×</button></div>{children}</dialog></>;
}
