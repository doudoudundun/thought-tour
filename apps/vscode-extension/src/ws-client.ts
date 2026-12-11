import WebSocket from "ws";
import type { ClientWsCommand, ServerWsEvent, TourSession, TourStep } from "@thought-tour/shared";

export interface SessionClientState {
  graphRoot?: string;
  session: TourSession | null;
}

export interface ReducedEventResult {
  state: SessionClientState;
  shouldRevealEditor: boolean;
  focusTarget?: { relPath: string; startLine?: number; endLine?: number };
}

export function mergeSteps(existing: readonly TourStep[], incoming: readonly TourStep[]): TourStep[] {
  if (!incoming.length) return [...existing];
  const nextSteps = [...existing];
  const idxById = new Map(nextSteps.map((s, idx) => [s.id, idx]));
  for (const step of incoming) {
    const existingIdx = idxById.get(step.id);
    if (existingIdx !== undefined) {
      nextSteps[existingIdx] = step;
    } else {
      idxById.set(step.id, nextSteps.length);
      nextSteps.push(step);
    }
  }
  return nextSteps;
}

/**
 * Pure state reducer for inbound WebSocket daemon events, shared between
 * the VS Code extension client and unit tests.
 */
export function reduceSessionEvent(state: SessionClientState, evt: ServerWsEvent): ReducedEventResult {
  const { session } = state;
  switch (evt.type) {
    case "session.state":
      return {
        state: { graphRoot: evt.graph?.repoRoot, session: evt.session },
        shouldRevealEditor: true
      };
    case "graph.ready":
      return {
        state: { ...state, graphRoot: evt.graph.repoRoot },
        shouldRevealEditor: false
      };
    case "step.added":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: mergeSteps(session.steps, [evt.step]),
            activeStepIndex: evt.activeStepIndex
          }
        },
        shouldRevealEditor: evt.activeStepIndex === evt.step.index
      };
    case "steps.batch":
      if (!session || !evt.steps.length) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: mergeSteps(session.steps, evt.steps),
            activeStepIndex: evt.activeStepIndex
          }
        },
        shouldRevealEditor: evt.steps.some((s) => s.index === evt.activeStepIndex)
      };
    case "step.narrated":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: session.steps.map((s, idx) =>
              idx === evt.stepIndex ? { ...s, narrator: evt.narrator } : s
            )
          }
        },
        shouldRevealEditor: session.activeStepIndex === evt.stepIndex
      };
    case "step.narration_status":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: session.steps.map((s, idx) =>
              idx === evt.stepIndex ? { ...s, narrator: { ...s.narrator, status: evt.status } } : s
            )
          }
        },
        shouldRevealEditor: false
      };
    case "step.narration_partial":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: session.steps.map((s, idx) =>
              idx === evt.stepIndex
                ? {
                    ...s,
                    narrator: {
                      ...s.narrator,
                      ...evt.patch
                    }
                  }
                : s
            )
          }
        },
        shouldRevealEditor: false
      };
    case "step.notes":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            steps: session.steps.map((s, idx) =>
              idx === evt.stepIndex ? { ...s, pinnedNotes: evt.pinnedNotes } : s
            )
          }
        },
        shouldRevealEditor: false
      };
    case "session.noise":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            filteredNoiseCount: evt.filteredNoiseCount,
            filteredNoiseBreakdown: evt.filteredNoiseBreakdown,
            filteredNoiseSteps: evt.filteredNoiseSteps
          }
        },
        shouldRevealEditor: false
      };
    case "session.reviews":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: {
            ...session,
            reviewAnnotations: evt.reviewAnnotations
          }
        },
        shouldRevealEditor: false
      };
    case "step.active":
      if (!session) return { state, shouldRevealEditor: false };
      if (session.activeStepIndex === evt.activeStepIndex && session.liveFollow === evt.liveFollow) {
        return { state, shouldRevealEditor: false };
      }
      return {
        state: {
          ...state,
          session: {
            ...session,
            activeStepIndex: evt.activeStepIndex,
            liveFollow: evt.liveFollow
          }
        },
        shouldRevealEditor: session.activeStepIndex !== evt.activeStepIndex
      };
    case "session.status":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: { ...session, status: evt.status, error: evt.error }
        },
        shouldRevealEditor: false
      };
    case "session.dossier":
      if (!session) return { state, shouldRevealEditor: false };
      return {
        state: {
          ...state,
          session: { ...session, dossier: evt.dossier }
        },
        shouldRevealEditor: false
      };
    case "chat.message": {
      if (!session) return { state, shouldRevealEditor: false };
      const field = evt.channel === "actor" ? "actorMessages" : "narratorMessages";
      const messages = session[field] ?? [];
      const index = messages.findIndex(({ id }) => id === evt.message.id);
      return {
        state: {
          ...state,
          session: {
            ...session,
            [field]:
              index < 0
                ? [...messages, evt.message]
                : messages.map((message, i) => (i === index ? evt.message : message))
          }
        },
        shouldRevealEditor: false
      };
    }
    case "editor.focus":
      return {
        state,
        shouldRevealEditor: false,
        focusTarget: {
          relPath: evt.relPath,
          startLine: evt.startLine,
          endLine: evt.endLine
        }
      };
    default:
      return { state, shouldRevealEditor: false };
  }
}

export interface DaemonWsCallbacks {
  onStatusChange(connected: boolean): void;
  onEvent(event: ServerWsEvent): void;
  onWindowClosed?(fallbackWindowId: string): void;
  onConnectError?(error: unknown): void;
}

/**
 * Manages the WebSocket connection to the local ThoughtTour daemon with
 * handshake timeouts and exponential backoff reconnection.
 */
export class DaemonWsClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private manualDisconnect = false;
  private disposed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(private readonly callbacks: DaemonWsCallbacks) {}

  get isConnected(): boolean {
    return this.connected;
  }

  send(cmd: ClientWsCommand): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(cmd));
    }
  }

  disconnect(manual = true): void {
    if (manual) this.manualDisconnect = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const previous = this.ws;
    this.ws = null;
    this.connected = false;
    previous?.close();
    this.callbacks.onStatusChange(false);
  }

  connect(wsUrl: string, force = false): void {
    if (this.disposed) return;
    this.manualDisconnect = false;
    try {
      if (
        !force &&
        this.ws?.url === wsUrl &&
        (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      this.disconnect(false);
      const socket = new WebSocket(wsUrl, { handshakeTimeout: 2000 });
      this.ws = socket;

      socket.on("open", () => {
        if (this.ws !== socket) return;
        this.connected = true;
        this.reconnectAttempt = 0;
        this.send({ type: "client.hello", role: "vscode" });
        this.callbacks.onStatusChange(true);
      });

      socket.on("message", (raw) => {
        if (this.ws !== socket) return;
        try {
          const parsed = JSON.parse(raw.toString()) as ServerWsEvent;
          if (parsed.type === "window.closed") {
            this.manualDisconnect = true;
            this.callbacks.onWindowClosed?.(parsed.fallbackWindowId || "default");
            return;
          }
          this.callbacks.onEvent(parsed);
        } catch {
          // ignore malformed messages
        }
      });

      socket.on("close", (code) => {
        if (this.ws !== socket) return;
        this.connected = false;
        this.ws = null;
        this.callbacks.onStatusChange(false);
        if (code === 4100) {
          const alreadyNotified = this.manualDisconnect;
          this.manualDisconnect = true;
          if (!alreadyNotified) {
            this.callbacks.onWindowClosed?.("default");
          }
          return;
        }
        if (!this.manualDisconnect && !this.disposed) {
          const delayMs = Math.min(8000, 1000 * Math.pow(1.5, this.reconnectAttempt++));
          this.reconnectTimer = setTimeout(() => this.connect(wsUrl), delayMs);
        }
      });

      socket.on("error", () => {
        // close event handles reconnect
      });
    } catch (error) {
      this.disconnect(false);
      if (force) this.callbacks.onConnectError?.(error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect(true);
  }
}
