/**
 * Returns the secret that signs and verifies room tokens. The web app, the
 * WebSocket server and the AI worker must all be given the same value.
 *
 * There is deliberately no default: a secret committed to the source code would
 * let anyone forge tokens. Read it on demand rather than at import time, so
 * that `next build` works without the secret.
 */
export function getRoomJwtSecret(): string {
  const secret = process.env.ROOM_JWT_SECRET || process.env.JWT_SECRET;

  if (!secret) {
    throw new Error(
      "ROOM_JWT_SECRET is not set. Set the same random value for the web app, the WebSocket server and the AI worker."
    );
  }

  return secret;
}
