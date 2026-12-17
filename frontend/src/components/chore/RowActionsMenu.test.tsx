import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { isModalDialogOpen } from '@utils/openDialog';
import RowActionsMenu from './RowActionsMenu';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(props: { onEdit?: () => void; disabled?: boolean } = {}) {
  const onDelete = vi.fn();
  const onEdit = 'onEdit' in props ? props.onEdit : vi.fn();
  const parentSpy = vi.fn();
  const user = userEvent.setup();
  const tree = (treeProps: { onEdit?: () => void; disabled?: boolean }) => (
    <div onClick={parentSpy}>
      <RowActionsMenu onEdit={treeProps.onEdit} onDelete={onDelete} disabled={treeProps.disabled} />
    </div>
  );
  const { rerender: rerenderTree } = render(tree({ onEdit, disabled: props.disabled }));
  const rerender = (nextProps: { onEdit?: () => void; disabled?: boolean }) => rerenderTree(tree(nextProps));
  const trigger = screen.getByRole('button', { name: 'Chore actions' });
  return { user, trigger, onEdit, onDelete, parentSpy, rerender };
}

const editItem = () => screen.getByRole('menuitem', { name: 'Edit chore' });
const deleteItem = () => screen.getByRole('menuitem', { name: 'Delete chore' });

describe('RowActionsMenu', () => {
  it('renders a closed menu button', () => {
    const { trigger } = setup();
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens on click with both items and focuses the first', async () => {
    const { user, trigger } = setup();
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu', { name: 'Chore actions' })).toBeInTheDocument();
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    expect(editItem()).toHaveFocus();
    expect(deleteItem()).toBeInTheDocument();
  });

  it('renders only Delete when no edit handler is given', async () => {
    const { user, trigger } = setup({ onEdit: undefined });
    await user.click(trigger);
    expect(screen.queryByRole('menuitem', { name: 'Edit chore' })).toBeNull();
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    expect(deleteItem()).toHaveFocus();
  });

  it('keeps focus on a real item when the edit item disappears while open', async () => {
    const { user, trigger, rerender } = setup();
    await user.click(trigger);
    await user.keyboard('{ArrowDown}');
    expect(deleteItem()).toHaveFocus();
    rerender({ onEdit: undefined });
    expect(screen.getAllByRole('menuitem')).toHaveLength(1);
    expect(deleteItem()).toHaveFocus();
  });

  it('closes on a second click of the menu button without letting the click reach the row', async () => {
    const { user, trigger, parentSpy } = setup();
    await user.click(trigger);
    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(parentSpy).not.toHaveBeenCalled();
  });

  // jsdom has no hit-testing, so this pins the stacking classes: while open the button sits above
  // the z-35 backdrop (so a second click lands on it) and below the z-40 panel.
  it('lifts the menu button above the backdrop only while the menu is open', async () => {
    const { user, trigger } = setup();
    expect(trigger).not.toHaveClass('z-[36]');
    await user.click(trigger);
    expect(screen.getByTestId('row-actions-backdrop')).toHaveClass('z-[35]');
    expect(trigger).toHaveClass('relative', 'z-[36]');
    expect(screen.getByRole('menu')).toHaveClass('z-40');
    await user.click(trigger);
    expect(trigger).not.toHaveClass('z-[36]');
  });

  it.each([['{Enter}'], [' ']])(
    'opens with %s on the focused button and focuses the first item without running an action',
    async (key) => {
      const { user, trigger, onEdit, onDelete } = setup();
      trigger.focus();
      await user.keyboard(key);
      expect(screen.getByRole('menu')).toBeInTheDocument();
      expect(editItem()).toHaveFocus();
      expect(onEdit).not.toHaveBeenCalled();
      expect(onDelete).not.toHaveBeenCalled();
    },
  );

  it('opens with ArrowDown focusing the first item', async () => {
    const { user, trigger } = setup();
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(editItem()).toHaveFocus();
  });

  it('opens with ArrowUp focusing the last item', async () => {
    const { user, trigger } = setup();
    trigger.focus();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(deleteItem()).toHaveFocus();
  });

  it('wraps with ArrowDown/ArrowUp and jumps with Home/End', async () => {
    const { user, trigger } = setup();
    await user.click(trigger);
    expect(editItem()).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(deleteItem()).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(editItem()).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(deleteItem()).toHaveFocus();
    await user.keyboard('{Home}');
    expect(editItem()).toHaveFocus();
    await user.keyboard('{End}');
    expect(deleteItem()).toHaveFocus();
  });

  it('closes on Escape and returns focus to the menu button', async () => {
    const { user, trigger } = setup();
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('closes on an outside click without letting the click reach the row', async () => {
    const { user, trigger, parentSpy } = setup();
    await user.click(trigger);
    parentSpy.mockClear();
    await user.click(screen.getByTestId('row-actions-backdrop'));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('row-actions-backdrop')).toBeNull();
  });

  // user-event resolves its Tab destination from the original (now unmounted) item, so the keydown
  // is fired directly: the browser's own Tab then moves on from wherever focus sits.
  it.each([[false], [true]])(
    'closes on Tab from an item and leaves focus on the menu button, shiftKey=%s',
    async (shiftKey) => {
      const { user, trigger } = setup();
      await user.click(trigger);
      const notPrevented = fireEvent.keyDown(editItem(), { key: 'Tab', shiftKey });
      expect(notPrevented).toBe(true);
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement).not.toHaveAttribute('role', 'menuitem');
      expect(trigger).toHaveFocus();
    },
  );

  it('runs Edit once, closes and returns focus to the menu button', async () => {
    const { user, trigger, onEdit, onDelete } = setup();
    await user.click(trigger);
    await user.click(editItem());
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('runs Delete once, closes and returns focus to the menu button', async () => {
    const { user, trigger, onEdit, onDelete } = setup();
    await user.click(trigger);
    await user.click(deleteItem());
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('does not propagate clicks on the button or an item', async () => {
    const { user, trigger, parentSpy } = setup();
    await user.click(trigger);
    await user.click(deleteItem());
    expect(parentSpy).not.toHaveBeenCalled();
  });

  it('lets keydown events reach document listeners', async () => {
    const keydownSpy = vi.fn();
    document.addEventListener('keydown', keydownSpy);
    try {
      const { user, trigger } = setup();
      const sawZ = () => keydownSpy.mock.calls.some(([event]) => event.key === 'z');

      trigger.focus();
      await user.keyboard('{Control>}z{/Control}');
      expect(sawZ()).toBe(true);

      keydownSpy.mockClear();
      await user.click(trigger);
      expect(editItem()).toHaveFocus();
      await user.keyboard('{Control>}z{/Control}');
      expect(sawZ()).toBe(true);
    } finally {
      document.removeEventListener('keydown', keydownSpy);
    }
  });

  it('disables the button so the menu cannot open', async () => {
    const { user, trigger } = setup({ disabled: true });
    expect(trigger).toBeDisabled();
    await user.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves focus to Delete when the focused edit item disappears while open', async () => {
    const { user, trigger, rerender } = setup();
    await user.click(trigger);
    expect(editItem()).toHaveFocus();
    rerender({ onEdit: undefined });
    expect(deleteItem()).toHaveFocus();
  });

  it('closes an open menu when the button becomes disabled', async () => {
    const { user, trigger, onEdit, rerender } = setup();
    await user.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    rerender({ onEdit, disabled: true });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByTestId('row-actions-backdrop')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders a non-modal backdrop while open', async () => {
    const { user, trigger } = setup();
    await user.click(trigger);
    expect(screen.getByTestId('row-actions-backdrop')).toBeInTheDocument();
    expect(isModalDialogOpen()).toBe(false);
  });

  it('opens above the button when the panel would overflow the viewport bottom', async () => {
    vi.stubGlobal('innerHeight', 200);
    const { user, trigger } = setup();
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ bottom: 190 } as DOMRect);
    await user.click(trigger);
    expect(screen.getByRole('menu')).toHaveAttribute('data-placement', 'up');
  });

  it('opens below the button when there is room', async () => {
    vi.stubGlobal('innerHeight', 200);
    const { user, trigger } = setup();
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ bottom: 50 } as DOMRect);
    await user.click(trigger);
    expect(screen.getByRole('menu')).toHaveAttribute('data-placement', 'down');
  });
});
