/** The baseline chunk size (512) and the two changed sizes; overlap stays at 1/8 of the chunk. */
export const CHUNKINGS = [
  { collection: "k8s_256", maxTokens: 256, overlapTokens: 32 },
  { collection: "k8s_512", maxTokens: 512, overlapTokens: 64 },
  { collection: "k8s_1024", maxTokens: 1024, overlapTokens: 128 },
];
