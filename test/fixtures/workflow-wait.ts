export async function until(check: () => boolean | Promise<boolean>, description: string, timeout = 20_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) { throw new Error(`Timed out: ${description}`); }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
