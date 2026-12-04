import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import CreateHouseholdModal from './CreateHouseholdModal';

afterEach(() => {
  cleanup();
});

describe('CreateHouseholdModal', () => {
  it('is a labelled modal dialog', () => {
    render(<CreateHouseholdModal onSubmit={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Create Household' })).toHaveAttribute('aria-modal', 'true');
  });
});
