import type { FleetPaths } from './paths.ts'
import { getItem, reply, writeItem, type Item } from './queue.ts'
import { promptAgent } from './herdr.ts'

// Record your turn on an item and hand it to the agent that filed it.
// If the agent cannot be reached the item goes back to the queue unchanged, never stuck hidden.
export const sendReply = async (paths: FleetPaths, id: string, text: string): Promise<Item> => {
  const before = getItem(paths, id)
  const item = reply(paths, id, text)
  try {
    // hc pastes the text before pressing Enter, so newlines in the reply arrive intact.
    await promptAgent(item.lead, `fleet: reply ${item.id}: ${text.trim()}`)
  } catch (err: unknown) {
    if (before) writeItem(paths, before)
    throw new Error(`reply not sent, ${item.lead} unreachable: ${err instanceof Error ? err.message : String(err)}`)
  }
  return item
}
