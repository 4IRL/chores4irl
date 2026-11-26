import { describe, it, expect, afterEach } from 'vitest';
import { isModalDialogOpen } from './openDialog';

afterEach(() => {
  document.body.replaceChildren();
});

describe('isModalDialogOpen', () => {
  it('is false on an empty body', () => {
    expect(isModalDialogOpen()).toBe(false);
  });

  it('is true while a modal dialog is mounted', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    expect(isModalDialogOpen()).toBe(true);
  });

  it('is false for a dialog without aria-modal', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    expect(isModalDialogOpen()).toBe(false);
  });
});
