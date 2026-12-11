// A request body read with a limit (agents' uploads).

/** at most `limit` bytes of a body; null when it is bigger (nothing beyond the limit is read) */
export const readLimitedBytes = async (body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> => {
  if (!body) {
    return new Uint8Array();
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); // NOSONAR S9382: a stream is read in order
    if (done) {
      break;
    }
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
};
