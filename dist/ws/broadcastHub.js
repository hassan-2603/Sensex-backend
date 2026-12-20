import { WebSocket, WebSocketServer } from 'ws';
import { logger } from '../utils/logger.js';
/**
 * Backend-to-Frontend WebSocket hub streaming live SENSEX ticks, 1-min candles,
 * strategy state, position updates, and execution logs to connected dashboards.
 */
export class BroadcastHub {
    wss = null;
    attach(server) {
        this.wss = new WebSocketServer({ noServer: true });
        this.wss.on('connection', (socket) => {
            logger.debug('Frontend dashboard connected to WebSocket hub');
            socket.on('error', () => {
                // ignore client socket errors
            });
        });
        server.on('upgrade', (request, socket, head) => {
            try {
                const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
                if (pathname === '/ws' || pathname === '/ws/live') {
                    this.wss?.handleUpgrade(request, socket, head, (ws) => {
                        this.wss?.emit('connection', ws, request);
                    });
                    return;
                }
            }
            catch {
                // ignore malformed upgrade URLs
            }
            socket.destroy();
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