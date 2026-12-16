import { expect, test } from '@playwright/test';
import crypto from 'node:crypto';

test.use({
  channel: 'msedge',
  headless: true,
  launchOptions: {
    args: ['--enable-unsafe-webgpu'],
  },
});

test('scrubbing changes the canvas frame', async ({ page }) => {
  page.on('console', msg => console.log(`console:${msg.type()}: ${msg.text()}`));
  page.on('pageerror', err => console.log(`pageerror: ${err.message}`));

  await page.goto('http://localhost:3857', { waitUntil: 'networkidle' });

  await page.setInputFiles('#fileInput', 'scrub-fixture.mp4');
  await page.waitForSelector('#player:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(1500);

  const canvas = page.locator('#canvas');
  const before = await canvas.screenshot();
  const beforeHash = crypto.createHash('sha1').update(before).digest('hex');
  console.log(`beforeHash=${beforeHash}`);
  console.log(`timeBefore=${await page.locator('#time').textContent()}`);

  await page.evaluate(() => {
    const scrubber = document.getElementById('scrubber');
    scrubber.value = '700';
    scrubber.dispatchEvent(new Event('input', { bubbles: true }));
  });

  await page.waitForTimeout(2000);

  const after = await canvas.screenshot();
  const afterHash = crypto.createHash('sha1').update(after).digest('hex');
  console.log(`afterHash=${afterHash}`);
  console.log(`timeAfter=${await page.locator('#time').textContent()}`);

  expect(afterHash).not.toBe(beforeHash);
});

test('dragging the scrubber updates the canvas frame', async ({ page }) => {
  await page.goto('http://localhost:3857', { waitUntil: 'networkidle' });

  await page.setInputFiles('#fileInput', 'scrub-fixture.mp4');
  await page.waitForSelector('#player:not(.hidden)', { timeout: 15000 });
  await page.waitForTimeout(1500);

  const canvas = page.locator('#canvas');
  const before = await canvas.screenshot();
  const beforeHash = crypto.createHash('sha1').update(before).digest('hex');
  console.log(`dragBeforeHash=${beforeHash}`);

  const scrubber = page.locator('#scrubber');
  const box = await scrubber.boundingBox();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();

  await page.waitForTimeout(2000);

  const after = await canvas.screenshot();
  const afterHash = crypto.createHash('sha1').update(after).digest('hex');
  console.log(`dragAfterHash=${afterHash}`);
  console.log(`dragTimeAfter=${await page.locator('#time').textContent()}`);

  expect(afterHash).not.toBe(beforeHash);
});
