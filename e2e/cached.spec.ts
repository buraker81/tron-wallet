import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

// W52 (ADR 0048): the saved last-known state is on screen at once with a marker, then replaced by the real reads.
// `?mock=cached`: stateCache() returns a copy from 5 min ago (1 TRX lower), the real balance reads take 1.5 s.

test('saved balances show at once with a marker, then the real values replace them', async ({ page }) => {
  await page.goto('/?mock=cached')
  const marker = page.getByTestId('freshness')
  const firstRow = page.locator('.addr-list li').first()
  await expect(marker).toBeVisible()
  await expect(marker).toHaveText('updating…')
  const saved = await firstRow.innerText()
  // real reads land: marker switches to "updated", the first row's figure changes (saved copy was 1 TRX lower)
  await expect(marker).toHaveText(/^updated (just now|\d+ s ago)$/, { timeout: 10_000 })
  expect(await firstRow.innerText()).not.toBe(saved)
})

test('marker has no accessibility violations while the saved copy is shown', async ({ page }) => {
  await page.goto('/?mock=cached')
  await expect(page.getByTestId('freshness')).toHaveText('updating…')
  const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze()
  const hard = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes[0]?.target}`)
  expect(hard).toEqual([])
})

test('without a saved copy the marker only appears once a value was read', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('freshness')).toHaveText(/^updated /, { timeout: 10_000 })
})
