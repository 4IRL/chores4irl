import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { EllipsisVertical, Pencil, Trash2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

type RowActionsMenuProps = {
  onEdit?: () => void;
  onDelete: () => void;
  disabled?: boolean;
  /** Changing this value closes an open menu (a chore link closes it before scrolling). */
  closeSignal?: number;
};

type MenuItem = {
  label: string;
  text: string;
  icon: LucideIcon;
  className: string;
  action: () => void;
};

// Rough panel height used to decide, on open, whether the panel fits below the button.
const MENU_HEIGHT_ESTIMATE = 96;

// Desktop chore-row "⋮" menu (WAI-ARIA APG menu-button pattern). Clicks stop propagation so the
// row's bar-click completion never fires; key presses always propagate so document-level
// shortcuts (undo/redo) still see them.
export default function RowActionsMenu({
  onEdit,
  onDelete,
  disabled = false,
  closeSignal,
}: RowActionsMenuProps) {
  const buttonId = useId();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [focusIndex, setFocusIndex] = useState(0);
  const [flipUp, setFlipUp] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Derive-during-render reset (React-supported): disabling the button closes an open menu.
  if (disabled && open) setOpen(false);
  const [seenCloseSignal, setSeenCloseSignal] = useState(closeSignal);
  if (seenCloseSignal !== closeSignal) {
    setSeenCloseSignal(closeSignal);
    if (open) setOpen(false);
  }

  const items: MenuItem[] = [
    ...(onEdit
      ? [{ label: 'Edit chore', text: 'Edit', icon: Pencil, className: 'text-white', action: onEdit }]
      : []),
    { label: 'Delete chore', text: 'Delete', icon: Trash2, className: 'text-red-400', action: onDelete },
  ];
  const lastIndex = items.length - 1;

  // lastIndex re-runs the effect when the list shrinks: a removed, focused Edit hands focus to
  // Delete (now index 0); an out-of-range index is a no-op because the keyed Delete node keeps focus.
  useEffect(() => {
    if (open) itemRefs.current[focusIndex]?.focus();
  }, [open, focusIndex, lastIndex]);

  function openMenu(index: number) {
    const triggerBottom = triggerRef.current?.getBoundingClientRect().bottom ?? 0;
    setFlipUp(triggerBottom + MENU_HEIGHT_ESTIMATE > window.innerHeight);
    setFocusIndex(index);
    setOpen(true);
  }

  function closeAndFocusTrigger() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function handleTriggerClick(event: MouseEvent) {
    event.stopPropagation();
    if (open) setOpen(false);
    else openMenu(0);
  }

  function handleTriggerKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openMenu(0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(lastIndex);
    }
  }

  function handleMenuKeyDown(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setFocusIndex((index) => (index >= lastIndex ? 0 : index + 1));
        break;
      case 'ArrowUp':
        event.preventDefault();
        setFocusIndex((index) => {
          const current = Math.min(index, lastIndex);
          return current <= 0 ? lastIndex : current - 1;
        });
        break;
      case 'Home':
        event.preventDefault();
        setFocusIndex(0);
        break;
      case 'End':
        event.preventDefault();
        setFocusIndex(lastIndex);
        break;
      case 'Escape':
        event.preventDefault();
        closeAndFocusTrigger();
        break;
      case 'Tab':
        // No preventDefault: refocusing the trigger first lets the browser's Tab (or Shift+Tab)
        // move on from a mounted element instead of the item that unmounts.
        closeAndFocusTrigger();
        break;
    }
  }

  function handleItemClick(event: MouseEvent, action: () => void) {
    event.stopPropagation();
    closeAndFocusTrigger();
    action();
  }

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        id={buttonId}
        aria-label="Chore actions"
        title="Chore actions"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={disabled}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
        // While open, sit above the z-35 backdrop (below the z-40 panel) so a second click lands
        // on this button and toggles the menu closed.
        className={`h-8 w-8 rounded-full flex items-center justify-center bg-gray-700 enabled:hover:bg-gray-600 disabled:cursor-not-allowed text-white ${open ? 'relative z-[36]' : ''}`}
      >
        <EllipsisVertical size={15} />
      </button>
      {open && (
        <>
          {/* Swallows the dismissing outside click so it never reaches another row's bar. */}
          <div
            data-testid="row-actions-backdrop"
            aria-hidden="true"
            className="fixed inset-0 z-[35]"
            onClick={(event) => {
              event.stopPropagation();
              setOpen(false);
            }}
          />
          <div
            role="menu"
            id={menuId}
            aria-labelledby={buttonId}
            data-placement={flipUp ? 'up' : 'down'}
            onKeyDown={handleMenuKeyDown}
            className={`absolute right-0 z-40 min-w-32 ${flipUp ? 'bottom-full mb-1' : 'top-full mt-1'} rounded-lg bg-gray-800 py-1 shadow-lg`}
          >
            {items.map((item, index) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  aria-label={item.label}
                  onClick={(event) => handleItemClick(event, item.action)}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-gray-700 focus:bg-gray-700 focus:outline-none ${item.className}`}
                >
                  <Icon size={15} />
                  {item.text}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
