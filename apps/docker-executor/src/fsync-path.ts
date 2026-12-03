import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";

/** Flushes a directory, so that a rename or a new file in it survives a power loss. */
export async function fsyncPath(target: string): Promise<void> {
  const handle = await open(target, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
