# Superpowers Integration Guide
## Official @obra/superpowers Installation for OpenCode Harness

**Superpowers** is an official AI agent skill platform that enhances OpenCode capabilities.

---

## 🧪 What is Superpowers?

From the official docs, it provides:
- **Psychological superpowers** for AI agents
- Action-based skill system
- Integration with OpenCode 2.0.4+

**Verify it's loaded by asking**: "Tell me about your superpowers"

---

## 📊 Installation Instructions

### OpenCode V2 (Compatible - 2.0.4 or later) ✅

Add to your OpenCode harness plugin configuration:

```json
{
  "plugins": ["superpowers@git+https://github.com/obra/superpowers.git"]
}
```

---

## 🛠️ Implementation Plan

### Phase 1: Documentation ⏳ (Current)
- [x] Fetch official installation guide
- [x] Create integration documentation
- [x] Explain tool mappings

### Phase 2: Configuration (Next step)
- [ ] Update `wrangler.jsonc` with OpenCode configuration  
- [ ] Add plugin specification
- [ ] Test installation

### Phase 3: Verification (After installation)
- [ ] Test plugin loads through OpenCode harness
- [ ] Verify skill discovery
- [ ] Run: "Tell me about your superpowers"

---

## 📖 Tool Mappings

| Skill Action | V2 Tool | Parameters |
|--------------|---------|------------|
| "Subagent" | `subagent` | `agent: "general"` |
| "Invoke skill" | Native `skill` tool | — |
| "Read file" | `read` | `path` |
| "Create/Edit" | `patch` or `write` | `content`, `patchText` |
| "Run command" | `shell` | `command`, `workdir` |
| "Search contents" | `grep` / `glob` | — |
| "Fetch URL" | `webfetch` | `url` |

---

## ⚠️ Troubleshooting

```bash
# Check logs
opencode run --standalone --print-logs "hello" 2>&1 | grep -i superpowers

# Use skill tool
use skill tool to list skills
```

---

## 🌐 Resources

- **GitHub**: https://github.com/obra/superpowers
- **Issues**: https://github.com/obra/superpowers/issues
- **Full Docs**: 📄 https://github.com/obra/superpowers/blob/main/docs/README.opencode.md

---

**Branch**: `fix/superpowers-integration`  

*Ready for configuration!* 🚀