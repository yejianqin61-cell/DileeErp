export async function waitForAnswerDone(page, { expect, timeout = 30_000, turn } = {}) {
  const assistant = turn ?? page.getByTestId("agent-message-assistant").last();
  await expect(page.getByTestId("business-query-phase")).toHaveCount(0, { timeout });
  await expect(page.getByTestId("business-query-cancel")).toHaveCount(0, { timeout });
  await expect(assistant.getByTestId("business-query-answer")).toBeVisible({ timeout });
  await expect(assistant.getByTestId("business-query-error")).toHaveCount(0, { timeout: 1_000 });
  await expect(page.getByTestId("agent-notice")).toHaveCount(0, { timeout: 1_000 });
}
