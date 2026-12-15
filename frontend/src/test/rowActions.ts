import { within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';

// Desktop (fine-pointer) chore rows keep Edit and Delete behind the "Chore actions" menu: open it,
// then choose the item.
export async function clickRowAction(
  user: ReturnType<typeof userEvent.setup>,
  row: HTMLElement,
  action: 'Edit chore' | 'Delete chore',
): Promise<void> {
  await user.click(within(row).getByRole('button', { name: 'Chore actions' }));
  await user.click(within(row).getByRole('menuitem', { name: action }));
}
