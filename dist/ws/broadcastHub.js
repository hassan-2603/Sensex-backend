import { WebSocket, WebSocketServer } from 'ws';
import { logger } from '../utils/logger.js';
/**
 * Backend-to-Frontend WebSocket hub streaming live SENSEX ticks, 1-min candles,
 * strategy state, position updates, and execution logs to connected dashboards.
 */
export class BroadcastHub {
    wss = null;
    attach(server) {
        this.wss = new WebSocketServer({ server, path: '/ws/live' });
        this.wss.on('connection', (socket) => {
            logger.debug('Frontend dashboard connected to /ws/live');
            socket.on('error', () => {
                // ignore client socket errors
            });
        });
    }
    broadcast(event) {
        if (!this.wss)
            return;
        const payload = JSON.stringify(event);
        for (const client of this.wss.clients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(payload);
            }
        }
    }
    close() {
        this.wss?.close();
    }
}
//# sourceMappingURL=broadcastHub.js.map