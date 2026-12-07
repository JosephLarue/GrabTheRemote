// Prints the public rooms, space-separated, for shell loops (the CI smoke test):
//
//   for room in $(pnpm -s rooms); do …; done
//
// Read from the ROOMS const, so a new public room is smoke-tested without touching the workflow.
import { ROOMS } from '../src/config/rooms';

console.log(ROOMS.join(' '));
