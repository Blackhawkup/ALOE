import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const UPSTREAM_BLOCKRUN_API = "https://blockrun.ai/api";

const VIRTUAL_PROFILES = new Set(["auto", "free", "eco", "premium"]);

const FREE_CASCADE = [
  "free/gpt-oss-20b",
  "free/step-3.7-flash",
  "free/mistral-nemotron",
  "free/nemotron-nano-9b-v2",
  "free/gpt-oss-120b",
  "free/nemotron-3-nano-omni-30b-a3b-reasoning",
  "free/nemotron-nano-12b-v2-vl",
];

export const PROVIDERS = {
  openai: {
    id: "openai",
    name: "OpenAI",
    placeholder: "sk-...",
    envVar: "OPENAI_API_KEY",
    endpoint: "https://api.openai.com/v1/chat/completions",
    format: "openai",
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    placeholder: "sk-ant-...",
    envVar: "ANTHROPIC_API_KEY",
    endpoint: "https://api.anthropic.com/v1/messages",
    format: "anthropic",
  },
  google: {
    id: "google",
    name: "Google Gemini",
    placeholder: "AIza...",
    envVar: "GEMINI_API_KEY",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    format: "openai",
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    placeholder: "sk-...",
    envVar: "DEEPSEEK_API_KEY",
    endpoint: "https://api.deepseek.com/chat/completions",
    format: "openai",
  },
  xai: {
    id: "xai",
    name: "xAI (Grok)",
    placeholder: "xai-...",
    envVar: "XAI_API_KEY",
    endpoint: "https://api.x.ai/v1/chat/completions",
    format: "openai",
  },
  groq: {
    id: "groq",
    name: "Groq",
    placeholder: "gsk_...",
    envVar: "GROQ_API_KEY",
    endpoint: "https://api.groq.com/openai/v1/chat/completions",
    format: "openai",
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter (Universal Fallback)",
    placeholder: "sk-or-...",
    envVar: "OPENROUTER_API_KEY",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    format: "openai",
  },
};

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 10) return "••••" + key.slice(-2);
  return `${key.slice(0, 6)}••••${key.slice(-4)}`;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function computeTokenCostUsd(modelObj, inputTokens, outputTokens) {
  if (!modelObj) return 0;
  if (modelObj.id.startsWith("free/")) return 0;
  const inCost = (inputTokens / 1_000_000) * (modelObj.inputPrice || 0);
  const outCost = (outputTokens / 1_000_000) * (modelObj.outputPrice || 0);
  return inCost + outCost;
}

function getProviderForModel(modelId) {
  if (!modelId) return "unknown";
  const slash = modelId.indexOf("/");
  return slash === -1 ? "openai" : modelId.slice(0, slash).toLowerCase();
}

function toUpstreamFreeModelId(modelId) {
  if (modelId.startsWith("free/")) {
    return "nvidia/" + modelId.slice("free/".length);
  }
  return modelId;
}

export function createDemoApp(options = {}) {
  const app = express();
  const isVercel = Boolean(process.env.VERCEL);

  // Local server fallback store (used when caller doesn't pass x-byok-keys from browser localStorage)
  const serverApiKeys = new Map();
  for (const p of Object.values(PROVIDERS)) {
    const envVal = process.env[p.envVar];
    if (envVal && envVal.trim()) {
      serverApiKeys.set(p.id, envVal.trim());
    }
  }

  const routingSettings = {
    strategy: "portfolio",
    executionMode: "auto",
    excludedModels: [],
    cacheEnabled: true,
  };

  const responseCache = new Map();
  const requestHistory = [];
  const sessionTotals = {
    requests: 0,
    cacheHits: 0,
    byokCalls: 0,
    proxyCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    actualCostUsd: 0,
    baselineCostUsd: 0,
    savedUsd: 0,
    totalRoutingMs: 0,
  };

  let aloeModulesPromise = null;

  async function getAloeModules() {
    if (!aloeModulesPromise) {
      aloeModulesPromise = (async () => {
        const routerMod = await import("../dist/router/index.js");
        const indexMod = await import("../dist/index.js");
        const models = indexMod.BLOCKRUN_MODELS || [];
        const modelById = new Map(models.map((m) => [m.id, m]));
        const modelPricing = new Map();
        const modelCapabilities = new Map();

        for (const m of models) {
          modelPricing.set(m.id, { inputPrice: m.inputPrice, outputPrice: m.outputPrice });
          modelCapabilities.set(m.id, {
            contextWindow: m.contextWindow,
            maxOutput: m.maxOutput,
            reasoning: Boolean(m.reasoning),
            vision: Boolean(m.vision),
            agentic: Boolean(m.agentic),
            toolCalling: Boolean(m.toolCalling),
          });
        }

        return {
          route: routerMod.route,
          DEFAULT_ROUTING_CONFIG: routerMod.DEFAULT_ROUTING_CONFIG,
          resolveModelAlias: indexMod.resolveModelAlias,
          models,
          modelById,
          modelPricing,
          modelCapabilities,
        };
      })();
    }
    return aloeModulesPromise;
  }

  function extractEffectiveKeys(req) {
    const merged = new Map(serverApiKeys);
    const headerVal = req.headers["x-byok-keys"];
    if (typeof headerVal === "string" && headerVal.trim()) {
      try {
        const parsed = JSON.parse(headerVal);
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (PROVIDERS[k] && typeof v === "string" && v.trim()) {
              merged.set(k, v.trim());
            }
          }
        }
      } catch {
        // ignore malformed header
      }
    }
    if (req.body && typeof req.body.byokKeys === "object" && req.body.byokKeys !== null) {
      for (const [k, v] of Object.entries(req.body.byokKeys)) {
        if (PROVIDERS[k] && typeof v === "string" && v.trim()) {
          merged.set(k, v.trim());
        }
      }
    }
    return merged;
  }

  function resolveByokTarget(modelId, effectiveKeys) {
    const provider = getProviderForModel(modelId);
    if (provider !== "free" && effectiveKeys.has(provider)) {
      return {
        providerKey: provider,
        providerConfig: PROVIDERS[provider],
        apiKey: effectiveKeys.get(provider),
        upstreamModel: modelId.includes("/") ? modelId.slice(modelId.indexOf("/") + 1) : modelId,
      };
    }
    if (effectiveKeys.has("openrouter")) {
      return {
        providerKey: "openrouter",
        providerConfig: PROVIDERS.openrouter,
        apiKey: effectiveKeys.get("openrouter"),
        upstreamModel: modelId.startsWith("free/")
          ? "meta-llama/llama-3.3-70b-instruct:free"
          : modelId,
      };
    }
    return null;
  }

  async function callByokProvider(target, messages, maxTokens, temperature) {
    const { providerConfig, apiKey, upstreamModel } = target;

    if (providerConfig.format === "anthropic") {
      const systemMsg = messages.find((m) => m.role === "system");
      const chatMsgs = messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role, content: m.content }));

      const res = await fetch(providerConfig.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: upstreamModel,
          max_tokens: maxTokens,
          temperature,
          ...(systemMsg ? { system: systemMsg.content } : {}),
          messages: chatMsgs,
        }),
        signal: AbortSignal.timeout(45_000),
      });

      const raw = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: raw?.error?.message || JSON.stringify(raw) || `HTTP ${res.status}`,
        };
      }

      const text = Array.isArray(raw.content)
        ? raw.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n")
        : "";
      return {
        ok: true,
        status: res.status,
        content: text,
        reasoningContent: null,
        finishReason: raw.stop_reason || "stop",
        usage: {
          inputTokens: raw.usage?.input_tokens ?? null,
          outputTokens: raw.usage?.output_tokens ?? null,
        },
      };
    }

    const res = await fetch(providerConfig.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: upstreamModel,
        messages,
        max_tokens: maxTokens,
        temperature,
        stream: false,
      }),
      signal: AbortSignal.timeout(45_000),
    });

    const raw = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: raw?.error?.message || raw?.message || JSON.stringify(raw) || `HTTP ${res.status}`,
      };
    }

    const choice = raw.choices?.[0];
    return {
      ok: true,
      status: res.status,
      content: choice?.message?.content ?? "",
      reasoningContent: choice?.message?.reasoning_content ?? null,
      finishReason: choice?.finish_reason || "stop",
      usage: {
        inputTokens: raw.usage?.prompt_tokens ?? null,
        outputTokens: raw.usage?.completion_tokens ?? null,
        reasoningTokens: raw.usage?.completion_tokens_details?.reasoning_tokens ?? null,
      },
    };
  }

  async function callDirectFreeCascade(preferredFreeModels, messages, maxTokens, temperature) {
    const tried = [];
    let lastErr = null;
    const candidates = preferredFreeModels.length > 0 ? preferredFreeModels : FREE_CASCADE;

    for (const freeId of candidates) {
      try {
        const res = await fetch(`${UPSTREAM_BLOCKRUN_API}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: toUpstreamFreeModelId(freeId),
            messages,
            max_tokens: maxTokens,
            temperature,
            stream: false,
          }),
          signal: AbortSignal.timeout(25_000),
        });
        const text = await res.text();
        let raw = {};
        try {
          raw = JSON.parse(text);
        } catch {
          raw = { error: { message: text } };
        }
        if (res.ok) {
          const choice = raw.choices?.[0];
          return {
            ok: true,
            status: res.status,
            servedModel: freeId,
            content: choice?.message?.content ?? "",
            reasoningContent: choice?.message?.reasoning_content ?? null,
            finishReason: choice?.finish_reason || "stop",
            debugHeaders: { "x-aloe-cascade": tried.concat(freeId).join(" -> ") },
            usage: {
              inputTokens: raw.usage?.prompt_tokens ?? null,
              outputTokens: raw.usage?.completion_tokens ?? null,
              reasoningTokens: raw.usage?.completion_tokens_details?.reasoning_tokens ?? null,
            },
          };
        }
        tried.push(`${freeId} (${res.status})`);
        lastErr = {
          status: res.status,
          error: raw?.error?.message || raw?.message || `HTTP ${res.status}`,
        };
      } catch (err) {
        tried.push(`${freeId} (err)`);
        lastErr = {
          status: 502,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return {
      ok: false,
      status: lastErr?.status || 503,
      error: `${lastErr?.error || "All free models failed"} [Tried: ${tried.join(", ")}]`,
    };
  }

  async function callAloeUpstream(modelForProxy, excludeSet, messages, maxTokens, temperature) {
    const pStatus = options.getProxyStatus?.();
    if (pStatus?.running) {
      const res = await fetch(`http://127.0.0.1:${pStatus.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: modelForProxy,
          messages,
          max_tokens: maxTokens,
          temperature,
          stream: false,
        }),
        signal: AbortSignal.timeout(60_000),
      });

      const rawText = await res.text();
      let raw = {};
      try {
        raw = JSON.parse(rawText);
      } catch {
        raw = { error: { message: rawText } };
      }

      const debugHeaders = {};
      for (const [k, v] of res.headers.entries()) {
        if (k.startsWith("x-")) debugHeaders[k] = v;
      }

      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: raw?.error?.message || raw?.message || `HTTP ${res.status}`,
          debugHeaders,
        };
      }

      const choice = raw.choices?.[0];
      return {
        ok: true,
        status: res.status,
        servedModel: raw.model || modelForProxy,
        content: choice?.message?.content ?? "",
        reasoningContent: choice?.message?.reasoning_content ?? null,
        finishReason: choice?.finish_reason || "stop",
        debugHeaders,
        usage: {
          inputTokens: raw.usage?.prompt_tokens ?? null,
          outputTokens: raw.usage?.completion_tokens ?? null,
          reasoningTokens: raw.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        },
      };
    }

    // Serverless / Vercel mode: direct free-model cascade against upstream gateway
    const orderedFree = FREE_CASCADE.filter((m) => !excludeSet.has(m));
    if (modelForProxy.startsWith("free/") && !excludeSet.has(modelForProxy)) {
      const prioritized = [modelForProxy, ...orderedFree.filter((m) => m !== modelForProxy)];
      return callDirectFreeCascade(prioritized, messages, maxTokens, temperature);
    }
    return callDirectFreeCascade(orderedFree, messages, maxTokens, temperature);
  }

  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(PUBLIC_DIR));

  app.get("/api/status", async (req, res) => {
    try {
      const { models } = await getAloeModules();
      const effectiveKeys = extractEffectiveKeys(req);
      const localProxy = options.getProxyStatus?.() ?? {
        running: false,
        port: null,
        wallet: null,
        solanaAddress: null,
        balanceUSD: "$0.00",
        mode: isVercel ? "vercel-serverless" : "standalone",
      };

      const keysSummary = Object.values(PROVIDERS).map((p) => ({
        id: p.id,
        name: p.name,
        placeholder: p.placeholder,
        configured: effectiveKeys.has(p.id),
        maskedKey: effectiveKeys.has(p.id) ? maskKey(effectiveKeys.get(p.id)) : null,
      }));

      const realModels = models.filter((m) => !VIRTUAL_PROFILES.has(m.id));
      res.json({
        ok: true,
        runtime: isVercel ? "vercel" : localProxy.running ? "local-proxy" : "serverless",
        proxy: localProxy,
        modelCount: realModels.length,
        freeModelCount: realModels.filter((m) => m.id.startsWith("free/")).length,
        providers: keysSummary,
        routingSettings,
        sessionTotals: {
          ...sessionTotals,
          avgRoutingMs:
            sessionTotals.requests > 0
              ? Number((sessionTotals.totalRoutingMs / sessionTotals.requests).toFixed(3))
              : 0,
        },
        cacheSize: responseCache.size,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/models", async (req, res) => {
    try {
      const { models } = await getAloeModules();
      const effectiveKeys = extractEffectiveKeys(req);
      const enriched = models
        .filter((m) => !VIRTUAL_PROFILES.has(m.id))
        .map((m) => {
          const provider = getProviderForModel(m.id);
          return {
            id: m.id,
            name: m.name,
            provider,
            isFree: m.id.startsWith("free/"),
            inputPrice: m.inputPrice,
            outputPrice: m.outputPrice,
            contextWindow: m.contextWindow,
            maxOutput: m.maxOutput,
            reasoning: Boolean(m.reasoning),
            vision: Boolean(m.vision),
            agentic: Boolean(m.agentic),
            toolCalling: Boolean(m.toolCalling),
            byokConfigured: effectiveKeys.has(provider) || effectiveKeys.has("openrouter"),
            excluded: routingSettings.excludedModels.includes(m.id),
          };
        });
      res.json({ ok: true, count: enriched.length, models: enriched });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/keys", (req, res) => {
    const effectiveKeys = extractEffectiveKeys(req);
    const keysSummary = Object.values(PROVIDERS).map((p) => ({
      id: p.id,
      name: p.name,
      placeholder: p.placeholder,
      configured: effectiveKeys.has(p.id),
      maskedKey: effectiveKeys.has(p.id) ? maskKey(effectiveKeys.get(p.id)) : null,
    }));
    res.json({ ok: true, providers: keysSummary });
  });

  app.post("/api/keys", (req, res) => {
    const { provider, apiKey } = req.body || {};
    if (!provider || !PROVIDERS[provider]) {
      return res.status(400).json({ ok: false, error: "Invalid provider id." });
    }
    const trimmed = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!trimmed) {
      serverApiKeys.delete(provider);
      return res.json({ ok: true, provider, configured: false, maskedKey: null });
    }
    serverApiKeys.set(provider, trimmed);
    res.json({ ok: true, provider, configured: true, maskedKey: maskKey(trimmed) });
  });

  app.delete("/api/keys/:provider", (req, res) => {
    const { provider } = req.params;
    serverApiKeys.delete(provider);
    res.json({ ok: true, provider, configured: false });
  });

  app.post("/api/config", (req, res) => {
    const { strategy, executionMode, excludedModels, cacheEnabled } = req.body || {};
    if (strategy === "portfolio" || strategy === "rules") {
      routingSettings.strategy = strategy;
    }
    if (
      executionMode === "auto" ||
      executionMode === "byok_only" ||
      executionMode === "aloe_proxy"
    ) {
      routingSettings.executionMode = executionMode;
    }
    if (Array.isArray(excludedModels)) {
      routingSettings.excludedModels = excludedModels.map((s) => String(s).trim()).filter(Boolean);
    }
    if (typeof cacheEnabled === "boolean") {
      routingSettings.cacheEnabled = cacheEnabled;
    }
    res.json({ ok: true, routingSettings });
  });

  app.post("/api/cache/clear", (req, res) => {
    responseCache.clear();
    res.json({ ok: true, cacheSize: 0 });
  });

  app.get("/api/logs", (req, res) => {
    res.json({ ok: true, logs: requestHistory.slice(0, 30) });
  });

  async function handleRouteAndExecute(req, res) {
    const totalStart = performance.now();
    try {
      const {
        route,
        DEFAULT_ROUTING_CONFIG,
        resolveModelAlias,
        modelById,
        modelPricing,
        modelCapabilities,
      } = await getAloeModules();

      const body = req.body || {};
      const effectiveKeys = extractEffectiveKeys(req);
      const messagesInput = Array.isArray(body.messages) ? body.messages : null;
      const prompt =
        typeof body.prompt === "string"
          ? body.prompt
          : messagesInput
            ? [...messagesInput].reverse().find((m) => m.role === "user")?.content || ""
            : "";

      if (!String(prompt).trim()) {
        return res.status(400).json({ ok: false, error: "Prompt is required." });
      }

      const systemPrompt =
        typeof body.systemPrompt === "string" && body.systemPrompt.trim()
          ? body.systemPrompt.trim()
          : messagesInput?.find((m) => m.role === "system")?.content || undefined;

      const requestedProfile = (body.profile || "auto").toLowerCase();
      const explicitModel =
        typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
      const strategy = body.strategy || routingSettings.strategy || "portfolio";
      const executionMode = body.executionMode || routingSettings.executionMode || "auto";
      const maxTokens = Number(body.maxTokens || body.max_tokens || 512);
      const temperature = Number(body.temperature ?? 0.7);
      const dryRun = Boolean(body.dryRun);
      const excludedArr = Array.isArray(body.excludedModels)
        ? body.excludedModels
        : routingSettings.excludedModels;
      const excludeSet = new Set(excludedArr);
      const cacheEnabled =
        typeof body.cacheEnabled === "boolean" ? body.cacheEnabled : routingSettings.cacheEnabled;

      const routeStart = performance.now();
      let routingDecision;
      let effectiveProfile = requestedProfile;

      if (
        explicitModel &&
        ![
          "aloe/auto",
          "aloe/eco",
          "aloe/premium",
          "aloe/free",
          "auto",
          "eco",
          "premium",
          "free",
        ].includes(explicitModel.toLowerCase())
      ) {
        const resolved = resolveModelAlias(explicitModel);
        routingDecision = {
          model: resolved,
          tier: "EXPLICIT",
          confidence: 1.0,
          method: "explicit",
          reasoning: `Explicit model pin resolved from "${explicitModel}" -> "${resolved}"`,
          costEstimate: 0,
          savings: 0,
          candidates: [resolved],
        };
        effectiveProfile = "explicit";
      } else if (
        requestedProfile === "free" ||
        explicitModel?.toLowerCase() === "aloe/free" ||
        explicitModel?.toLowerCase() === "free"
      ) {
        const scored = route(String(prompt), systemPrompt, maxTokens, {
          config: { ...DEFAULT_ROUTING_CONFIG, strategy },
          modelPricing,
          modelCapabilities,
          routingProfile: "eco",
          excludedModels: excludeSet,
        });
        const freeOrder = FREE_CASCADE.filter((m) => !excludeSet.has(m));
        const chosenFree = freeOrder[0] || "free/gpt-oss-20b";
        routingDecision = {
          ...scored,
          model: chosenFree,
          costEstimate: 0,
          savings: 1.0,
          reasoning: `${scored.reasoning} | free tier -> ${chosenFree}`,
          candidates: freeOrder,
        };
        effectiveProfile = "free";
      } else {
        const profileArg =
          requestedProfile === "eco" || requestedProfile === "premium" ? requestedProfile : "auto";
        routingDecision = route(String(prompt), systemPrompt, maxTokens, {
          config: { ...DEFAULT_ROUTING_CONFIG, strategy },
          modelPricing,
          modelCapabilities,
          routingProfile: profileArg,
          excludedModels: excludeSet,
        });
        effectiveProfile = profileArg;
      }
      const routingLatencyMs = Number((performance.now() - routeStart).toFixed(3));

      const selectedModel = routingDecision.model;
      const modelMeta = modelById.get(selectedModel);
      const baselineMeta = modelById.get("anthropic/claude-opus-5");
      const estInputTokens = estimateTokens((systemPrompt ? systemPrompt + "\n" : "") + prompt);

      const messages = messagesInput || [
        ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
        { role: "user", content: String(prompt) },
      ];

      const cacheKey = crypto
        .createHash("sha256")
        .update(JSON.stringify({ selectedModel, executionMode, messages, maxTokens, temperature }))
        .digest("hex");

      if (!dryRun && cacheEnabled && responseCache.has(cacheKey)) {
        const cached = responseCache.get(cacheKey);
        const totalMs = Number((performance.now() - totalStart).toFixed(2));
        sessionTotals.requests += 1;
        sessionTotals.cacheHits += 1;
        sessionTotals.inputTokens += cached.tokens.inputTokens;
        sessionTotals.outputTokens += cached.tokens.outputTokens;
        sessionTotals.totalTokens += cached.tokens.totalTokens;
        sessionTotals.baselineCostUsd += cached.cost.baselineCostUsd;
        sessionTotals.savedUsd += cached.cost.baselineCostUsd;
        sessionTotals.totalRoutingMs += routingLatencyMs;

        const payload = {
          ...cached,
          id: `req_${Date.now()}`,
          timestamp: new Date().toISOString(),
          routing: { ...cached.routing, executionPath: "cache", routingLatencyMs },
          cost: {
            ...cached.cost,
            actualCostUsd: 0,
            savedUsd: cached.cost.baselineCostUsd,
            savingsPct: 100,
          },
          latency: { routingMs: routingLatencyMs, upstreamMs: 0, totalMs },
          cacheHit: true,
          sessionTotals: {
            ...sessionTotals,
            avgRoutingMs: Number(
              (sessionTotals.totalRoutingMs / sessionTotals.requests).toFixed(3),
            ),
          },
        };
        requestHistory.unshift(payload);
        if (requestHistory.length > 50) requestHistory.pop();
        return res.json(payload);
      }

      let executionResult = null;
      let executionPath = options.getProxyStatus?.()?.running ? "aloe_proxy" : "aloe_gateway";
      let usedProvider = getProviderForModel(selectedModel);
      const upstreamStart = performance.now();

      if (dryRun) {
        executionPath = "dry_run";
        executionResult = {
          ok: true,
          status: 200,
          content: `[Dry-Run] Selected "${selectedModel}" (${routingDecision.tier}) via ${strategy} scorer in ${routingLatencyMs} ms. Disable Dry-Run to execute live inference.`,
          reasoningContent: null,
          finishReason: "dry_run",
          usage: { inputTokens: estInputTokens, outputTokens: 0 },
        };
      } else {
        const byokTarget =
          executionMode === "aloe_proxy" ? null : resolveByokTarget(selectedModel, effectiveKeys);

        if (byokTarget) {
          executionPath = `byok:${byokTarget.providerKey}`;
          usedProvider = byokTarget.providerKey;
          executionResult = await callByokProvider(byokTarget, messages, maxTokens, temperature);
          sessionTotals.byokCalls += 1;
        } else if (executionMode === "byok_only") {
          executionPath = "byok_missing";
          executionResult = {
            ok: false,
            status: 400,
            error: `BYOK-only mode is enabled, but no API key is configured for "${usedProvider}" (or OpenRouter fallback). Add a key in API Keys & Policy or switch Execution Mode to Auto.`,
          };
        } else {
          const proxyModelArg =
            effectiveProfile === "free"
              ? selectedModel
              : effectiveProfile === "explicit"
                ? selectedModel
                : `aloe/${effectiveProfile}`;
          executionResult = await callAloeUpstream(
            proxyModelArg,
            excludeSet,
            messages,
            maxTokens,
            temperature,
          );
          sessionTotals.proxyCalls += 1;
        }
      }

      const upstreamMs = Number((performance.now() - upstreamStart).toFixed(1));
      const totalMs = Number((performance.now() - totalStart).toFixed(1));

      const actualServedModel = executionResult.servedModel || selectedModel;
      const servedMeta = modelById.get(actualServedModel) || modelMeta;

      const inputTokens = executionResult.usage?.inputTokens ?? estInputTokens;
      const outputTokens =
        executionResult.usage?.outputTokens ??
        (executionResult.ok ? estimateTokens(executionResult.content) : 0);
      const totalTokens = inputTokens + outputTokens;

      const actualCostUsd =
        executionResult.ok && !dryRun
          ? computeTokenCostUsd(servedMeta, inputTokens, outputTokens)
          : 0;
      const estimatedRouteCostUsd = computeTokenCostUsd(
        modelMeta,
        inputTokens,
        Math.max(outputTokens, 120),
      );
      const baselineCostUsd = computeTokenCostUsd(
        baselineMeta,
        inputTokens,
        Math.max(outputTokens, 1),
      );
      const savedUsd = Math.max(0, baselineCostUsd - actualCostUsd);
      const savingsPct =
        baselineCostUsd > 0 ? Math.max(0, Math.round((savedUsd / baselineCostUsd) * 100)) : 100;

      sessionTotals.requests += 1;
      sessionTotals.inputTokens += inputTokens;
      sessionTotals.outputTokens += outputTokens;
      sessionTotals.totalTokens += totalTokens;
      sessionTotals.actualCostUsd += actualCostUsd;
      sessionTotals.baselineCostUsd += baselineCostUsd;
      sessionTotals.savedUsd += savedUsd;
      sessionTotals.totalRoutingMs += routingLatencyMs;

      const responsePayload = {
        ok: executionResult.ok,
        id: `req_${Date.now()}`,
        timestamp: new Date().toISOString(),
        cacheHit: false,
        routing: {
          profile: effectiveProfile,
          strategy,
          tier: routingDecision.tier,
          model: actualServedModel,
          routedModel: selectedModel,
          confidence: Number((routingDecision.confidence ?? 0.5).toFixed(3)),
          reasoning: routingDecision.reasoning,
          candidates: (routingDecision.candidates || [selectedModel]).slice(0, 6),
          routingLatencyMs,
          executionPath,
          provider: usedProvider,
          debugHeaders: executionResult.debugHeaders || {},
        },
        tokens: {
          inputTokens,
          outputTokens,
          totalTokens,
          reasoningTokens: executionResult.usage?.reasoningTokens ?? null,
          contextWindow: servedMeta?.contextWindow ?? null,
          maxOutput: servedMeta?.maxOutput ?? null,
          contextUtilizationPct: servedMeta?.contextWindow
            ? Number(((totalTokens / servedMeta.contextWindow) * 100).toFixed(4))
            : null,
          tokensSource: dryRun
            ? "estimated_chars"
            : executionResult.usage?.inputTokens != null
              ? "upstream_usage"
              : "estimated_chars",
        },
        cost: {
          actualCostUsd,
          estimatedRouteCostUsd,
          baselineModel: "anthropic/claude-opus-5",
          baselineCostUsd,
          savedUsd,
          savingsPct,
          inputPricePerM: servedMeta?.inputPrice ?? 0,
          outputPricePerM: servedMeta?.outputPrice ?? 0,
        },
        latency: {
          routingMs: routingLatencyMs,
          upstreamMs,
          totalMs,
        },
        response: {
          status: executionResult.status,
          content: executionResult.content ?? "",
          reasoningContent: executionResult.reasoningContent ?? null,
          finishReason: executionResult.finishReason ?? null,
          error: executionResult.ok ? null : executionResult.error,
        },
        sessionTotals: {
          ...sessionTotals,
          avgRoutingMs: Number((sessionTotals.totalRoutingMs / sessionTotals.requests).toFixed(3)),
        },
      };

      if (executionResult.ok && !dryRun && cacheEnabled) {
        responseCache.set(cacheKey, responsePayload);
      }

      requestHistory.unshift(responsePayload);
      if (requestHistory.length > 50) requestHistory.pop();

      res.status(executionResult.ok ? 200 : executionResult.status || 502).json(responsePayload);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  app.post("/api/route", handleRouteAndExecute);
  app.post("/v1/chat/completions", handleRouteAndExecute);

  app.get("/", (req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, "index.html"));
  });

  return app;
}
