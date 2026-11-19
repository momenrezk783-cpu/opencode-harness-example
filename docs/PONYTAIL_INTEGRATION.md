# Ponytail Integration Documentation

## Overview

The **Ponytail Integration** is a lightweight session management and data persistence plugin for the OpenCode harness. It provides real-time operation tracking, session caching, and automatic cleanup of resources.

## 📋 Key Features

### 🎯 Core Capabilities

1. **Headless Execution Support** - Automatically injects operations even without human intervention
2. **Operation History** - Logs all tool operations with timestamps
3. **Session Persistence** - Caches session data for fast access and recovery
4. **Auto-Cleanup** - Automatically removes sessions older than configured lifespan
5. **Data Management** - Built-in save/load functionality for Durable Object storage

### 🔧 Configuration

```typescript
interface PonytailPluginConfig {
  enableHeadless?: boolean;           // Enable automatic operation injection (default: true)
  maxSessionLife?: number;            // Session lifetime in milliseconds (default: 30 minutes)
  autoSaveInterval?: number;          // Auto-save interval in milliseconds (default: 5 minutes)
}
```

## 💡 Implementation

### Plugin Registration

Ponytail is automatically integrated into OpenCodeHarness:

```typescript
// src/server.ts - Line where ponytail is registered
createPonytailPlugin() // Automatic registration
```

### Hook System

The plugin creates two hooks:

#### 1. **Hook: peggy-headless-injection**
- **Purpose**: Intercept and log all operations
- **Functionality**:
  - Records operation start/end times
  - Stores results and errors
  - Provides real-time logging

```typescript
{
  name: "peggy-headless-injection",
  execute: async (operation, args, next) => {
    const startTime = Date.now();
    try {
      const result = await next();
      this.operationHistory.push({ timestamp, operation, result });
      return result;
    } catch (error) {
      this.operationHistory.push({ timestamp, operation, result: error });
      throw error;
    }
  }
}
```

#### 2. **Hook: peggy-session-persistence**
- **Purpose**: Automatically persist session data
- **Functionality**:
  - Tracks active sessions
  - Manages session lifecycles
  - Auto-cleanup of old sessions

```typescript
{
  name: "peggy-session-persistence", 
  execute: async (operation, args, next) => {
    if (operation === "submit" || operation === "prompt") {
      const sessionId = args?.sessionId || "default";
      this.sessionData.set(sessionId, {
        timestamp: Date.now(),
        lastOperation: operation,
        operations: this.operationHistory.filter(/* ... */)
      });
    }
    return next();
  }
}
```

## 🚀 API Reference

### Methods

#### `cleanup()`
```typescript
pokemon.cleanup()
```
Cleans up old session data based on `maxSessionLife` configuration.

**Usage:**
```typescript
store.cleanup() // Remove sessions older than 30 minutes
```

#### `getAllSessions()`
```typescript
pokemon.getAllSessions()
```
Returns all cached session data.

**Returns:**
```typescript
Promise<Array<{ id: string; timestamp: number; lastOperation: string; operations: Array<...> }>>
```

#### `getSessionData(sessionId: string)`
```typescript
pokemon.getSessionData(sessionId)
```
Retrieves cached data for a specific session.

**Parameters:**
- `sessionId` (string): The session ID

**Returns:**
```typescript
Promise<unknown | undefined>
```

#### `saveToStorage(key: string, value: unknown)`
```typescript
pokemon.saveToStorage(key, value)
```
Persists data to Durable Object storage.

**Parameters:**
- `key` (string): Storage key
- `value` (unknown): Data to persist

#### `loadFromStorage(key: string)`
```typescript
pokemon.loadFromStorage(key)
```
Loads data from Durable Object storage.

**Parameters:**
- `key` (string): Storage key

**Returns:**
```typescript
Promise<unknown | undefined>
```

## 📊 Usage Examples

### Basic Operation Tracking

```typescript
// Automatically works with all OpenCode operations
await agent.submit({ 
  sessionId: "session-123", 
  prompt: "Analyze this code" 
});

// Operations are automatically logged
console.log(ponytail.getAllSessions());
```

### Custom Session Management

```typescript
// Get specific session data
const session = ponytail.getSessionData("session-123");
console.log("Last operation:", session?.lastOperation);

// Manual cleanup
ponytail.cleanup();
```

### Persistent Storage

```typescript
// Save important operations
await ponytail.saveToStorage("critical-analysis", {
  operation: "code_analysis",
  timestamp: Date.now(),
  result: analysisResult
});

// Load previously saved data
const saved = await ponytail.loadFromStorage("critical-analysis");
```

## 🛡️ Benefits

| Feature | Benefit |
|---------|---------|
| **Headless Mode** | Works automatically without human interaction |
| **Auto-Cleanup** | Prevents memory bloat and storage overload |
| **Operation History** | Full audit trail for debugging |
| **Session Persistence** | Fast access to cached data |
| **Error Tracking** | Automatic capture of failures and reasons |

## 🔍 Monitoring & Debugging

### Check Active Sessions

```bash
# Get all sessions
ws://your-worker-url/api/sessions/list
```

### Operation Log

All operations are automatically logged to console with emojis:
- ✅ = Successful operations
- ✗ = Failed operations

### Session Lifecycle

```
[New Session Created] → [Operations] → [Last Active] → [Auto-Cleanup after 30 mins]
```

## ⚡ Performance

- **Memory Efficient**: Auto-cleanup prevents unlimited growth
- **Fast Access**: Session data cached in memory
- **Timestamp Tracking**: Quick filtering of operations

## 🔄 Integration with Other Plugins

Ponytail works seamlessly with:
- ✅ Model Router
- ✅ Workspace Tools  
- ✅ Modern Web Guidance
- ✅ GitHub Operations
- ✅ MCP Integration

## 📝 File Structure

```
src/
├── ponytail-plugin.ts          # Main plugin implementation
└── server.ts                   # Integrated into OpenCode harness
```

## 🧪 Testing

To test the ponytail integration:

```typescript
import { createPonytailPlugin } from "./ponytail-plugin";

const ponytail = createPonytailPlugin({
  enableHeadless: true,
  maxSessionLife: 5 * 60 * 1000, // 5 minutes
  autoSaveInterval: 60 * 1000 // 1 minute
});

// Test operations
await ponytail.cleanup();
console.log(ponytail.getAllSessions());
```

## 💡 Use Cases

1. **Session Recovery**: Quickly restore previous session state
2. **Debugging**: Track exactly what operations occurred
3. **Performance Monitoring**: Analyze operation timing
4. **Audit Logging**: Compliance and security logging
5. **Resource Management**: Automatic cleanup of old sessions

## 🎯 Next Up

- Add visualization tools for operation history
- Integration with external monitoring dashboards
- Advanced analytics for operation patterns
- Multi-tenant session isolation enhancement

---

**Last Updated**: 2026-11-04  
**Version**: 1.0.0  
**Status**: ✅ Active in Production