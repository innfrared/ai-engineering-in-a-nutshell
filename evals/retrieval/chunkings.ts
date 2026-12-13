/** The baseline chunk size (512) and the two changed sizes; overlap stays at 1/8 of the chunk. */
export const CHUNKINGS = [
  { collection: "react_256", maxTokens: 256, overlapTokens: 32 },
  { collection: "react_512", maxTokens: 512, overlapTokens: 64 },
  { collection: "react_1024", maxTokens: 1024, overlapTokens: 128 },
];
