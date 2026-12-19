import { GoogleGenAI } from "@google/genai";
import prisma from "@/lib/prisma";
import {
  getModelTier,
  getHeuristicModelTier,
  isPaidModel,
  isFreeModel,
  KNOWN_PAID_KEYWORDS,
  KNOWN_FREE_KEYWORDS,
  ModelTier,
} from "@/lib/ai-model-tiers";

export interface FilteredAiModel {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  tier: "free" | "paid" | "unknown";
  tierSource?: string | null;
  lastCheckedAt?: Date | null;
  lastCheckError?: string | null;
}

export interface ModelProbeResult {
  tier: "free" | "paid" | "unknown";
  lastCheckError: string | null;
}

export const DEFAULT_AI_MODEL = "gemini-4-hydrogen";
export const FALLBACK_AI_MODEL = "gemini-flash-lite-latest";
export const MODEL_PROBE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 Tage
export const MODEL_PROBE_TIMEOUT_MS = 8000;

export {
  getModelTier,
  getHeuristicModelTier,
  isPaidModel,
  isFreeModel,
  KNOWN_PAID_KEYWORDS,
  KNOWN_FREE_KEYWORDS,
};
export const KNOWN_PAID_MODELS = KNOWN_PAID_KEYWORDS;

/**
 * Returns the models configured to be used for LLM requests.
 * The user-selected model comes first, followed by safe fallbacks.
 */
export async function getModelHierarchy(): Promise<string[]> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: "default" },
      select: { selectedModel: true },
    });
    const selected = settings?.selectedModel || DEFAULT_AI_MODEL;
    const fallbacks = [FALLBACK_AI_MODEL];
    return Array.from(new Set([selected, ...fallbacks]));
  } catch (error) {
    console.error("Fehler beim Laden des ausgewählten KI-Modells:", error);
    return [DEFAULT_AI_MODEL, FALLBACK_AI_MODEL];
  }
}

/**
 * Retrieves all stored models from the database.
 * If no models have been fetched yet, returns a default list containing the standard and fallback models.
 */
export async function getStoredAiModels(): Promise<FilteredAiModel[]> {
  try {
    const models = await prisma.aiModel.findMany({
      where: { provider: "gemini" },
      orderBy: { displayName: "asc" },
    });

    if (models.length === 0) {
      return [
        {
          id: DEFAULT_AI_MODEL,
          name: `models/${DEFAULT_AI_MODEL}`,
          displayName: "Gemini 4 Hydrogen",
          description: "Standardmodell",
          tier: "free",
        },
        {
          id: FALLBACK_AI_MODEL,
          name: `models/${FALLBACK_AI_MODEL}`,
          displayName: "Gemini Flash-Lite Latest",
          description: "Fallback-Modell",
          tier: "free",
        },
      ];
    }

    return models.map((m) => ({
      id: m.id,
      name: m.name,
      displayName: m.displayName,
      description: m.description,
      tier:
        m.tier === "free" || m.tier === "paid" || m.tier === "unknown"
          ? (m.tier as "free" | "paid" | "unknown")
          : getHeuristicModelTier(m.id, m.displayName),
      tierSource: m.tierSource ?? null,
      lastCheckedAt: m.lastCheckedAt ?? null,
      lastCheckError: m.lastCheckError ?? null,
    }));
  } catch (error) {
    console.error("Fehler beim Laden der gespeicherten KI-Modelle:", error);
    return [
      {
        id: DEFAULT_AI_MODEL,
        name: `models/${DEFAULT_AI_MODEL}`,
        displayName: "Gemini 4 Hydrogen",
        description: "Standardmodell",
        tier: "free",
      },
      {
        id: FALLBACK_AI_MODEL,
        name: `models/${FALLBACK_AI_MODEL}`,
        displayName: "Gemini Flash-Lite Latest",
        description: "Fallback-Modell",
        tier: "free",
      },
    ];
  }
}

/**
 * Determines whether a model returned by Google is suitable for the Vokabeltrainer app.
 * Suitable models must be active general-purpose Gemini models that handle vision & JSON generation
 * (excluding legacy/deprecated 1.x/2.x models, audio/TTS, pure image generation, robotics, or experimental tools).
 */
export function isSuitableModel(id: string): boolean {
  if (!id.startsWith("gemini-")) return false;

  // Exclude legacy versions that Google has deprecated or discontinued
  if (id.startsWith("gemini-1.") || id.startsWith("gemini-2.")) return false;

  const unsuitableKeywords = [
    "tts",
    "audio",
    "transcribe",
    "image",
    "computer-use",
    "customtools",
    "robotics",
    "banana",
    "omni",
    "argon",
  ];

  return !unsuitableKeywords.some((keyword) => id.includes(keyword));
}

/**
 * Classifies an error returned by a Gemini model probe request.
 * Only an explicit quota exhaustion with `limit: 0` proves a model is Paid-only.
 * Transient errors (RPM/RPD rate limit > 0, 503 overload, timeout, unknown 4xx/5xx)
 * return "unknown" so free models are never permanently misclassified as "paid".
 */
export function classifyProbeError(err: unknown): ModelProbeResult {
  const errObj = err as Record<string, any> | null | undefined;
  const rawMessage =
    typeof err === "string"
      ? err
      : errObj?.message || errObj?.error?.message || String(err ?? "");

  let serialized = rawMessage;
  try {
    if (errObj && typeof errObj === "object") {
      serialized = `${rawMessage} ${JSON.stringify(errObj)}`;
    }
  } catch {
    // ignore circular structures
  }

  const lower = serialized.toLowerCase();
  const status =
    Number(errObj?.status ?? errObj?.code ?? errObj?.error?.code ?? 0) || 0;

  const isTimeout =
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("aborted") ||
    errObj?.name === "AbortError";
  if (isTimeout) {
    return { tier: "unknown", lastCheckError: "timeout" };
  }

  const isQuotaOr429 =
    status === 429 ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota exceeded") ||
    lower.includes("quota limit");
  const hasLimitZero =
    /limit\s*:\s*0\b/i.test(serialized) ||
    /"limit"\s*:\s*"?0"?\b/i.test(serialized);

  if (isQuotaOr429 && hasLimitZero) {
    return { tier: "paid", lastCheckError: "quota_limit_zero" };
  }

  if (isQuotaOr429 || lower.includes("rate limit") || lower.includes("too many requests")) {
    return { tier: "unknown", lastCheckError: "rate_limited" };
  }

  if (
    status === 503 ||
    lower.includes("unavailable") ||
    lower.includes("overloaded") ||
    lower.includes("high demand")
  ) {
    return { tier: "unknown", lastCheckError: "overloaded" };
  }

  return { tier: "unknown", lastCheckError: "error" };
}

/**
 * Probes a model with a minimal prompt to check whether it is callable on the configured key.
 * Returns:
 * - "free" when the model responds successfully
 * - "paid" ONLY when Google explicitly reports quota limit: 0
 * - "unknown" for transient or inconclusive errors (503, rate limit > 0, timeout, etc.)
 */
export async function probeModelTier(
  aiClient: any,
  modelId: string,
  timeoutMs: number = MODEL_PROBE_TIMEOUT_MS
): Promise<ModelProbeResult> {
  if (!aiClient?.models?.generateContent) {
    return { tier: "unknown", lastCheckError: "error" };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const requestPromise = aiClient.models.generateContent({
      model: modelId,
      contents: "ping",
      config: { maxOutputTokens: 16 },
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Probe timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    await Promise.race([requestPromise, timeoutPromise]);
    return { tier: "free", lastCheckError: null };
  } catch (err: unknown) {
    const classified = classifyProbeError(err);
    const msg = err instanceof Error ? err.message : String(err);
    console.info(
      `[ModelProbe] Modell ${modelId} -> ${classified.tier} (${classified.lastCheckError}): ${msg.slice(0, 120)}`
    );
    return classified;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface FetchModelsOptions {
  forceReprobe?: boolean;
}

/**
 * Connects to Google GenAI API using configured keys,
 * retrieves all available models, filters for text/vision Gemini models,
 * probes unclassified/stale models sequentially, and saves them into the database.
 */
export async function fetchAndPersistGoogleModels(
  customAiClient?: any,
  options?: FetchModelsOptions
): Promise<{
  success: boolean;
  count: number;
  error?: string;
}> {
  const forceReprobe = Boolean(options?.forceReprobe);
  const validModels: FilteredAiModel[] = [];
  let activeAiClient: any = customAiClient;

  if (customAiClient) {
    try {
      const pager = await customAiClient.models.list();
      for await (const m of pager) {
        if (!m.supportedActions?.includes("generateContent")) continue;
        const id = (m.name || "").replace(/^models\//, "");
        if (!isSuitableModel(id)) continue;
        validModels.push({
          id,
          name: m.name || `models/${id}`,
          displayName: m.displayName || id,
          description: m.description || null,
          tier: "unknown",
        });
      }

      await prisma.apiUsageLog.create({
        data: {
          apiKeyIndex: 1,
          isSuccess: true,
          endpoint: "models",
        },
      }).catch((err) => console.error("DB Log Error:", err));
    } catch (err) {
      await prisma.apiUsageLog.create({
        data: {
          apiKeyIndex: 1,
          isSuccess: false,
          endpoint: "models",
        },
      }).catch((logErr) => console.error("DB Log Error:", logErr));
      return {
        success: false,
        count: 0,
        error: `Fehler beim Abruf von Google: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    let apiKeys: string[] = [];

    // 1. Zuerst gespeicherte Keys aus der Datenbank prüfen (inkl. kommagetrennter Mehrfach-Keys)
    try {
      const cred = await prisma.userAiCredential.findFirst({
        where: { provider: "gemini_key" },
      });
      if (cred?.apiKey) {
        const { decryptSecret } = await import("@/lib/security/crypto");
        const decrypted = decryptSecret(cred.apiKey);
        if (decrypted) {
          apiKeys = decrypted.split(/[,\n;]+/).map((k) => k.trim()).filter(Boolean);
        }
      }
    } catch {
      // Ignorieren falls DB noch nicht bereit
    }

    // 2. Fallback auf Umgebungsvariablen
    if (apiKeys.length === 0) {
      const rawKeys = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY;
      if (rawKeys) {
        apiKeys = rawKeys
          .split(/[,\n;]+/)
          .map((k) => k.trim())
          .filter(Boolean);
      }
    }

    if (apiKeys.length === 0) {
      return {
        success: false,
        count: 0,
        error: "Kein GEMINI_API_KEY in der Konfiguration oder Datenbank hinterlegt.",
      };
    }

    let lastError: unknown = null;

    for (let i = 0; i < apiKeys.length; i++) {
      const apiKey = apiKeys[i];
      try {
        const ai = new GoogleGenAI({ apiKey });
        const pager = await ai.models.list();

        for await (const m of pager) {
          if (!m.supportedActions?.includes("generateContent")) continue;

          const id = (m.name || "").replace(/^models\//, "");
          if (!isSuitableModel(id)) continue;

          validModels.push({
            id,
            name: m.name || `models/${id}`,
            displayName: m.displayName || id,
            description: m.description || null,
            tier: "free",
          });
        }

        // Successfully fetched from Google API
        activeAiClient = ai;
        await prisma.apiUsageLog.create({
          data: {
            apiKeyIndex: i + 1,
            isSuccess: true,
            endpoint: "models",
          },
        }).catch((err) => console.error("DB Log Error:", err));

        if (validModels.length > 0) {
          break; // Successfully fetched
        }
      } catch (err) {
        // Log error attempt to ApiUsageLog
        await prisma.apiUsageLog.create({
          data: {
            apiKeyIndex: i + 1,
            isSuccess: false,
            endpoint: "models",
          },
        }).catch((logErr) => console.error("DB Log Error:", logErr));

        console.warn("Fehler beim Abrufen der Modelle mit API-Key:", err);
        lastError = err;
      }
    }

    if (validModels.length === 0) {
      const errorMsg =
        lastError instanceof Error ? lastError.message : "Keine Modelle gefunden.";
      return {
        success: false,
        count: 0,
        error: `Fehler beim Abruf von Google: ${errorMsg}`,
      };
    }
  }

  // Retrieve existing models from database to reuse fresh previously probed/stored tiers
  const existingDbModels = await prisma.aiModel.findMany({
    where: { provider: "gemini" },
    select: {
      id: true,
      tier: true,
      tierSource: true,
      lastCheckedAt: true,
      lastCheckError: true,
    },
  }).catch(() => []);
  const existingMap = new Map(existingDbModels.map((m) => [m.id, m]));
  const now = new Date();

  // Resolve tier for each model sequentially to avoid bursting Free Tier RPM limits during probing
  for (const model of validModels) {
    const existing = existingMap.get(model.id);
    const hasFreshTier =
      existing &&
      (existing.tier === "free" || existing.tier === "paid") &&
      existing.lastCheckedAt instanceof Date &&
      now.getTime() - existing.lastCheckedAt.getTime() < MODEL_PROBE_TTL_MS;

    if (!forceReprobe && hasFreshTier) {
      model.tier = existing.tier as "free" | "paid";
      model.tierSource = existing.tierSource ?? "probe";
      model.lastCheckedAt = existing.lastCheckedAt;
      model.lastCheckError = existing.lastCheckError ?? null;
      continue;
    }

    const heuristic = getHeuristicModelTier(model.id, model.displayName);
    if (heuristic === "paid" || heuristic === "free") {
      model.tier = heuristic;
      model.tierSource = "heuristic";
      model.lastCheckedAt = now;
      model.lastCheckError = null;
      continue;
    }

    // Model is unclassified/new (or stale/forceReprobe): run lightweight probe test
    if (activeAiClient?.models?.generateContent) {
      const probe = await probeModelTier(activeAiClient, model.id);
      if (probe.tier === "free" || probe.tier === "paid") {
        model.tier = probe.tier;
        model.tierSource = "probe";
        model.lastCheckedAt = now;
        model.lastCheckError = probe.lastCheckError;
      } else {
        // Inconclusive/transient error: preserve previous confirmed tier if any, never mark blindly as paid
        model.tier =
          existing?.tier === "free" || existing?.tier === "paid"
            ? (existing.tier as "free" | "paid")
            : "unknown";
        model.tierSource = existing?.tierSource ?? "probe";
        model.lastCheckedAt = existing?.lastCheckedAt ?? null;
        model.lastCheckError = probe.lastCheckError;
      }
    } else {
      model.tier =
        existing?.tier === "free" || existing?.tier === "paid"
          ? (existing.tier as "free" | "paid")
          : "unknown";
      model.tierSource = existing?.tierSource ?? "heuristic";
      model.lastCheckedAt = existing?.lastCheckedAt ?? null;
      model.lastCheckError = existing?.lastCheckError ?? null;
    }
  }

  // Store in database
  const validIds = validModels.map((m) => m.id);

  await prisma.$transaction(async (tx) => {
    // Remove obsolete models for Gemini only
    await tx.aiModel.deleteMany({
      where: {
        provider: "gemini",
        id: { notIn: validIds },
      },
    });

    for (const model of validModels) {
      await tx.aiModel.upsert({
        where: { id: model.id },
        update: {
          name: model.name,
          displayName: model.displayName,
          description: model.description,
          provider: "gemini",
          tier: model.tier,
          tierSource: model.tierSource ?? null,
          lastCheckedAt: model.lastCheckedAt ?? null,
          lastCheckError: model.lastCheckError ?? null,
        },
        create: {
          id: model.id,
          name: model.name,
          displayName: model.displayName,
          description: model.description,
          provider: "gemini",
          tier: model.tier,
          tierSource: model.tierSource ?? null,
          lastCheckedAt: model.lastCheckedAt ?? null,
          lastCheckError: model.lastCheckError ?? null,
        },
      });
    }
  });

  return {
    success: true,
    count: validModels.length,
  };
}
