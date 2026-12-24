/**
 * Reports a failed file operation to the user. Dismissing a file dialog rejects its promise
 * with `"cancel"` or an `AbortError`, and neither is a failure.
 */
export function reportDialogError(ctx: {error(message: string): unknown}, message: string, err: unknown): void {
  if (err === 'cancel' || (err instanceof Error && err.name === 'AbortError')) {
    return
  }

  // eslint-disable-next-line no-console
  console.error(err)
  ctx.error(message)
}
