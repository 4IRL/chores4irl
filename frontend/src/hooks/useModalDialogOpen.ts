import { useEffect, useState } from 'react';
import { pendingLinkStore } from '../links/pendingLink';
import { isModalDialogOpen } from '../utils/openDialog';

/**
 * Watches `document.body` for a dialog opening or closing and reports it. A true-to-false change is
 * re-checked on the next animation frame before it is reported.
 */
class ModalDialogWatcher {
  private frame: number | null = null;
  private reported = isModalDialogOpen();
  private observer = new MutationObserver(() => this.sync());

  private readonly onChange: (open: boolean) => void;

  constructor(onChange: (open: boolean) => void) {
    this.onChange = onChange;
  }

  start(): void {
    this.report(isModalDialogOpen());
    this.observer.observe(document.body, { childList: true });
  }

  dispose(): void {
    this.observer.disconnect();
    this.cancelFrame();
    pendingLinkStore.setDialogHeld(false);
  }

  private report(value: boolean): void {
    this.reported = value;
    this.onChange(value);
    pendingLinkStore.setDialogHeld(value);
  }

  private cancelFrame(): void {
    if (this.frame === null) return;
    cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  private recheck = (): void => {
    this.frame = null;
    if (!isModalDialogOpen()) this.report(false);
  };

  private sync(): void {
    if (isModalDialogOpen()) {
      this.cancelFrame();
      if (!this.reported || !pendingLinkStore.isDialogHeld()) this.report(true);
      return;
    }
    // Something else held the link on a dialog seen at capture: also released here.
    if ((this.reported || pendingLinkStore.isDialogHeld()) && this.frame === null) {
      this.frame = requestAnimationFrame(this.recheck);
    }
  }
}

/**
 * True while a modal dialog is open. Every dialog is a portal to `document.body`, so a
 * `MutationObserver` on its children re-runs `isModalDialogOpen()`. A true-to-false change is
 * re-checked on the next animation frame before it is reported, so a dialog that is replaced by
 * another (Keep editing, the edit-conflict dialog) never reports false in between.
 *
 * It also tells the pending-link store, which holds a waiting link while a dialog is open.
 */
export function useModalDialogOpen(): boolean {
  const [open, setOpen] = useState(() => isModalDialogOpen());

  useEffect(() => {
    const watcher = new ModalDialogWatcher(setOpen);
    watcher.start();
    return () => watcher.dispose();
  }, []);

  return open;
}
