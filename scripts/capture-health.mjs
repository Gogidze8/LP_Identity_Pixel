import { readFileSync } from 'node:fs';
import { connect } from 'node:net';

const status = JSON.parse(readFileSync(process.env.LISTENER_JOURNAL_STATUS, 'utf8'));
if (status.healthy !== true || !Number.isSafeInteger(status.at) || Date.now() - status.at > 20000) {
  process.exit(1);
}
const socket = connect(8876, '127.0.0.1', () => { socket.end(); process.exit(0); });
socket.setTimeout(2000, () => process.exit(1));
socket.on('error', () => process.exit(1));
