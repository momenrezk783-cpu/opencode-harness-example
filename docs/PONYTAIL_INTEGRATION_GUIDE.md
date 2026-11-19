# ⛺ Ponytail Integration Guide
## Official Integration with @dietrichgebert/ponytail

**Ponytail** is a popular AI agent skill (~194.6K stars) that makes your AI agent think like the laziest senior developer in the room. 

---

## 🎯 Key Benefits

- ✅ **53% less code** while maintaining quality 
- ✅ **26% cost reduction**
- ✅ **41% faster development**
- ✅ **98% of risky logic ships with tests**

**Available levels:** `lite`, `full`, `ultra`, `review`, `off`

---

## 🔧 Easy Integration (3 steps)

### Step 1: Install from npm
```bash
npm install @dietrichgebert/ponytail
```

### Step 2: Update `/workspace/src/server.ts`
```typescript
import { createPonytailPlugin } from "@dietrichgebert/ponytail";

const harness = new OpenCodeHarness({
  opencode: ({ storage }) =>
    OpenCodeWorkerd.create({
      storage,
      plugins: [
        ...existingPlugins,
        createPonytailPlugin(), // ← Add this
      ]
    }),
});
```

### Step 3: Use commands
```
/ponytail lite    # Light guidance
/ponytail full    # Full lazy guidance
/ponytail ultra   # Maximum profit mode
/ponytail off     # Disable
```

---

## 📊 Benchmarks

Based on real tests on Claude Code:
- Lines of code: 52% → 47%
- Output tokens: 55% reduction
- Agent time: 59% reduction
- Cost: 74% reduction
- **Security: 100% pass rate on 6 security tasks**

---

## 📖 Documentation Links

- **Official Site**: https://ponytail.dev
- **GitHub**: https://github.com/DietrichGebert/ponytail
- **Install**: https://ponytail.dev/install

---

*Ready to upgrade your AI agents!* 🦄