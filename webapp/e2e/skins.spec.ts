import { expect, test } from '@playwright/test';

for (const skin of ['soft', 'candy', 'gem']) {
  test(`${skin} persists and plays on both WebGL boards`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (/shader error|INVALID_OPERATION|VALIDATE_STATUS/i.test(message.text())) errors.push(message.text());
    });
    await page.addInitScript(() => {
      localStorage.setItem('rotathree.tutorial.v1', 'true');
      localStorage.setItem('rotathree.cube-tutorial.v1', 'true');
    });
    await page.goto('/');
    await page.getByRole('button', { name: /Настройки/ }).click();
    await page.getByRole('tab', { name: 'Вид', exact: true }).click();
    const previews = page.locator('.skins .block-row');
    await expect(previews).toHaveCount(6);
    await expect
      .poll(() => previews.evaluateAll((rows) => new Set(rows.map((row) => row.getAttribute('src'))).size))
      .toBe(6);
    await page.locator(`[data-skin="${skin}"]`).click();
    await page.reload();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rotathree.settings.v2')!).look.skin)).toBe(skin);
    await page.getByRole('button', { name: /Кампания/ }).click();
    await page.getByRole('button', { name: /Уровень 1, цель 1200/ }).click();
    const verify = async () => {
      await expect(page.locator('.game__readout')).toBeVisible();
      await expect
        .poll(() =>
          page.locator('.stage__canvas').evaluate((canvas) => {
            const gl = (canvas as HTMLCanvasElement).getContext('webgl2');
            return (
              gl && gl.drawingBufferWidth > 0 && gl.getError() === gl.NO_ERROR && !!gl.getParameter(gl.CURRENT_PROGRAM)
            );
          }),
        )
        .toBe(true);
    };
    await verify();
    await page.reload();
    await page.getByRole('button', { name: /Шесть стаканов в 3D/ }).click();
    await page.getByRole('button', { name: 'Играть', exact: true }).click();
    await verify();
    expect(errors).toEqual([]);
  });
}

test('a browser without WebGL can exit the game instead of showing an empty field', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
    localStorage.setItem('rotathree.tutorial.v1', 'true');
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Кампания/ }).click();
  await page.getByRole('button', { name: /Уровень 1, цель 1200/ }).click();
  await expect(page.getByText(/Для игры нужен WebGL 2/)).toBeVisible();
  await page.getByRole('button', { name: 'В меню', exact: true }).click();
  await expect(page.getByRole('button', { name: /Кампания/ })).toBeVisible();
});
