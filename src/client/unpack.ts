// SPDX-License-Identifier: MIT

export async function unpack(bytes: Uint8Array, gz: boolean): Promise<ArrayBuffer> {
  if (!gz) return bytes.slice().buffer as ArrayBuffer
  return new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
}
