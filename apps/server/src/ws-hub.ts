import { WebSocket } from "ws";
import type { ClientsStatus, ServerWsEvent } from "@thought-tour/shared";
import type { SecretVault } from "./secrets.js";

export type ClientRole = keyof ClientsStatus;

/**
 * Tracks connected WebSocket clients (Web UI & VS Code companion) and handles
 * redacted event broadcasting.
 */
export class WsClientHub {
  readonly clients = new Map<WebSocket, ClientRole | null>();

  constructor(private readonly secrets: SecretVault) {}

  get status(): ClientsStatus {
    const counts: ClientsStatus = { web: 0, vscode: 0 };
    for (const role of this.clients.values()) {
      if (role) counts[role]++;
    }
    return counts;
  }

  send(socket: WebSocket, event: ServerWsEvent): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(this.secrets.safe(event)));
    }
  }

  broadcast(event: ServerWsEvent): void {
    if (!this.clients.size) return;
    const message = JSON.stringify(this.secrets.safe(event));
    for (const socket of this.clients.keys()) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(message);
      }
    }
  }

  setRole(socket: WebSocket, role: ClientRole): void {
    if (!this.clients.has(socket)) return;
    this.clients.set(socket, role);
    this.broadcast({ type: "clients.status", clients: this.status });
  }
}
