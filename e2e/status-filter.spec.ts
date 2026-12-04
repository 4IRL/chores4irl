import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { signE2eJwt } from './sign-jwt.js';
import { loadPorts } from '../scripts/ports.mjs';

const BACKEND_URL = `http://localhost:${loadPorts().ports.TT_BACKEND_PORT}`;

function headers(token: string) {
  return { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' };
}

// Completed now, so it lands in the done-today bucket while the seeded chores stay overdue.
async function createThrowaway(request: APIRequestContext, token: string, name: string): Promise<number> {
  const res = await request.post(`${BACKEND_URL}/api/chores`, {
    headers: headers(token),
    data: {
      name,
      roomId: 1,
      dateLastCompleted: new Date().toISOString(),
      duration: 5,
      frequency: 3,
      clientId: `e2e-status-${name}-${Date.now()}`,
    },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { data: { id: number } }).data.id;
}

// Tolerates a 404 but fails on any other error, so a leaked chore fails here, not in a later spec.
async function cleanup(request: APIRequestContext, token: string, id: number) {
  const res = await request.delete(`${BACKEND_URL}/api/chores/${id}`, { headers: headers(token) });
  expect(res.ok() || res.status() === 404).toBe(true);
}

async function openAs(page: Page, token: string) {
  await page.setExtraHTTPHeaders({ 'Cf-Access-Jwt-Assertion': token });
  await page.goto('/');
}

const barFor = (page: Page, name: string) => page.getByTestId('chore-bar').filter({ hasText: name });

test('tapping a status segment filters the list and tapping it again clears the filter', async ({
  page,
  request,
}) => {
  const token = await signE2eJwt('member-e2e@example.com');
  // A per-run suffix so a chore leaked by an earlier failed run cannot match.
  const name = `E2E Done Today ${Date.now()}`;
  // Created before the page loads; deleted in finally, since timezone-parity expects exactly the seeded chores.
  const id = await createThrowaway(request, token, name);
  try {
    await openAs(page, token);
    await expect(barFor(page, 'Vacuum')).toBeVisible();
    await expect(barFor(page, name)).toBeVisible();

    const doneButton = page.getByTestId('status-count-segment-done').getByRole('button');
    await doneButton.click();
    await expect(doneButton).toHaveAttribute('aria-pressed', 'true');
    await expect(barFor(page, name)).toBeVisible();
    await expect(barFor(page, 'Vacuum')).toHaveCount(0);

    await doneButton.click();
    await expect(doneButton).toHaveAttribute('aria-pressed', 'false');
    await expect(barFor(page, 'Vacuum')).toBeVisible();
  } finally {
    await cleanup(request, token, id);
  }
});
