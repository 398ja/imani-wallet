import type { Page } from '@playwright/test'

/**
 * Sign in through onboarding with a pasted key, exactly as a customer would.
 *
 * Since #325 "Log in" opens a backup (Drive or file), and pasting the key sits
 * behind "Use your backup key instead". The form's submit is also labelled
 * "Log in", so it is clicked only after the start screen has gone.
 */
export async function loginWithKey(page: Page, nsec: string, passphrase: string): Promise<void> {
  await page.getByRole('button', { name: 'Log in' }).click()
  await page.getByRole('button', { name: 'Use your backup key instead' }).click()
  await page.getByPlaceholder('Paste your backup key').fill(nsec)
  await page.getByPlaceholder('Choose a passphrase').fill(passphrase)
  await page.getByPlaceholder('Confirm passphrase').fill(passphrase)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
}
