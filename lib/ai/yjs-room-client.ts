import WebSocket from "ws";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { signRoomToken } from "@/lib/room-jwt";
import { prisma } from "@/lib/prisma";
import { get } from "@vercel/blob";
import { CanvasNode, CanvasEdge } from "@/types/canvas";

export interface RoomClientOptions {
  projectId: string;
  roomId: string;
  runId?: string;
  wsUrl?: string;
  connectTimeoutMs?: number;
}

export interface AiAwarenessPayload {
  isThinking: boolean;
  thinking?: boolean;
  cursor?: { x: number; y: number } | null;
  statusMessage?: string;
  text?: string;
  runId?: string;
  projectId?: string;
  status?: string;
  timestamp?: number;
}

export class YjsRoomClient {
  public readonly doc: Y.Doc;
  public readonly nodesMap: Y.Map<any>;
  public readonly edgesMap: Y.Map<any>;
  public readonly projectId: string;
  public readonly roomId: string;
  public readonly runId?: string;

  private provider: WebsocketProvider | null = null;
  private isWsConnected = false;
  private wsUrl: string;

  constructor(options: RoomClientOptions) {
    this.projectId = options.projectId;
    this.roomId = options.roomId;
    this.runId = options.runId;
    const rawWsUrl = (
      options.wsUrl ||
      process.env.WS_URL ||
      process.env.NEXT_PUBLIC_WS_URL ||
      "ws://localhost:1234"
    ).trim();

    this.wsUrl = rawWsUrl.startsWith("https://")
      ? rawWsUrl.replace(/^https:\/\//i, "wss://")
      : rawWsUrl.startsWith("http://")
      ? rawWsUrl.replace(/^http:\/\//i, "ws://")
      : rawWsUrl;

    this.doc = new Y.Doc();
    this.nodesMap = this.doc.getMap("nodes");
    this.edgesMap = this.doc.getMap("edges");
  }

  /**
   * Connects to the collaborative Yjs room.
   * Joins as an ephemeral 'ai-agent' peer over WebSocket so presence and CRDT updates
   * broadcast to all connected human clients in real time.
   * Throws if the room cannot be reached, because edits made offline would never
   * appear on the users' canvas.
   */
  public async connect(timeoutMs = 15000): Promise<void> {
    const token = signRoomToken({
      sub: "ai-agent",
      projectId: this.projectId,
      roomId: this.roomId,
      role: "collaborator",
      userMeta: {
        userId: "ai-agent",
        name: "AI Architect",
        avatar: "",
        color: "#8B5CF6",
      },
    });

    try {
      this.provider = new WebsocketProvider(this.wsUrl, this.roomId, this.doc, {
        WebSocketPolyfill: WebSocket as any,
        params: { token },
        connect: true,
      });

      // Initialize AI identity in Yjs awareness
      if (this.provider.awareness) {
        this.provider.awareness.setLocalStateField("user", {
          userId: "ai-agent",
          name: "AI Architect",
          avatar: "",
          color: "#8B5CF6",
        });
        this.provider.awareness.setLocalStateField("presence", {
          cursor: null,
          isThinking: true,
          thinking: true,
          statusMessage: "AI is starting...",
          text: "AI is starting...",
          runId: this.runId,
          projectId: this.projectId,
          status: "starting",
          timestamp: Date.now(),
        });
      }

      // Wait for CRDT sync with room
      await new Promise<void>((resolve) => {
        let isDone = false;
        const timer = setTimeout(() => {
          if (!isDone) {
            isDone = true;
            resolve();
          }
        }, timeoutMs);

        this.provider?.on("sync", (synced: boolean) => {
          if (synced && !isDone) {
            isDone = true;
            this.isWsConnected = true;
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } catch (err) {
      console.warn(
        `[YjsRoomClient] Could not connect to WebSocket at ${this.wsUrl}:`,
        (err as any)?.message
      );
    }

    this.assertConnected();

    // A new room is empty until someone restores the saved canvas
    if (this.nodesMap.size === 0 && this.edgesMap.size === 0) {
      await this.loadSavedSnapshot();
    }
  }

  /**
   * Throws unless the room is reachable right now, so that changes can be delivered.
   */
  public assertConnected() {
    if (!this.isWsConnected || !this.provider?.wsconnected) {
      throw new Error(
        `AI worker is not connected to the collaboration server at ${this.wsUrl}. ` +
          "Check that WS_URL points to a server the worker can reach and that ROOM_JWT_SECRET matches."
      );
    }
  }

  /**
   * Updates ephemeral AI thinking and cursor position across Yjs Awareness.
   */
  public setAiAwareness(presence: AiAwarenessPayload) {
    if (!this.provider?.awareness) return;

    this.provider.awareness.setLocalStateField("user", {
      userId: "ai-agent",
      name: "AI Architect",
      avatar: "",
      color: "#8B5CF6",
    });

    const isThinkingVal =
      presence.thinking !== undefined
        ? presence.thinking === true
        : presence.isThinking === true;
    const statusText = presence.text || presence.statusMessage;

    this.provider.awareness.setLocalStateField("presence", {
      isThinking: isThinkingVal,
      thinking: isThinkingVal,
      cursor: presence.cursor || null,
      statusMessage: statusText,
      text: statusText,
      runId: presence.runId || this.runId,
      projectId: presence.projectId || this.projectId,
      status: presence.status || (isThinkingVal ? "planning" : "completed"),
      timestamp: presence.timestamp || Date.now(),
    });
  }

  /**
   * Cleans up AI presence and terminates room connection.
   */
  public async disconnect(): Promise<void> {
    if (this.provider?.awareness) {
      try {
        // Keep the final status and message: a failed run must not turn into "completed"
        this.provider.awareness.setLocalStateField("presence", {
          ...this.provider.awareness.getLocalState()?.presence,
          isThinking: false,
          thinking: false,
          cursor: null,
          timestamp: Date.now(),
        });
      } catch (e) {
        // ignore
      }
    }

    // Allow short delay for final Yjs frames to flush
    await new Promise((r) => setTimeout(r, 100));

    try {
      this.provider?.destroy();
      this.doc.destroy();
    } catch (e) {
      // ignore
    }
  }

  public get isConnected(): boolean {
    return this.isWsConnected;
  }

  /**
   * Loads the saved canvas from Vercel Blob into an empty room.
   */
  private async loadSavedSnapshot(): Promise<void> {
    try {
      const project = await prisma.project.findUnique({
        where: { id: this.projectId },
        select: { canvasJsonPath: true },
      });

      if (!project?.canvasJsonPath) return;

      const blobResult = await get(project.canvasJsonPath, {
        access: "private",
        token: process.env.BLOB_READ_WRITE_TOKEN,
        useCache: false,
      });

      if (!blobResult || !blobResult.stream) return;
      const data: any = await new Response(blobResult.stream).json();

      if (this.nodesMap.size === 0 && Array.isArray(data.nodes) && data.nodes.length > 0) {
        this.doc.transact(() => {
          for (const node of data.nodes) {
            this.nodesMap.set(node.id, node);
          }
          for (const edge of data.edges || []) {
            this.edgesMap.set(edge.id, edge);
          }
        }, "blob-restore");
      }
    } catch (err) {
      console.warn("[YjsRoomClient] Could not load the saved canvas:", (err as any)?.message);
      throw new Error("AI worker could not load the saved canvas");
    }
  }
}
