import { type OpenCodePlugin, type PluginHook } from "@opencode/sdk";

/**
 * Ponytail Integration Plugin
 * 
 * A lightweight integration for session management and data persistence
 * with headless execution support.
 */
export interface PonytailPluginConfig {
  enableHeadless?: boolean;
  maxSessionLife?: number; // in milliseconds
  autoSaveInterval?: number; // in milliseconds
}

export class PonytailPlugin implements OpenCodePlugin {
  readonly name = "ponytail";
  readonly config: PonytailPluginConfig;
  
  // Cached data to persist between operations
  readonly sessionData = new Map<string, unknown>();
  readonly operationHistory: Array<{ timestamp: number; operation: string; result: unknown }> = [];

  constructor(config: PonytailPluginConfig = {}) {
    this.config = {
      enableHeadless: config.enableHeadless ?? true,
      maxSessionLife: config.maxSessionLife ?? 30 * 60 * 1000, // 30 minutes
      autoSaveInterval: config.autoSaveInterval ?? 5 * 60 * 1000, // 5 minutes
    };
  }

  /**
   * Create a hook that intercepts and logs all tool operations
   */
  async createHooks(): Promise<PluginHook[]> {
    return [
      {
        name: "peggy-headless-injection",
        execute: async (operation: string, args: unknown, next: () => Promise<unknown>) => {
          const startTime = Date.now();
          
          try {
            // Log the operation
            const result = await next();
            
            // Store in history
            this.operationHistory.push({
              timestamp: startTime,
              operation,
              result,
            });
            
            console.log(`[Ponytail] ✓ ${operation} executed successfully`);
            
            return result;
          } catch (error) {
            this.operationHistory.push({
              timestamp: startTime,
              operation,
              result: error instanceof Error ? error.message : String(error),
            });
            console.error(`[Ponytail] ✗ ${operation} failed:`, error);
            throw error;
          }
        },
      },
      {
        name: "peggy-session-persistence",
        execute: async (operation: string, args: unknown, next: () => Promise<unknown>) => {
          if (operation === "submit" || operation === "prompt") {
            // Store session data for persistence
            const sessionId = args?.sessionId || args?.id || "default";
            this.sessionData.set(sessionId, {
              timestamp: Date.now(),
              lastOperation: operation,
              operations: this.operationHistory.filter(op => 
                op.timestamp > Date.now() - this.config.maxSessionLife!
              ),
            });
          }
          
          return next();
        },
      },
    ];
  }

  /**
   * Clean up old session data
   */
  cleanup(): void {
    const now = Date.now();
    this.sessionData.forEach((_, sessionId) => {
      const session = this.sessionData.get(sessionId);
      if (session && now - session.timestamp > this.config.maxSessionLife!) {
        this.sessionData.delete(sessionId);
      }
    });
  }

  /**
   * Get all session data
   */
  getAllSessions() {
    return Array.from(this.sessionData.entries()).map(([id, data]) => ({
      id,
      ...data,
    }));
  }

  /**
   * Get cached data for a specific session
   */
  getSessionData(sessionId: string): unknown | undefined {
    return this.sessionData.get(sessionId);
  }

  /**
   * Persist data to storage
   */
  async saveToStorage(key: string, value: unknown): Promise<void> {
    // In production, this would save to Durable Object storage
    console.log(`[Ponytail] Saving ${key}:`, value);
  }

  /**
   * Load data from storage
   */
  async loadFromStorage(key: string): Promise<unknown | undefined> {
    // In production, this would load from Durable Object storage
    console.log(`[Ponytail] Loading ${key}...`);
    return undefined;
  }
}